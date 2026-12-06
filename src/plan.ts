import type {
	Dialect,
	JoinClause,
	SelectItem,
	SelectStatement
} from './compile.js'
import type {
	AnyDataset,
	AnyDimension,
	AnyMeasure,
	FormulaExpr,
	TimeField
} from './dataset.js'
import {
	type ExprNode,
	type ParamValue,
	buildColumnMap,
	rewriteColumnNodes,
	someNode
} from './expr.js'
import {
	type IsoDate,
	type PeriodInput,
	type ResolvedPeriod,
	addDays,
	bucketCount,
	bucketFilterBound,
	localDate,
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

const and = (items: ExprNode[]): ExprNode =>
	items.length === 1 && items[0]
		? items[0]
		: { kind: 'logical', op: 'and', items }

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

/** A measure as one aggregate expression; shares and ratios divide after aggregation. */
export function measureNode(dataset: AnyDataset, key: string): ExprNode {
	const entry = measureOf(dataset, key)

	switch (entry.kind) {
		case 'aggregate':
			return entry.rollupNode ?? entry.node
		case 'share': {
			if (entry.rollupNode) return entry.rollupNode
			const numeratorWhere = entry.denominator
				? and([entry.numerator, entry.denominator])
				: entry.numerator
			return {
				kind: 'arithmetic',
				op: '/',
				left: {
					kind: 'aggregate',
					fn: 'count',
					arg: null,
					where: numeratorWhere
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
const onePassMultiCache = new WeakMap<AnyDataset, Map<string, boolean>>()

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
	const store = allowMultiPass ? onePassMultiCache : onePassCache
	let byMeasure = store.get(dataset)
	if (!byMeasure) {
		byMeasure = new Map()
		store.set(dataset, byMeasure)
	}
	const cached = byMeasure.get(key)
	if (cached !== undefined) return cached

	const onePass = !someNode(
		measureNode(dataset, key),
		(node) =>
			node.kind === 'exists' ||
			(!allowMultiPass &&
				node.kind === 'aggregate' &&
				(node.fn === 'countDistinct' ||
					node.fn === 'approxCountDistinct' ||
					node.fn === 'median' ||
					node.fn === 'percentile' ||
					node.fn === 'approxPercentile'))
	)
	byMeasure.set(key, onePass)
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
export function isRollupAdditive(dataset: AnyDataset, key: string): boolean {
	const entry = measureOf(dataset, key)
	switch (entry.kind) {
		case 'aggregate':
			return (
				entry.node.fn === 'count' ||
				entry.node.fn === 'sum' ||
				entry.node.fn === 'min' ||
				entry.node.fn === 'max'
			)
		case 'ratio':
			return (
				isRollupAdditive(dataset, entry.numerator) &&
				isRollupAdditive(dataset, entry.denominator)
			)
		case 'formula':
			return entry.refs.every((ref) => isRollupAdditive(dataset, ref))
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

export type DimensionNodes = {
	key: ExprNode
	label: ExprNode | null
	virtualJoin: JoinClause | null
}

export function dimensionNodes(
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
			const field = dataset.time[entry.time]
			if (!field)
				throw new Error(
					`Dataset ${dataset.key} has no time field ${entry.time}`
				)
			const dateOnly = field.columnType === 'date'
			return {
				key:
					entry.kind === 'timeBucket'
						? {
								kind: 'timeBucket',
								unit: entry.unit,
								item: field.column,
								timezone,
								...(dateOnly && { dateOnly: true })
							}
						: {
								kind: 'timePart',
								part: entry.part,
								item: field.column,
								timezone,
								...(dateOnly && { dateOnly: true })
							},
				label: null,
				virtualJoin: null
			}
		}
	}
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
	period: {
		time: string
		start: Date
		end: Date
		from?: IsoDate | undefined
		to?: IsoDate | undefined
	} | null,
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
		const field = dataset.time[period.time]
		if (!field)
			throw new Error(`Dataset ${dataset.key} has no time field ${period.time}`)
		if (field.columnType === 'date' && period.from && period.to) {
			where.push(
				{
					kind: 'compare',
					op: '>=',
					left: field.column,
					right: param(period.from)
				},
				{
					kind: 'compare',
					op: '<',
					left: field.column,
					right: param(addDays(period.to, 1))
				}
			)
		} else {
			where.push(
				{
					kind: 'compare',
					op: '>=',
					left: field.column,
					right: param(period.start)
				},
				{
					kind: 'compare',
					op: '<',
					left: field.column,
					right: param(period.end)
				}
			)
		}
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
		let start: Date | null = null
		let end: Date | null = null
		for (const node of conjuncts) {
			if (
				node.kind !== 'compare' ||
				node.left !== field.column ||
				node.right.kind !== 'param' ||
				!(node.right.value instanceof Date)
			) {
				continue
			}
			const at = node.right.value
			if ((node.op === '>=' || node.op === '>') && (!start || at > start))
				start = at
			if ((node.op === '<' || node.op === '<=') && (!end || at < end)) end = at
		}
		const day = field.partitionDate as ExprNode
		const utcDay = (instant: Date) => instant.toISOString().slice(0, 10)
		if (start) {
			added.push({
				kind: 'compare',
				op: '>=',
				left: day,
				right: param(addDays(utcDay(start), -1))
			})
		}
		if (end) {
			added.push({
				kind: 'compare',
				op: '<=',
				left: day,
				right: param(addDays(utcDay(end), 1))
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
		const field = dataset.time[entry.time]
		if (!field) {
			throw new Error(`Dataset ${dataset.key} has no time field ${entry.time}`)
		}
		const boundParam = (at: Date) =>
			field.columnType === 'date'
				? param(localDate(at, context.timezone))
				: param(at)
		if (filter.op === 'between') {
			const bounds: ExprNode[] = []
			if (filter.from !== undefined) {
				const lower = bucketFilterBound(
					String(filter.from),
					entry.unit,
					'>=',
					context.timezone
				)
				bounds.push({
					kind: 'compare',
					op: lower.op,
					left: field.column,
					right: boundParam(lower.at)
				})
			}
			if (filter.to !== undefined) {
				const upper = bucketFilterBound(
					String(filter.to),
					entry.unit,
					'<=',
					context.timezone
				)
				bounds.push({
					kind: 'compare',
					op: upper.op,
					left: field.column,
					right: boundParam(upper.at)
				})
			}
			if (bounds.length === 0) {
				throw new Error(`${filter.dimension} between requires from or to`)
			}
			return and(bounds)
		}
		const sqlOp =
			filter.op === 'gt'
				? '>'
				: filter.op === 'gte'
					? '>='
					: filter.op === 'lt'
						? '<'
						: '<='
		const bound = bucketFilterBound(
			String(filter.value),
			entry.unit,
			sqlOp,
			context.timezone
		)
		return {
			kind: 'compare',
			op: bound.op,
			left: field.column,
			right: boundParam(bound.at)
		}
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
		case 'lte': {
			const op =
				filter.op === 'gt'
					? '>'
					: filter.op === 'gte'
						? '>='
						: filter.op === 'lt'
							? '<'
							: '<='
			return { kind: 'compare', op, left: key, right: param(filter.value) }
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
export function currencySelectItems(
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

/** Formats a standardized SQL observability comment tag for a dataset and contributing metrics. */
export function statementComment(
	datasetKey: string,
	metrics: readonly (string | undefined)[]
): string {
	const unique = [
		...new Set(metrics.filter((m): m is string => Boolean(m)))
	].sort()
	return unique.length > 0
		? `measurr: dataset=${datasetKey} metrics=${unique.join(',')}`
		: `measurr: dataset=${datasetKey}`
}

/** Attaches `comment` to `statement` when `enabled` is true. */
export function withComment(
	statement: SelectStatement,
	enabled: boolean | undefined,
	datasetKey: string,
	metrics: readonly (string | undefined)[]
): SelectStatement {
	return enabled
		? { ...statement, comment: statementComment(datasetKey, metrics) }
		: statement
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
	const select: SelectItem[] = []
	const groupBy: number[] = []
	const virtualJoins: JoinClause[] = []
	const groupKeys = grouped ? query.groupBy : []

	for (const key of groupKeys) {
		const nodes = dimensionNodes(dataset, key, context.timezone)
		if (nodes.virtualJoin) virtualJoins.push(nodes.virtualJoin)

		groupBy.push(select.length)
		select.push({ alias: columnAlias.groupKey(key), node: nodes.key })
		if (nodes.label) {
			groupBy.push(select.length)
			select.push({ alias: columnAlias.groupLabel(key), node: nodes.label })
		}
	}
	const groupedSortBy =
		groupKeys.length > 0 ? resolvedSort(dataset, query).by : undefined
	const includeDerivedLeaves =
		grouped &&
		groupKeys.length > 0 &&
		canRollupTotals(dataset, query, context.period)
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
		virtualJoins,
		where: queryWhere(dataset, query, context, context.period),
		select,
		groupBy,
		orderBy: groupKeys.length > 0 ? orderBy(dataset, query, select) : [],
		limit: grouped && groupKeys.length > 0 ? query.limit + 1 : null,
		now: context.now
	}
}

/**
 * Computes the SQL `GROUPING(col_0, col_1, ...)` bitmask for one grouping set: bit
 * `totalGroupCols - 1 - pos` is 1 when select item `pos` is aggregated away (absent from
 * `setIndexes`), matching PostgreSQL and ClickHouse `GROUPING(...)` bit ordering.
 */
export function groupingSetBitmask(
	totalGroupCols: number,
	setIndexes: readonly number[]
): number {
	const idxSet = new Set(setIndexes)
	let gid = 0
	for (let pos = 0; pos < totalGroupCols; pos++) {
		if (!idxSet.has(pos)) gid |= 1 << (totalGroupCols - 1 - pos)
	}
	return gid
}

export type PlannedGroupingSets = {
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

	const select: SelectItem[] = []
	const dimToSelectIndexes = new Map<string, number[]>()
	for (const dimKey of groupDims) {
		const nodes = dimensionNodes(dataset, dimKey, context.timezone)
		const indexes = [select.length]
		select.push({ alias: columnAlias.groupKey(dimKey), node: nodes.key })
		if (nodes.label) {
			indexes.push(select.length)
			select.push({ alias: columnAlias.groupLabel(dimKey), node: nodes.label })
		}
		dimToSelectIndexes.set(dimKey, indexes)
	}
	const totalGroupCols = select.length

	const sqlSets: number[][] = []
	const seenGids = new Set<number>()
	const registerSet = (dims: readonly string[]): number => {
		const indexes: number[] = []
		for (const dimKey of dims) {
			const idxs = dimToSelectIndexes.get(dimKey)
			if (idxs) indexes.push(...idxs)
		}
		const gid = groupingSetBitmask(totalGroupCols, indexes)
		if (!seenGids.has(gid)) {
			seenGids.add(gid)
			sqlSets.push(indexes)
		}
		return gid
	}

	const setGids = requestedSets.map((set) => registerSet(set))
	const totalsGid = includeTotals ? registerSet([]) : null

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
			groupingSets: sqlSets,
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

/**
 * Single-scan grouped comparison for adjacent `previousPeriod` queries with bounded cardinality
 * (no `timeBucket` and `maxPossibleGroups <= limit`). Computes both `m_<key>` and `p_<key>` plus
 * per-period row counts in one grouped scan so empty-period groups are dropped accurately.
 */
export function planGroupedComparison(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext & { period: ResolvedPeriod },
	previous: ResolvedPeriod
): SelectStatement {
	const field = dataset.time[query.time]
	if (!field)
		throw new Error(`Dataset ${dataset.key} has no time field ${query.time}`)
	const boundary = (op: '>=' | '<'): ExprNode => ({
		kind: 'compare',
		op,
		left: field.column,
		right: param(
			field.columnType === 'date' ? context.period.from : context.period.start
		)
	})

	const select: SelectItem[] = []
	const groupBy: number[] = []
	const virtualJoins: JoinClause[] = []

	for (const key of query.groupBy) {
		const nodes = dimensionNodes(dataset, key, context.timezone)
		if (nodes.virtualJoin) virtualJoins.push(nodes.virtualJoin)
		groupBy.push(select.length)
		select.push({ alias: columnAlias.groupKey(key), node: nodes.key })
		if (nodes.label) {
			groupBy.push(select.length)
			select.push({ alias: columnAlias.groupLabel(key), node: nodes.label })
		}
	}
	select.push(
		{
			alias: GROUPING_CURRENT_COUNT,
			node: {
				kind: 'aggregate',
				fn: 'count',
				arg: null,
				where: boundary('>=')
			}
		},
		{
			alias: GROUPING_PREVIOUS_COUNT,
			node: {
				kind: 'aggregate',
				fn: 'count',
				arg: null,
				where: boundary('<')
			}
		}
	)
	for (const key of sqlMeasures(dataset, query.measures)) {
		const node = measureNode(dataset, key)
		select.push(
			{
				alias: columnAlias.measure(key),
				node: onlyWhere(node, boundary('>='))
			},
			{
				alias: columnAlias.previousMeasure(key),
				node: onlyWhere(node, boundary('<'))
			}
		)
	}
	select.push(
		...currencySelectItems(dataset, query.measures, {
			extraWhere: boundary('>=')
		}),
		...currencySelectItems(dataset, query.measures, {
			extraWhere: boundary('<'),
			previous: true
		})
	)

	return {
		from: dataset.from,
		virtualJoins,
		where: queryWhere(dataset, query, context, {
			start: previous.start,
			end: context.period.end,
			from: previous.from,
			to: context.period.to
		}),
		select,
		groupBy,
		orderBy: [],
		limit: null,
		now: context.now
	}
}

/** Flattens top-level AND nodes and intersects multiple `[start, end)` timestamp bounds per column. */
export function intersectTimeBounds(where: readonly ExprNode[]): ExprNode[] {
	const flat: ExprNode[] = []
	const pushFlat = (node: ExprNode) => {
		if (node.kind === 'logical' && node.op === 'and') {
			for (const item of node.items) pushFlat(item)
		} else {
			flat.push(node)
		}
	}
	for (const node of where) pushFlat(node)

	type BoundInfo = {
		column: Extract<ExprNode, { kind: 'column' }>
		start: Date | null
		end: Date | null
		firstIndex: number
		count: number
	}
	const byCol = new Map<object, Map<string, BoundInfo>>()
	const isTimeBound = (
		node: ExprNode
	): node is {
		kind: 'compare'
		op: '>=' | '<'
		left: Extract<ExprNode, { kind: 'column' }>
		right: { kind: 'param'; value: Date }
	} =>
		node.kind === 'compare' &&
		(node.op === '>=' || node.op === '<') &&
		node.left.kind === 'column' &&
		node.right.kind === 'param' &&
		node.right.value instanceof Date

	for (let i = 0; i < flat.length; i++) {
		const node = flat[i]
		if (!node || !isTimeBound(node)) continue
		let cols = byCol.get(node.left.table)
		if (!cols) {
			cols = new Map()
			byCol.set(node.left.table, cols)
		}
		let info = cols.get(node.left.column)
		if (!info) {
			info = {
				column: node.left,
				start: null,
				end: null,
				firstIndex: i,
				count: 0
			}
			cols.set(node.left.column, info)
		}
		info.count++
		if (node.op === '>=') {
			if (
				info.start === null ||
				node.right.value.getTime() > info.start.getTime()
			) {
				info.start = node.right.value
			}
		} else if (
			info.end === null ||
			node.right.value.getTime() < info.end.getTime()
		) {
			info.end = node.right.value
		}
	}

	// Fast path: no column has overlapping bounds (>2 or inverted) to intersect.
	let hasIntersection = false
	for (const cols of byCol.values()) {
		for (const info of cols.values()) {
			if (
				info.count > 2 ||
				(info.start !== null &&
					info.end !== null &&
					info.start.getTime() >= info.end.getTime()) ||
				(info.count === 2 && (info.start === null || info.end === null))
			) {
				hasIntersection = true
				break
			}
		}
		if (hasIntersection) break
	}
	if (!hasIntersection) return [...where]

	const out: ExprNode[] = []
	const emitted = new Set<BoundInfo>()
	for (let i = 0; i < flat.length; i++) {
		const node = flat[i]
		if (!node) continue
		if (isTimeBound(node)) {
			const info = byCol.get(node.left.table)?.get(node.left.column)
			if (info) {
				if (emitted.has(info)) continue
				emitted.add(info)
				if (
					info.start !== null &&
					info.end !== null &&
					info.start.getTime() >= info.end.getTime()
				) {
					// Disjoint time bounds can match zero rows.
					return [{ kind: 'logical', op: 'or', items: [] }]
				}
				if (info.start !== null) {
					out.push({
						kind: 'compare',
						op: '>=',
						left: info.column,
						right: param(info.start)
					})
				}
				if (info.end !== null) {
					out.push({
						kind: 'compare',
						op: '<',
						left: info.column,
						right: param(info.end)
					})
				}
				continue
			}
		}
		out.push(node)
	}
	return out
}

/** Tenant, scope, the days from `period.start` up to `period.end`, and the query's filters. */
function queryWhere(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	period: {
		start: Date
		end: Date
		from?: IsoDate | undefined
		to?: IsoDate | undefined
	} | null
): ExprNode[] {
	return intersectTimeBounds([
		...baseWhere(
			dataset,
			context.tenant,
			period && {
				time: query.time,
				start: period.start,
				end: period.end,
				from: period.from,
				to: period.to
			},
			context.rowScope
		),
		...query.filters.map((filter) => filterNode(dataset, filter, context))
	])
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
			const tighten = (bound: { op: '>=' | '<'; at: Date }) => {
				const ms = bound.at.getTime()
				if (bound.op === '>=') {
					if (tb.start === null || ms > tb.start) tb.start = ms
				} else if (tb.end === null || ms < tb.end) {
					tb.end = ms
				}
			}
			if (filter.op === 'between') {
				if (filter.from !== undefined) {
					tighten(
						bucketFilterBound(
							String(filter.from),
							entry.unit,
							'>=',
							context.timezone
						)
					)
				}
				if (filter.to !== undefined) {
					tighten(
						bucketFilterBound(
							String(filter.to),
							entry.unit,
							'<=',
							context.timezone
						)
					)
				}
			} else if (
				filter.op === 'gt' ||
				filter.op === 'gte' ||
				filter.op === 'lt' ||
				filter.op === 'lte'
			) {
				const sqlOp =
					filter.op === 'gt'
						? '>'
						: filter.op === 'gte'
							? '>='
							: filter.op === 'lt'
								? '<'
								: '<='
				tighten(
					bucketFilterBound(
						String(filter.value),
						entry.unit,
						sqlOp,
						context.timezone
					)
				)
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
 * One ungrouped statement for a period and the one before it: the rows of both are read once,
 * and every measure is computed twice, over the rows from `period.start` on and over the rows
 * before it (the `previousMeasure` columns). The periods are adjacent, so one range covers both.
 */
export function planComparison(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext & { period: ResolvedPeriod },
	previous: ResolvedPeriod
): SelectStatement {
	const field = dataset.time[query.time]
	if (!field)
		throw new Error(`Dataset ${dataset.key} has no time field ${query.time}`)
	const boundary = (op: '>=' | '<'): ExprNode => ({
		kind: 'compare',
		op,
		left: field.column,
		right: param(
			field.columnType === 'date' ? context.period.from : context.period.start
		)
	})

	const select: SelectItem[] = []
	for (const key of sqlMeasures(dataset, query.measures)) {
		const node = measureNode(dataset, key)
		select.push(
			{
				alias: columnAlias.measure(key),
				node: onlyWhere(node, boundary('>='))
			},
			{
				alias: columnAlias.previousMeasure(key),
				node: onlyWhere(node, boundary('<'))
			}
		)
	}
	select.push(
		...currencySelectItems(dataset, query.measures, {
			extraWhere: boundary('>=')
		}),
		...currencySelectItems(dataset, query.measures, {
			extraWhere: boundary('<'),
			previous: true
		})
	)
	if (select.length === 0) select.push(ROW_COUNT)

	return {
		from: dataset.from,
		virtualJoins: [],
		where: queryWhere(dataset, query, context, {
			start: previous.start,
			end: context.period.end,
			from: previous.from,
			to: context.period.to
		}),
		select,
		groupBy: [],
		orderBy: [],
		limit: null,
		now: context.now
	}
}

/** A measure's expression with every aggregate in it counting only rows that match `condition`. */
export function onlyWhere(node: ExprNode, condition: ExprNode): ExprNode {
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

export type LookupOptions = {
	search?: string | undefined
	limit?: number | undefined
	rowScope?: ExprNode | null | undefined
	/** The tenant's timezone, for the days of the dataset's `lookupPeriod`. */
	timezone?: string | undefined
}

function escapeLike(value: string): string {
	return value
		.replaceAll('\\', '\\\\')
		.replaceAll('%', '\\%')
		.replaceAll('_', '\\_')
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
	const dimension = dimensionOf(dataset, dimensionKey)
	const lookup =
		dimension.kind === 'relation' || dimension.kind === 'manyToMany'
			? dimension.lookup
			: undefined
	const nodes = dimensionNodes(dataset, dimensionKey, 'UTC')
	const label = nodes.label ?? nodes.key
	const rowScope = options?.rowScope ?? null
	// With `lookup` (and no caller rowScope, or a rowScope that rewrites cleanly via `lookup.scopeColumns`),
	// values are read from their own table instead of every fact row.
	const rewrittenLookupScope =
		lookup && rowScope && lookup.scopeColumns
			? rewriteColumnNodes(rowScope, buildColumnMap(lookup.scopeColumns))
			: null
	const useLookup = Boolean(
		lookup && (!rowScope || rewrittenLookupScope !== null)
	)
	const window =
		!useLookup && dataset.lookupPeriod && dataset.defaultTime
			? {
					time: dataset.defaultTime,
					...resolvePeriod(
						dataset.lookupPeriod,
						options?.timezone ?? 'UTC',
						now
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
export function cellFilterNodes(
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
			const field = dataset.time[entry.time]
			if (!field) {
				throw new Error(
					`Dataset ${dataset.key} has no time field ${entry.time}`
				)
			}
			const lower = bucketFilterBound(
				String(value),
				entry.unit,
				'>=',
				context.timezone
			)
			const upper = bucketFilterBound(
				String(value),
				entry.unit,
				'<=',
				context.timezone
			)
			predicates.push(
				{
					kind: 'compare',
					op: lower.op,
					left: field.column,
					right: param(lower.at)
				},
				{
					kind: 'compare',
					op: upper.op,
					left: field.column,
					right: param(upper.at)
				}
			)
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
export function measureWhereNode(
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
	options: Pick<
		PlanRowsOptions,
		'cell' | 'measure' | 'search' | 'searchableColumns'
	>
): ExprNode[] {
	const where: ExprNode[] = [
		...baseWhere(
			dataset,
			context.tenant,
			context.period && {
				time: query.time,
				start: context.period.start,
				end: context.period.end
			},
			context.rowScope
		),
		...query.filters.map((filter) => filterNode(dataset, filter, context))
	]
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
	return intersectTimeBounds(where)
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
		let keyIndex = -1
		for (let i = 0; i < select.length; i++) {
			const item = select[i]
			if (item && sameColumnNode(item.node, rowsConfig.key)) {
				keyIndex = i
				break
			}
		}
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

/** Plans the matching-row `COUNT(*)` companion query when `includeTotal: true`. */
export function planRowsCount(
	dataset: AnyDataset,
	query: NormalizedQuery,
	context: PlanContext,
	options: Pick<
		PlanRowsOptions,
		'cell' | 'measure' | 'search' | 'searchableColumns'
	>
): SelectStatement {
	return {
		from: dataset.from,
		virtualJoins: [],
		where: rowsWhere(dataset, query, context, options),
		select: [ROW_COUNT],
		groupBy: [],
		orderBy: [],
		limit: null,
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

export type ShapedValue = { key: string | number | null; label: string }
export type ShapedRow = Record<string, ShapedValue | number | null>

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

	// Pre-resolve dimension/measure metadata and aliases once instead of per row.
	const groups = query.groupBy.map((key) => ({
		key,
		dimension: dimensionOf(dataset, key),
		keyAlias: columnAlias.groupKey(key),
		labelAlias: columnAlias.groupLabel(key)
	}))
	const measures: {
		key: string
		alias: string
		isCount: boolean
		derived: boolean
	}[] = []
	for (const key of query.measures) {
		const entry = measureOf(dataset, key)
		if (entry.kind === 'resolved') continue
		measures.push({
			key,
			alias: columnAlias.measure(key),
			isCount: entry.result === 'count',
			derived: entry.kind === 'ratio' || entry.kind === 'formula'
		})
	}

	const rows = new Array<ShapedRow>(kept.length)
	const hasDerived = measures.some((spec) => spec.derived)
	for (let i = 0; i < kept.length; i++) {
		const raw = kept[i] as Record<string, unknown>
		const row: ShapedRow = {}
		for (let g = 0; g < groups.length; g++) {
			const spec = groups[g]
			if (!spec) continue
			const value = decodeKey(spec.dimension, raw[spec.keyAlias], dialect)
			row[spec.key] = {
				key: value,
				label: labelOf(spec.dimension, value, raw[spec.labelAlias])
			}
		}
		if (hasDerived) {
			const memo = new Map<string, number | null>()
			for (let m = 0; m < measures.length; m++) {
				const spec = measures[m]
				if (!spec) continue
				row[spec.key] = evalMeasureValue(dataset, spec.key, raw, dialect, memo)
			}
		} else {
			for (let m = 0; m < measures.length; m++) {
				const spec = measures[m]
				if (!spec) continue
				const value = dialect.decodeNumber(raw[spec.alias])
				row[spec.key] = spec.isCount ? (value ?? 0) : value
			}
		}
		rows[i] = row
	}

	return { rows, kept, truncated }
}

/** Notes a reader needs to read the numbers right. */
export function resultNotes(
	dataset: AnyDataset,
	query: NormalizedQuery
): string[] {
	const notes: string[] = []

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
