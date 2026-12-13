import type {
	AggregateMeasure,
	AnyDataset,
	AnyDimension,
	AnyMeasure,
	EnumDimension,
	HasTenantColumn,
	NumberDimension,
	RelationDimension,
	ShareMeasure,
	TimeField
} from './dataset.js'
import {
	type ColumnMapping,
	type ColumnNode,
	AGGREGATES,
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
	bucketBounds,
	bucketFilterBounds,
	fieldZone,
	measureNode,
	sqlMeasures,
	timeFieldOf
} from './plan.js'
import type { DatasetTimeKey } from './query.js'
import { ownValue, setEntry } from './records.js'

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
				: [Fn] extends ['countDistinct' | 'approxCountDistinct']
					? /**
						 * The rollup column holding the distinct key itself. The rollup must have a row
						 * per key in each of its groups (its grain includes the key), so counting the
						 * distinct values of the column counts the base table's.
						 */
						RollupDistinctMapping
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

/** A distinct count's key column on a rollup table. */
export type RollupDistinctMapping = Expr<'string' | 'number'>

export type CompiledRollupMeasure =
	| { readonly kind: 'column'; readonly node: ExprNode }
	| { readonly kind: 'distinct'; readonly key: ExprNode }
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
	const timeField = ownValue(dataset.time, spec.time.field)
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
	// A day-grain field's rows are its timezone's days: a rollup can only regroup those.
	if (timeField.grain === 'day') {
		if (spec.time.grain === 'hour') {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: time field "${spec.time.field}" holds whole days, so grain "hour" is impossible`
			)
		}
		if (spec.time.timezone !== timeField.timezone) {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: time field "${spec.time.field}" holds days in ${timeField.timezone}, so the rollup must be bucketed in ${timeField.timezone} too`
			)
		}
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
		const baseDim = ownValue(dataset.dimensions, dimKey)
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
			setEntry(dimensions, dimKey, {
				kind: 'relation',
				key: rel.key.node,
				name: rel.name.node
			})
			addMapping(dimMappings, baseDim.key, rel.key.node)
			addMapping(dimMappings, baseDim.name, rel.name.node)
		} else if (baseDim.kind === 'enum' || baseDim.kind === 'number') {
			if (!(mapping instanceof Expr)) {
				throw new Error(
					`Rollup ${spec.key} on ${dataset.key}: dimension "${dimKey}" must map to an Expr`
				)
			}
			setEntry(dimensions, dimKey, { kind: 'column', node: mapping.node })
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
		const baseMeasure = ownValue(dataset.measures, mKey)
		if (!baseMeasure) {
			throw new Error(
				`Rollup ${spec.key} on ${dataset.key}: unknown measure "${mKey}"`
			)
		}
		if (baseMeasure.kind === 'aggregate') {
			const fn = baseMeasure.node.fn
			if (AGGREGATES[fn].additive) {
				if (!(mapping instanceof Expr)) {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: measure "${mKey}" (${fn}) must map to an Expr`
					)
				}
				setEntry(measures, mKey, { kind: 'column', node: mapping.node })
			} else if (fn === 'avg') {
				const avg = mapping as { sum?: Expr<SqlType>; count?: Expr<SqlType> }
				if (!(avg?.sum instanceof Expr) || !(avg?.count instanceof Expr)) {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: avg measure "${mKey}" must map { sum, count }`
					)
				}
				setEntry(measures, mKey, {
					kind: 'avg',
					sum: avg.sum.node,
					count: avg.count.node
				})
			} else if (fn === 'countDistinct' || fn === 'approxCountDistinct') {
				const key = baseMeasure.node.arg
				if (!(mapping instanceof Expr) || mapping.node.kind !== 'column') {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: ${fn} measure "${mKey}" must map to the rollup column holding its key`
					)
				}
				if (key?.kind !== 'column') {
					throw new Error(
						`Rollup ${spec.key} on ${dataset.key}: ${fn} measure "${mKey}" counts an expression, not a column, so no rollup column holds its key`
					)
				}
				setEntry(measures, mKey, { kind: 'distinct', key: mapping.node })
				// The key is a column of the rollup: filters and scopes on it rewrite onto it.
				addMapping(dimMappings, key, mapping.node)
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
			setEntry(measures, mKey, {
				kind: 'share',
				numerator: share.numerator.node,
				denominator: share.denominator.node
			})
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

/** A relative time or a correlated subquery, which a rollup's pre-aggregated rows cannot answer. */
function unservable(node: ExprNode | null | undefined): boolean {
	return Boolean(
		node &&
			someNode(
				node,
				(inner) => inner.kind === 'minutesAgo' || inner.kind === 'exists'
			)
	)
}

/** True when `instant` falls on an exact boundary of `grain` in `timezone`. */
function isInstantAlignedToGrain(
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

/** The zone `rollup` was bucketed in for `tenant`, or null when tenants differ or have none. */
export async function resolveRollupTimezone(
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

function unservableDimension(dim: AnyDimension): boolean {
	switch (dim.kind) {
		case 'enum':
		case 'computed':
		case 'number':
			return unservable(dim.expr)
		case 'relation':
			return unservable(dim.key) || unservable(dim.name)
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
		query.sort && Object.hasOwn(dataset.measures, query.sort.by)
			? query.sort.by
			: undefined
	// A sorted derived measure is computed from its leaves, which the rollup maps.
	const leafMeasures = sqlMeasures(
		dataset,
		query.measures,
		groupedSortBy,
		true
	).filter((mKey) => {
		const kind = dataset.measures[mKey]?.kind
		return kind === 'aggregate' || kind === 'share'
	})
	const needsMoneyCurrencyCol =
		dataset.currencyColumn !== null &&
		!singleCurrencyFromCtx &&
		leafMeasures.some((mKey) => dataset.measures[mKey]?.result === 'money')

	if (leafMeasures.some((mKey) => unservable(measureNode(dataset, mKey)))) {
		return null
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
		// A day-grain field reads its own timezone's days, whatever the caller's.
		const zone = fieldZone(timeFieldOf(dataset, query.time), queryTimezone)

		// Rule 3: Timezone soundness (fail-closed).
		const rollupTz = await resolveRollupTimezone(rollup, tenant)
		if (!rollupTz) continue
		const tzMatches = rollupTz === zone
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
				!hasWholeHourOffsets(zone, period)
			) {
				continue
			}
			if (
				previous !== null &&
				(!hasWholeHourOffsets(rollupTz, previous) ||
					!hasWholeHourOffsets(zone, previous))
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
		const { grain } = rollup.time
		const dimsOk = [...usedDimKeys].every((dimKey) => {
			const dim = ownValue(dataset.dimensions, dimKey)
			if (!dim || unservableDimension(dim)) return false
			switch (dim.kind) {
				case 'timeBucket':
					return dim.time === rollup.time.field && grainNests(grain, dim.unit)
				case 'timePart':
					return (
						dim.time === rollup.time.field &&
						grainNests(grain, dim.part === 'hour' ? 'hour' : 'day')
					)
				default:
					return Object.hasOwn(rollup.dimensions, dimKey)
			}
		})
		if (!dimsOk) continue

		// Rule 4d: Time filter bounds align to rollup grain in rollupTz.
		const filtersOk = query.filters.every((filter) => {
			const dim = dataset.dimensions[filter.dimension]
			if (dim?.kind !== 'timeBucket') return true
			const dimZone = fieldZone(timeFieldOf(dataset, dim.time), queryTimezone)
			const bounds =
				filter.op === 'in' || filter.op === 'notIn'
					? filter.values.flatMap((value) =>
							bucketBounds(value, dim.unit, dimZone)
						)
					: bucketFilterBounds(filter, dim.unit, dimZone)
			return bounds.every(({ at }) =>
				isInstantAlignedToGrain(at, grain, rollupTz)
			)
		})
		if (!filtersOk) continue

		// Rule 5: All leaf measures mapped in rollup.measures. Filtered money measures on a
		// currencyColumn dataset need their `where` rewritable onto rollup group-key
		// dimensions so currency checks stay sound.
		const measuresOk = leafMeasures.every((mKey) => {
			const mapped = ownValue(rollup.measures, mKey)
			if (!mapped) return false
			const baseMeasure = ownValue(dataset.measures, mKey)
			// A distinct count re-applies its condition to the rollup's rows.
			if (
				mapped.kind === 'distinct' &&
				baseMeasure?.kind === 'aggregate' &&
				baseMeasure.node.where !== null &&
				rewriteColumnNodes(baseMeasure.node.where, rollup.scopeColMap) === null
			) {
				return false
			}
			return !(
				needsMoneyCurrencyCol &&
				baseMeasure?.kind === 'aggregate' &&
				baseMeasure.result === 'money' &&
				baseMeasure.node.where !== null &&
				rewriteColumnNodes(baseMeasure.node.where, rollup.dimensionColMap) ===
					null
			)
		})
		if (!measuresOk) continue

		// Rule 7: Scopes & currencyColumn.
		let rewrittenRowScope: ExprNode | null = null
		if (rowScope !== null) {
			rewrittenRowScope = rewriteColumnNodes(rowScope, rollup.scopeColMap)
			if (rewrittenRowScope === null) continue
		}
		if (!rollup.preScoped && dataset.scope !== null) {
			if (
				unservable(dataset.scope) ||
				rewriteColumnNodes(dataset.scope, rollup.scopeColMap) === null
			) {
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

const sumOf = (arg: ExprNode): ExprNode => ({
	kind: 'aggregate',
	fn: 'sum',
	arg,
	where: null
})

/** A measure re-aggregated from a rollup's columns: counts sum (never null), averages divide. */
function rollupNodeOf(
	base: AnyMeasure,
	mapped: CompiledRollupMeasure,
	where?: ExprNode | null
): ExprNode {
	switch (mapped.kind) {
		case 'avg':
			return {
				kind: 'arithmetic',
				op: '/',
				left: sumOf(mapped.sum),
				right: sumOf(mapped.count)
			}
		case 'share':
			return {
				kind: 'arithmetic',
				op: '/',
				left: sumOf(mapped.numerator),
				right: sumOf(mapped.denominator)
			}
		case 'distinct':
			return {
				kind: 'aggregate',
				fn: base.kind === 'aggregate' ? base.node.fn : 'countDistinct',
				arg: mapped.key,
				where: where ?? null
			}
		case 'column': {
			const fn = base.kind === 'aggregate' ? base.node.fn : 'sum'
			return fn === 'count'
				? {
						kind: 'coalesce',
						items: [sumOf(mapped.node), { kind: 'param', value: 0 }]
					}
				: { kind: 'aggregate', fn, arg: mapped.node, where: null }
		}
	}
}

const materializedRollupCache = new WeakMap<
	AnyDataset,
	WeakMap<AnyRollup, AnyDataset>
>()

/**
 * Builds a synthetic `AnyDataset` view routed onto `rollup.from`, rewriting measures, dimensions,
 * time field, scope, and currency column so the existing SQL planner compiles unchanged.
 * Memoized per `(dataset, rollup)` so downstream dataset WeakMap caches hit across queries.
 */
export function materializeRollupDataset(
	dataset: AnyDataset,
	rollup: AnyRollup
): AnyDataset {
	let byRollup = materializedRollupCache.get(dataset)
	const cached = byRollup?.get(rollup)
	if (cached) return cached
	const measures: Record<string, AnyMeasure> = {}
	for (const [mKey, base] of Object.entries(dataset.measures)) {
		const mapped = ownValue(rollup.measures, mKey)
		// `defineRollup` maps only aggregates and shares.
		if (!mapped || (base.kind !== 'aggregate' && base.kind !== 'share')) {
			setEntry(measures, mKey, base)
		} else if (base.kind === 'aggregate') {
			const where =
				base.node.where &&
				rewriteColumnNodes(
					base.node.where,
					mapped.kind === 'distinct'
						? rollup.scopeColMap
						: rollup.dimensionColMap
				)
			setEntry(measures, mKey, {
				...base,
				node: { ...base.node, where },
				rollupNode: rollupNodeOf(base, mapped, where)
			})
		} else {
			setEntry(measures, mKey, {
				...base,
				rollupNode: rollupNodeOf(base, mapped)
			})
		}
	}

	const dimensions: Record<string, AnyDimension> = {}
	for (const [dimKey, base] of Object.entries(dataset.dimensions)) {
		const mapped = ownValue(rollup.dimensions, dimKey)
		if (mapped?.kind === 'relation' && base.kind === 'relation') {
			setEntry(dimensions, dimKey, {
				...base,
				key: mapped.key,
				name: mapped.name
			})
		} else if (
			mapped?.kind === 'column' &&
			(base.kind === 'enum' || base.kind === 'number')
		) {
			setEntry(dimensions, dimKey, { ...base, expr: mapped.node })
		} else if (
			(base.kind === 'timeBucket' || base.kind === 'timePart') &&
			base.time === rollup.time.field
		) {
			setEntry(dimensions, dimKey, base)
		}
	}

	const materialized: AnyDataset = {
		...dataset,
		from: rollup.from,
		tenantColumn: rollup.tenantColumn,
		currencyColumn:
			dataset.currencyColumn &&
			rewriteColumnNodes(dataset.currencyColumn, rollup.scopeColMap),
		scope:
			rollup.preScoped || !dataset.scope
				? null
				: rewriteColumnNodes(dataset.scope, rollup.scopeColMap),
		time: {
			[rollup.time.field]: {
				...dayGrainOf(timeFieldOf(dataset, rollup.time.field)),
				column: rollup.time.column,
				label: timeFieldOf(dataset, rollup.time.field).label,
				columnType: rollup.time.columnType
			}
		},
		measures,
		dimensions,
		rows: null,
		rollups: undefined
	}
	if (!byRollup) {
		byRollup = new WeakMap()
		materializedRollupCache.set(dataset, byRollup)
	}
	byRollup.set(rollup, materialized)
	return materialized
}

/** A day-grain field's grain and timezone, which a rollup over it keeps. */
function dayGrainOf(field: TimeField): Pick<TimeField, 'grain' | 'timezone'> {
	return field.grain ? { grain: field.grain, timezone: field.timezone } : {}
}
