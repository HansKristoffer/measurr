import type {
	AggregateMeasure,
	AnyDataset,
	AnyDimension,
	AnyMeasure,
	EnumDimension,
	HasTenantColumn,
	NumberDimension,
	RelationDimension,
	ShareMeasure
} from './dataset.js'
import {
	type ColumnMapping,
	type ColumnNode,
	Expr,
	type ExprNode,
	type SqlType,
	type TableRef,
	type TimeBucketUnit,
	buildColumnMap,
	rewriteColumnNodes,
	someNode
} from './expr.js'
import {
	type ResolvedPeriod,
	bucketFilterBound,
	hasWholeHourOffsets,
	isoWeekday,
	localDate,
	localParts,
	startOfLocalDay
} from './period.js'
import {
	type NormalizedQuery,
	type Tenant,
	type TenantId,
	allTenants,
	measureNode,
	sqlMeasures
} from './plan.js'
import type { DatasetTimeKey } from './query.js'

export type RollupTimeGrain = 'hour' | 'day' | 'week' | 'month'

/** Finest first; ranks eligible rollups coarsest-first. */
const GRAINS: readonly RollupTimeGrain[] = ['hour', 'day', 'week', 'month']

/**
 * True when every `unit` bucket is a whole number of `grain` buckets, so a rollup at `grain`
 * can serve it. Weeks do not nest in months, quarters or years.
 */
export function grainNests(
	grain: RollupTimeGrain,
	unit: TimeBucketUnit
): boolean {
	switch (grain) {
		case 'hour':
			return true
		case 'day':
			return unit !== 'hour'
		case 'week':
			return unit === 'week'
		case 'month':
			return unit === 'month' || unit === 'quarter' || unit === 'year'
	}
}

/**
 * Valid rollup column mapping for measure `M`.
 * Non-distributive `[Fn] extends [...]` checks ensure a wide `AggregateFn` resolves to `never`.
 */
export type RollupMeasureMappingFor<M> =
	M extends AggregateMeasure<infer _R, infer Fn>
		? [Fn] extends ['count' | 'sum' | 'min' | 'max']
			? Expr<'number'>
			: [Fn] extends ['avg']
				? { readonly sum: Expr<'number'>; readonly count: Expr<'number'> }
				: never
		: M extends ShareMeasure
			? {
					readonly numerator: Expr<'number'>
					readonly denominator: Expr<'number'>
				}
			: never

/** Valid rollup column mapping for dimension `D`. */
export type RollupDimensionMappingFor<D> =
	D extends RelationDimension<infer K>
		? {
				readonly key: [unknown] extends [K]
					? Expr<'string' | 'number'>
					: Expr<NonNullable<K> extends number ? 'number' : 'string', K | null>
				readonly name: Expr<'string'>
			}
		: D extends EnumDimension<infer K, infer E>
			? Expr<'string', K | E>
			: D extends NumberDimension
				? Expr<'number'>
				: never

export type RollupTimezoneResolver = (
	tenant: TenantId
) => string | null | undefined | Promise<string | null | undefined>

export type RollupTimeSpec<T extends string> =
	| {
			readonly field: T
			readonly grain: RollupTimeGrain
			readonly column: Expr<'timestamp'>
			readonly columnType?: 'timestamp' | undefined
			readonly timezone: string
	  }
	| {
			readonly field: T
			readonly grain: 'day' | 'week' | 'month'
			readonly column: Expr<'string'> | Expr<'timestamp'>
			readonly columnType: 'date'
			/** Fixed IANA zone or per-tenant resolver returning the IANA zone the rollup was bucketed in. */
			readonly timezone: string | RollupTimezoneResolver
	  }

export type RollupEligibilityContext = {
	readonly period: ResolvedPeriod | null
	readonly timezone: string
	readonly tenant: Tenant
	readonly now: Date
}

type DatasetMeasuresOf<D> = D extends { readonly measures: infer M } ? M : never
type DatasetDimensionsOf<D> = D extends { readonly dimensions: infer Dm }
	? Dm
	: never

export type RollupSpec<D extends AnyDataset> = {
	readonly key: string
	readonly from: { readonly ref: TableRef }
	readonly tenantColumn: HasTenantColumn<D> extends false ? null : Expr<SqlType>
	readonly time: RollupTimeSpec<DatasetTimeKey<D>>
	/**
	 * Explicit fail-closed flag: `true` if `dataset.scope` is already applied when building the
	 * rollup table; `false` if `measurr` must rewrite and re-apply `dataset.scope` via `columns`.
	 */
	readonly preScoped: boolean
	readonly dimensions: {
		[K in keyof DatasetDimensionsOf<D> & string as RollupDimensionMappingFor<
			DatasetDimensionsOf<D>[K]
		> extends never
			? never
			: K]?: RollupDimensionMappingFor<DatasetDimensionsOf<D>[K]> | undefined
	}
	readonly measures: {
		[K in keyof DatasetMeasuresOf<D> & string as RollupMeasureMappingFor<
			DatasetMeasuresOf<D>[K]
		> extends never
			? never
			: K]?: RollupMeasureMappingFor<DatasetMeasuresOf<D>[K]> | undefined
	}
	readonly columns?: readonly ColumnMapping[] | undefined
	/** Higher priority wins first when multiple rollups are eligible (default `0`). */
	readonly priority?: number | undefined
	/** Optional sync or async freshness/eligibility check (e.g. watermark check). */
	readonly eligible?:
		| ((input: RollupEligibilityContext) => boolean | Promise<boolean>)
		| undefined
}

export type CompiledRollupMeasure =
	| { readonly kind: 'column'; readonly node: ExprNode }
	| { readonly kind: 'avg'; readonly sum: ExprNode; readonly count: ExprNode }
	| {
			readonly kind: 'share'
			readonly numerator: ExprNode
			readonly denominator: ExprNode
	  }

export type CompiledRollupDimension =
	| {
			readonly kind: 'relation'
			readonly key: ExprNode
			readonly name: ExprNode
	  }
	| { readonly kind: 'column'; readonly node: ExprNode }

export type Rollup<
	D extends AnyDataset = AnyDataset,
	K extends string = string
> = {
	readonly kind: 'rollup'
	readonly key: K
	readonly datasetKey: D['key']
	readonly from: TableRef
	readonly tenantColumn: ExprNode | null
	readonly time: {
		readonly field: string
		readonly grain: RollupTimeGrain
		readonly column: ExprNode
		readonly columnType: 'timestamp' | 'date'
		readonly timezone: string | RollupTimezoneResolver
	}
	readonly preScoped: boolean
	readonly dimensions: Readonly<Record<string, CompiledRollupDimension>>
	readonly measures: Readonly<Record<string, CompiledRollupMeasure>>
	readonly columns: readonly ColumnMapping[]
	/** Column map covering rollup group-key dimensions + tenant column (safe for measure `where`). */
	readonly dimensionColMap: ReadonlyMap<TableRef, ReadonlyMap<string, ExprNode>>
	/** Column map covering `columns` + `dimensionColMap` (safe for `rowScope`, `dataset.scope`, `currencyColumn`). */
	readonly scopeColMap: ReadonlyMap<TableRef, ReadonlyMap<string, ExprNode>>
	readonly priority: number
	readonly eligible?:
		| ((input: RollupEligibilityContext) => boolean | Promise<boolean>)
		| undefined
	/** Phantom brand tying the rollup to its dataset type. */
	readonly __dataset?: D | undefined
}

export type AnyRollup = Rollup<AnyDataset, string>

function isColumnNode(node: ExprNode): node is ColumnNode {
	return node.kind === 'column'
}

function addMapping(
	out: ColumnMapping[],
	from: ExprNode | null | undefined,
	to: ExprNode | null | undefined
): void {
	if (from && to && isColumnNode(from) && isColumnNode(to)) {
		out.push([from, to])
	}
}

/**
 * Declares a pre-aggregated rollup table for `dataset`. Attach rollups to a dataset with
 * `withRollups(dataset, [rollup1, rollup2])`.
 */
export function defineRollup<D extends AnyDataset, const K extends string>(
	dataset: D,
	spec: RollupSpec<D> & { readonly key: K }
): Rollup<D, K> {
	if (!spec.key || spec.key.trim() === '') {
		throw new Error(`Dataset ${dataset.key}: rollup key must be non-empty`)
	}
	if (typeof spec.preScoped !== 'boolean') {
		throw new Error(
			`Rollup ${spec.key} on ${dataset.key}: preScoped must be a boolean`
		)
	}
	const timeField = dataset.time[spec.time.field]
	if (!timeField) {
		throw new Error(
			`Rollup ${spec.key} on ${dataset.key}: unknown time field "${spec.time.field}"`
		)
	}
	const columnType = spec.time.columnType ?? 'timestamp'
	if (columnType === 'date' && spec.time.grain === 'hour') {
		throw new Error(
			`Rollup ${spec.key} on ${dataset.key}: columnType "date" cannot use grain "hour"`
		)
	}
	if (
		(dataset.tenantColumn === null) !==
		(spec.tenantColumn === null || spec.tenantColumn === undefined)
	) {
		throw new Error(
			`Rollup ${spec.key} on ${dataset.key}: tenantColumn nullability must match dataset.tenantColumn`
		)
	}

	const dimensions: Record<string, CompiledRollupDimension> = {}
	const dimMappings: ColumnMapping[] = []
	addMapping(
		dimMappings,
		dataset.tenantColumn,
		spec.tenantColumn ? spec.tenantColumn.node : null
	)

	for (const [dimKey, mapping] of Object.entries(spec.dimensions)) {
		if (mapping === undefined) continue
		const baseDim = dataset.dimensions[dimKey]
		if (!baseDim) {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: unknown dimension "${dimKey}"`
			)
		}
		if (baseDim.kind === 'relation') {
			const rel = mapping as { key?: Expr<SqlType>; name?: Expr<SqlType> }
			if (!(rel?.key instanceof Expr) || !(rel?.name instanceof Expr)) {
				throw new Error(
					`Rollup ${spec.key} on ${dataset.key}: relation dimension "${dimKey}" must map { key, name }`
				)
			}
			dimensions[dimKey] = {
				kind: 'relation',
				key: rel.key.node,
				name: rel.name.node
			}
			addMapping(dimMappings, baseDim.key, rel.key.node)
			addMapping(dimMappings, baseDim.name, rel.name.node)
		} else if (baseDim.kind === 'enum' || baseDim.kind === 'number') {
			if (!(mapping instanceof Expr)) {
				throw new Error(
					`Rollup ${spec.key} on ${dataset.key}: dimension "${dimKey}" must map to an Expr`
				)
			}
			dimensions[dimKey] = { kind: 'column', node: mapping.node }
			addMapping(dimMappings, baseDim.expr, mapping.node)
		} else {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: dimension "${dimKey}" of kind "${baseDim.kind}" cannot be mapped on a rollup`
			)
		}
	}

	const measures: Record<string, CompiledRollupMeasure> = {}
	for (const [mKey, mapping] of Object.entries(spec.measures)) {
		if (mapping === undefined) continue
		const baseMeasure = dataset.measures[mKey]
		if (!baseMeasure) {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: unknown measure "${mKey}"`
			)
		}
		if (baseMeasure.kind === 'aggregate') {
			const fn = baseMeasure.node.fn
			if (fn === 'count' || fn === 'sum' || fn === 'min' || fn === 'max') {
				if (!(mapping instanceof Expr)) {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: measure "${mKey}" (${fn}) must map to an Expr`
					)
				}
				measures[mKey] = { kind: 'column', node: mapping.node }
			} else if (fn === 'avg') {
				const avg = mapping as { sum?: Expr<SqlType>; count?: Expr<SqlType> }
				if (!(avg?.sum instanceof Expr) || !(avg?.count instanceof Expr)) {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: avg measure "${mKey}" must map { sum, count }`
					)
				}
				measures[mKey] = {
					kind: 'avg',
					sum: avg.sum.node,
					count: avg.count.node
				}
			} else {
				throw new Error(
					`Rollup ${spec.key} on ${dataset.key}: measure "${mKey}" (${fn}) is not re-aggregatable on a rollup`
				)
			}
		} else if (baseMeasure.kind === 'share') {
			const share = mapping as {
				numerator?: Expr<SqlType>
				denominator?: Expr<SqlType>
			}
			if (
				!(share?.numerator instanceof Expr) ||
				!(share?.denominator instanceof Expr)
			) {
				throw new Error(
					`Rollup ${spec.key} on ${dataset.key}: share measure "${mKey}" must map { numerator, denominator }`
				)
			}
			measures[mKey] = {
				kind: 'share',
				numerator: share.numerator.node,
				denominator: share.denominator.node
			}
		} else {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: measure "${mKey}" (${baseMeasure.kind}) cannot be mapped directly; map its leaf SQL measures`
			)
		}
	}

	const explicitColumns = spec.columns ? [...spec.columns] : []
	const dimensionColMap = buildColumnMap(dimMappings)
	// Explicit `columns` override inferred dimension mappings if both map the same column.
	const scopeColMap = buildColumnMap([...dimMappings, ...explicitColumns])

	return {
		kind: 'rollup',
		key: spec.key,
		datasetKey: dataset.key,
		from: spec.from.ref,
		tenantColumn: spec.tenantColumn ? spec.tenantColumn.node : null,
		time: {
			field: spec.time.field,
			grain: spec.time.grain,
			column: spec.time.column.node,
			columnType,
			timezone: spec.time.timezone
		},
		preScoped: spec.preScoped,
		dimensions,
		measures,
		columns: explicitColumns,
		dimensionColMap,
		scopeColMap,
		priority: spec.priority ?? 0,
		eligible: spec.eligible
	}
}

/**
 * Attaches one or more declarative rollups to `dataset`, returning a dataset with the exact
 * same TypeScript type `D` (including `CurrencyMarker`, `RowsMarker`, and `TenantMarker`).
 */
export function withRollups<D extends AnyDataset>(
	dataset: D,
	rollups: readonly Rollup<D>[]
): D {
	const existing = dataset.rollups ?? []
	const combined: AnyRollup[] = [...existing]
	const seen = new Set(existing.map((r) => r.key))

	for (const rollup of rollups) {
		if (rollup.datasetKey !== dataset.key) {
			throw new Error(
				`Rollup "${rollup.key}" belongs to dataset "${rollup.datasetKey}", not "${dataset.key}"`
			)
		}
		if (seen.has(rollup.key)) {
			throw new Error(
				`Dataset ${dataset.key}: duplicate rollup key "${rollup.key}"`
			)
		}
		seen.add(rollup.key)
		combined.push(rollup)
	}

	return {
		...dataset,
		rollups: combined
	}
}

// ---------------------------------------------------------------------------------------------
// Eligibility & Routing

function hasMinutesAgo(node: ExprNode | null | undefined): boolean {
	return Boolean(node && someNode(node, (inner) => inner.kind === 'minutesAgo'))
}

function hasExists(node: ExprNode | null | undefined): boolean {
	return Boolean(node && someNode(node, (inner) => inner.kind === 'exists'))
}

/** True when `instant` falls on an exact boundary of `grain` in `timezone`. */
export function isInstantAlignedToGrain(
	instant: Date,
	grain: RollupTimeGrain,
	timezone: string
): boolean {
	if (instant.getUTCMilliseconds() !== 0) return false
	if (grain === 'hour') {
		const parts = localParts(instant, timezone)
		return parts.minute === 0 && parts.second === 0
	}
	const day = localDate(instant, timezone)
	if (startOfLocalDay(day, timezone).getTime() !== instant.getTime()) {
		return false
	}
	if (grain === 'day') return true
	if (grain === 'week') return isoWeekday(day) === 1
	return day.endsWith('-01')
}

/** True when both `period.start` and `period.end` align to `grain` boundaries in `timezone`. */
export function isPeriodAlignedToGrain(
	period: ResolvedPeriod,
	grain: RollupTimeGrain,
	timezone: string
): boolean {
	return (
		isInstantAlignedToGrain(period.start, grain, timezone) &&
		isInstantAlignedToGrain(period.end, grain, timezone)
	)
}

async function resolveRollupTimezone(
	rollup: AnyRollup,
	tenant: Tenant
): Promise<string | null> {
	const tz = rollup.time.timezone
	if (typeof tz === 'string') return tz
	if (tenant === allTenants) return null
	const ids = typeof tenant === 'object' ? [...new Set(tenant)] : [tenant]
	if (ids.length === 0) return null
	let resolved: string | null = null
	for (const id of ids) {
		const candidate = await tz(id)
		if (!candidate) return null
		if (resolved === null) {
			resolved = candidate
		} else if (resolved !== candidate) {
			return null
		}
	}
	return resolved
}

function dimensionHasMinutesAgoOrExists(dim: AnyDimension): boolean {
	switch (dim.kind) {
		case 'enum':
		case 'computed':
		case 'number':
			return hasMinutesAgo(dim.expr) || hasExists(dim.expr)
		case 'relation':
			return (
				hasMinutesAgo(dim.key) ||
				hasMinutesAgo(dim.name) ||
				hasExists(dim.key) ||
				hasExists(dim.name)
			)
		case 'manyToMany':
			return true
		case 'timeBucket':
		case 'timePart':
			return false
	}
}

export type RollupSelectionInput = {
	readonly dataset: AnyDataset
	readonly query: NormalizedQuery
	readonly period: ResolvedPeriod | null
	readonly previous: ResolvedPeriod | null
	readonly timezone: string
	readonly tenant: Tenant
	readonly now: Date
	readonly rowScope: ExprNode | null
	/** True when `ctx` guarantees a single currency without needing `currencyColumn` in SQL. */
	readonly singleCurrencyFromCtx: boolean
}

export type SelectedRollup = {
	readonly rollup: AnyRollup
	readonly dataset: AnyDataset
	readonly rowScope: ExprNode | null
}

/**
 * Selects the highest-ranked eligible rollup for a query, or `null` if none is provably sound.
 * Ranking: highest `priority` -> coarsest `time.grain` -> fewest dimension keys -> declaration order.
 */
export async function selectRollup(
	input: RollupSelectionInput
): Promise<SelectedRollup | null> {
	const {
		dataset,
		query,
		period,
		previous,
		timezone: queryTimezone,
		tenant,
		now,
		rowScope,
		singleCurrencyFromCtx
	} = input
	const rollups = dataset.rollups
	if (!rollups || rollups.length === 0) return null

	// Collect all queried dimensions (groupBy, groupingSets, filters).
	const usedDimKeys = new Set<string>(query.groupBy)
	if (query.groupingSets) {
		for (const set of query.groupingSets) {
			for (const dimKey of set) usedDimKeys.add(dimKey)
		}
	}
	for (const filter of query.filters) usedDimKeys.add(filter.dimension)

	// Reject globally if rowScope uses minutesAgo.
	if (hasMinutesAgo(rowScope)) return null

	// Expand all leaf SQL measures needed by the query.
	const groupedSortBy =
		query.sort && query.sort.by in dataset.measures ? query.sort.by : undefined
	const leafMeasures = sqlMeasures(dataset, query.measures, groupedSortBy, true)
	const needsMoneyCurrencyCol =
		dataset.currencyColumn !== null &&
		!singleCurrencyFromCtx &&
		leafMeasures.some((mKey) => dataset.measures[mKey]?.result === 'money')

	// Pre-check that queried leaf measures have no exists / minutesAgo.
	for (const mKey of leafMeasures) {
		const m = dataset.measures[mKey]
		if (!m) return null
		const mNode = measureNode(dataset, mKey)
		if (hasExists(mNode) || hasMinutesAgo(mNode)) return null
	}

	const candidates: {
		rollup: AnyRollup
		index: number
		rewrittenRowScope: ExprNode | null
	}[] = []

	for (let index = 0; index < rollups.length; index++) {
		const rollup = rollups[index]
		if (!rollup) continue

		// Rule 2: Tenant check.
		if ((dataset.tenantColumn === null) !== (rollup.tenantColumn === null)) {
			continue
		}

		// Rule 4a: Query time field must match rollup.time.field.
		if (query.time !== rollup.time.field) continue

		// Rule 3: Timezone soundness (fail-closed).
		const rollupTz = await resolveRollupTimezone(rollup, tenant)
		if (!rollupTz) continue
		const tzMatches = rollupTz === queryTimezone
		if (!tzMatches) {
			if (
				typeof rollup.time.timezone === 'function' ||
				rollup.time.grain !== 'hour' ||
				rollup.time.columnType === 'date' ||
				period === null
			) {
				continue
			}
			if (
				!hasWholeHourOffsets(rollupTz, period) ||
				!hasWholeHourOffsets(queryTimezone, period)
			) {
				continue
			}
			if (
				previous !== null &&
				(!hasWholeHourOffsets(rollupTz, previous) ||
					!hasWholeHourOffsets(queryTimezone, previous))
			) {
				continue
			}
		}

		// Rule 4b: Period & comparison boundary alignment in rollupTz.
		if (
			period !== null &&
			!isPeriodAlignedToGrain(period, rollup.time.grain, rollupTz)
		) {
			continue
		}
		if (
			previous !== null &&
			!isPeriodAlignedToGrain(previous, rollup.time.grain, rollupTz)
		) {
			continue
		}

		// Rule 4c & 6: All grouped/filtered dimensions covered & aligned.
		let dimsOk = true
		for (const dimKey of usedDimKeys) {
			const dim = dataset.dimensions[dimKey]
			if (!dim || dimensionHasMinutesAgoOrExists(dim)) {
				dimsOk = false
				break
			}
			if (dim.kind === 'timeBucket') {
				if (
					dim.time !== rollup.time.field ||
					!grainNests(rollup.time.grain, dim.unit)
				) {
					dimsOk = false
					break
				}
			} else if (dim.kind === 'timePart') {
				if (dim.time !== rollup.time.field) {
					dimsOk = false
					break
				}
				if (dim.part === 'hour' && rollup.time.grain !== 'hour') {
					dimsOk = false
					break
				}
				if (dim.part === 'isodow' && !grainNests(rollup.time.grain, 'day')) {
					dimsOk = false
					break
				}
			} else {
				if (!(dimKey in rollup.dimensions)) {
					dimsOk = false
					break
				}
			}
		}
		if (!dimsOk) continue

		// Rule 4d: Time filter bounds align to rollup grain in rollupTz.
		let filtersOk = true
		for (const filter of query.filters) {
			const dim = dataset.dimensions[filter.dimension]
			if (dim?.kind !== 'timeBucket') continue
			if (filter.op === 'between') {
				if (filter.from !== undefined) {
					const b = bucketFilterBound(
						String(filter.from),
						dim.unit,
						'>=',
						queryTimezone
					)
					if (!isInstantAlignedToGrain(b.at, rollup.time.grain, rollupTz)) {
						filtersOk = false
						break
					}
				}
				if (filter.to !== undefined) {
					const b = bucketFilterBound(
						String(filter.to),
						dim.unit,
						'<=',
						queryTimezone
					)
					if (!isInstantAlignedToGrain(b.at, rollup.time.grain, rollupTz)) {
						filtersOk = false
						break
					}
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
				const b = bucketFilterBound(
					String(filter.value),
					dim.unit,
					sqlOp,
					queryTimezone
				)
				if (!isInstantAlignedToGrain(b.at, rollup.time.grain, rollupTz)) {
					filtersOk = false
					break
				}
			} else if (filter.op === 'in' || filter.op === 'notIn') {
				for (const val of filter.values) {
					const lo = bucketFilterBound(
						String(val),
						dim.unit,
						'>=',
						queryTimezone
					)
					const hi = bucketFilterBound(
						String(val),
						dim.unit,
						'<=',
						queryTimezone
					)
					if (
						!isInstantAlignedToGrain(lo.at, rollup.time.grain, rollupTz) ||
						!isInstantAlignedToGrain(hi.at, rollup.time.grain, rollupTz)
					) {
						filtersOk = false
						break
					}
				}
				if (!filtersOk) break
			}
		}
		if (!filtersOk) continue

		// Rule 5: All leaf measures mapped in rollup.measures.
		let measuresOk = true
		for (const mKey of leafMeasures) {
			if (!(mKey in rollup.measures)) {
				measuresOk = false
				break
			}
			const baseMeasure = dataset.measures[mKey]
			// Filtered money measures on a currencyColumn dataset need their `where`
			// rewritable onto rollup group-key dimensions so currency checks stay sound.
			if (
				needsMoneyCurrencyCol &&
				baseMeasure?.kind === 'aggregate' &&
				baseMeasure.result === 'money' &&
				baseMeasure.node.where !== null
			) {
				if (
					rewriteColumnNodes(baseMeasure.node.where, rollup.dimensionColMap) ===
					null
				) {
					measuresOk = false
					break
				}
			}
		}
		if (!measuresOk) continue

		// Rule 7: Scopes & currencyColumn.
		let rewrittenRowScope: ExprNode | null = null
		if (rowScope !== null) {
			rewrittenRowScope = rewriteColumnNodes(rowScope, rollup.scopeColMap)
			if (rewrittenRowScope === null) continue
		}
		if (!rollup.preScoped && dataset.scope !== null) {
			if (hasMinutesAgo(dataset.scope) || hasExists(dataset.scope)) continue
			if (rewriteColumnNodes(dataset.scope, rollup.scopeColMap) === null) {
				continue
			}
		}
		if (needsMoneyCurrencyCol && dataset.currencyColumn !== null) {
			if (
				rewriteColumnNodes(dataset.currencyColumn, rollup.scopeColMap) === null
			) {
				continue
			}
		}

		// Rule 1: Optional sync or async `eligible` hook.
		if (rollup.eligible) {
			const ok = await rollup.eligible({
				period,
				timezone: queryTimezone,
				tenant,
				now
			})
			if (!ok) continue
		}

		candidates.push({ rollup, index, rewrittenRowScope })
	}

	if (candidates.length === 0) return null

	candidates.sort((a, b) => {
		if (a.rollup.priority !== b.rollup.priority) {
			return b.rollup.priority - a.rollup.priority
		}
		const grainDiff =
			GRAINS.indexOf(b.rollup.time.grain) - GRAINS.indexOf(a.rollup.time.grain)
		if (grainDiff !== 0) return grainDiff
		const dimDiff =
			Object.keys(a.rollup.dimensions).length -
			Object.keys(b.rollup.dimensions).length
		if (dimDiff !== 0) return dimDiff
		return a.index - b.index
	})

	const winner = candidates[0]
	if (!winner) return null

	return {
		rollup: winner.rollup,
		dataset: materializeRollupDataset(dataset, winner.rollup),
		rowScope: winner.rewrittenRowScope
	}
}

/**
 * Builds a synthetic `AnyDataset` view routed onto `rollup.from`, rewriting measures, dimensions,
 * time field, scope, and currency column so the existing SQL planner compiles unchanged.
 */
export function materializeRollupDataset(
	dataset: AnyDataset,
	rollup: AnyRollup
): AnyDataset {
	const baseTimeField = dataset.time[rollup.time.field]
	const time = baseTimeField
		? {
				[rollup.time.field]: {
					column: rollup.time.column,
					label: baseTimeField.label,
					columnType: rollup.time.columnType
				}
			}
		: {}

	const scope =
		rollup.preScoped || !dataset.scope
			? null
			: rewriteColumnNodes(dataset.scope, rollup.scopeColMap)

	const currencyColumn = dataset.currencyColumn
		? rewriteColumnNodes(dataset.currencyColumn, rollup.scopeColMap)
		: null

	const measures: Record<string, AnyMeasure> = {}
	for (const [mKey, baseMeasure] of Object.entries(dataset.measures)) {
		const mapped = rollup.measures[mKey]
		if (!mapped) {
			measures[mKey] = baseMeasure
			continue
		}
		if (baseMeasure.kind === 'aggregate') {
			let rollupNode: ExprNode
			const fn = baseMeasure.node.fn
			if (mapped.kind === 'column') {
				if (fn === 'count') {
					rollupNode = {
						kind: 'coalesce',
						items: [
							{ kind: 'aggregate', fn: 'sum', arg: mapped.node, where: null },
							{ kind: 'param', value: 0 }
						]
					}
				} else if (fn === 'sum' || fn === 'min' || fn === 'max') {
					rollupNode = {
						kind: 'aggregate',
						fn,
						arg: mapped.node,
						where: null
					}
				} else {
					rollupNode = baseMeasure.node
				}
			} else if (mapped.kind === 'avg') {
				rollupNode = {
					kind: 'arithmetic',
					op: '/',
					left: { kind: 'aggregate', fn: 'sum', arg: mapped.sum, where: null },
					right: {
						kind: 'aggregate',
						fn: 'sum',
						arg: mapped.count,
						where: null
					}
				}
			} else {
				rollupNode = baseMeasure.node
			}
			const rewrittenWhere =
				baseMeasure.node.where !== null
					? rewriteColumnNodes(baseMeasure.node.where, rollup.dimensionColMap)
					: null
			measures[mKey] = {
				...baseMeasure,
				node: {
					...baseMeasure.node,
					where: rewrittenWhere
				},
				rollupNode
			}
		} else if (baseMeasure.kind === 'share' && mapped.kind === 'share') {
			const rollupNode: ExprNode = {
				kind: 'arithmetic',
				op: '/',
				left: {
					kind: 'aggregate',
					fn: 'sum',
					arg: mapped.numerator,
					where: null
				},
				right: {
					kind: 'aggregate',
					fn: 'sum',
					arg: mapped.denominator,
					where: null
				}
			}
			measures[mKey] = {
				...baseMeasure,
				rollupNode
			}
		} else {
			measures[mKey] = baseMeasure
		}
	}

	const dimensions: Record<string, AnyDimension> = {}
	for (const [dimKey, baseDim] of Object.entries(dataset.dimensions)) {
		if (dimKey in rollup.dimensions) {
			const mapped = rollup.dimensions[dimKey]
			if (!mapped) continue
			if (baseDim.kind === 'relation' && mapped.kind === 'relation') {
				dimensions[dimKey] = {
					...baseDim,
					key: mapped.key,
					name: mapped.name
				}
			} else if (
				(baseDim.kind === 'enum' || baseDim.kind === 'number') &&
				mapped.kind === 'column'
			) {
				dimensions[dimKey] = {
					...baseDim,
					expr: mapped.node
				}
			} else {
				dimensions[dimKey] = baseDim
			}
		} else if (
			(baseDim.kind === 'timeBucket' || baseDim.kind === 'timePart') &&
			baseDim.time === rollup.time.field
		) {
			dimensions[dimKey] = baseDim
		}
	}

	return {
		...dataset,
		from: rollup.from,
		tenantColumn: rollup.tenantColumn,
		currencyColumn,
		scope,
		time,
		measures,
		dimensions,
		rows: null,
		rollups: undefined
	}
}
