import type {
	Dialect,
	JoinClause,
	SelectItem,
	SelectStatement
} from './compile.js'
import {
	type AnyDataset,
	type AnyDimension,
	type AnyMeasure,
	type FormulaExpr,
	type TimeField,
	finestTimeBucket
} from './dataset.js'
import {
	AGGREGATES,
	type ExprNode,
	type ParamValue,
	type TableRef,
	type TimeBucketUnit,
	buildColumnMap,
	escapeLike,
	rewriteColumnNodes,
	someNode
} from './expr.js'
import {
	type PeriodInput,
	type ResolvedPeriod,
	addDays,
	bucketCount,
	bucketDaysWithin,
	bucketFilterBound,
	localDate,
	periodIn,
	resolvePeriod
} from './period.js'
import { type ComparisonMode, DEFAULT_LIMIT } from './query.js'

/** A parsed query with every default filled in and duplicates removed. */
export type NormalizedQuery = {
	dataset: string
	measures: string[]
	groupBy: string[]
	groupingSets: string[][] | null
	filters: NormalizedFilter[]
	period: PeriodInput
	time: string
	compareToPrevious: boolean
	compare: ComparisonMode | null
	sort: { by: string; direction: 'asc' | 'desc' } | null
	limit: number
	/** Whether the result carries totals (a grouped query runs a statement for them). */
	totals: boolean
}

export type NormalizedFilter =
	| { dimension: string; op: 'in' | 'notIn'; values: (string | number)[] }
	| {
			dimension: string
			op: 'between'
			from?: string | number | undefined
			to?: string | number | undefined
	  }
	| {
			dimension: string
			op: 'gt' | 'gte' | 'lt' | 'lte'
			value: string | number
	  }
	| { dimension: string; op: 'isEmpty' | 'isNotEmpty' }

/** The parsed shape the schema produces (all optional fields possibly absent). */
export type ParsedQuery = {
	dataset: string
	measures: readonly string[]
	groupBy?: readonly string[] | undefined
	groupingSets?: readonly (readonly string[])[] | undefined
	filters?: readonly NormalizedFilter[] | undefined
	period?: PeriodInput | undefined
	time?: string | undefined
	compareToPrevious?: boolean | undefined
	compare?: ComparisonMode | undefined
	sort?: { by: string; direction?: 'asc' | 'desc' | undefined } | undefined
	limit?: number | undefined
	totals?: boolean | undefined
}

export function normalizeQuery(
	dataset: AnyDataset,
	parsed: ParsedQuery
): NormalizedQuery {
	const filters = (parsed.filters ?? []).map((filter) =>
		filter.op === 'in' || filter.op === 'notIn'
			? { ...filter, values: [...new Set(filter.values)] }
			: filter
	)
	const compare: ComparisonMode | null =
		parsed.compare ?? (parsed.compareToPrevious ? 'previousPeriod' : null)

	return {
		dataset: dataset.key,
		measures: [...new Set(parsed.measures)],
		// Order matters: the first grouped dimension leads the rows.
		groupBy: [...new Set(parsed.groupBy ?? [])],
		groupingSets: parsed.groupingSets
			? parsed.groupingSets.map((set) => [...new Set(set)])
			: null,
		filters,
		period: parsed.period ?? dataset.defaultPeriod,
		time: parsed.time ?? dataset.defaultTime ?? '',
		compareToPrevious: compare !== null,
		compare,
		sort: parsed.sort
			? { by: parsed.sort.by, direction: parsed.sort.direction ?? 'desc' }
			: null,
		limit: parsed.limit ?? DEFAULT_LIMIT,
		totals: parsed.totals ?? true
	}
}

/**
 * What `tenant(ctx)` returns to query every tenant at once, for platform admins. It is a
 * symbol, so no query input (JSON, a model's tool call) can ever carry it.
 */
export const allTenants: unique symbol = Symbol('measurr.allTenants')

/**
 * What `rowScope(dataset, ctx)` returns when a caller has no row-level restriction beyond
 * `tenant(ctx)` and `dataset.scope`. It is a symbol so a missing/undefined branch fails closed.
 */
export const allRows: unique symbol = Symbol('measurr.allRows')

export type TenantId = string | number

/** One tenant's id, a list of them (an empty list matches no rows), or `allTenants`. */
export type Tenant = TenantId | readonly TenantId[] | typeof allTenants

/** What the planner needs besides the query: values from the hooks and resolved labels. */
export type PlanContext = {
	tenant: Tenant
	timezone: string
	/** Null for an all-time period: no time filter. */
	period: ResolvedPeriod | null
	/** The moment the query runs. */
	now: Date
	/** Keys for filters on open dimensions, after label resolution, by dimension. */
	resolvedValues: ReadonlyMap<string, readonly (string | number)[]>
	/** Optional per-caller row scope predicate from `createAnalytics({ rowScope })`. */
	rowScope?: ExprNode | null | undefined
}

const param = (value: ParamValue): ExprNode => ({ kind: 'param', value })

export const and = (items: readonly ExprNode[]): ExprNode =>
	items.length === 1 && items[0]
		? items[0]
		: { kind: 'logical', op: 'and', items: [...items] }

/** Deterministic JSON with sorted keys, for comparing expressions (a joined table by name). */
export function canonicalJson(value: unknown): string {
	if (value === null) return 'null'
	if (typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
	if (value instanceof Date) return JSON.stringify(value.toISOString())
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
	// A joined table's `join.on` refers back to the table.
	if ('name' in value && 'alias' in value && 'join' in value) {
		const ref = value as TableRef
		return JSON.stringify([ref.schema ?? null, ref.name, ref.alias ?? null])
	}
	const entries = Object.entries(value)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : 1))
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

export function measureOf(dataset: AnyDataset, key: string): AnyMeasure {
	const entry: AnyMeasure | undefined = dataset.measures[key]
	if (!entry) throw new Error(`Dataset ${dataset.key} has no measure ${key}`)

	return entry
}

export function dimensionOf(dataset: AnyDataset, key: string): AnyDimension {
	const entry: AnyDimension | undefined = dataset.dimensions[key]
	if (!entry) throw new Error(`Dataset ${dataset.key} has no dimension ${key}`)

	return entry
}

export function timeFieldOf(dataset: AnyDataset, key: string): TimeField {
	const field: TimeField | undefined = dataset.time[key]
	if (!field) throw new Error(`Dataset ${dataset.key} has no time field ${key}`)

	return field
}

/**
 * The timezone `field`'s days and buckets are in for a caller in `timezone`: a day-grain
 * field's own, any other field's the caller's.
 */
export function fieldZone(field: TimeField, timezone: string): string {
	return field.timezone ?? timezone
}

/**
 * `period` as time field `time` reads it: on a day-grain field, the same calendar dates in the
 * field's own timezone, so a caller's 1 December reads the field's 1 December.
 */
export function periodOnField<P extends ResolvedPeriod | null>(
	dataset: AnyDataset,
	time: string,
	period: P
): P {
	const zone = period && dataset.time[time]?.timezone
	return (zone ? periodIn(period, zone) : period) as P
}

/**
 * `field <op> at`: a date column compares with the local day `at` starts, a timestamp with `at`.
 * `at` is an instant in `field`'s zone (`fieldZone`), as a period resolved there gives.
 */
export function timeBound(
	field: TimeField,
	op: '>=' | '<',
	at: Date,
	timezone: string
): ExprNode {
	return {
		kind: 'compare',
		op,
		left: field.column,
		right: param(
			field.columnType === 'date'
				? localDate(at, fieldZone(field, timezone))
				: at
		)
	}
}

const RANGE_OPS = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const

/**
 * The half-open bounds a range filter (`between`, `gt`, `gte`, `lt`, `lte`) on a `unit` bucket
 * puts on the bucket's time column, so the database can use an index on it.
 */
export function bucketFilterBounds(
	filter: NormalizedFilter,
	unit: TimeBucketUnit,
	timezone: string
): { op: '>=' | '<'; at: Date }[] {
	const bound = (value: string | number, op: '>=' | '>' | '<=' | '<') =>
		bucketFilterBound(String(value), unit, op, timezone)
	switch (filter.op) {
		case 'between':
			return [
				...(filter.from === undefined ? [] : [bound(filter.from, '>=')]),
				...(filter.to === undefined ? [] : [bound(filter.to, '<=')])
			]
		case 'gt':
		case 'gte':
		case 'lt':
		case 'lte':
			return [bound(filter.value, RANGE_OPS[filter.op])]
		default:
			return []
	}
}

/** The bounds of the one `unit` bucket that starts at `key`. */
export function bucketBounds(
	key: string | number,
	unit: TimeBucketUnit,
	timezone: string
): { op: '>=' | '<'; at: Date }[] {
	return bucketFilterBounds(
		{ dimension: '', op: 'between', from: key, to: key },
		unit,
		timezone
	)
}

/** A measure as one aggregate expression; shares and ratios divide after aggregation. */
export function measureNode(dataset: AnyDataset, key: string): ExprNode {
	const entry = measureOf(dataset, key)

	switch (entry.kind) {
		case 'aggregate':
			return entry.rollupNode ?? entry.node
		case 'share': {
			if (entry.rollupNode) return entry.rollupNode
			return {
				kind: 'arithmetic',
				op: '/',
				left: {
					kind: 'aggregate',
					fn: 'count',
					arg: null,
					where: measureWhereNode(dataset, key)
				},
				right: {
					kind: 'aggregate',
					fn: 'count',
					arg: null,
					where: entry.denominator
				}
			}
		}
		case 'ratio':
			return {
				kind: 'arithmetic',
				op: '/',
				left: measureNode(dataset, entry.numerator),
				right: measureNode(dataset, entry.denominator)
			}
		case 'formula':
			return formulaNode(dataset, entry.expr)
		case 'perDay':
			// What the database can give: `of` per `per`. The days divide it after the query, and
			// a sort by it is only allowed where every row has as many days.
			return entry.per === undefined
				? measureNode(dataset, entry.of)
				: {
						kind: 'arithmetic',
						op: '/',
						left: measureNode(dataset, entry.of),
						right: measureNode(dataset, entry.per)
					}
		case 'resolved':
			throw new Error(
				`Dataset ${dataset.key}: measure ${key} is resolved by the app, not the database`
			)
	}
}

function formulaNode(dataset: AnyDataset, expr: FormulaExpr): ExprNode {
	switch (expr.kind) {
		case 'ref':
			return measureNode(dataset, expr.key)
		case 'const':
			return param(expr.value)
		case 'op':
			return {
				kind: 'arithmetic',
				op: expr.op,
				left: formulaNode(dataset, expr.left),
				right: formulaNode(dataset, expr.right)
			}
	}
}

const onePassCache = new WeakMap<AnyDataset, Map<string, boolean>>()

/**
 * Whether the database computes a measure efficiently inside a shared scan:
 * - On Postgres (default): counts, sums, averages, mins and maxes without subqueries (`exists`),
 *   distinct counts or ordered-set quantiles (`median`/`percentile`).
 * - On dialects with `capabilities.coalesceMultiPass` (ClickHouse, `rows`): distinct counts and
 *   quantiles also share a scan efficiently; only `exists` stays isolated.
 */
export function isOnePass(
	dataset: AnyDataset,
	key: string,
	dialect?: Dialect
): boolean {
	const allowMultiPass = Boolean(dialect?.capabilities?.coalesceMultiPass)
	let byMeasure = onePassCache.get(dataset)
	if (!byMeasure) {
		byMeasure = new Map()
		onePassCache.set(dataset, byMeasure)
	}
	const cacheKey = `${allowMultiPass}:${key}`
	const cached = byMeasure.get(cacheKey)
	if (cached !== undefined) return cached

	const onePass = !someNode(
		measureNode(dataset, key),
		(node) =>
			node.kind === 'exists' ||
			(!allowMultiPass &&
				node.kind === 'aggregate' &&
				!AGGREGATES[node.fn].onePass)
	)
	byMeasure.set(cacheKey, onePass)
	return onePass
}

/**
 * The leaf SQL measures the database needs to compute for `keys`.
 * - Resolved measures expand into their `uses`.
 * - `ratio` and `formula` measures expand into their minimal deduplicated leaf SQL measures
 *   (evaluated in JS during shaping), EXCEPT when `key === groupedSortBy` on a grouped query,
 *   where the database must sort by the derived expression before `LIMIT`.
 */
export function sqlMeasures(
	dataset: AnyDataset,
	keys: readonly string[],
	groupedSortBy?: string,
	includeDerivedLeaves = false
): string[] {
	const result = new Set<string>()
	const add = (key: string): void => {
		const entry = measureOf(dataset, key)
		switch (entry.kind) {
			case 'aggregate':
			case 'share':
				result.add(key)
				return
			case 'ratio':
				if (key === groupedSortBy) {
					result.add(key)
					if (!includeDerivedLeaves) return
				}
				add(entry.numerator)
				add(entry.denominator)
				return
			case 'formula':
				if (key === groupedSortBy) {
					result.add(key)
					if (!includeDerivedLeaves) return
				}
				for (const ref of entry.refs) add(ref)
				return
			case 'perDay':
				if (key === groupedSortBy) {
					result.add(key)
					if (!includeDerivedLeaves) return
				}
				add(entry.of)
				if (entry.per !== undefined) add(entry.per)
				return
			case 'resolved':
				for (const used of entry.uses) add(used)
				return
		}
	}
	for (const key of keys) add(key)

	return [...result]
}

/** Upper bound on distinct groups for `groupBy` over `period` (`Infinity` if unbounded). */
export function maxPossibleGroups(
	dataset: AnyDataset,
	groupBy: readonly string[],
	period: ResolvedPeriod | null,
	queryTime?: string
): number {
	if (groupBy.length === 0) return 1
	let total = 1
	for (const key of groupBy) {
		const dim = dimensionOf(dataset, key)
		let bound: number
		switch (dim.kind) {
			case 'enum':
			case 'computed':
				bound = Object.keys(dim.values).length + 1
				break
			case 'timePart':
				bound = dim.part === 'isodow' ? 8 : 25
				break
			case 'timeBucket':
				// When bounded by `period` on the same time column, WHERE rejects NULLs so at most
				// `bucketStarts(...).length` buckets can appear (no extra NULL bucket).
				bound =
					period && (!queryTime || dim.time === queryTime)
						? bucketCount(period.from, period.to, dim.unit, period.timezone)
						: Number.POSITIVE_INFINITY
				break
			default:
				bound = Number.POSITIVE_INFINITY
				break
		}
		if (!Number.isFinite(bound)) return Number.POSITIVE_INFINITY
		total *= bound
	}
	return total
}

/** True when a measure's grand total can be rolled up losslessly from disjoint group rows. */
function isRollupAdditive(dataset: AnyDataset, key: string): boolean {
	const entry = measureOf(dataset, key)
	switch (entry.kind) {
		case 'aggregate':
			return AGGREGATES[entry.node.fn].additive
		case 'ratio':
			return (
				isRollupAdditive(dataset, entry.numerator) &&
				isRollupAdditive(dataset, entry.denominator)
			)
		case 'formula':
			return entry.refs.every((ref) => isRollupAdditive(dataset, ref))
		case 'perDay':
			return (
				isRollupAdditive(dataset, entry.of) &&
				(entry.per === undefined || isRollupAdditive(dataset, entry.per))
			)
		case 'resolved':
			return entry.uses.every((used) => isRollupAdditive(dataset, used))
		case 'share':
			return false
	}
}

/**
 * True when a grouped query's `totals` can be rolled up directly from its grouped rows in JS,
 * eliminating the separate totals SQL statement without any risk of truncation or overlap.
 */
export function canRollupTotals(
	dataset: AnyDataset,
	query: NormalizedQuery,
	period: ResolvedPeriod | null
): boolean {
	if (query.groupBy.length === 0) return false
	for (const key of query.groupBy) {
		if (dimensionOf(dataset, key).kind === 'manyToMany') return false
	}
	if (
		maxPossibleGroups(dataset, query.groupBy, period, query.time) > query.limit
	) {
		return false
	}
	return query.measures.every((key) => isRollupAdditive(dataset, key))
}

/** Rolls up raw grouped rows into a synthetic raw totals row (`m_<leaf>`). */
export function rollupRawTotals(
	dataset: AnyDataset,
	measures: readonly string[],
	rawRows: readonly Record<string, unknown>[],
	dialect: Dialect
): Record<string, unknown> {
	const totals: Record<string, unknown> = {}
	for (const key of sqlMeasures(dataset, measures)) {
		const entry = measureOf(dataset, key)
		if (entry.kind !== 'aggregate') continue
		const alias = columnAlias.measure(key)
		const fn = entry.node.fn
		if (fn === 'count') {
			let sum = 0
			for (let i = 0; i < rawRows.length; i++) {
				sum += dialect.decodeNumber(rawRows[i]?.[alias]) ?? 0
			}
			totals[alias] = sum
		} else if (fn === 'sum') {
			let sum = 0
			let hasAny = false
			for (let i = 0; i < rawRows.length; i++) {
				const value = dialect.decodeNumber(rawRows[i]?.[alias])
				if (value !== null) {
					sum += value
					hasAny = true
				}
			}
			totals[alias] = hasAny ? sum : null
		} else if (fn === 'min' || fn === 'max') {
			let best: number | null = null
			for (let i = 0; i < rawRows.length; i++) {
				const value = dialect.decodeNumber(rawRows[i]?.[alias])
				if (value !== null) {
					if (best === null || (fn === 'min' ? value < best : value > best)) {
						best = value
					}
				}
			}
			totals[alias] = best
		}
		if (dataset.currencyColumn && entry.result === 'money') {
			const minAlias = columnAlias.currencyMin(key)
			const maxAlias = columnAlias.currencyMax(key)
			let minCur: string | null = null
			let maxCur: string | null = null
			for (let i = 0; i < rawRows.length; i++) {
				const rawMin = rawRows[i]?.[minAlias]
				if (rawMin !== null && rawMin !== undefined) {
					const s = String(rawMin)
					if (minCur === null || s < minCur) minCur = s
				}
				const rawMax = rawRows[i]?.[maxAlias]
				if (rawMax !== null && rawMax !== undefined) {
					const s = String(rawMax)
					if (maxCur === null || s > maxCur) maxCur = s
				}
			}
			totals[minAlias] = minCur
			totals[maxAlias] = maxCur
		}
	}
	return totals
}

type DimensionNodes = {
	key: ExprNode
	label: ExprNode | null
	virtualJoin: JoinClause | null
}

function dimensionNodes(
	dataset: AnyDataset,
	key: string,
	timezone: string
): DimensionNodes {
	const entry = dimensionOf(dataset, key)

	switch (entry.kind) {
		case 'enum':
		case 'computed':
		case 'number':
			return { key: entry.expr, label: null, virtualJoin: null }
		case 'relation':
			return { key: entry.key, label: entry.name, virtualJoin: null }
		case 'manyToMany':
			return {
				key: entry.key,
				label: entry.name,
				virtualJoin: { table: entry.table, type: 'left', on: entry.on }
			}
		case 'timeBucket':
		case 'timePart': {
			const field = timeFieldOf(dataset, entry.time)
			const dateOnly = field.columnType === 'date'
			const zone = fieldZone(field, timezone)
			return {
				key:
					entry.kind === 'timeBucket'
						? {
								kind: 'timeBucket',
								unit: entry.unit,
								item: field.column,
								timezone: zone,
								...(dateOnly && { dateOnly: true })
							}
						: {
								kind: 'timePart',
								part: entry.part,
								item: field.column,
								timezone: zone,
								...(dateOnly && { dateOnly: true })
							},
				label: null,
				virtualJoin: null
			}
		}
	}
}

/**
 * The SELECT items of grouping by `keys`: each key, then its label when it has one, with the
 * select indexes of each key's items.
 */
export function groupColumns(
	dataset: AnyDataset,
	keys: readonly string[],
	timezone: string
): {
	select: SelectItem[]
	indexes: Map<string, number[]>
	virtualJoins: JoinClause[]
} {
	const select: SelectItem[] = []
	const indexes = new Map<string, number[]>()
	const virtualJoins: JoinClause[] = []
	for (const key of keys) {
		const nodes = dimensionNodes(dataset, key, timezone)
		if (nodes.virtualJoin) virtualJoins.push(nodes.virtualJoin)
		const own = [select.length]
		select.push({ alias: columnAlias.groupKey(key), node: nodes.key })
		if (nodes.label) {
			own.push(select.length)
			select.push({ alias: columnAlias.groupLabel(key), node: nodes.label })
		}
		indexes.set(key, own)
	}
	return { select, indexes, virtualJoins }
}

/** `column` scoped to `tenant`, which is not `allTenants`. */
function tenantWhere(
	column: ExprNode,
	tenant: Exclude<Tenant, typeof allTenants>
): ExprNode[] {
	const ids = typeof tenant === 'object' ? [...new Set(tenant)] : [tenant]
	const [only] = ids
	// One id compiles exactly like the scalar; an empty list renders as a false condition.
	return [
		ids.length === 1 && only !== undefined
			? { kind: 'compare', op: '=', left: column, right: param(only) }
			: { kind: 'in', item: column, values: ids.map(param), negated: false }
	]
}

/** Tenant, scope, rowScope and period: the conditions every statement of a query carries. */
export function baseWhere(
	dataset: AnyDataset,
	tenant: Tenant,
	period: { time: string; start: Date; end: Date; timezone: string } | null,
	rowScope?: ExprNode | null | undefined
): ExprNode[] {
	const where: ExprNode[] = []
	if (tenant !== allTenants) {
		// `analytics.query` refuses this first; the planner fails closed on its own too.
		if (!dataset.tenantColumn) {
			throw new Error(
				`Dataset ${dataset.key} has no tenant column; only allTenants may query it`
			)
		}
		where.push(...tenantWhere(dataset.tenantColumn, tenant))
	}
	if (dataset.scope) where.push(dataset.scope)
	if (rowScope) where.push(rowScope)

	if (period) {
		const field = timeFieldOf(dataset, period.time)
		where.push(
			timeBound(field, '>=', period.start, period.timezone),
			timeBound(field, '<', period.end, period.timezone)
		)
	}

	return where
}

/**
 * Adds, for each time field with a `partitionDate`, the days its bounds in `where` imply: a
 * row from `start` on is in a partition from the day before `start`'s UTC day on, and one
 * before `end` in a partition up to the day after, whatever timezone the partition day is in.
 * The time column's own bounds keep the result exact; these only let the database skip
 * partitions. Every period filter, batch span and lookup window passes through here.
 */
export function withPartitionBounds(
	dataset: AnyDataset,
	statement: SelectStatement
): SelectStatement {
	const partitioned = Object.values<TimeField>(dataset.time).filter(
		(field) => field.partitionDate
	)
	if (partitioned.length === 0) return statement

	const conjuncts: ExprNode[] = []
	const flatten = (node: ExprNode) => {
		if (node.kind === 'logical' && node.op === 'and')
			node.items.forEach(flatten)
		else conjuncts.push(node)
	}
	statement.where.forEach(flatten)

	const added: ExprNode[] = []
	for (const field of partitioned) {
		// Each bound as a UTC day: a timestamp's, or a date column's own `YYYY-MM-DD`.
		let start: string | null = null
		let end: string | null = null
		for (const node of conjuncts) {
			if (
				node.kind !== 'compare' ||
				node.left !== field.column ||
				node.right.kind !== 'param'
			) {
				continue
			}
			const { value } = node.right
			const at =
				value instanceof Date
					? value.toISOString().slice(0, 10)
					: field.columnType === 'date' && typeof value === 'string'
						? value
						: null
			if (at === null) continue
			if ((node.op === '>=' || node.op === '>') && (!start || at > start))
				start = at
			if ((node.op === '<' || node.op === '<=') && (!end || at < end)) end = at
		}
		const day = field.partitionDate as ExprNode
		if (start) {
			added.push({
				kind: 'compare',
				op: '>=',
				left: day,
				right: param(addDays(start, -1))
			})
		}
		if (end) {
			added.push({
				kind: 'compare',
				op: '<=',
				left: day,
				right: param(addDays(end, 1))
			})
		}
	}

	return added.length > 0
		? { ...statement, where: [...statement.where, ...added] }
		: statement
}

/**
 * If `node` is a joined column equated to a parent table's FK column in a pure `eq(key, fk)`
 * join ON clause, returns the parent FK column so `IN` filters can prune the unneeded join.
 */
function prunableFkColumn(node: ExprNode): ExprNode | null {
	if (node.kind !== 'column' || !node.table.join) return null
	const { parent, on } = node.table.join
	if (on.kind !== 'compare' || on.op !== '=') return null
	const sameCol = (expr: ExprNode) =>
		expr.kind === 'column' &&
		expr.table === node.table &&
		expr.column === node.column
	if (
		sameCol(on.left) &&
		on.right.kind === 'column' &&
		on.right.table === parent
	) {
		return on.right
	}
	if (
		sameCol(on.right) &&
		on.left.kind === 'column' &&
		on.left.table === parent
	) {
		return on.left
	}
	return null
}

export function filterNode(
	dataset: AnyDataset,
	filter: NormalizedFilter,
	context: PlanContext
): ExprNode {
	const entry = dimensionOf(dataset, filter.dimension)
	const { key } = dimensionNodes(dataset, filter.dimension, context.timezone)

	if (entry.kind === 'manyToMany') {
		const linked = (
			condition: ExprNode | null,
			negated: boolean
		): ExprNode => ({
			kind: 'exists',
			table: entry.table,
			where: condition ? and([entry.on, condition]) : entry.on,
			negated
		})
		switch (filter.op) {
			case 'isEmpty':
			case 'isNotEmpty':
				return linked(null, filter.op === 'isEmpty')
			case 'between':
			case 'gt':
			case 'gte':
			case 'lt':
			case 'lte':
				throw new Error(`${filter.dimension} does not support ${filter.op}`)
			case 'in':
			case 'notIn': {
				const values =
					context.resolvedValues.get(filter.dimension) ?? filter.values
				const matches: ExprNode = {
					kind: 'in',
					item: key,
					values: values.map(param),
					negated: false
				}
				return linked(matches, filter.op === 'notIn')
			}
		}
	}

	// SARGable rewrite: compile timeBucket range filters into direct timestamp bounds so indexes stay usable.
	if (
		entry.kind === 'timeBucket' &&
		(filter.op === 'between' ||
			filter.op === 'gt' ||
			filter.op === 'gte' ||
			filter.op === 'lt' ||
			filter.op === 'lte')
	) {
		const field = timeFieldOf(dataset, entry.time)
		const bounds = bucketFilterBounds(
			filter,
			entry.unit,
			fieldZone(field, context.timezone)
		)
		if (bounds.length === 0) {
			throw new Error(`${filter.dimension} between requires from or to`)
		}
		return and(
			bounds.map(({ op, at }) => timeBound(field, op, at, context.timezone))
		)
	}

	switch (filter.op) {
		case 'isEmpty':
			return { kind: 'isNull', item: key, negated: false }
		case 'isNotEmpty':
			return { kind: 'isNull', item: key, negated: true }
		case 'between': {
			const bounds: ExprNode[] = []
			if (filter.from !== undefined) {
				bounds.push({
					kind: 'compare',
					op: '>=',
					left: key,
					right: param(filter.from)
				})
			}
			if (filter.to !== undefined) {
				bounds.push({
					kind: 'compare',
					op: '<=',
					left: key,
					right: param(filter.to)
				})
			}
			if (bounds.length === 0) {
				throw new Error(`${filter.dimension} between requires from or to`)
			}
			return and(bounds)
		}
		case 'gt':
		case 'gte':
		case 'lt':
		case 'lte':
			return {
				kind: 'compare',
				op: RANGE_OPS[filter.op],
				left: key,
				right: param(filter.value)
			}
		case 'in':
		case 'notIn': {
			const values =
				context.resolvedValues.get(filter.dimension) ?? filter.values
			// For `in` on a to-one relation whose join is a pure `eq(key, fk)`, filter directly
			// on the fact table's FK column so unneeded LEFT JOINs are pruned away.
			const target =
				entry.kind === 'relation' && filter.op === 'in'
					? (prunableFkColumn(key) ?? key)
					: key
			const list: ExprNode = {
				kind: 'in',
				item: target,
				values: values.map(param),
				negated: filter.op === 'notIn'
			}
			if (filter.op === 'in' || neverNull(target)) return list
			// "Not one of these" keeps rows without a value, unlike SQL's NOT IN.
			return {
				kind: 'logical',
				op: 'or',
				items: [list, { kind: 'isNull', item: target, negated: false }]
			}
		}
	}
}

/**
 * True for an expression that cannot be null: a literal, or a `caseWhen` whose results and
 * `otherwise` all are. Saves rendering a costly expression twice for `notIn`.
 */
function neverNull(node: ExprNode): boolean {
	if (node.kind === 'param') return node.value !== null
	if (node.kind !== 'case' || !node.otherwise) return false
	return (
		neverNull(node.otherwise) &&
		node.branches.every((branch) => neverNull(branch.result))
	)
}

/** Output column aliases. Keys come from definitions, never from input. */
export const columnAlias = {
	measure: (key: string) => `m_${key}`,
	/** A measure over the previous period, in a statement that counts both periods. */
	previousMeasure: (key: string) => `p_${key}`,
	groupKey: (key: string) => `g_${key}`,
	groupLabel: (key: string) => `g_${key}__label`,
	currencyMin: (key: string) => `__cur_min_${key}`,
	currencyMax: (key: string) => `__cur_max_${key}`,
	prevCurrencyMin: (key: string) => `__pcur_min_${key}`,
	prevCurrencyMax: (key: string) => `__pcur_max_${key}`
}

/** Leaf aggregate measures with `result === 'money'` referenced (directly or via ratio/formula/resolved) by `keys`. */
export function moneyLeafMeasures(
	dataset: AnyDataset,
	keys: readonly string[]
): string[] {
	return sqlMeasures(dataset, keys, undefined, true).filter((key) => {
		const entry = dataset.measures[key]
		return entry?.kind === 'aggregate' && entry.result === 'money'
	})
}

/**
 * Hidden `min`/`max(coalesce(toText(currencyColumn), ''))` projections per leaf money measure
 * (respecting each measure's own `where` plus optional `extraWhere`). Catches mixed currencies
 * and NULL/empty currency rows in one pass without extra SQL statements.
 */
function currencySelectItems(
	dataset: AnyDataset,
	keys: readonly string[],
	options?: {
		extraWhere?: ExprNode | null | undefined
		previous?: boolean | undefined
	}
): SelectItem[] {
	if (!dataset.currencyColumn) return []
	const curExpr: ExprNode = {
		kind: 'coalesce',
		items: [{ kind: 'toText', item: dataset.currencyColumn }, param('')]
	}
	const extraWhere = options?.extraWhere ?? null
	const previous = Boolean(options?.previous)
	const items: SelectItem[] = []
	for (const key of moneyLeafMeasures(dataset, keys)) {
		const entry = measureOf(dataset, key)
		if (entry.kind !== 'aggregate') continue
		const where =
			entry.node.where && extraWhere
				? and([entry.node.where, extraWhere])
				: (entry.node.where ?? extraWhere)
		items.push(
			{
				alias: previous
					? columnAlias.prevCurrencyMin(key)
					: columnAlias.currencyMin(key),
				node: { kind: 'aggregate', fn: 'min', arg: curExpr, where }
			},
			{
				alias: previous
					? columnAlias.prevCurrencyMax(key)
					: columnAlias.currencyMax(key),
				node: { kind: 'aggregate', fn: 'max', arg: curExpr, where }
			}
		)
	}
	return items
}

/** The previous period's measures of a row that holds both periods, under the usual aliases. */
export function previousRow(
	raw: Record<string, unknown>
): Record<string, unknown> {
	const prefix = columnAlias.previousMeasure('')
	const curMinPrefix = columnAlias.prevCurrencyMin('')
	const curMaxPrefix = columnAlias.prevCurrencyMax('')
	const row: Record<string, unknown> = {}
	for (const [alias, value] of Object.entries(raw)) {
		if (alias.startsWith(prefix)) {
			row[columnAlias.measure(alias.slice(prefix.length))] = value
		} else if (alias.startsWith(curMinPrefix)) {
			row[columnAlias.currencyMin(alias.slice(curMinPrefix.length))] = value
		} else if (alias.startsWith(curMaxPrefix)) {
			row[columnAlias.currencyMax(alias.slice(curMaxPrefix.length))] = value
		}
	}
	return row
}

export const ROW_COUNT: SelectItem = {
	alias: 'row_count',
	node: { kind: 'aggregate', fn: 'count', arg: null, where: null }
}

/** Hidden count aliases used by single-scan grouped comparisons to drop empty-period groups. */
export const GROUPING_CURRENT_COUNT = '__c_curr'
export const GROUPING_PREVIOUS_COUNT = '__c_prev'

/** Tags `statement`, when `enabled`, with its dataset and the metrics it is read for. */
export function withComment(
	statement: SelectStatement,
	enabled: boolean | undefined,
	datasetKey: string,
	metrics: readonly (string | undefined)[]
): SelectStatement {
	if (!enabled) return statement
	const unique = [
		...new Set(metrics.filter((m): m is string => Boolean(m)))
	].sort()
	const comment =
		unique.length > 0
			? `measurr: dataset=${datasetKey} metrics=${unique.join(',')}`
			: `measurr: dataset=${datasetKey}`
	return { ...statement, comment }
}

type MeasureColumns = {
	select: SelectItem[]
	/**
	 * Adds `keys` over the rows matching `where` (all rows when null) and returns the column
	 * each usual alias (`p_` with `previous`) is read from. A column takes the usual alias when
	 * it is free and `usual`; a slice of what the statement counts gets `s<n>_<key>` instead.
	 */
	measures: (
		keys: readonly string[],
		where: ExprNode | null,
		previous?: boolean,
		usual?: boolean
	) => Map<string, string>
	/** Adds the currency checks of `keys` the same way. */
	currencies: (
		keys: readonly string[],
		where: ExprNode | null,
		previous?: boolean,
		usual?: boolean
	) => Map<string, string>
}

/**
 * A SELECT list of measures, each counted over the rows of its own condition. The same
 * measure under the same condition twice shares one column.
 */
export function measureColumns(
	dataset: AnyDataset,
	select: SelectItem[] = []
): MeasureColumns {
	const columns = new Map<string, string>()
	let slices = 0
	const column = (
		prefix: string,
		node: ExprNode,
		alias: string | null
	): string => {
		const key = `${prefix}\u0000${canonicalJson(node)}`
		let name = columns.get(key)
		if (name) return name
		name =
			alias && !select.some((item) => item.alias === alias)
				? alias
				: `s${slices++}_${prefix}`
		columns.set(key, name)
		select.push({ alias: name, node })
		return name
	}
	return {
		select,
		measures: (keys, where, previous = false, usual = true) => {
			const read = new Map<string, string>()
			for (const key of keys) {
				const node = measureNode(dataset, key)
				const alias = previous
					? columnAlias.previousMeasure(key)
					: columnAlias.measure(key)
				const counted = where ? onlyWhere(node, where) : node
				read.set(alias, column(key, counted, usual ? alias : null))
			}
			return read
		},
		currencies: (keys, where, previous = false, usual = true) => {
			const read = new Map<string, string>()
			const items = currencySelectItems(dataset, keys, {
				extraWhere: where,
				previous
			})
			for (const item of items) {
				read.set(
					item.alias,
					column(item.alias, item.node, usual ? item.alias : null)
				)
			}
			return read
		}
	}
}

/**
 * The columns of an adjacent comparison: every measure over the rows from `start` on (`m_`)
 * and before it (`p_`), and with `counts` each period's row count, so a group missing from
 * one period is dropped from it.
 */
export function addComparisonColumns(
	columns: MeasureColumns,
	measures: readonly string[],
	field: TimeField,
	start: Date,
	timezone: string,
	counts: boolean
): void {
	const current = timeBound(field, '>=', start, timezone)
	const before = timeBound(field, '<', start, timezone)
	if (counts) {
		columns.select.push(
			{
				alias: GROUPING_CURRENT_COUNT,
				node: { kind: 'aggregate', fn: 'count', arg: null, where: current }
			},
			{
				alias: GROUPING_PREVIOUS_COUNT,
				node: { kind: 'aggregate', fn: 'count', arg: null, where: before }
			}
		)
	}
	for (const key of measures) {
		columns.measures([key], current)
		columns.measures([key], before, true)
	}
	columns.currencies(measures, current)
	columns.currencies(measures, before, true)
}

/**
 * The statement for a query's rows, or for its totals when `grouped` is false. Totals never
 * group, so a many-to-many grouping cannot inflate them.
 */
export function planQuery(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	grouped: boolean
): SelectStatement {
	const groupKeys = grouped ? query.groupBy : []
	const groups = groupColumns(dataset, groupKeys, context.timezone)
	const select = groups.select
	const groupBy = select.map((_, index) => index)
	const isGrouped = groupKeys.length > 0
	const groupedSortBy = isGrouped ? resolvedSort(dataset, query).by : undefined
	const includeDerivedLeaves =
		isGrouped && canRollupTotals(dataset, query, context.period)
	for (const key of sqlMeasures(
		dataset,
		query.measures,
		groupedSortBy,
		includeDerivedLeaves
	)) {
		select.push({
			alias: columnAlias.measure(key),
			node: measureNode(dataset, key)
		})
	}
	select.push(...currencySelectItems(dataset, query.measures))
	// Only resolved measures that use nothing: the statement still returns the groups.
	if (select.length === 0) select.push(ROW_COUNT)

	return {
		from: dataset.from,
		virtualJoins: groups.virtualJoins,
		where: queryWhere(dataset, query, context, context.period),
		select,
		groupBy,
		orderBy: isGrouped ? orderBy(dataset, query, select) : [],
		limit: isGrouped ? query.limit + 1 : null,
		now: context.now
	}
}

/**
 * The `GROUPING SETS` of a statement whose first select items are `groups`, each set added
 * once. `register` returns a set's `GROUPING(col_0, col_1, ...)` mask: bit
 * `columns - 1 - pos` is 1 when select item `pos` is aggregated away, as PostgreSQL and
 * ClickHouse order it.
 */
export function groupingSets(groups: ReturnType<typeof groupColumns>): {
	sets: number[][]
	register: (keys: readonly string[]) => number
} {
	const columns = groups.select.length
	const sets: number[][] = []
	const seen = new Set<number>()
	const register = (keys: readonly string[]): number => {
		const indexes = keys.flatMap((key) => groups.indexes.get(key) ?? [])
		let gid = 0
		for (let pos = 0; pos < columns; pos++) {
			if (!indexes.includes(pos)) gid |= 1 << (columns - 1 - pos)
		}
		if (!seen.has(gid)) {
			seen.add(gid)
			sets.push(indexes)
		}
		return gid
	}
	return { sets, register }
}

type PlannedGroupingSets = {
	statement: SelectStatement
	/** `__gid` for each entry in `query.groupingSets` (`-1` when every set is `[]` and no mask is emitted). */
	setGids: number[]
	/** `__gid` for the grand-totals `[]` set (`-1` when ungrouped, `null` when `includeTotals` is false). */
	totalsGid: number | null
}

/**
 * Plans one `GROUP BY GROUPING SETS` statement for a query with explicit `groupingSets`,
 * applying a per-set SQL row bound (`limit + 1` per `__gid`) so every grouping set stays bounded.
 */
export function planGroupingSets(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	includeTotals: boolean
): PlannedGroupingSets {
	const requestedSets = query.groupingSets ?? []
	const usedDimSet = new Set<string>()
	for (const set of requestedSets) {
		for (const dimKey of set) usedDimSet.add(dimKey)
	}
	const groupDims = query.groupBy.filter((dimKey) => usedDimSet.has(dimKey))

	// When every requested set is `[]`, `GROUPING()` would have zero arguments: run ungrouped.
	if (groupDims.length === 0) {
		return {
			statement: planQuery(dataset, query, context, false),
			setGids: requestedSets.map(() => -1),
			totalsGid: includeTotals ? -1 : null
		}
	}

	const groups = groupColumns(dataset, groupDims, context.timezone)
	const select = groups.select
	const totalGroupCols = select.length
	const sqlSets = groupingSets(groups)
	const setGids = requestedSets.map(sqlSets.register)
	const totalsGid = includeTotals ? sqlSets.register([]) : null

	// Per set, time buckets order first, so a per-day measure only ranks rows with as many days.
	const firstSqlMeasure =
		query.measures.find((key) => measureOf(dataset, key).kind !== 'resolved') ??
		sqlMeasures(dataset, query.measures)[0]
	const groupedSortBy =
		query.sort && query.sort.by in dataset.measures
			? query.sort.by
			: firstSqlMeasure
	for (const key of sqlMeasures(dataset, query.measures, groupedSortBy)) {
		select.push({
			alias: columnAlias.measure(key),
			node: measureNode(dataset, key)
		})
	}
	select.push(...currencySelectItems(dataset, query.measures))
	if (select.length === totalGroupCols) select.push(ROW_COUNT)

	const indexOf = (alias: string) =>
		select.findIndex((item) => item.alias === alias)
	const pushed = new Set<number>()
	const perSetOrder: { index: number; direction: 'asc' | 'desc' }[] = []
	const pushOrder = (index: number, direction: 'asc' | 'desc') => {
		if (index < 0 || pushed.has(index)) return
		pushed.add(index)
		perSetOrder.push({ index, direction })
	}

	const explicitSortIsMeasure = Boolean(
		query.sort && query.sort.by in dataset.measures
	)
	if (query.sort) {
		const sortIndex = explicitSortIsMeasure
			? indexOf(columnAlias.measure(query.sort.by))
			: indexOf(columnAlias.groupKey(query.sort.by))
		pushOrder(sortIndex, query.sort.direction)
	}
	if (!explicitSortIsMeasure) {
		for (const dimKey of groupDims) {
			const kind = dimensionOf(dataset, dimKey).kind
			if (kind === 'timeBucket' || kind === 'timePart') {
				pushOrder(indexOf(columnAlias.groupKey(dimKey)), 'asc')
			}
		}
		if (firstSqlMeasure) {
			pushOrder(indexOf(columnAlias.measure(firstSqlMeasure)), 'desc')
		}
	}
	for (const dimKey of groupDims) {
		pushOrder(indexOf(columnAlias.groupKey(dimKey)), 'asc')
	}

	return {
		statement: {
			from: dataset.from,
			virtualJoins: [],
			where: queryWhere(dataset, query, context, context.period),
			select,
			groupBy: [],
			groupingSets: sqlSets.sets,
			perGroupingSetLimit: {
				limit: query.limit + 1,
				orderBy: perSetOrder
			},
			orderBy: [],
			limit: null,
			now: context.now
		},
		setGids,
		totalsGid
	}
}

/** Tenant, scope, the days from `period.start` up to `period.end`, and the query's filters. */
function queryWhere(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	period: { start: Date; end: Date } | null
): ExprNode[] {
	return [
		...baseWhere(
			dataset,
			context.tenant,
			period && {
				time: query.time,
				start: period.start,
				end: period.end,
				timezone: context.timezone
			},
			context.rowScope
		),
		...query.filters.map((filter) => filterNode(dataset, filter, context))
	]
}

/**
 * True when the planner can prove statically that zero rows can match (empty tenant list,
 * disjoint/inverted ranges, or contradictory filters on the same dimension), letting the engine
 * skip the database round-trip completely.
 */
export function isUnsatisfiable(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	period: { start: Date; end: Date } | null
): boolean {
	if (Array.isArray(context.tenant) && context.tenant.length === 0) return true

	// Check time bounds (period + SARGable timeBucket filters per time field).
	const timeBounds = new Map<
		string,
		{ start: number | null; end: number | null }
	>()
	if (period) {
		timeBounds.set(query.time, {
			start: period.start.getTime(),
			end: period.end.getTime()
		})
	}

	type DimState = {
		hasEmpty: boolean
		hasNonEmpty: boolean
		inSets: Set<string>[]
		notIn: Set<string>
		numMin: number | null
		numMinStrict: boolean
		numMax: number | null
		numMaxStrict: boolean
	}
	const byDim = new Map<string, DimState>()
	const stateOf = (name: string): DimState => {
		let state = byDim.get(name)
		if (!state) {
			state = {
				hasEmpty: false,
				hasNonEmpty: false,
				inSets: [],
				notIn: new Set(),
				numMin: null,
				numMinStrict: false,
				numMax: null,
				numMaxStrict: false
			}
			byDim.set(name, state)
		}
		return state
	}

	for (const filter of query.filters) {
		const entry = dimensionOf(dataset, filter.dimension)
		const state = stateOf(filter.dimension)

		if (filter.op === 'isEmpty') {
			state.hasEmpty = true
			continue
		}
		if (filter.op === 'isNotEmpty') {
			state.hasNonEmpty = true
			continue
		}
		if (filter.op === 'in') {
			state.hasNonEmpty = true
			const values =
				context.resolvedValues.get(filter.dimension) ?? filter.values
			if (values.length === 0) return true
			state.inSets.push(new Set(values.map((v) => `${typeof v}:${String(v)}`)))
			continue
		}
		if (filter.op === 'notIn') {
			// For manyToMany, notIn does not conflict with isEmpty. For discrete dims, it excludes values from in.
			const values =
				context.resolvedValues.get(filter.dimension) ?? filter.values
			for (const v of values) state.notIn.add(`${typeof v}:${String(v)}`)
			continue
		}

		// Range filters (`between`, `gt`, `gte`, `lt`, `lte`) all reject NULL.
		state.hasNonEmpty = true

		if (entry.kind === 'timeBucket') {
			let tb = timeBounds.get(entry.time)
			if (!tb) {
				tb = { start: null, end: null }
				timeBounds.set(entry.time, tb)
			}
			for (const bound of bucketFilterBounds(
				filter,
				entry.unit,
				fieldZone(timeFieldOf(dataset, entry.time), context.timezone)
			)) {
				const ms = bound.at.getTime()
				if (bound.op === '>=') {
					if (tb.start === null || ms > tb.start) tb.start = ms
				} else if (tb.end === null || ms < tb.end) {
					tb.end = ms
				}
			}
			continue
		}

		if (entry.category === 'numeric') {
			const tightenLower = (val: number, strict: boolean) => {
				if (
					state.numMin === null ||
					val > state.numMin ||
					(val === state.numMin && strict)
				) {
					state.numMin = val
					state.numMinStrict = strict
				}
			}
			const tightenUpper = (val: number, strict: boolean) => {
				if (
					state.numMax === null ||
					val < state.numMax ||
					(val === state.numMax && strict)
				) {
					state.numMax = val
					state.numMaxStrict = strict
				}
			}
			if (filter.op === 'between') {
				if (typeof filter.from === 'number') tightenLower(filter.from, false)
				if (typeof filter.to === 'number') tightenUpper(filter.to, false)
			} else if (
				(filter.op === 'gt' ||
					filter.op === 'gte' ||
					filter.op === 'lt' ||
					filter.op === 'lte') &&
				typeof filter.value === 'number'
			) {
				if (filter.op === 'gt') tightenLower(filter.value, true)
				else if (filter.op === 'gte') tightenLower(filter.value, false)
				else if (filter.op === 'lt') tightenUpper(filter.value, true)
				else tightenUpper(filter.value, false)
			}
		}
	}

	for (const tb of timeBounds.values()) {
		if (tb.start !== null && tb.end !== null && tb.start >= tb.end) return true
	}

	for (const [dimKey, state] of byDim) {
		const entry = dimensionOf(dataset, dimKey)
		if (state.hasEmpty && state.hasNonEmpty) return true
		// For non-manyToMany dimensions, a single row has one value, so multiple IN sets must intersect.
		if (entry.kind !== 'manyToMany' && state.inSets.length > 0) {
			let common = state.inSets[0] as Set<string>
			for (let i = 1; i < state.inSets.length; i++) {
				const next = state.inSets[i] as Set<string>
				const intersected = new Set<string>()
				for (const item of common) {
					if (next.has(item)) intersected.add(item)
				}
				common = intersected
			}
			let remaining = 0
			for (const item of common) {
				if (!state.notIn.has(item)) remaining++
			}
			if (remaining === 0) return true
		}
		if (state.numMin !== null && state.numMax !== null) {
			if (state.numMin > state.numMax) return true
			if (
				state.numMin === state.numMax &&
				(state.numMinStrict || state.numMaxStrict)
			) {
				return true
			}
		}
	}

	return false
}

/**
 * One statement for a period and the adjacent one before it: the rows of both are read once,
 * and every measure is computed twice, over the rows from `period.start` on and over the rows
 * before it (the `previousMeasure` columns). Grouped, each group also counts its rows in
 * each period, so a group with none in one is left out of that period.
 */
export function planComparison(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext & { period: ResolvedPeriod },
	previous: ResolvedPeriod
): SelectStatement {
	const groups = groupColumns(dataset, query.groupBy, context.timezone)
	const columns = measureColumns(dataset, [...groups.select])
	addComparisonColumns(
		columns,
		sqlMeasures(dataset, query.measures),
		timeFieldOf(dataset, query.time),
		context.period.start,
		context.timezone,
		query.groupBy.length > 0
	)
	if (columns.select.length === 0) columns.select.push(ROW_COUNT)

	return {
		from: dataset.from,
		virtualJoins: groups.virtualJoins,
		where: queryWhere(dataset, query, context, {
			start: previous.start,
			end: context.period.end
		}),
		select: columns.select,
		groupBy: groups.select.map((_, index) => index),
		orderBy: [],
		limit: null,
		now: context.now
	}
}

/** A measure's expression with every aggregate in it counting only rows that match `condition`. */
function onlyWhere(node: ExprNode, condition: ExprNode): ExprNode {
	switch (node.kind) {
		case 'aggregate':
			return {
				...node,
				where: node.where ? and([node.where, condition]) : condition
			}
		case 'arithmetic':
			return {
				...node,
				left: onlyWhere(node.left, condition),
				right: onlyWhere(node.right, condition)
			}
		case 'coalesce':
			return {
				...node,
				items: node.items.map((item) => onlyWhere(item, condition))
			}
		case 'param':
			return node
		default:
			throw new Error(
				`A measure cannot hold a ${node.kind} outside an aggregate`
			)
	}
}

/** The effective sort of a grouped query: explicit sort, or time ASC / first SQL measure DESC. */
export function resolvedSort(
	dataset: AnyDataset,
	query: NormalizedQuery
): { by: string; direction: 'asc' | 'desc' } {
	if (query.sort) return query.sort
	const timeKey = query.groupBy.find((key) => {
		const kind = dimensionOf(dataset, key).kind
		return kind === 'timeBucket' || kind === 'timePart'
	})
	if (timeKey) return { by: timeKey, direction: 'asc' }
	const firstSql = query.measures.find(
		(key) => measureOf(dataset, key).kind !== 'resolved'
	)
	return {
		by: firstSql ?? sqlMeasures(dataset, query.measures)[0] ?? '',
		direction: 'desc'
	}
}

/**
 * Sorts raw group rows in JS using the exact same ordering semantics as SQL `ORDER BY`:
 * primary sort key (measure or group key), tie-broken by group keys ascending, NULLs last for
 * ASC and first for DESC (matching PostgreSQL default `NULLS LAST`/`NULLS FIRST`).
 */
export function sortRawRows(
	dataset: AnyDataset,
	query: NormalizedQuery,
	rawRows: Record<string, unknown>[],
	dialect: Dialect
): Record<string, unknown>[] {
	if (rawRows.length <= 1 || query.groupBy.length === 0) return rawRows
	const sort = resolvedSort(dataset, query)
	const sortIsMeasure = sort.by in dataset.measures
	const sortAlias = sortIsMeasure
		? columnAlias.measure(sort.by)
		: columnAlias.groupKey(sort.by)
	const tieAliases = query.groupBy
		.map((key) => ({ key, alias: columnAlias.groupKey(key) }))
		.filter((entry) => entry.alias !== sortAlias)

	const readValue = (
		row: Record<string, unknown>,
		alias: string,
		isMeasure: boolean,
		keyName: string
	): string | number | null => {
		if (isMeasure) {
			return evalMeasureValue(dataset, keyName, row, dialect, new Map())
		}
		const dim = dataset.dimensions[keyName]
		return dim
			? decodeKey(dim, row[alias], dialect)
			: (row[alias] as string | number | null)
	}

	const compareVal = (
		a: string | number | null,
		b: string | number | null,
		asc: boolean
	): number => {
		if (a === b) return 0
		// PostgreSQL default: ASC puts NULLs last, DESC puts NULLs first.
		if (a === null) return asc ? 1 : -1
		if (b === null) return asc ? -1 : 1
		const diff =
			typeof a === 'number' && typeof b === 'number'
				? a - b
				: String(a) < String(b)
					? -1
					: String(a) > String(b)
						? 1
						: 0
		return asc ? diff : -diff
	}

	return [...rawRows].sort((a, b) => {
		if (sort.by) {
			const primary = compareVal(
				readValue(a, sortAlias, sortIsMeasure, sort.by),
				readValue(b, sortAlias, sortIsMeasure, sort.by),
				sort.direction === 'asc'
			)
			if (primary !== 0) return primary
		}
		for (const tie of tieAliases) {
			const secondary = compareVal(
				readValue(a, tie.alias, false, tie.key),
				readValue(b, tie.alias, false, tie.key),
				true
			)
			if (secondary !== 0) return secondary
		}
		return 0
	})
}

function orderBy(
	dataset: AnyDataset,
	query: NormalizedQuery,
	select: readonly SelectItem[]
): SelectStatement['orderBy'] {
	const indexOf = (alias: string) =>
		select.findIndex((item) => item.alias === alias)
	const order: { index: number; direction: 'asc' | 'desc' }[] = []

	const sort = resolvedSort(dataset, query)

	const sortIndex =
		sort.by in dataset.measures
			? indexOf(columnAlias.measure(sort.by))
			: indexOf(columnAlias.groupKey(sort.by))
	if (sortIndex >= 0)
		order.push({ index: sortIndex, direction: sort.direction })

	// Ties break on the group keys, so the same query always returns rows in the same order.
	for (const key of query.groupBy) {
		const index = indexOf(columnAlias.groupKey(key))
		if (index >= 0 && index !== sortIndex)
			order.push({ index, direction: 'asc' })
	}

	return order
}

/**
 * Where a lookup reads an open dimension's values: its own `lookup` table (when there is no
 * caller rowScope, or one that rewrites cleanly via `lookup.scopeColumns`) or every fact row.
 */
function lookupSource(
	dataset: AnyDataset,
	dimensionKey: string,
	rowScope: ExprNode | null
) {
	const dimension = dimensionOf(dataset, dimensionKey)
	const lookup =
		dimension.kind === 'relation' || dimension.kind === 'manyToMany'
			? dimension.lookup
			: undefined
	const rewrittenLookupScope =
		lookup && rowScope && lookup.scopeColumns
			? rewriteColumnNodes(rowScope, buildColumnMap(lookup.scopeColumns))
			: null
	const useLookup = Boolean(
		lookup && (!rowScope || rewrittenLookupScope !== null)
	)
	return { lookup, rewrittenLookupScope, useLookup }
}

/** Whether a lookup reads fact rows within the dataset's `lookupPeriod`, whose days depend on the timezone. */
export function lookupHasWindow(
	dataset: AnyDataset,
	dimensionKey: string,
	rowScope: ExprNode | null
): boolean {
	return Boolean(
		dataset.lookupPeriod &&
			dataset.defaultTime &&
			!lookupSource(dataset, dimensionKey, rowScope).useLookup
	)
}

type LookupOptions = {
	search?: string | undefined
	limit?: number | undefined
	rowScope?: ExprNode | null | undefined
	/** The tenant's timezone, for the days of the dataset's `lookupPeriod`. */
	timezone?: string | undefined
}

/**
 * Looks up an open dimension's keys and names. With `values`, only entries whose key or name
 * (case-insensitive) matches; without, the first entries by name, to list valid values.
 */
export function planLookup(
	dataset: AnyDataset,
	dimensionKey: string,
	tenant: Tenant,
	values: readonly string[] | null,
	now: Date,
	options?: LookupOptions
): SelectStatement {
	const nodes = dimensionNodes(dataset, dimensionKey, 'UTC')
	const label = nodes.label ?? nodes.key
	const rowScope = options?.rowScope ?? null
	const { lookup, rewrittenLookupScope, useLookup } = lookupSource(
		dataset,
		dimensionKey,
		rowScope
	)
	const window =
		!useLookup && dataset.lookupPeriod && dataset.defaultTime
			? {
					time: dataset.defaultTime,
					...periodOnField(
						dataset,
						dataset.defaultTime,
						resolvePeriod(dataset.lookupPeriod, options?.timezone ?? 'UTC', now)
					)
				}
			: null
	const where =
		useLookup && lookup
			? [
					...lookupWhere(dataset, lookup.tenantColumn, tenant),
					...(rewrittenLookupScope ? [rewrittenLookupScope] : [])
				]
			: baseWhere(dataset, tenant, window, rowScope)

	where.push({ kind: 'isNull', item: nodes.key, negated: true })
	if (values) {
		where.push({
			kind: 'logical',
			op: 'or',
			items: [
				{
					kind: 'in',
					item: { kind: 'toText', item: nodes.key },
					values: values.map(param),
					negated: false
				},
				{
					kind: 'in',
					item: { kind: 'lower', item: label },
					values: values.map((value) => param(value.toLowerCase())),
					negated: false
				}
			]
		})
	}
	if (options?.search !== undefined && options.search !== '') {
		const pattern = `%${escapeLike(options.search)}%`
		where.push({
			kind: 'logical',
			op: 'or',
			items: [
				{ kind: 'like', item: label, pattern, caseInsensitive: true },
				{
					kind: 'like',
					item: { kind: 'toText', item: nodes.key },
					pattern,
					caseInsensitive: true
				}
			]
		})
	}

	return {
		from: useLookup && lookup ? lookup.table : dataset.from,
		virtualJoins: !useLookup && nodes.virtualJoin ? [nodes.virtualJoin] : [],
		where,
		select: [
			{ alias: 'key', node: nodes.key },
			{ alias: 'label', node: label }
		],
		groupBy: [0, 1],
		orderBy: [{ index: 1, direction: 'asc' }],
		limit: options?.limit ?? (values ? 500 : 50),
		now
	}
}

/** The tenant condition of a lookup on a dimension's own table. */
function lookupWhere(
	dataset: AnyDataset,
	tenantColumn: ExprNode | null,
	tenant: Tenant
): ExprNode[] {
	if (tenant === allTenants || !tenantColumn) {
		// `analytics.query` refuses this first; the planner fails closed on its own too.
		if (!dataset.tenantColumn && tenant !== allTenants) {
			throw new Error(
				`Dataset ${dataset.key} has no tenant column; only allTenants may query it`
			)
		}
		return []
	}
	return tenantWhere(tenantColumn, tenant)
}

/** Hidden column alias for per-row currency detection in drill-down `analytics.rows`. */
export const ROW_CURRENCY_ALIAS = '__row_cur'

/** Translates a clicked aggregate cell `{ [dim]: key | null }` into exact SQL WHERE predicates. */
function cellFilterNodes(
	dataset: AnyDataset,
	cell: Readonly<Record<string, string | number | null | undefined>>,
	context: PlanContext
): ExprNode[] {
	const predicates: ExprNode[] = []
	for (const [dimKey, value] of Object.entries(cell)) {
		if (value === undefined) continue
		const entry = dimensionOf(dataset, dimKey)
		const { key } = dimensionNodes(dataset, dimKey, context.timezone)

		if (value === null) {
			if (entry.kind === 'manyToMany') {
				predicates.push({
					kind: 'exists',
					table: entry.table,
					where: entry.on,
					negated: true
				})
			} else {
				predicates.push({ kind: 'isNull', item: key, negated: false })
			}
			continue
		}

		if (entry.kind === 'manyToMany') {
			predicates.push({
				kind: 'exists',
				table: entry.table,
				where: and([
					entry.on,
					{ kind: 'compare', op: '=', left: key, right: param(value) }
				]),
				negated: false
			})
			continue
		}

		if (entry.kind === 'timeBucket') {
			const field = timeFieldOf(dataset, entry.time)
			for (const { op, at } of bucketBounds(
				value,
				entry.unit,
				fieldZone(field, context.timezone)
			)) {
				predicates.push(timeBound(field, op, at, context.timezone))
			}
			continue
		}

		const target =
			entry.kind === 'relation' ? (prunableFkColumn(key) ?? key) : key
		predicates.push({
			kind: 'compare',
			op: '=',
			left: target,
			right: param(value)
		})
	}
	return predicates
}

/** Row-level predicate of a measure (an aggregate's `where`, or a share's numerator+denominator). */
function measureWhereNode(
	dataset: AnyDataset,
	measureKey: string
): ExprNode | null {
	const entry = measureOf(dataset, measureKey)
	switch (entry.kind) {
		case 'aggregate':
			return entry.node.where
		case 'share':
			return entry.denominator
				? and([entry.numerator, entry.denominator])
				: entry.numerator
		case 'ratio':
		case 'formula':
		case 'perDay':
			return null
		case 'resolved':
			throw new Error(
				`Dataset ${dataset.key}: resolved measure ${measureKey} has no row-level predicate`
			)
	}
}

export type PlanRowsOptions = {
	columns: readonly string[]
	cell?:
		| Readonly<Record<string, string | number | null | undefined>>
		| undefined
	measure?: string | undefined
	search?: string | undefined
	searchableColumns?: readonly string[] | undefined
	sort: readonly {
		by: string
		direction: 'asc' | 'desc'
		nulls: 'first' | 'last'
	}[]
	limit: number
	offset: number
	includeCurrency: boolean
}

function rowsWhere(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	options: PlanRowsOptions
): ExprNode[] {
	const where = queryWhere(dataset, query, context, context.period)
	if (options.cell) {
		where.push(...cellFilterNodes(dataset, options.cell, context))
	}
	if (options.measure) {
		const mWhere = measureWhereNode(dataset, options.measure)
		if (mWhere) where.push(mWhere)
	}
	if (
		options.search !== undefined &&
		options.search !== '' &&
		dataset.rows &&
		options.searchableColumns &&
		options.searchableColumns.length > 0
	) {
		const pattern = `%${escapeLike(options.search)}%`
		const items: ExprNode[] = []
		for (const colKey of options.searchableColumns) {
			const col = dataset.rows.columns[colKey]
			if (!col) continue
			items.push({
				kind: 'like',
				item: col.expr,
				pattern,
				caseInsensitive: true
			})
		}
		if (items.length > 0) {
			where.push(
				items.length === 1 && items[0]
					? items[0]
					: { kind: 'logical', op: 'or', items }
			)
		}
	}
	return where
}

function sameColumnNode(a: ExprNode, b: ExprNode): boolean {
	return (
		a.kind === 'column' &&
		b.kind === 'column' &&
		a.table === b.table &&
		a.column === b.column
	)
}

/** Plans one paginated drill-down `SELECT` on `dataset.from` with explicit NULLS and tiebreak key. */
export function planRows(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	options: PlanRowsOptions
): SelectStatement {
	if (!dataset.rows) {
		throw new Error(`Dataset ${dataset.key} has no rows configuration`)
	}
	const rowsConfig = dataset.rows
	const select: SelectItem[] = []
	const aliasToIndex = new Map<string, number>()

	for (const colKey of options.columns) {
		const col = rowsConfig.columns[colKey]
		if (!col) {
			throw new Error(`Dataset ${dataset.key} has no row column ${colKey}`)
		}
		aliasToIndex.set(colKey, select.length)
		select.push({ alias: colKey, node: col.expr })
	}

	if (options.includeCurrency && dataset.currencyColumn) {
		select.push({
			alias: ROW_CURRENCY_ALIAS,
			node: {
				kind: 'coalesce',
				items: [{ kind: 'toText', item: dataset.currencyColumn }, param('')]
			}
		})
	}

	const orderByList: {
		index: number
		direction: 'asc' | 'desc'
		nulls: 'first' | 'last'
	}[] = []
	let hasTiebreak = false

	for (const term of options.sort) {
		const col = rowsConfig.columns[term.by]
		if (!col) {
			throw new Error(`Dataset ${dataset.key} has no row column ${term.by}`)
		}
		if (sameColumnNode(col.expr, rowsConfig.key)) hasTiebreak = true
		let index = aliasToIndex.get(term.by)
		if (index === undefined) {
			index = select.length
			const hiddenAlias = `__sort_${term.by}`
			aliasToIndex.set(term.by, index)
			select.push({ alias: hiddenAlias, node: col.expr })
		}
		orderByList.push({
			index,
			direction: term.direction,
			nulls: term.nulls
		})
	}

	if (!hasTiebreak) {
		let keyIndex = select.findIndex((item) =>
			sameColumnNode(item.node, rowsConfig.key)
		)
		if (keyIndex < 0) {
			keyIndex = select.length
			select.push({ alias: '__row_key', node: rowsConfig.key })
		}
		orderByList.push({ index: keyIndex, direction: 'asc', nulls: 'last' })
	}

	return {
		from: dataset.from,
		virtualJoins: [],
		where: rowsWhere(dataset, query, context, options),
		select,
		groupBy: [],
		orderBy: orderByList,
		limit: options.limit + 1,
		offset: options.offset,
		now: context.now
	}
}

// ---------------------------------------------------------------------------------------------
// Shaping

const WEEKDAYS = [
	'Monday',
	'Tuesday',
	'Wednesday',
	'Thursday',
	'Friday',
	'Saturday',
	'Sunday'
]

type ShapedValue = { key: string | number | null; label: string }
type ShapedRow = Record<string, ShapedValue | number | null>

export function decodeKey(
	dimension: AnyDimension,
	raw: unknown,
	dialect: Dialect
): string | number | null {
	if (raw === null || raw === undefined) return null

	switch (dimension.kind) {
		case 'number':
		case 'timePart':
			return dialect.decodeNumber(raw)
		case 'relation':
		case 'manyToMany':
			if (typeof raw === 'string') return raw
			return dialect.decodeNumber(raw) ?? String(raw)
		default:
			return String(raw)
	}
}

function labelOf(
	dimension: AnyDimension,
	key: string | number | null,
	rawLabel: unknown
): string {
	switch (dimension.kind) {
		case 'enum':
		case 'computed':
			return key === null
				? (dimension.empty ?? 'None')
				: (dimension.values[String(key)] ?? String(key))
		case 'relation':
		case 'manyToMany':
			if (key === null) return dimension.empty ?? 'None'
			return rawLabel === null || rawLabel === undefined
				? String(key)
				: String(rawLabel)
		case 'timeBucket':
			if (key === null) return 'None'
			return dimension.labelFor?.(String(key) as never) ?? String(key)
		case 'timePart':
			if (typeof key !== 'number') return 'None'
			if (dimension.labelFor) return dimension.labelFor(key)
			return dimension.part === 'isodow'
				? (WEEKDAYS[key - 1] ?? String(key))
				: `${String(key).padStart(2, '0')}:00`
		case 'number':
			if (typeof key !== 'number') return 'None'
			return dimension.labelFor?.(key) ?? String(key)
	}
}

function evalFormulaValue(
	dataset: AnyDataset,
	expr: FormulaExpr,
	raw: Record<string, unknown>,
	dialect: Dialect,
	memo: Map<string, number | null>
): number | null {
	switch (expr.kind) {
		case 'ref':
			return evalMeasureValue(dataset, expr.key, raw, dialect, memo)
		case 'const':
			return expr.value
		case 'op': {
			const left = evalFormulaValue(dataset, expr.left, raw, dialect, memo)
			const right = evalFormulaValue(dataset, expr.right, raw, dialect, memo)
			if (left === null || right === null) return null
			switch (expr.op) {
				case '+':
					return left + right
				case '-':
					return left - right
				case '*':
					return left * right
				case '/':
					return right === 0 ? null : left / right
			}
		}
	}
}

/** Decodes a SQL measure from `raw`, computing `ratio`/`formula` from leaf SQL measures in JS when omitted from SQL. */
function evalMeasureValue(
	dataset: AnyDataset,
	key: string,
	raw: Record<string, unknown>,
	dialect: Dialect,
	memo: Map<string, number | null>
): number | null {
	const cached = memo.get(key)
	if (cached !== undefined) return cached

	const entry = measureOf(dataset, key)
	const alias = columnAlias.measure(key)
	let value: number | null
	if (alias in raw) {
		const decoded = dialect.decodeNumber(raw[alias])
		value = entry.result === 'count' ? (decoded ?? 0) : decoded
	} else if (entry.kind === 'ratio') {
		const num = evalMeasureValue(dataset, entry.numerator, raw, dialect, memo)
		const den = evalMeasureValue(dataset, entry.denominator, raw, dialect, memo)
		value = num === null || den === null || den === 0 ? null : num / den
	} else if (entry.kind === 'formula') {
		value = evalFormulaValue(dataset, entry.expr, raw, dialect, memo)
	} else if (entry.kind === 'perDay') {
		// `of` per `per`; `perDayValues` divides it by the row's days.
		const of = evalMeasureValue(dataset, entry.of, raw, dialect, memo)
		const per =
			entry.per === undefined
				? 1
				: evalMeasureValue(dataset, entry.per, raw, dialect, memo)
		value = of === null || per === null || per === 0 ? null : of / per
	} else {
		value = entry.result === 'count' ? 0 : null
	}
	memo.set(key, value)
	return value
}

/** Decodes measures in one raw row; counts are never null. Resolved measures are left out. */
export function shapeMeasures(
	dataset: AnyDataset,
	measures: readonly string[],
	raw: Record<string, unknown>,
	dialect: Dialect
): Record<string, number | null> {
	const values: Record<string, number | null> = {}
	const memo = new Map<string, number | null>()
	for (const key of measures) {
		const entry = measureOf(dataset, key)
		if (entry.kind === 'resolved') continue
		values[key] = evalMeasureValue(dataset, key, raw, dialect, memo)
	}

	return values
}

export function shapeRows(
	dataset: AnyDataset,
	query: NormalizedQuery,
	rawRows: readonly Record<string, unknown>[],
	dialect: Dialect
): {
	rows: ShapedRow[]
	kept: readonly Record<string, unknown>[]
	truncated: boolean
} {
	const truncated = query.groupBy.length > 0 && rawRows.length > query.limit
	const kept = truncated ? rawRows.slice(0, query.limit) : rawRows

	// Resolve dimensions and aliases once instead of per row.
	const groups = query.groupBy.map((key) => ({
		key,
		dimension: dimensionOf(dataset, key),
		keyAlias: columnAlias.groupKey(key),
		labelAlias: columnAlias.groupLabel(key)
	}))
	const rows = kept.map((raw): ShapedRow => {
		const row: ShapedRow = {}
		for (const { key, dimension, keyAlias, labelAlias } of groups) {
			const value = decodeKey(dimension, raw[keyAlias], dialect)
			row[key] = {
				key: value,
				label: labelOf(dimension, value, raw[labelAlias])
			}
		}
		return Object.assign(
			row,
			shapeMeasures(dataset, query.measures, raw, dialect)
		)
	})

	return { rows, kept, truncated }
}

/**
 * Divides each per-day measure of `rows` and `totals` (shaped, holding `of / per`) by its days:
 * the period's, or a row's time bucket's days within it. All time has no days, so null.
 */
export function perDayValues(
	dataset: AnyDataset,
	measures: readonly string[],
	time: string,
	groupBy: readonly string[],
	period: ResolvedPeriod | null,
	rows: readonly Record<string, unknown>[],
	totals: Record<string, unknown> | undefined
): void {
	const keys = measures.filter(
		(key) => measureOf(dataset, key).kind === 'perDay'
	)
	if (keys.length === 0) return
	const bucket = finestTimeBucket(dataset, time, groupBy)
	const divide = (
		target: Record<string, unknown>,
		days: number | null
	): void => {
		for (const key of keys) {
			const value = target[key]
			target[key] =
				typeof value === 'number' && days !== null && days > 0
					? value / days
					: null
		}
	}
	for (const row of rows) {
		const cell = bucket ? row[bucket.key] : undefined
		const start =
			typeof cell === 'object' && cell !== null && 'key' in cell
				? cell.key
				: null
		divide(
			row,
			!period
				? null
				: bucket && typeof start === 'string'
					? bucketDaysWithin(start, bucket.unit, period.from, period.to)
					: period.days
		)
	}
	if (totals) divide(totals, period?.days ?? null)
}

/** Notes a reader needs to read the numbers right. */
export function resultNotes(
	dataset: AnyDataset,
	query: NormalizedQuery,
	timezone: string,
	hasPeriod: boolean
): string[] {
	const notes: string[] = []

	// A day-grain field's days are its own timezone's, which the caller may not share.
	const timesRead = new Set(hasPeriod ? [query.time] : [])
	for (const key of [
		...query.groupBy,
		...(query.groupingSets ?? []).flat(),
		...query.filters.map((filter) => filter.dimension)
	]) {
		const dimension = dimensionOf(dataset, key)
		if (dimension.kind === 'timeBucket' || dimension.kind === 'timePart')
			timesRead.add(dimension.time)
	}
	for (const time of timesRead) {
		const field = dataset.time[time]
		if (field?.timezone && field.timezone !== timezone) {
			notes.push(
				`${field.label} holds whole days in ${field.timezone}: each day here is a ${field.timezone} day, matched to ${timezone} by calendar date, so its edges are ${field.timezone} midnights.`
			)
		}
	}

	for (const key of query.groupBy) {
		const dimension = dimensionOf(dataset, key)
		if (dimension.kind !== 'manyToMany') continue
		notes.push(
			dimension.note ??
				`A row with several ${dimension.label.toLowerCase()} values counts once per value, so ${dimension.label.toLowerCase()} rows can add up to more than the total.`
		)
	}

	return notes
}
