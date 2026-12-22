import { z } from 'zod'
import {
	COMPARISON_PART_ALIAS,
	type CompiledStatement,
	type Dialect,
	GROUPING_MASK_ALIAS,
	type SelectStatement
} from './compile.js'
import { currentBatchScope } from './context.js'
import {
	type AnyDataset,
	type AnyDimension,
	type AnyMeasure,
	type AnyRowColumn,
	type CurrencyMarker,
	type Dataset,
	type DimensionValue,
	type MeasureResult,
	type MeasureValue,
	type MoneyUnit,
	type ResolvedMeasure,
	type RowsMarker,
	type SqlMeasureKey,
	type TimeField,
	validateExprColumns
} from './dataset.js'
import { Expr, type ExprNode, type SqlType } from './expr.js'
import {
	COMPARISON_MODES,
	type IsoDate,
	MAX_PERIOD_DAYS,
	PERIOD_PRESETS,
	type PeriodInput,
	PeriodError,
	type ResolvedPeriod,
	comparisonPeriod,
	isValidTimezone,
	resolvePeriod
} from './period.js'
import {
	type NormalizedFilter,
	type NormalizedQuery,
	type ParsedQuery,
	type PlanContext,
	type PlanRowsOptions,
	ROW_COUNT,
	ROW_CURRENCY_ALIAS,
	type Tenant,
	type TenantId,
	allRows,
	allTenants,
	canRollupTotals,
	columnAlias,
	currencyCarrierMap,
	decodeKey,
	dimensionOf,
	filterNode,
	isOnePass,
	isRollupAdditive,
	isUnsatisfiable,
	maxPossibleGroups,
	measureOf,
	moneyLeafMeasures,
	needsRollupHelpers,
	needsTotals,
	normalizeQuery,
	planComparison,
	planComparisonUnion,
	planGroupingSets,
	lookupHasWindow,
	planLookup,
	planQuery,
	planRows,
	previousRow,
	resolvedSort,
	periodOnField,
	perDayValues,
	resultNotes,
	rollupRawTotals,
	shapeMeasures,
	shapeRows,
	sortRawRows,
	sqlMeasures,
	withComment,
	withPartitionBounds
} from './plan.js'
import {
	type BatchBackpressure,
	BatchPlanner,
	type BatchRequest,
	type BatchSlot,
	splitGroupedComparisonRows
} from './planner.js'
import { materializeRollupDataset, selectRollup } from './rollup.js'
import {
	type DatasetFilter,
	type DatasetQuery,
	type DatasetResult,
	type DefaultQueryCaps,
	type FilterableKey,
	type GroupableKey,
	type GroupingSetResult,
	type IsUnion,
	type TimeFilterValue,
	type SkippedFilter,
	ISO_HOUR_RE,
	MAX_GROUPING_SETS,
	MAX_GROUPING_SET_COLUMNS,
	type QueryCaps,
	type QueryResult,
	type QueryRules,
	type ResultFields,
	type ResultOf,
	type ResultPeriod,
	type ResultWithoutTotals,
	MAX_GROUP_BY,
	MAX_LIMIT,
	MAX_MEASURES,
	buildPeriodSchema,
	describePeriod,
	buildQuerySchema,
	datasetResultSchema
} from './query.js'

import {
	type AnalyticsTracer,
	type AnalyticsTracing,
	type ContextDispatcher,
	type OtelSpanContextLike,
	type OtelSpanLike,
	type StatementTraceMeta,
	createContextDispatcher,
	createTracing,
	linkSpan,
	spanContextOf
} from './otel.js'
import { History } from './history.js'
import { setEntry } from './records.js'
import { minorUnitsOf } from './shapes.js'
import { type Shared, createTimeoutSignal, pushTo, share } from './share.js'
import { didYouMeanSuffix } from './suggest.js'

/** Internal channel for `metrics.ts` to observe cache hit/miss on `analytics.query`. */
export const ON_CACHE_STATUS: unique symbol = Symbol('measurr.onCacheStatus')

/** Internal channel for `handler.ts` and `metrics.ts` to reuse `createAnalytics({ tracer })`. */
export const TRACING: unique symbol = Symbol('measurr.tracing')

export function tracingOf<Ctx = unknown>(
	analytics: unknown
): AnalyticsTracing<Ctx> | null {
	if (typeof analytics !== 'object' || analytics === null) return null
	return (
		(analytics as { [TRACING]?: AnalyticsTracing<Ctx> | null })[TRACING] ?? null
	)
}

export type Row = Record<string, unknown>

export type SourceExecuteOptions = {
	readonly signal?: AbortSignal | undefined
	/** The resolved tenant scope for this statement (useful for multi-tenant API row sources). */
	readonly tenant?: Tenant | undefined
	/** Shared identity token for all statements in one query or dashboard batch. */
	readonly batch?: object | undefined
	/** Skip reading cross-request TTL caches (still shares fresh loads within the same batch). */
	readonly bypassCache?: boolean | undefined
	/** Call with what the database says about the statement; `onStatement` hears it. */
	readonly report?: ((stats: StatementStats) => void) | undefined
}

/** What a source can say about a statement it ran, for `onStatement`. */
export type StatementStats = {
	/** Bytes the database read: what a warehouse such as BigQuery bills by. */
	readonly bytesProcessed?: number | undefined
	/** Whether the database's own result cache answered (not measurr's `cache`). */
	readonly cached?: boolean | undefined
	/** The database's id for the statement, such as a BigQuery job id. */
	readonly id?: string | undefined
}

/** A database: a dialect to compile with and a function that runs the compiled SQL. */
export type AnalyticsSource = {
	readonly dialect: Dialect
	/**
	 * Runs one read-only statement and returns its rows as plain objects. `signal` aborts when
	 * the caller gives up (a closed stream), so a driver that supports it can cancel.
	 */
	execute(
		statement: CompiledStatement,
		options?: SourceExecuteOptions
	): Promise<readonly Row[]>
}

/** Per call: cancellation, timeout, cache bypass, metric tag and statement batching. */
export type QueryOptions = {
	/** Aborting rejects the query with the signal's reason and stops its statements. */
	signal?: AbortSignal | undefined
	/** Per-call timeout in milliseconds; aborts statements with a TimeoutError when exceeded. */
	timeoutMs?: number | undefined
	/** Skip reading the cache and in-flight deduplication; still writes the fresh result back. */
	bypassCache?: boolean | undefined
	/** The metric the query runs for; `onQuery` and the cache hear it. */
	metric?: string | undefined
	/**
	 * Queries started together with the same batch share statements: ungrouped queries that count
	 * the same rows, and grouped one-pass queries with identical grouping, sort, limit, filters,
	 * period and tenant scope, are read once with the measures of all of them. From `analytics.batch()`.
	 */
	batch?: QueryBatch | undefined
	/** Set `false` to bypass declarative rollups and query the base dataset table directly (also bypasses cache). */
	useRollups?: boolean | undefined
}

declare const batchBrand: unique symbol

/**
 * Queries that run together and share statements. `queryBatch`, `streamBatch` and the metric
 * registry make one per call; make your own with `analytics.batch()` for queries you start
 * yourself, and start them in the same tick.
 */
export type QueryBatch = { readonly [batchBrand]: true }

export type AnalyticsErrorCode =
	| 'invalid_query'
	| 'forbidden'
	| 'missing_tenant'
	| 'missing_row_scope'
	| 'invalid_timezone'
	| 'invalid_period'
	| 'unknown_value'
	| 'mixed_currency'

/** What `details` holds for each error code. */
export type AnalyticsErrorDetails = {
	/** The schema's issues, for a model to fix its query. */
	invalid_query: readonly z.core.$ZodIssue[]
	forbidden: undefined
	missing_tenant: undefined
	missing_row_scope: undefined
	invalid_timezone: undefined
	invalid_period: undefined
	/** The values that matched nothing, and the values that exist. */
	unknown_value: {
		dimension: string
		unknown: string[]
		valid: { key: string; label: string }[]
	}
	/** Which money measure encountered mixed or missing currencies, and the conflicting codes. */
	mixed_currency: {
		measure: string
		currencies: string[]
	}
}

export class AnalyticsError<
	C extends AnalyticsErrorCode = AnalyticsErrorCode
> extends Error {
	override readonly name = 'AnalyticsError'
	readonly details: AnalyticsErrorDetails[C]

	constructor(
		readonly code: C,
		message: string,
		...[details]: AnalyticsErrorDetails[C] extends undefined
			? []
			: [details: AnalyticsErrorDetails[C]]
	) {
		super(message)
		this.details = details as AnalyticsErrorDetails[C]
	}
}

/** An `invalid_query` error without schema issues. */
function invalidQuery(message: string): AnalyticsError<'invalid_query'> {
	return new AnalyticsError('invalid_query', message, [])
}

/** One `AnalyticsError` type per code, so checking `code` narrows `details`. */
export type AnalyticsErrorOf<
	C extends AnalyticsErrorCode = AnalyticsErrorCode
> = C extends AnalyticsErrorCode ? AnalyticsError<C> : never

/**
 * Whether `error` is an `AnalyticsError` (with `code`, when given). The result narrows by
 * code: `if (isAnalyticsError(error, 'unknown_value')) error.details.valid`.
 */
export function isAnalyticsError<
	C extends AnalyticsErrorCode = AnalyticsErrorCode
>(error: unknown, code?: C): error is AnalyticsErrorOf<C> {
	return (
		error instanceof AnalyticsError &&
		(code === undefined || error.code === code)
	)
}

/** What `onQuery` hears about each `analytics.query` or `analytics.rows` call. Narrow on `outcome` for `error`. */
export type AnalyticsQueryEvent<Key extends string = string> = {
	/** The dataset asked for; null when the input named no known dataset. */
	dataset: Key | null
	/** `'rows'` for drill-down `analytics.rows` calls; omitted for aggregate `analytics.query` calls. */
	kind?: 'query' | 'rows' | undefined
	/** The metric the query ran for, when a metric registry ran it. */
	metric?: string
	/** The declarative rollup key used to serve the query, when routed to a rollup table. */
	rollup?: string | undefined
	durationMs: number
	/** Rows returned; 0 on error. */
	rows: number
	/** Whether `cache` answered the query; absent without a cache or when it never got that far. */
	cache?: 'hit' | 'miss'
} & (
	| { outcome: 'success'; error?: undefined }
	| { outcome: 'error'; error: unknown }
)

/**
 * What `onStatement` hears about each statement a source runs: a query's, a batch's shared one
 * or a label lookup's. A statement shared by several queries is heard once.
 */
export type AnalyticsStatementEvent<Key extends string = string> = {
	dataset: Key
	/** The source's name in `createAnalytics({ sources })`. */
	source: string
	durationMs: number
	/** Rows returned; 0 on error. */
	rows: number
	/** What the source reported, if it reports anything (`bigquerySource` does). */
	stats?: StatementStats
} & (
	| { outcome: 'success'; error?: undefined }
	| { outcome: 'error'; error: unknown }
)

/** Extracts the drill-down row-columns map of dataset `D`, or an empty record if none declared. */
export type RowColumnsOf<D> =
	D extends RowsMarker<infer RC>
		? [keyof RC] extends [never]
			? Record<never, never>
			: RC
		: Record<never, never>

/** Drill-down column keys of dataset `D`. */
export type RowColumnKey<D> = keyof RowColumnsOf<D> & string

/** The measure, dimension and row-column keys of a dataset (of any dataset, for a union). */
export type FieldKey<D> =
	| (D extends Dataset<string, infer M, infer Dm>
			? keyof (M & Dm) & string
			: never)
	| RowColumnKey<D>

type DirectAccess<Field> = NonNullable<
	Field extends { readonly access: infer A } ? A : never
>

type MeasureAccess<
	M,
	K extends keyof M,
	Seen extends keyof M = never
> = K extends Seen
	? never
	:
			| DirectAccess<M[K]>
			| (M[K] extends {
					readonly kind: 'ratio'
					readonly numerator: infer A extends keyof M
					readonly denominator: infer B extends keyof M
			  }
					? MeasureAccess<M, A | B, Seen | K>
					: M[K] extends {
								readonly kind: 'formula'
								readonly refs: readonly (infer R extends keyof M)[]
							}
						? MeasureAccess<M, R, Seen | K>
						: M[K] extends {
									readonly kind: 'resolved'
									readonly uses: readonly (infer U extends keyof M)[]
								}
							? MeasureAccess<M, U, Seen | K>
							: M[K] extends {
										readonly kind: 'perDay'
										readonly of: infer O extends keyof M
										readonly per: infer P
									}
								? MeasureAccess<M, O | Extract<P, keyof M>, Seen | K>
								: never)

/**
 * The measure, dimension and row-column keys of `D` that require `authorizeField` (marked
 * directly with `access`, or a ratio/formula/resolved measure that depends on a marked measure).
 */
export type RestrictedFieldKey<D> =
	D extends Dataset<string, infer M, infer Dm>
		?
				| {
						[K in keyof M & string]: [MeasureAccess<M, K>] extends [never]
							? never
							: K
				  }[keyof M & string]
				| {
						[K in keyof Dm & string]: [DirectAccess<Dm[K]>] extends [never]
							? never
							: K
				  }[keyof Dm & string]
				| {
						[K in RowColumnKey<D>]: [DirectAccess<RowColumnsOf<D>[K]>] extends [
							never
						]
							? never
							: K
				  }[RowColumnKey<D>]
		: never

/** The access keys a dataset's measures, dimensions and row columns are marked with. */
export type AccessKey<D> =
	D extends Dataset<string, infer M, infer Dm>
		?
				| NonNullable<(M & Dm)[keyof (M & Dm)]['access']>
				| DirectAccess<RowColumnsOf<D>[RowColumnKey<D>]>
		: never

/** The resolved measures of a dataset. */
export type ResolvedKey<D> =
	D extends Dataset<string, infer M>
		? {
				[K in keyof M & string]: M[K] extends { kind: 'resolved' } ? K : never
			}[keyof M & string]
		: never

/** The values of the measures resolved measure `K` uses. */
type UsedValues<D, K> =
	D extends Dataset<string, infer M>
		? M[K & keyof M] extends ResolvedMeasure<MeasureResult, infer U>
			? { [Used in U & keyof M]: MeasureValue<M[Used]> }
			: never
		: never

type MeasureResultOf<D, K> =
	D extends Dataset<string, infer M>
		? M[K & keyof M] extends ResolvedMeasure<infer R>
			? R
			: MeasureResult
		: MeasureResult

type ResolvedSet<Name, Key> = {
	dimension: Name
	op: 'in' | 'notIn'
	values: Key[]
}

type ResolvedRange<Name, Value> =
	| {
			dimension: Name
			op: 'between'
			from?: Value | undefined
			to?: Value | undefined
	  }
	| { dimension: Name; op: 'gt' | 'gte' | 'lt' | 'lte'; value: Value }

/** Filters after open-dimension labels have been resolved to keys, typed per dimension of `Dm`. */
export type ResolvedFilter<Dm> = [string] extends [keyof Dm & string]
	? NormalizedFilter
	: {
			[Name in FilterableKey<Dm>]:
				| { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }
				| (Dm[Name] extends { category: 'closed'; keyType?: infer K }
						? ResolvedSet<Name, NonNullable<K>>
						: Dm[Name] extends { category: 'open'; keyType?: infer K }
							? ResolvedSet<
									Name,
									NonNullable<K> extends string | number
										? NonNullable<K>
										: string | number
								>
							: Dm[Name] extends { category: 'numeric' }
								? ResolvedRange<Name, number>
								: ResolvedRange<Name, TimeFilterValue<Dm[Name]>>)
		}[FilterableKey<Dm>]

type ResolverArgs<Ctx, Values, Dimensions, Group, Filter> = {
	/** One row per group, or a single row for an ungrouped query. */
	rows: readonly { dimensions: Dimensions; values: Values }[]
	/** The used measures over every row of the period, ungrouped. */
	totals: Values
	groupBy: readonly Group[]
	/** The query's filters, open-dimension labels already resolved to keys. */
	filters: readonly Filter[]
	/** The period being resolved: the query's, or its previous one. */
	period: ResultPeriod
	tenant: Tenant
	ctx: Ctx
}

/** What a resolver gets for one period of one query. */
export type ResolverInput<D, K, Ctx> =
	D extends Dataset<string, infer _M, infer Dm>
		? ResolverArgs<
				Ctx,
				UsedValues<D, K>,
				{ [G in keyof Dm]?: DimensionValue<Dm[G]> },
				GroupableKey<Dm>,
				ResolvedFilter<Dm>
			>
		: never

/** One value per row, in the same order, and one for the totals. Count measures cannot return null. */
export type ResolverOutput<R extends MeasureResult = MeasureResult> = [
	R
] extends ['count']
	? {
			rows: readonly number[]
			totals: number
		}
	: {
			rows: readonly (number | null)[]
			totals: number | null
		}

export type MeasureResolver<D, K, Ctx> = (
	input: ResolverInput<D, K, Ctx>
) =>
	| ResolverOutput<MeasureResultOf<D, K>>
	| Promise<ResolverOutput<MeasureResultOf<D, K>>>

/** The code for every resolved measure, by dataset and measure. */
export type AnalyticsResolvers<DS extends readonly AnyDataset[], Ctx> = {
	[D in DS[number] as [ResolvedKey<D>] extends [never] ? never : D['key']]: {
		[K in ResolvedKey<D>]: MeasureResolver<D, K, Ctx>
	}
}

/** True when `K` is a concrete literal union, not `never` and not wide `string` (generic `AnyDataset`). */
type HasConcreteKey<K> = [K] extends [never]
	? false
	: string extends K
		? false
		: true

type DuplicateKey<
	Items extends readonly { readonly key: string }[],
	Seen extends string = never
> = number extends Items['length']
	? never
	: Items extends readonly [
				infer Head extends { readonly key: string },
				...infer Tail extends readonly { readonly key: string }[]
			]
		? Head['key'] extends Seen
			? Head['key']
			: DuplicateKey<Tail, Seen | Head['key']>
		: never

type SourceNamesOf<DS extends readonly AnyDataset[]> = Exclude<
	DS[number]['source'],
	undefined
>

type RequiredSources<DS extends readonly AnyDataset[]> =
	HasConcreteKey<SourceNamesOf<DS>> extends true
		? { readonly [K in SourceNamesOf<DS>]: AnalyticsSource }
		: unknown

type CheckDefaultSource<
	DS extends readonly AnyDataset[],
	Sources
> = undefined extends DS[number]['source']
	? IsUnion<keyof Sources & string> extends true
		? HasConcreteKey<keyof Sources & string> extends true
			? {
					readonly datasets: {
						readonly [I in keyof DS]: DS[I] extends {
							readonly source: string
						}
							? DS[I]
							: DS[I] & { readonly source: keyof Sources & string }
					}
				}
			: unknown
		: unknown
	: unknown

type CheckDatasets<DS extends readonly AnyDataset[]> = DS extends readonly []
	? { readonly datasets: readonly [AnyDataset, ...AnyDataset[]] }
	: HasConcreteKey<DuplicateKey<DS>> extends true
		? { readonly duplicateDatasetKey: DuplicateKey<DS> }
		: unknown

type AuthorizeFieldKey<DS extends readonly AnyDataset[]> =
	HasConcreteKey<AccessKey<DS[number]>> extends true
		? RestrictedFieldKey<DS[number]>
		: FieldKey<DS[number]>

type AuthorizeFieldHook<DS extends readonly AnyDataset[], Ctx> = (
	dataset: DS[number],
	key: AuthorizeFieldKey<DS>,
	access: AccessKey<DS[number]>,
	ctx: Ctx
) => boolean | Promise<boolean>

type AuthorizeFieldOption<DS extends readonly AnyDataset[], Ctx> =
	HasConcreteKey<AccessKey<DS[number]>> extends true
		? {
				/**
				 * Whether `ctx` may use the measure or dimension `key` of `dataset`, which is marked
				 * with `access`. Required because at least one dataset marks a field with `access`.
				 */
				authorizeField: AuthorizeFieldHook<DS, Ctx>
			}
		: {
				/**
				 * Whether `ctx` may use the measure or dimension `key` of `dataset`, which is marked
				 * with `access`. Called only for marked fields, once per access key: a ratio also
				 * needs the access of the measures it divides. Required when any field is marked.
				 */
				authorizeField?: AuthorizeFieldHook<DS, Ctx> | undefined
			}

type ResolversOption<DS extends readonly AnyDataset[], Ctx> =
	HasConcreteKey<ResolvedKey<DS[number]>> extends true
		? {
				/**
				 * The code for `measure.resolved` measures, by dataset and measure key. Required
				 * because at least one dataset declares a resolved measure.
				 */
				resolvers: NoInfer<AnalyticsResolvers<DS, Ctx>>
			}
		: {
				/**
				 * The code for `measure.resolved` measures, by dataset and measure key: called once
				 * per period with the result rows and the values of the measures each one uses.
				 */
				resolvers?: NoInfer<AnalyticsResolvers<DS, Ctx>> | undefined
			}

/**
 * Returned by `createAnalytics({ currency })` when a caller spans multiple currencies (e.g. a
 * cross-currency admin view). Money aggregations without a per-row `currencyColumn` fail closed
 * with `AnalyticsError('mixed_currency')`.
 */
export const mixedCurrency: unique symbol = Symbol('measurr.mixedCurrency')

/**
 * Caller currency scope returned by `createAnalytics({ currency })`.
 * Fail-closed: `null`, `undefined`, `''` and empty arrays are rejected at compile time and runtime.
 */
export type CurrencyScope = string | readonly string[] | typeof mixedCurrency

type HasMoneyMeasure<D> =
	D extends Dataset<string, infer M>
		? [
				{
					[K in keyof M & string]: M[K] extends { readonly result: 'money' }
						? K
						: never
				}[keyof M & string]
			] extends [never]
			? false
			: true
		: false

type DatasetNeedsCurrency<D> = D extends unknown
	? HasMoneyMeasure<D> extends true
		? D extends CurrencyMarker<true>
			? false
			: true
		: false
	: never

type CurrencyOption<DS extends readonly AnyDataset[], Ctx> =
	true extends DatasetNeedsCurrency<DS[number]>
		? {
				/**
				 * Resolves the caller's currency scope (a single ISO 4217 code, a list of codes, or
				 * `mixedCurrency`). Required because at least one dataset declares a `money` measure
				 * without `currencyColumn`.
				 */
				currency: (ctx: Ctx) => CurrencyScope | Promise<CurrencyScope>
			}
		: {
				/**
				 * Optional caller currency scope (a single ISO 4217 code, a list of codes, or
				 * `mixedCurrency`). When set alongside `currencyColumn`, rows must agree with a
				 * single declared currency.
				 */
				currency?:
					| ((ctx: Ctx) => CurrencyScope | Promise<CurrencyScope>)
					| undefined
			}

/**
 * Per-caller row filter returned by `createAnalytics({ rowScope })`.
 * Fail-closed: return `allRows` explicitly for unrestricted callers; returning `null` or
 * `undefined` rejects with `AnalyticsError('missing_row_scope')`.
 */
export type RowScopeResult =
	| Expr<'boolean'>
	| {
			readonly where: Expr<'boolean'>
			/** Optional cache and batch discriminator; derived from the compiled predicate when omitted. */
			readonly cacheKey?: string | undefined
	  }
	| typeof allRows

/** Discrete (`closed` or `open`) dimension keys of dataset `D` that `listValues` accepts. */
export type ListableDimensionKey<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? {
				[K in keyof Dm & string]: Dm[K] extends { category: 'closed' | 'open' }
					? K
					: never
			}[keyof Dm & string]
		: never

type ListValueKey<D, DimKey extends string> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? Dm[DimKey] extends { keyType?: infer K }
			? NonNullable<K> extends string | number
				? NonNullable<K>
				: string | number
			: string | number
		: string | number

export type ListValuesOptions = {
	/** Case-insensitive substring filter against value labels and keys. */
	search?: string | undefined
	/** Maximum number of values to return (1..500). Defaults to 50. */
	limit?: number | undefined
	signal?: AbortSignal | undefined
	timeoutMs?: number | undefined
}

export type DimensionValueOption<K extends string | number = string | number> =
	{
		key: K
		label: string
	}

export type AnalyticsOptions<
	DS extends readonly AnyDataset[],
	Ctx,
	Sources extends Record<string, AnalyticsSource> = Record<
		string,
		AnalyticsSource
	>,
	MaxM extends number = typeof MAX_MEASURES,
	MaxG extends number = typeof MAX_GROUP_BY
> = {
	datasets: DS
	/** Databases by name; a dataset's `source` picks one, or the only one is used. */
	sources: Sources & RequiredSources<NoInfer<DS>>
	/**
	 * The tenant every query is scoped to, or a list of them (an empty list matches no rows).
	 * Queries without one (null, undefined, '', a list holding one of those) are refused.
	 * Return `allTenants` to drop the tenant filter, only for callers allowed to see every
	 * tenant's rows.
	 */
	tenant: (ctx: Ctx) => Tenant | null | undefined
	/**
	 * Optional secondary row-level security predicate applied to every query, `explain` and
	 * open-dimension lookup for `dataset` and `ctx`, in addition to `tenant(ctx)` and
	 * `dataset.scope`. Every column it reads must be reachable from `dataset.from`. Included
	 * in cache and statement-batch keys automatically. When a predicate is returned, open
	 * dimension lookups run against the scoped fact table so values outside the caller's scope
	 * are never disclosed.
	 */
	rowScope?:
		| ((
				dataset: DS[number],
				ctx: Ctx
		  ) => RowScopeResult | Promise<RowScopeResult>)
		| undefined
	/**
	 * Whether `ctx` may query `dataset`. Everything is allowed when omitted. It decides what
	 * `listDatasets(ctx)` and `querySchema({ ctx })` offer, and is checked again on every query.
	 */
	authorize?:
		| ((dataset: DS[number], ctx: Ctx) => boolean | Promise<boolean>)
		| undefined
	/** IANA timezone periods and time buckets resolve in. UTC when omitted. */
	timezone?:
		| ((
				ctx: Ctx
		  ) => string | null | undefined | Promise<string | null | undefined>)
		| undefined
	/** The clock periods and `minutesAgo` resolve against. */
	now?: (() => Date) | undefined
	/**
	 * The highest `limit` `query` accepts, for app code such as a long time series. The schemas
	 * `querySchema` gives a model keep 100. Defaults to 100.
	 */
	maxLimit?: number | undefined
	/**
	 * The highest number of measures `query` accepts for app code. The schemas `querySchema`
	 * gives a model keep 4. Defaults to 4.
	 */
	maxMeasures?: MaxM | undefined
	/**
	 * The highest number of grouped dimensions `query` accepts for app code. The schemas
	 * `querySchema` gives a model keep 2. Defaults to 2.
	 */
	maxGroupBy?: MaxG | undefined
	/**
	 * The longest single period range (in days) `query` and `period` accept for app code.
	 * The schemas `querySchema` gives a model keep 731 (two years). Defaults to 731.
	 */
	maxPeriodDays?: number | undefined
	/**
	 * How many statements run at once on each source, so a large dashboard cannot take every
	 * pooled connection. Unlimited when omitted.
	 */
	concurrency?: number | undefined
	/**
	 * Called once per `query`, after it succeeds or fails: for metrics and logs. What it
	 * throws or rejects with is swallowed, so it can never fail a query.
	 */
	onQuery?:
		| ((event: AnalyticsQueryEvent<DS[number]['key']>, ctx: Ctx) => unknown)
		| undefined
	/**
	 * Called once per statement a source runs, with what the source reported (bytes scanned,
	 * whether its cache answered): for watching what a warehouse bills. Swallowed like
	 * `onQuery`.
	 */
	onStatement?:
		| ((event: AnalyticsStatementEvent<DS[number]['key']>) => unknown)
		| undefined
	/**
	 * Optional OpenTelemetry tracer (e.g. `trace.getTracer('measurr')`) or tracer options.
	 * Accepts any object shaped like an `@opentelemetry/api` `Tracer`; measurr has no
	 * OpenTelemetry dependency. Telemetry errors are swallowed so tracing never fails a query.
	 */
	tracer?: AnalyticsTracer<Ctx> | undefined
	/**
	 * Where finished results are kept and looked up. What it throws or rejects with is
	 * swallowed: a failing cache is a miss, never a failed query.
	 */
	cache?: AnalyticsCache<Ctx, DS[number]['key']> | undefined
	/**
	 * Deduplicate concurrent identical in-flight queries across callers even when `cache` is not
	 * configured (prevents thundering herds from multiple tabs or concurrent org users).
	 * Defaults to `true`.
	 */
	deduplicateInFlight?: boolean | undefined
	/**
	 * Optional TTL in milliseconds for caching open-dimension label-to-key lookups across
	 * requests in a bounded in-memory cache (max 1,000 entries, the oldest evicted first;
	 * scoped per tenant, timezone and `rowScope`). Eliminates repeat pre-flight lookup queries
	 * when changing date ranges while keeping a dimension filter active.
	 */
	lookupCacheTtlMs?: number | undefined
	/**
	 * Prefix compiled SQL statements with a sanitized observability comment tag identifying the
	 * dataset and contributing metrics (`/* measurr: dataset=... metrics=... *\/`). Useful for
	 * `pg_stat_statements` and ClickHouse `system.query_log`. Defaults to `false`.
	 */
	commentTags?: boolean | undefined
	/**
	 * Optional overrides for currency minor-unit exponents (e.g. `{ CUSTOM: 4 }`), taking
	 * precedence over `Intl.NumberFormat`.
	 */
	minorUnits?: Readonly<Record<string, number>> | undefined
	/** Maximum `pageSize` for `analytics.rows`. Defaults to 500. */
	maxRowsPageSize?: number | undefined
	/** Maximum `(page - 1) * pageSize` offset for `analytics.rows`. Defaults to 50_000. */
	maxRowsOffset?: number | undefined
} & CheckDatasets<NoInfer<DS>> &
	CheckDefaultSource<NoInfer<DS>, NoInfer<Sources>> &
	AuthorizeFieldOption<DS, Ctx> &
	ResolversOption<DS, Ctx> &
	CurrencyOption<DS, Ctx>

/**
 * A store for finished results, such as Redis. Keys name the dataset and hash everything that
 * decides the result: the query with its defaults, the tenant scope, the timezone and the
 * resolved days. A query is parsed and authorized before the cache is asked, so a cached result
 * never reaches a caller who may not run the query. Results are plain JSON.
 */
export type AnalyticsCache<Ctx, Key extends string = string> = {
	/**
	 * The stored result, or null/undefined for a miss. Return a miss to bypass the cache for a
	 * caller (a refresh button); its fresh result is still stored. A stored value that is not a
	 * result of this dataset counts as a miss, so a changed definition does not break queries.
	 */
	get(key: string, entry: CacheEntry<Ctx, Key>): unknown
	/**
	 * Optional batch lookup (e.g. Redis `MGET`). When provided, queries running in the same batch
	 * coalesce their cache reads into one call, returning values aligned with `keys`.
	 */
	getMany?:
		| ((
				keys: readonly string[],
				entries: readonly CacheEntry<Ctx, Key>[]
		  ) => Promise<readonly unknown[]> | readonly unknown[])
		| undefined
	/** Stores a result; pick the time to live per `dataset`, `metric`, or `historical`. */
	set(
		key: string,
		result: QueryResult<Row, Row> | ResultWithoutTotals<Row>,
		entry: CacheEntry<Ctx, Key>
	): unknown
}

/** What the cache is told about a result besides its key. */
export type CacheEntry<Ctx, Key extends string = string> = {
	dataset: Key
	ctx: Ctx
	/** The metric the query runs for, when a metric registry runs it. */
	metric?: string
	/** The resolved period (local days or `{ all: true }`). */
	period?: ResultPeriod | undefined
	/**
	 * True when the resolved period ended at or before `now` (closed historical data, safe for
	 * much longer cache TTLs than live ranges that include today).
	 */
	historical?: boolean | undefined
}

/** A compiled statement produced by `explainBatch`, tagged with its target source and dataset. */
export type ExplainedStatement = CompiledStatement & {
	readonly source: string
	readonly dataset: string
	readonly rollup?: string | undefined
}

export type DatasetCatalogEntry<Key extends string = string> = {
	key: Key
	label: string
	description: string
	/** What a query that names no period counts. */
	defaultPeriod?: PeriodInput | undefined
	time: {
		key: string
		label: string
		/** `'day'` for a field holding whole days, which offers no hour buckets. */
		grain?: 'day' | undefined
		/** Whose days a day-grain field holds; they are read by calendar date. */
		timezone?: string | undefined
	}[]
	measures: {
		key: string
		label: string
		description: string | undefined
		/** `count`: a whole number, never null. `ratio`: 0-1 (`share`, `ratio`). `money`: currency-scoped amount. `number`: the rest. */
		valueType: MeasureResult
		moneyUnit?: MoneyUnit | undefined
	}[]
	dimensions: {
		key: string
		label: string
		description: string | undefined
		kind: AnyDimension['kind']
		category: AnyDimension['category']
		groupable: boolean
		filterable: boolean
		values: { key: string; label: string }[] | undefined
	}[]
}

/** Base scope query passed to `analytics.rows` / `analytics.explainRows`. */
export type RowsQueryInput<DS> =
	DS extends Dataset<infer K, Record<string, AnyMeasure>, infer Dm, infer T>
		? {
				dataset: K
				filters?: readonly (DatasetFilter<Dm> | SkippedFilter)[] | undefined
				period?:
					| ([T] extends [never] ? { readonly all: true } : PeriodInput)
					| null
					| undefined
				time?: ([T] extends [never] ? never : T) | undefined
			}
		: never

type DimensionKeyOf<Dim> = Dim extends { readonly keyType?: infer K }
	? NonNullable<K>
	: string | number

/** Clicked aggregate cell `{ [dimension]: key | null }` narrowed to groupable dimensions of `Dm`. */
export type CellPredicate<Dm> = {
	[K in GroupableKey<Dm>]?: DimensionKeyOf<Dm[K]> | null | undefined
}

type DatasetDimensionsOf<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? Dm
		: Record<string, AnyDimension>

type SqlMeasureKeyOf<D> =
	D extends Dataset<string, infer M> ? SqlMeasureKey<M> : never

type HasSearchableColumn<D> = [
	{
		[K in RowColumnKey<D>]: RowColumnsOf<D>[K] extends {
			readonly searchable: true
		}
			? K
			: never
	}[RowColumnKey<D>]
] extends [never]
	? false
	: true

type RowColumnValue<C> = C extends { readonly rowValuePhantom?: infer V }
	? V
	: unknown

/** Datasets from union `DS` that declare a `rows` drill-down configuration. */
export type DatasetsWithRows<DS> = DS extends unknown
	? [RowColumnKey<DS>] extends [never]
		? never
		: DS
	: never

/** Row object type returned by `analytics.rows`, projected to `Cols` (or all columns when omitted). */
export type ProjectedRows<D, Cols> = [Cols] extends [undefined]
	? { [K in RowColumnKey<D>]: RowColumnValue<RowColumnsOf<D>[K]> }
	: Cols extends readonly (infer K extends RowColumnKey<D>)[]
		? number extends Cols['length']
			? { [P in K]?: RowColumnValue<RowColumnsOf<D>[P]> }
			: { [P in K]: RowColumnValue<RowColumnsOf<D>[P]> }
		: { [K in RowColumnKey<D>]: RowColumnValue<RowColumnsOf<D>[K]> }

export type RowsOptions<
	D,
	Cols extends readonly RowColumnKey<D>[] | undefined = undefined,
	IncludeTotal extends boolean | undefined = boolean | undefined
> = {
	/** Aggregate cell clicked by the user (`null` matches the empty group). */
	cell?: CellPredicate<DatasetDimensionsOf<D>> | undefined
	/** Optional SQL measure whose row predicate (aggregate `where` or share condition) further narrows rows. */
	measure?: SqlMeasureKeyOf<D> | undefined
	/** Subset of declared row columns to project; defaults to every declared column. */
	columns?: Cols
	/** Case-insensitive substring search across authorized `searchable: true` columns. */
	search?: HasSearchableColumn<D> extends true ? string | undefined : never
	sort?:
		| readonly {
				by: RowColumnKey<D>
				direction?: 'asc' | 'desc' | undefined
				nulls?: 'first' | 'last' | undefined
		  }[]
		| undefined
	/** 1-based page number. Defaults to 1. */
	page?: number | undefined
	/** Rows per page (`1..maxRowsPageSize`). Defaults to 50. */
	pageSize?: number | undefined
	/** When true, runs a companion `COUNT(*)` query and sets `totalCount`. */
	includeTotal?: IncludeTotal
	signal?: AbortSignal | undefined
	timeoutMs?: number | undefined
}

export type RowsField = {
	key: string
	label: string
	sqlType: SqlType
	moneyUnit?: MoneyUnit | undefined
	currency?: string | null | undefined
	minorUnits?: number | null | undefined
}

export type RowsResult<
	Row,
	IncludeTotal extends boolean | undefined = boolean | undefined
> = {
	period: ResultPeriod
	rows: Row[]
	page: number
	pageSize: number
	hasMore: boolean
	fields: RowsField[]
} & ([IncludeTotal] extends [true]
	? { totalCount: number }
	: [IncludeTotal] extends [false | undefined]
		? { totalCount?: undefined }
		: { totalCount?: number | undefined })

export type Analytics<
	DS extends readonly AnyDataset[],
	Ctx,
	Caps extends QueryCaps = DefaultQueryCaps
> = {
	readonly datasets: DS
	/** @internal Phantom carrier so `AnalyticsQuery` and `queryDefiner` preserve custom caps. */
	readonly __caps?: Caps | undefined
	/** The highest `limit` a query may ask for: the `maxLimit` option, or 100. */
	readonly maxLimit: number
	/** The highest number of measures a query may ask for: the `maxMeasures` option, or 4. */
	readonly maxMeasures: number
	/** The highest number of grouped dimensions a query may ask for: the `maxGroupBy` option, or 2. */
	readonly maxGroupBy: number
	/** The longest single period range (in days) accepted: the `maxPeriodDays` option, or 731. */
	readonly maxPeriodDays: number
	/** Parses, authorizes, plans, compiles, runs and shapes one query. */
	query<
		const Q extends QueryRules<DS[number], Q, Caps> & DatasetQuery<DS[number]>
	>(
		input: Q,
		ctx: Ctx,
		options?: QueryOptions
	): Promise<ResultOf<DS[number], Q>>
	/**
	 * Identity helper for extracting reusable queries into variables or helpers with full
	 * autocomplete, `QueryRules` checking and literal tuple inference (no `as const` needed).
	 */
	defineQuery<
		const Q extends QueryRules<DS[number], Q, Caps> & DatasetQuery<DS[number]>
	>(input: Q): Q
	/**
	 * A batch for queries that run together: pass it to each `query` as `{ batch }`. Queries of
	 * a batch that count the same rows without grouping share one statement.
	 */
	batch(): QueryBatch
	/**
	 * The compiled statements a query would run on its own, without running them or resolving
	 * labels.
	 */
	explain<
		const Q extends QueryRules<DS[number], Q, Caps> & DatasetQuery<DS[number]>
	>(
		input: Q,
		ctx: Ctx,
		options?: { useRollups?: boolean | undefined }
	): Promise<CompiledStatement[]>
	/**
	 * Plans a batch of queries through the real `BatchPlanner` (including `GROUPING SETS`,
	 * `FILTER` pushdowns, limit merging and unsatisfiable short-circuiting) without executing
	 * against any source, returning the exact coalesced statements tagged by `source` and `dataset`.
	 */
	explainBatch<const Q extends readonly unknown[]>(
		inputs: Q & {
			readonly [I in keyof Q]: QueryRules<DS[number], Q[I], Caps> &
				DatasetQuery<DS[number]>
		},
		ctx: Ctx,
		options?: { metrics?: readonly (string | undefined)[] | undefined }
	): Promise<ExplainedStatement[]>
	/**
	 * The input schema: a discriminated union on `dataset`, for the datasets listed (all when
	 * omitted), typed for those datasets only. One schema is built per set of datasets and
	 * reused.
	 */
	querySchema<const K extends DS[number]['key'] = DS[number]['key']>(options?: {
		datasets?: readonly K[] | undefined
	}): z.ZodType<DatasetQuery<Extract<DS[number], { key: K }>>>
	/**
	 * The input schema for the datasets `ctx` may query, without the fields `authorizeField`
	 * refuses it, for a tool built per caller. Rejects with `forbidden` when none are allowed.
	 */
	querySchemaFor(ctx: Ctx): Promise<z.ZodType<DatasetQuery<DS[number]>>>
	/** The result schema for one dataset, typed with that dataset's dimensions and measures. */
	resultSchema<K extends DS[number]['key']>(
		dataset: K
	): z.ZodType<DatasetResult<Extract<DS[number], { readonly key: K }>>>
	/**
	 * The timezone `ctx`'s periods and buckets resolve in: the `timezone` hook's answer, UTC
	 * when it has none. Rejects with `invalid_timezone` for a name the runtime does not know.
	 */
	timezone(ctx: Ctx): Promise<string>
	/**
	 * A period in `ctx`'s timezone: its local days and the instants they start and end at, or
	 * null for all time. Rejects with `invalid_period` as `query` would.
	 */
	period(input: PeriodInput, ctx: Ctx): Promise<ResolvedPeriod | null>
	/**
	 * The tenant scope every query for `ctx` gets, for code that reads the same rows another
	 * way (Prisma, another database). Rejects with `missing_tenant` as `query` would.
	 */
	scope(ctx: Ctx): Tenant
	/** True when `createAnalytics({ rowScope })` was configured. */
	readonly hasRowScope: boolean
	/**
	 * Resolves the secondary row scope predicate for `dataset` and `ctx`, rejecting with
	 * `missing_row_scope` if `rowScope` returns anything other than a predicate or `allRows`.
	 */
	rowScope<K extends DS[number]['key']>(
		dataset: K,
		ctx: Ctx
	): Promise<{ where: Expr<'boolean'> | null; cacheKey: string | null }>
	/** True when `createAnalytics({ currency })` was configured. */
	readonly hasCurrency: boolean
	/** Resolves the caller's currency scope (`null` when no `currency` hook is configured). */
	currency(ctx: Ctx): Promise<CurrencyScope | null>
	/** The datasets `ctx` may query, with the measures and dimensions it may use. */
	listDatasets(ctx: Ctx): Promise<DatasetCatalogEntry<DS[number]['key']>[]>
	/**
	 * A short overview of the datasets `ctx` may query, one markdown line each (key, label, the
	 * description's first sentence, default period), for a tool description a model reads
	 * before the schema: `describeDatasets(await listDatasets(ctx))`. Empty when none is
	 * allowed.
	 */
	describe(ctx: Ctx): Promise<string>
	/**
	 * Lists distinct values (keys and labels) of a discrete (`closed` or `open`) dimension for
	 * filter pickers or LLM discovery, scoped to `ctx`'s tenant, access hooks and `rowScope`.
	 */
	listValues<
		K extends DS[number]['key'],
		DimKey extends ListableDimensionKey<
			Extract<DS[number], { readonly key: K }>
		>
	>(
		dataset: K,
		dimension: DimKey,
		ctx: Ctx,
		options?: ListValuesOptions
	): Promise<
		DimensionValueOption<
			ListValueKey<Extract<DS[number], { readonly key: K }>, DimKey>
		>[]
	>
	/**
	 * Paginated drill-down over underlying rows of a dataset declaring `rows`, honoring the exact
	 * same tenant, `dataset.scope`, `rowScope`, `authorize`, `authorizeField`, period and filters
	 * as `analytics.query`, plus clicked `cell`, optional `measure` predicate and authorized `search`.
	 */
	rows<
		const Q extends RowsQueryInput<DatasetsWithRows<DS[number]>>,
		const Cols extends
			| readonly RowColumnKey<
					Extract<DS[number], { readonly key: Q['dataset'] }>
			  >[]
			| undefined = undefined,
		const IncludeTotal extends boolean | undefined = undefined
	>(
		query: Q,
		ctx: Ctx,
		options?: RowsOptions<
			Extract<DS[number], { readonly key: Q['dataset'] }>,
			Cols,
			IncludeTotal
		>
	): Promise<
		RowsResult<
			ProjectedRows<Extract<DS[number], { readonly key: Q['dataset'] }>, Cols>,
			IncludeTotal
		>
	>
	/** The compiled statement(s) `analytics.rows` would run, without executing them or resolving labels. */
	explainRows<
		const Q extends RowsQueryInput<DatasetsWithRows<DS[number]>>,
		const Cols extends
			| readonly RowColumnKey<
					Extract<DS[number], { readonly key: Q['dataset'] }>
			  >[]
			| undefined = undefined
	>(
		query: Q,
		ctx: Ctx,
		options?: RowsOptions<
			Extract<DS[number], { readonly key: Q['dataset'] }>,
			Cols
		>
	): Promise<CompiledStatement[]>
}

/** Extracts the `QueryCaps` of an `Analytics` instance (defaults to `DefaultQueryCaps`). */
export type AnalyticsCaps<A> = A extends {
	readonly __caps?: infer C | undefined
}
	? [Exclude<C, undefined>] extends [QueryCaps]
		? Exclude<C, undefined>
		: DefaultQueryCaps
	: DefaultQueryCaps

/**
 * The queries an analytics instance takes. Give it the query's own type as `Q` in a function
 * that passes its generic query on to `query`, so the rules for a query written in place
 * (`QueryRules`) hold there too:
 *
 * ```ts
 * const run = <const Q extends AnalyticsQuery<typeof analytics, Q>>(input: Q, ctx: Ctx) =>
 * 	analytics.query(input, ctx)
 * ```
 */
export type AnalyticsQuery<A, Q = unknown> =
	A extends Analytics<infer DS, never, infer Caps>
		? DatasetQuery<DS[number]> & QueryRules<DS[number], Q, Caps>
		: never

/** Query type narrowed to a single dataset `K` of analytics instance `A`. */
export type AnalyticsQueryFor<
	A,
	K extends AnalyticsDatasetKey<A>
> = DatasetQuery<AnalyticsDataset<A, K>>

/** Filter union for a single dataset `K` of analytics instance `A` (useful for filter UIs). */
export type AnalyticsFilterFor<A, K extends AnalyticsDatasetKey<A>> = FiltersOf<
	AnalyticsDataset<A, K>
>

// Distribute before indexing the dimensions so a union of datasets keeps each one's filters.
type FiltersOf<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? DatasetFilter<Dm>
		: never

/** Loose result schema type for a single dataset `K` of analytics instance `A`. */
export type AnalyticsResultFor<
	A,
	K extends AnalyticsDatasetKey<A>
> = DatasetResult<AnalyticsDataset<A, K>>

/**
 * Type-only standalone builder for reusable queries in modules that do not import the runtime
 * `analytics` instance (same pattern as `metricDefiner`):
 *
 * ```ts
 * export const defineQuery = queryDefiner<typeof analytics>()
 * const revenueQuery = defineQuery({ dataset: 'orders', measures: ['revenue'] })
 * ```
 */
export function queryDefiner<
	A extends { readonly datasets: readonly AnyDataset[] }
>() {
	return <
		const Q extends QueryRules<A['datasets'][number], Q, AnalyticsCaps<A>> &
			DatasetQuery<A['datasets'][number]>
	>(
		input: Q
	): Q => input
}

export type AnalyticsResult<A, Q> =
	A extends Analytics<infer DS, never, infer _Caps>
		? ResultOf<DS[number], Q>
		: never

/** The dataset keys registered on an analytics instance. */
export type AnalyticsDatasetKey<A> =
	A extends Analytics<infer DS, never, infer _Caps> ? DS[number]['key'] : never

/** The caller context type of an analytics instance. */
export type AnalyticsContext<A> = A extends { scope(ctx: infer Ctx): unknown }
	? Ctx
	: never

/** The dataset type(s) registered on an analytics instance, optionally narrowed by key. */
export type AnalyticsDataset<
	A,
	K extends AnalyticsDatasetKey<A> = AnalyticsDatasetKey<A>
> =
	A extends Analytics<infer DS, never, infer _Caps>
		? Extract<DS[number], { readonly key: K }>
		: never

/** A result as the engine builds it: `totals` absent for `totals: false`. */
type ShapedResult = {
	period: ResultPeriod
	rows: Row[]
	totals?: Row
	groupingSets?: GroupingSetResult<Row, string[]>[]
	previous?: {
		period: Extract<ResultPeriod, { from: IsoDate }>
		rows: Row[]
		totals?: Row
		groupingSets?: GroupingSetResult<Row, string[]>[]
	}
	notes: string[]
	truncated: boolean
	fields?: ResultFields
}

// The engine knows the caller type, but resolves measure and dimension names at runtime.
type RuntimeResolver<Ctx> = (
	input: ResolverArgs<
		Ctx,
		Record<string, number | null>,
		Row,
		string,
		NormalizedFilter
	>
) => ResolverOutput | Promise<ResolverOutput>

/** A measure, dimension or row column marked with `access`, with every access key it needs. */
type RestrictedField = {
	kind: 'measure' | 'dimension' | 'rowColumn'
	key: string
	access: readonly string[]
}

type ResolvedCurrencyScope =
	| {
			readonly kind: 'single'
			readonly code: string
			readonly raw: CurrencyScope
	  }
	| {
			readonly kind: 'mixed'
			readonly currencies: string[]
			readonly raw: CurrencyScope
	  }

/** A parsed, authorized call on one dataset, with everything the hooks decide resolved. */
type Scoped = {
	dataset: AnyDataset
	query: NormalizedQuery
	tenant: Tenant
	timezone: string
	/** Null for all time. */
	period: ResolvedPeriod | null
	rowScope: ExprNode | null
	rowScopeKey: string | null
	currencyScope: ResolvedCurrencyScope | null
	now: Date
}

/** A prepared query. */
type Prepared = Scoped & {
	/** Materialized rollup dataset when routed to a rollup, otherwise identical to `dataset`. */
	effectiveDataset: AnyDataset
	previous: ResolvedPeriod | null
	/** Row scope rewritten onto `effectiveDataset` when routed to a rollup. */
	effectiveRowScope: ExprNode | null
	currencyScopeKey: string | null
	rollupKey: string | null
	/** Set when what was counted over finished days is reused (`dataset.historyTtlMs`). */
	historyTtlMs: number | null
}

/** A prepared rows call: its page, as `planRows` takes it. */
type PreparedRows = Scoped & {
	plan: PlanRowsOptions
	page: number
	includeTotal: boolean
	hasMoneyColumn: boolean
}

export function createAnalytics<
	const DS extends readonly AnyDataset[],
	Ctx,
	const Sources extends Record<string, AnalyticsSource> = Record<
		string,
		AnalyticsSource
	>,
	const MaxM extends number = typeof MAX_MEASURES,
	const MaxG extends number = typeof MAX_GROUP_BY
>(
	options: AnalyticsOptions<DS, Ctx, Sources, MaxM, MaxG>
): Analytics<DS, Ctx, QueryCaps<MaxM, MaxG>> {
	const datasets: readonly AnyDataset[] = options.datasets
	const sourceNames = Object.keys(options.sources)
	const byKey = new Map<string, AnyDataset>()
	const sourceOf = new Map<string, { name: string; source: AnalyticsSource }>()
	const restrictedOf = new Map<string, RestrictedField[]>()
	/** A hash of each definition, so a deploy that changes a measure misses the cache. */
	const fingerprints = new Map<string, Promise<string>>()

	for (const dataset of datasets) {
		if (byKey.has(dataset.key))
			throw new Error(`Two datasets use the key ${dataset.key}`)
		byKey.set(dataset.key, dataset)

		const resolved = resolveSource(dataset, options.sources, sourceNames)
		sourceOf.set(dataset.key, resolved)
		const compiled = compileEverything(
			dataset,
			resolved.source.dialect,
			Boolean(options.cache)
		)
		if (options.cache) {
			// A WHERE parameter or a formula evaluated in JS can change without
			// changing the SQL text. Both are part of the persisted result.
			fingerprints.set(
				dataset.key,
				sha256(
					stableJson({
						source: resolved.name,
						dialect: resolved.source.dialect.name,
						compiled,
						// These measures can change without altering a single SQL projection.
						calculations: Object.entries(dataset.measures).filter(
							([, m]) => m.kind !== 'aggregate' && m.kind !== 'share'
						),
						lookupPeriod: dataset.lookupPeriod,
						catalog: catalogEntry(dataset),
						minorUnits: options.minorUnits
					})
				)
			)
		}

		const restricted = restrictedFields(dataset)
		if (restricted.length > 0 && !options.authorizeField) {
			throw new Error(
				`Dataset ${dataset.key} marks fields with access, but createAnalytics has no authorizeField`
			)
		}
		restrictedOf.set(dataset.key, restricted)

		const hasMoneyMeasure = Object.values<AnyMeasure>(dataset.measures).some(
			(entry) => entry.result === 'money'
		)
		if (hasMoneyMeasure && !dataset.currencyColumn && !options.currency) {
			throw new Error(
				`Dataset ${dataset.key} declares a money measure without currencyColumn, but createAnalytics has no currency hook`
			)
		}
	}

	for (const [code, digits] of Object.entries(options.minorUnits ?? {})) {
		checkInteger(digits, 0, `minorUnits override for ${code}`)
	}

	const resolvers = (options.resolvers ?? {}) as Record<
		string,
		Record<string, RuntimeResolver<Ctx>> | undefined
	>
	for (const [datasetKey, entries] of Object.entries(resolvers)) {
		const dataset = byKey.get(datasetKey)
		if (!dataset)
			throw new Error(
				`Resolvers name unknown dataset ${datasetKey}${didYouMeanSuffix(datasetKey, byKey.keys())}`
			)
		const resolvedMeasureKeys = Object.entries<AnyMeasure>(dataset.measures)
			.filter(([, entry]) => entry.kind === 'resolved')
			.map(([k]) => k)
		for (const key of Object.keys(entries ?? {})) {
			const entry: AnyMeasure | undefined = dataset.measures[key]
			if (entry?.kind !== 'resolved') {
				throw new Error(
					`Resolvers name ${datasetKey}.${key}, which is not a resolved measure${didYouMeanSuffix(key, resolvedMeasureKeys)}`
				)
			}
		}
	}
	const resolverFor = (dataset: AnyDataset, key: string) => {
		const entries = resolvers[dataset.key]
		const resolver =
			entries && Object.hasOwn(entries, key) ? entries[key] : undefined
		if (typeof resolver !== 'function') {
			throw new Error(
				`Dataset ${dataset.key} resolves ${key} in the app, but createAnalytics has no resolver for it`
			)
		}
		return resolver
	}
	for (const dataset of datasets) {
		for (const [key, entry] of Object.entries(dataset.measures)) {
			if (entry.kind === 'resolved') resolverFor(dataset, key)
		}
	}

	const now = options.now ?? (() => new Date())
	const querySchemas = new Map<string, z.ZodType>()
	const resultSchemas = new Map<string, z.ZodType>()
	const maxLimit = options.maxLimit ?? MAX_LIMIT
	const maxMeasures = checkInteger(
		options.maxMeasures ?? MAX_MEASURES,
		1,
		'maxMeasures'
	)
	const maxGroupBy = checkInteger(
		options.maxGroupBy ?? MAX_GROUP_BY,
		0,
		'maxGroupBy'
	)
	const maxPeriodDays = checkInteger(
		options.maxPeriodDays ?? MAX_PERIOD_DAYS,
		1,
		'maxPeriodDays'
	)
	const maxRowsPageSize = checkInteger(
		options.maxRowsPageSize ?? 500,
		1,
		'maxRowsPageSize'
	)
	const maxRowsOffset = checkInteger(
		options.maxRowsOffset ?? 50_000,
		0,
		'maxRowsOffset'
	)
	const parsePeriodSchema = buildPeriodSchema(maxPeriodDays)
	// What `query` parses: every dataset, the app-only fields, and the app's caps.
	const parseSchema = buildQuerySchema(datasets, {
		parse: true,
		maxLimit,
		maxMeasures,
		maxGroupBy,
		maxPeriodDays
	})
	const limiters = new Map<AnalyticsSource, Limiter>()
	if (options.concurrency !== undefined) {
		for (const source of new Set(Object.values(options.sources)))
			limiters.set(source, semaphore(options.concurrency))
	}
	const limiterByName = new Map<string, Limiter>()
	for (const [sourceName, source] of Object.entries(options.sources)) {
		const limiter = limiters.get(source)
		if (limiter) limiterByName.set(sourceName, limiter)
	}
	const backpressure: BatchBackpressure | undefined =
		limiterByName.size > 0
			? {
					limiterKey: (sourceName) =>
						limiterByName.get(sourceName) ?? sourceName,
					available: (sourceName) =>
						limiterByName.get(sourceName)?.available() ??
						Number.POSITIVE_INFINITY,
					onAvailable: (sourceName, cb) => {
						const limiter = limiterByName.get(sourceName)
						if (limiter) limiter.onAvailable(cb)
						else cb()
					}
				}
			: undefined
	/** Runs in flight by canonical key, so identical queries at the same time share one run. */
	const inFlight = new Map<string, Shared<ShapedResult>>()
	const tracing = createTracing(options.tracer)
	const inFlightSpans = tracing
		? new WeakMap<Shared<ShapedResult>, OtelSpanContextLike>()
		: null
	const deduplicateInFlight = options.deduplicateInFlight ?? true
	const commentTags = options.commentTags ?? false
	const lookupCache: LookupTtlConfig | undefined =
		options.lookupCacheTtlMs !== undefined && options.lookupCacheTtlMs > 0
			? { store: new Map(), ttlMs: options.lookupCacheTtlMs, maxEntries: 1000 }
			: undefined
	const cacheGetMany = options.cache?.getMany?.bind(options.cache) ?? null
	const history = new History()
	/** The batches this instance made: a statement is only shared between its own queries. */
	const batches = new WeakSet<object>()
	const batchOf = (batch: QueryBatch | undefined) => {
		if (batch !== undefined) {
			if (!batches.has(batch)) {
				throw new Error('The batch was made by another analytics instance')
			}
			return batch as unknown as BatchPlanner
		}
		const ambient = currentBatchScope()
		if (ambient && batches.has(ambient.batch)) return ambient.batch
		return undefined
	}

	/** A statement of `dataset` in its source's SQL, with the partition bounds its period implies. */
	const compileFor = (dataset: AnyDataset, statement: SelectStatement) =>
		sourceFor(dataset).source.dialect.compile(
			withPartitionBounds(dataset, statement)
		)

	/** Runs one statement of `dataset` within its source's concurrency, unless `signal` has aborted. */
	const execute = async (
		dataset: AnyDataset,
		statement: SelectStatement,
		signal: AbortSignal | undefined,
		tenant?: Tenant,
		batch?: object,
		bypassCache?: boolean,
		traceMeta?: StatementTraceMeta
	) => {
		const { name, source } = sourceFor(dataset)
		const compiled = compileFor(dataset, statement)
		signal?.throwIfAborted()
		const run = async (span: OtelSpanLike | undefined) => {
			const queueStart = tracing && limiters.has(source) ? performance.now() : 0
			let release: (() => void) | undefined
			try {
				release = await limiters.get(source)?.acquire(signal)
			} catch (error) {
				if (queueStart > 0 && span && tracing) {
					const waited = Math.round(performance.now() - queueStart)
					if (waited > 0) {
						tracing.setAttributes(span, { 'measurr.queue_wait_ms': waited })
					}
				}
				throw error
			}
			const queueWaitMs =
				queueStart > 0 ? Math.round(performance.now() - queueStart) : 0
			let stats: StatementStats | undefined
			const startedAt = performance.now()
			const heard = (
				outcome: { rows: number } & (
					| { outcome: 'success' }
					| { outcome: 'error'; error: unknown }
				)
			) => {
				if (!options.onStatement) return
				const event: AnalyticsStatementEvent<DS[number]['key']> = {
					dataset: dataset.key,
					source: name,
					durationMs: Math.round(performance.now() - startedAt),
					...(stats && { stats }),
					...outcome
				}
				quietly(() => options.onStatement?.(event))
			}
			const recordStats = (rows?: number) => {
				if (!span || !tracing) return
				tracing.setAttributes(span, {
					...(rows !== undefined && { 'measurr.rows': rows }),
					...(queueWaitMs > 0 && { 'measurr.queue_wait_ms': queueWaitMs }),
					...(stats?.bytesProcessed !== undefined && {
						'measurr.db.bytes_processed': stats.bytesProcessed
					}),
					...(stats?.cached !== undefined && {
						'measurr.db.cached': stats.cached
					}),
					...(stats?.id !== undefined && { 'measurr.db.job_id': stats.id })
				})
			}
			try {
				signal?.throwIfAborted()
				const execOptions: SourceExecuteOptions = {
					...(signal !== undefined && { signal }),
					...(tenant !== undefined && { tenant }),
					...(batch !== undefined && { batch }),
					...(bypassCache && { bypassCache: true }),
					report: (reported) => {
						stats = reported
					}
				}
				const rows = await source.execute(compiled, execOptions)
				recordStats(rows.length)
				heard({ outcome: 'success', rows: rows.length })
				return rows
			} catch (error) {
				recordStats()
				heard({ outcome: 'error', error, rows: 0 })
				throw error
			} finally {
				release?.()
			}
		}
		if (!tracing) return run(undefined)
		const metrics =
			traceMeta?.metrics && traceMeta.metrics.length > 0
				? [...new Set(traceMeta.metrics)]
				: undefined
		return tracing.inSpan(
			`measurr.statement ${name}.${dataset.key}`,
			{
				attributes: {
					'measurr.operation': 'statement',
					'measurr.dataset': dataset.key,
					'measurr.source': name,
					'measurr.dialect': source.dialect.name,
					'measurr.statement.kind': traceMeta?.kind ?? 'query',
					...(traceMeta?.rollup && { 'measurr.rollup': traceMeta.rollup }),
					...(traceMeta?.dimension && {
						'measurr.dimension': traceMeta.dimension
					}),
					...(traceMeta?.shared && { 'measurr.statement.shared': true }),
					...(traceMeta?.queryCount !== undefined &&
						traceMeta.queryCount > 1 && {
							'measurr.statement.query_count': traceMeta.queryCount
						}),
					...(traceMeta?.strategy && {
						'measurr.statement.strategy': traceMeta.strategy
					}),
					...(traceMeta?.retrySolo && {
						'measurr.statement.retry_solo': true
					}),
					...(metrics && { 'measurr.metrics': metrics }),
					...(tracing.includeSql &&
						source.dialect.name !== 'rows' && {
							'db.query.text': compiled.text
						})
				},
				...(traceMeta?.links &&
					traceMeta.links.length > 0 && { links: [...traceMeta.links] })
			},
			run,
			signal
		)
	}

	/** `. Did you mean "orders"?` for a dataset key that is not there. */
	const unknownDatasetHint = (key: unknown) =>
		// With `authorize`, the closest key may be one the caller is not allowed to know of.
		!options.authorize && typeof key === 'string' && !byKey.has(key)
			? didYouMeanSuffix(key, byKey.keys())
			: ''

	const datasetOf = (key: string): AnyDataset => {
		const dataset = byKey.get(key)
		if (!dataset) {
			throw invalidQuery(`Unknown dataset ${key}${unknownDatasetHint(key)}`)
		}
		return dataset
	}

	/** What `input` names as its dataset, if anything. */
	const datasetKeyIn = (input: unknown): unknown =>
		typeof input === 'object' && input !== null && 'dataset' in input
			? input.dataset
			: undefined

	/** The dataset an event reports: the one `input` names, when there is one. */
	const knownDatasetKey = (input: unknown) => {
		const key = datasetKeyIn(input)
		return typeof key === 'string' && byKey.has(key) ? key : null
	}

	/** Its source and the source's name, as resolved at startup for its key. */
	const sourceFor = (dataset: AnyDataset) =>
		sourceOf.get(dataset.key) as { name: string; source: AnalyticsSource }

	/** One schema per set of datasets (or views of them without some fields). */
	const schemaFor = (selected: readonly AnyDataset[]) => {
		const keyOf = (dataset: AnyDataset) => {
			if (byKey.get(dataset.key) === dataset) return dataset.key

			const fields = [
				...Object.keys(dataset.measures),
				...Object.keys(dataset.dimensions)
			]
			return `${dataset.key}(${fields.join(' ')})`
		}
		const selectionKey = selected.map(keyOf).sort().join(',')

		let schema = querySchemas.get(selectionKey)
		if (!schema) {
			schema = buildQuerySchema(selected)
			querySchemas.set(selectionKey, schema)
		}
		return schema
	}

	const resultSchemaFor = (key: string) => {
		let schema = resultSchemas.get(key)
		if (!schema) {
			schema = datasetResultSchema(datasetOf(key))
			resultSchemas.set(key, schema)
		}
		return schema
	}

	/** Those of `restricted` (every marked field of `dataset` by default) `ctx` may not use. */
	const deniedFields = async (
		dataset: AnyDataset,
		ctx: Ctx,
		restricted = restrictedOf.get(dataset.key) ?? []
	): Promise<RestrictedField[]> => {
		// Keys and access marks are read from the datasets themselves, so they fit the hook.
		const authorizeField = options.authorizeField as
			| ((
					dataset: AnyDataset,
					key: string,
					access: string,
					ctx: Ctx
			  ) => boolean | Promise<boolean>)
			| undefined
		// createAnalytics refuses marked fields without the hook; deny them all regardless.
		if (restricted.length === 0 || !authorizeField) return restricted

		const mayUse = async (field: RestrictedField) => {
			const answers = await Promise.all(
				field.access.map((access) =>
					authorizeField(dataset, field.key, access, ctx)
				)
			)
			return answers.every(Boolean)
		}

		const allowed = await Promise.all(restricted.map(mayUse))
		return restricted.filter((_, index) => !allowed[index])
	}

	/**
	 * The datasets `ctx` may query, each without the fields it may not use. A dataset without
	 * a tenant column needs `allTenants`, and one without a usable measure is left out.
	 */
	const allowedDatasets = async (ctx: Ctx): Promise<AnyDataset[]> => {
		const everyTenant = options.tenant(ctx) === allTenants
		const views = await Promise.all(
			datasets.map(async (dataset) => {
				if (!dataset.tenantColumn && !everyTenant) return null
				if (options.authorize && !(await options.authorize(dataset, ctx)))
					return null

				const view = withoutFields(dataset, await deniedFields(dataset, ctx))
				return Object.keys(view.measures).length > 0 ? view : null
			})
		)
		return views.filter((view) => view !== null)
	}

	const scopeOf = (ctx: Ctx): Tenant => {
		const tenant: unknown = options.tenant(ctx)
		if (!isTenant(tenant)) {
			throw new AnalyticsError(
				'missing_tenant',
				'Refusing to query without a tenant'
			)
		}
		return tenant
	}

	/** `compute()`, asked once per context and key within `batch`. */
	const once = <T>(
		batch: BatchPlanner | undefined,
		ctx: Ctx,
		key: string,
		compute: () => Promise<T>
	): Promise<T> => (batch ? batch.memo(ctx, key, compute) : compute())

	/** What the hooks decide for a call on `dataset`: timezone, row scope and currency. */
	const resolveHooks = (
		dataset: AnyDataset,
		ctx: Ctx,
		batch: BatchPlanner | undefined,
		withCurrency: boolean
	) =>
		Promise.all([
			once(batch, ctx, 'tz', () => timezoneOf(ctx)),
			once(batch, ctx, `scope:${dataset.key}`, () =>
				resolveRowScope(dataset, ctx)
			),
			withCurrency
				? once(batch, ctx, 'currency', () => resolveCurrencyScope(ctx))
				: null
		])

	/** The caller's tenant scope, if it may query `dataset` at all. */
	const tenantFor = (dataset: AnyDataset, ctx: Ctx): Tenant => {
		const tenant = scopeOf(ctx)
		// Never drop a narrower scope: rows without a tenant are only for every-tenant callers.
		if (!dataset.tenantColumn && tenant !== allTenants) {
			throw new AnalyticsError(
				'forbidden',
				`${dataset.key} has no tenant column; only a caller allowed to see every tenant may query it`
			)
		}
		return tenant
	}

	/**
	 * Refuses `ctx` the dataset unless `authorize` allows it, then any of the marked fields
	 * `fieldsOf` picks (only those a call names: the hook may be a database lookup). `fieldsOf`
	 * runs once the dataset is allowed, so its validation never tells a caller about a dataset
	 * they may not query. In a batch, each hook answers once per context.
	 */
	const authorizeUse = async (
		dataset: AnyDataset,
		ctx: Ctx,
		fieldsOf: (restricted: readonly RestrictedField[]) => RestrictedField[],
		batch?: BatchPlanner
	) => {
		const authorize = options.authorize
		if (authorize) {
			const ok = await once(batch, ctx, `auth:${dataset.key}`, async () =>
				Boolean(await authorize(dataset, ctx))
			)
			if (!ok) {
				throw new AnalyticsError(
					'forbidden',
					`Not allowed to query ${dataset.key}`
				)
			}
		}

		const marked = fieldsOf(restrictedOf.get(dataset.key) ?? [])
		if (marked.length === 0) return
		const denied = await Promise.all(
			marked.map((field) =>
				once(
					batch,
					ctx,
					`field:${dataset.key}:${field.kind}:${field.key}`,
					async () => (await deniedFields(dataset, ctx, [field])).length > 0
				)
			)
		)
		const refused = marked.filter((_, index) => denied[index])
		if (refused.length > 0) {
			const names = refused.map((field) => `${field.kind} ${field.key}`)
			throw new AnalyticsError(
				'forbidden',
				`Not allowed to use ${names.join(', ')} of ${dataset.key}`
			)
		}
	}

	const resolveIn = (
		input: PeriodInput,
		timezone: string,
		at: Date
	): ResolvedPeriod | null => {
		if ('all' in input) return null
		try {
			return resolvePeriod(input, timezone, at, maxPeriodDays)
		} catch (error) {
			if (error instanceof PeriodError) {
				throw new AnalyticsError('invalid_period', error.message)
			}
			throw error
		}
	}

	const periodOf = async (input: PeriodInput, ctx: Ctx) => {
		const fast = fastParsePeriod(input, true, maxPeriodDays)
		if (fast !== null) {
			return resolveIn(fast, await timezoneOf(ctx), now())
		}
		const parsed = parsePeriodSchema.safeParse(input)
		if (!parsed.success) {
			throw new AnalyticsError(
				'invalid_period',
				`Invalid period: ${z.prettifyError(parsed.error)}`
			)
		}
		return resolveIn(parsed.data, await timezoneOf(ctx), now())
	}

	const timezoneOf = async (ctx: Ctx) => {
		const timezone = (await options.timezone?.(ctx)) || 'UTC'
		if (!isValidTimezone(timezone)) {
			throw new AnalyticsError(
				'invalid_timezone',
				`Unknown timezone ${timezone}`
			)
		}
		return timezone
	}

	const resolveRowScope = async (
		dataset: AnyDataset,
		ctx: Ctx
	): Promise<{ where: Expr<'boolean'> | null; cacheKey: string | null }> => {
		if (!options.rowScope) return { where: null, cacheKey: null }
		const raw: unknown = await options.rowScope(dataset, ctx)
		if (raw === allRows) return { where: null, cacheKey: null }
		const where =
			raw instanceof Expr
				? raw
				: typeof raw === 'object' &&
						raw !== null &&
						'where' in raw &&
						(raw as { where: unknown }).where instanceof Expr
					? ((raw as { where: Expr<'boolean'> }).where as Expr<'boolean'>)
					: null
		if (!where) {
			throw new AnalyticsError(
				'missing_row_scope',
				`Refusing to query ${dataset.key} without a row scope (return allRows for unrestricted access)`
			)
		}
		const explicitKey =
			raw instanceof Expr
				? undefined
				: (raw as { cacheKey?: string | undefined }).cacheKey
		validateExprColumns(where.node, dataset.from, `rowScope for ${dataset.key}`)
		if (explicitKey !== undefined) return { where, cacheKey: explicitKey }
		const compiled = sourceFor(dataset).source.dialect.compile({
			from: dataset.from,
			virtualJoins: [],
			where: [where.node],
			select: [{ alias: 's', node: { kind: 'param', value: 1 } }],
			groupBy: [],
			orderBy: [],
			limit: null,
			now: EPOCH_NOW
		})
		return {
			where,
			cacheKey: stableJson({ text: compiled.text, values: compiled.values })
		}
	}

	const currencyHook = options.currency as
		| ((ctx: Ctx) => CurrencyScope | Promise<CurrencyScope>)
		| undefined

	const resolveCurrencyScope = async (
		callerCtx: Ctx
	): Promise<ResolvedCurrencyScope | null> => {
		if (!currencyHook) return null
		const refuse = (message: string) =>
			new AnalyticsError('mixed_currency', message, {
				measure: '',
				currencies: []
			})
		const raw: unknown = await currencyHook(callerCtx)
		if (raw === mixedCurrency) {
			return { kind: 'mixed', currencies: [], raw: mixedCurrency }
		}
		if (typeof raw === 'string') {
			const code = raw.trim()
			if (code === '') {
				throw refuse('Refusing to query with an empty currency code')
			}
			return { kind: 'single', code, raw: code }
		}
		if (Array.isArray(raw)) {
			if (raw.length === 0) {
				throw refuse('Refusing to query with an empty currency list')
			}
			const codes: string[] = []
			const seen = new Set<string>()
			for (const item of raw) {
				if (typeof item !== 'string' || item.trim() === '') {
					throw refuse(
						'Currency list must contain only non-empty currency codes'
					)
				}
				const code = item.trim()
				if (!seen.has(code)) {
					seen.add(code)
					codes.push(code)
				}
			}
			if (codes.length === 1 && codes[0] !== undefined) {
				return { kind: 'single', code: codes[0], raw: codes }
			}
			return { kind: 'mixed', currencies: codes, raw: codes }
		}
		throw refuse(
			'Currency hook must return a currency code, list of codes, or mixedCurrency'
		)
	}

	/** Parse, authorize, and resolve everything that comes from hooks. */
	const prepare = async (
		input: unknown,
		ctx: Ctx,
		batch?: BatchPlanner,
		useRollups = true
	): Promise<Prepared> => {
		let parsedQuery = fastParseQuery(
			input,
			byKey,
			maxLimit,
			maxMeasures,
			maxGroupBy,
			maxPeriodDays
		)
		if (!parsedQuery) {
			const parsed = parseSchema.safeParse(input)
			if (!parsed.success) {
				throw new AnalyticsError(
					'invalid_query',
					`Invalid analytics query: ${z.prettifyError(parsed.error)}${unknownDatasetHint(datasetKeyIn(input))}`,
					parsed.error.issues
				)
			}
			parsedQuery = parsed.data as ParsedQuery
		}

		const dataset = datasetOf(parsedQuery.dataset)
		// Sorting names only asked measures and grouped dimensions, so these cover it.
		const dimensionsUsed = [
			...(parsedQuery.groupBy ?? []),
			...(parsedQuery.filters ?? []).map((filter) => filter.dimension)
		]
		await authorizeUse(
			dataset,
			ctx,
			(restricted) =>
				restricted.filter((field) =>
					field.kind === 'measure'
						? parsedQuery.measures.includes(field.key)
						: field.kind === 'dimension' && dimensionsUsed.includes(field.key)
				),
			batch
		)
		const tenant = tenantFor(dataset, ctx)

		const [timezone, { where, cacheKey: rowScopeKey }, currencyScope] =
			await resolveHooks(dataset, ctx, batch, true)
		const rowScope = where?.node ?? null
		const query = normalizeQuery(dataset, parsedQuery)
		const moneyLeaves = moneyLeafMeasures(dataset, query.measures)
		const firstMoneyMeasure =
			query.measures.find(
				(key) =>
					(dataset.measures[key] as AnyMeasure | undefined)?.result === 'money'
			) ?? moneyLeaves[0]
		if (firstMoneyMeasure !== undefined && !dataset.currencyColumn) {
			if (!currencyScope) {
				throw new AnalyticsError(
					'mixed_currency',
					`Measure ${firstMoneyMeasure} requires a currency hook or dataset.currencyColumn`,
					{ measure: firstMoneyMeasure, currencies: [] }
				)
			}
			if (currencyScope.kind === 'mixed') {
				throw new AnalyticsError(
					'mixed_currency',
					`Cannot aggregate money measure ${firstMoneyMeasure} across mixed currencies without a currencyColumn`,
					{
						measure: firstMoneyMeasure,
						currencies: currencyScope.currencies
					}
				)
			}
		}
		const currencyScopeKey = currencyScope
			? currencyScope.kind === 'single'
				? `single:${currencyScope.code}`
				: `mixed:${[...currencyScope.currencies].sort().join(',')}`
			: null
		const at = now()
		const period = periodOnField(
			dataset,
			query.time,
			resolveIn(query.period, timezone, at)
		)
		// The schema refuses compare / compareToPrevious with an all-time period.
		const previous =
			query.compare && period ? comparisonPeriod(period, query.compare) : null

		const selectedRollup =
			useRollups && dataset.rollups && dataset.rollups.length > 0
				? await selectRollup({
						dataset,
						query,
						period,
						previous,
						timezone,
						tenant,
						now: at,
						rowScope,
						singleCurrencyFromCtx: currencyScope?.kind === 'single'
					})
				: null

		return {
			dataset,
			effectiveDataset: selectedRollup?.dataset ?? dataset,
			query,
			tenant,
			timezone,
			period,
			previous,
			rowScope,
			effectiveRowScope: selectedRollup ? selectedRollup.rowScope : rowScope,
			rowScopeKey,
			currencyScope,
			currencyScopeKey,
			rollupKey: selectedRollup?.rollup.key ?? null,
			// A rollup may lag behind the days it covers, and is small already.
			historyTtlMs:
				useRollups && !selectedRollup ? (dataset.historyTtlMs ?? null) : null,
			now: at
		}
	}

	/**
	 * Runs a prepared query. Without label lookups its statements start (or join `batch`)
	 * before the first await, which is what lets a batch know when every query has arrived.
	 */
	const runQuery = async (
		prepared: Prepared,
		ctx: Ctx,
		signal: AbortSignal | undefined,
		batch: BatchPlanner | undefined,
		metric: string | undefined,
		bypassCache: boolean,
		querySpan?: OtelSpanLike
	): Promise<ShapedResult> => {
		const { dataset, effectiveDataset, query, tenant, timezone } = prepared
		const { period, previous } = prepared
		const { name: sourceName, source } = sourceFor(dataset)
		const { dialect } = source
		const executionBatch: object = batch ?? {}
		const runOn =
			(target: AnyDataset) =>
			(
				statement: SelectStatement,
				sig: AbortSignal | undefined,
				traceMeta?: StatementTraceMeta
			) =>
				execute(
					target,
					statement,
					sig,
					tenant,
					executionBatch,
					bypassCache,
					traceMeta
				)
		// The query's statements read `effectiveDataset`; label lookups read the dataset itself.
		const runStatement = runOn(effectiveDataset)
		const soloTraceMeta: StatementTraceMeta | undefined = tracing
			? {
					kind: 'query',
					...(prepared.rollupKey !== null && { rollup: prepared.rollupKey }),
					...(metric !== undefined && { metrics: [metric] })
				}
			: undefined
		const run = (statement: SelectStatement) =>
			runStatement(
				withComment(statement, commentTags, dataset.key, [metric]),
				signal,
				soloTraceMeta
			)

		// A split statement needs a planner for its parts, also outside a batch.
		const { historyTtlMs } = prepared
		const planner =
			batch ??
			(historyTtlMs === null
				? undefined
				: new BatchPlanner(tracing, backpressure))
		const submit = (request: BatchRequest, to: BatchPlanner) => {
			const direct = (part: BatchRequest) => to.submit(part)
			return historyTtlMs === null
				? direct(request)
				: history.run(request, historyTtlMs, direct, bypassCache)
		}

		const open = openFilters(dataset, query)
		const resolvedValues =
			open.length > 0
				? await resolveOpenValues(prepared, open, runOn(dataset), {
						signal,
						batch,
						dialect,
						ttlCache: bypassCache ? undefined : lookupCache,
						querySpan
					})
				: new Map<NormalizedFilter, (string | number)[]>()
		let resolverFilters: NormalizedFilter[] | undefined
		const plan = planOf(prepared, metric, resolvedValues)

		/**
		 * Finishes what the database cannot compute in `rows` (shaped from `kept`) and `totals` if
		 * given: divides each per-day measure by its days, and fills each resolved measure.
		 */
		const resolveMeasures = async (
			target: ResolvedPeriod | null,
			groupBy: readonly string[],
			kept: readonly Row[],
			rows: Row[],
			rawTotals: Row,
			totals: Row | undefined
		) => {
			perDayValues(
				dataset,
				query.measures,
				query.time,
				groupBy,
				target,
				rows,
				totals
			)
			for (const key of query.measures) {
				const entry: AnyMeasure | undefined = dataset.measures[key]
				if (entry?.kind !== 'resolved') continue

				const used = (raw: Row) =>
					shapeMeasures(dataset, entry.uses, raw, dialect)
				const resolver = resolverFor(dataset, key)
				resolverFilters ??= resolvedFilters(query, resolvedValues)
				const resolverInput: Parameters<typeof resolver>[0] = {
					rows: kept.map((raw, index) => ({
						dimensions: Object.fromEntries(
							groupBy.map((group) => [group, rows[index]?.[group]])
						),
						values: used(raw)
					})),
					totals: used(rawTotals),
					groupBy,
					filters: resolverFilters,
					period: resultPeriod(target, timezone),
					tenant,
					ctx
				}
				const output = tracing
					? await tracing.inSpan(
							`measurr.resolver ${dataset.key}.${key}`,
							{
								attributes: {
									'measurr.operation': 'resolver',
									'measurr.dataset': dataset.key,
									'measurr.measure': key,
									'measurr.rows': rows.length
								}
							},
							async () => resolver(resolverInput),
							signal
						)
					: await resolver(resolverInput)
				if (output.rows.length !== rows.length) {
					throw new Error(
						`The resolver for ${dataset.key}.${key} returned ${output.rows.length} values for ${rows.length} rows`
					)
				}

				const value = (raw: number | null | undefined) => {
					const finite =
						typeof raw === 'number' && Number.isFinite(raw) ? raw : null
					return entry.result === 'count' ? (finite ?? 0) : finite
				}
				rows.forEach((row, index) => {
					setEntry(row, key, value(output.rows[index]))
				})
				if (totals) setEntry(totals, key, value(output.totals))
			}
		}

		const notes = resultNotes(dataset, query, timezone, period !== null)
		const verify = (input: {
			grouped: boolean
			currentRows: readonly Row[]
			previousRows: readonly Row[] | null
			currentTotalsRaw: Row | undefined
			previousTotalsRaw: Row | undefined
			currentTotalsShaped: Row | undefined
			previousTotalsShaped: Row | undefined
		}) =>
			verifyMoneyAndBuildFields({
				dataset,
				query,
				currencyScope: prepared.currencyScope,
				minorUnitsOverrides: options.minorUnits,
				notes,
				...input
			})

		if (plan.kind === 'groupingSets') {
			const sets = query.groupingSets ?? []
			const batchTrace =
				planner && tracing
					? {
							spanContext: spanContextOf(querySpan),
							queryId: {},
							dispatch: createContextDispatcher()
						}
					: undefined
			const runPeriod = async ({
				period: target,
				plan: planned,
				empty,
				toBatchRequest
			}: GroupingSetsPeriod) => {
				const runForPeriod =
					planner && toBatchRequest
						? (_statement: SelectStatement) =>
								submit(
									toBatchRequest({
										execute: runStatement,
										sourceName,
										signal,
										...batchTrace
									}),
									planner
								)
						: run
				const raw = await groupingSetRows(
					planned,
					sets,
					empty,
					runForPeriod,
					dialect
				)
				const rawTotals = raw.totals ?? {}
				const totals = shapeMeasures(
					dataset,
					query.measures,
					rawTotals,
					dialect
				)
				let truncated = false
				const groupingSets: GroupingSetResult<Row, string[]>[] = []
				for (const [index, dims] of sets.entries()) {
					const setQuery = setQueryFor(dataset, query, dims)
					const rawRows = raw.perSet[index] ?? []
					const sorted =
						dims.length > 0
							? sortRawRows(dataset, setQuery, [...rawRows], dialect)
							: rawRows
					const shaped = shapeRows(dataset, setQuery, sorted, dialect)
					if (shaped.truncated) truncated = true
					// Every set's resolver call answers the totals; the first answer is kept.
					await resolveMeasures(
						target,
						dims,
						shaped.kept,
						shaped.rows,
						rawTotals,
						index === 0 ? totals : undefined
					)
					groupingSets.push({ groupBy: [...dims], rows: shaped.rows })
				}

				const asked = groupingSets.find(
					({ groupBy }) =>
						groupBy.length === query.groupBy.length &&
						query.groupBy.every((key) => groupBy.includes(key))
				)
				return {
					rows: asked?.rows ?? [],
					...(query.totals && { totals }),
					groupingSets,
					truncated,
					raw
				}
			}

			const [current, before] = await Promise.all([
				runPeriod(plan.current),
				plan.previous && runPeriod(plan.previous)
			])

			// Money is checked over the grouped sets' rows, or the one grand-total row.
			const hasGroupedSet = sets.some((dims) => dims.length > 0)
			const rawRowsOf = ({ raw }: typeof current) =>
				hasGroupedSet
					? raw.perSet.flatMap((rows, index) =>
							(sets[index]?.length ?? 0) > 0 ? rows : []
						)
					: (raw.perSet[0] ?? [])
			const fields = verify({
				grouped: hasGroupedSet,
				currentRows: rawRowsOf(current),
				previousRows: before ? rawRowsOf(before) : null,
				currentTotalsRaw: hasGroupedSet ? current.raw.totals : undefined,
				previousTotalsRaw:
					before && hasGroupedSet ? before.raw.totals : undefined,
				currentTotalsShaped: current.totals,
				previousTotalsShaped: before?.totals
			})

			return {
				period: resultPeriod(period, timezone),
				rows: current.rows,
				...(current.totals && { totals: current.totals }),
				groupingSets: current.groupingSets,
				...(before &&
					previous && {
						previous: {
							period: resultPeriod(previous, timezone),
							rows: before.rows,
							...(before.totals && { totals: before.totals }),
							groupingSets: before.groupingSets
						}
					}),
				notes,
				truncated: current.truncated,
				fields
			}
		}

		const { statements: slots, skip, empty } = plan
		const batchTrace =
			planner && tracing
				? {
						spanContext: spanContextOf(querySpan),
						queryId: {},
						dispatch: createContextDispatcher()
					}
				: undefined
		const runSlot = (name: SlotName): Promise<readonly Row[]> | null => {
			const slot = slots[name]
			if (!slot) return null
			if (skip[name]) return Promise.resolve(slot.grouped ? [] : [{}])
			if (!planner) return run(slot.alone())
			const request = slot.toBatchRequest({
				execute: runStatement,
				sourceName,
				signal,
				...batchTrace
			})
			return submit(request, planner)
		}
		const [
			comparisonRows,
			rowsCurrentRes,
			rowsPreviousRes,
			totalsCurrentRes,
			totalsPreviousRes
		] = await Promise.all(SLOT_NAMES.map(runSlot))

		const grouped = query.groupBy.length > 0
		let currentRows: readonly Row[]
		let previousRows: readonly Row[]
		let totalsRow: Row | undefined
		let previousTotalsRow: Row | undefined
		if (grouped) {
			if (comparisonRows && slots.comparisonUnion) {
				const curr: Row[] = []
				const prev: Row[] = []
				let currTot: Row | undefined
				let prevTot: Row | undefined
				for (const row of comparisonRows) {
					const part = dialect.decodeNumber(row[COMPARISON_PART_ALIAS])
					if (part === 0) curr.push(row)
					else if (part === 1) prev.push(row)
					else if (part === 2) currTot = row
					else if (part === 3) prevTot = row
				}
				currentRows = empty.current ? [] : curr
				previousRows = empty.previous ? [] : prev
				if (slots.comparisonUnionTotals) {
					totalsRow =
						!empty.current && currTot
							? rollupRawTotals(dataset, query.measures, [currTot], dialect)
							: {}
					previousTotalsRow =
						!empty.previous && prevTot
							? rollupRawTotals(dataset, query.measures, [prevTot], dialect)
							: {}
				} else {
					totalsRow = totalsCurrentRes?.[0]
					previousTotalsRow = slots.combinedComparison
						? totalsRow && previousRow(totalsRow)
						: totalsPreviousRes?.[0]
				}
			} else if (comparisonRows) {
				const split = splitGroupedComparisonRows(
					dataset,
					query,
					comparisonRows,
					dialect
				)
				currentRows = empty.current ? [] : split.currentRows
				previousRows = empty.previous ? [] : split.previousRows
				totalsRow = slots.rollupTotals
					? rollupRawTotals(dataset, query.measures, currentRows, dialect)
					: totalsCurrentRes?.[0]
				previousTotalsRow = slots.rollupTotals
					? rollupRawTotals(dataset, query.measures, previousRows, dialect)
					: slots.combinedComparison
						? totalsRow && previousRow(totalsRow)
						: totalsPreviousRes?.[0]
			} else {
				currentRows = rowsCurrentRes ?? []
				previousRows = rowsPreviousRes ?? []
				totalsRow = slots.rollupTotals
					? rollupRawTotals(dataset, query.measures, currentRows, dialect)
					: totalsCurrentRes?.[0]
				previousTotalsRow = slots.rollupTotals
					? rollupRawTotals(dataset, query.measures, previousRows, dialect)
					: slots.combinedComparison
						? totalsRow && previousRow(totalsRow)
						: totalsPreviousRes?.[0]
			}
		} else {
			// Adjacent ungrouped comparisons read both periods in one statement; YoY reads two.
			const read = totalsCurrentRes ?? []
			currentRows = empty.current && slots.combinedComparison ? [{}] : read
			previousRows = slots.combinedComparison
				? empty.previous
					? [{}]
					: read.map(previousRow)
				: (totalsPreviousRes ?? [])
		}

		const shapePeriod = async (
			target: ResolvedPeriod | null,
			rawRows: readonly Row[],
			rawTotals: Row | undefined
		) => {
			const { rows, kept, truncated } = shapeRows(
				dataset,
				query,
				rawRows,
				dialect
			)
			// Without a totals statement, a grouped query's totals stay empty (and unreturned).
			const totalsOf = rawTotals ?? (grouped ? {} : (rawRows[0] ?? {}))
			const totals = shapeMeasures(dataset, query.measures, totalsOf, dialect)
			await resolveMeasures(target, query.groupBy, kept, rows, totalsOf, totals)
			return { rows, ...(query.totals && { totals }), truncated }
		}

		const [current, before] = await Promise.all([
			shapePeriod(period, currentRows, totalsRow),
			previous &&
				shapePeriod(previous, previousRows, previousTotalsRow).then(
					({ rows, totals }) => ({
						period: resultPeriod(previous, timezone),
						rows,
						...(totals && { totals })
					})
				)
		])

		const fields = verify({
			grouped,
			currentRows,
			previousRows: previous ? previousRows : null,
			currentTotalsRaw: grouped ? totalsRow : undefined,
			previousTotalsRaw: grouped && previous ? previousTotalsRow : undefined,
			currentTotalsShaped: current.totals,
			previousTotalsShaped: before?.totals
		})

		return {
			period: resultPeriod(period, timezone),
			rows: current.rows,
			...(current.totals && { totals: current.totals }),
			...(before && { previous: before }),
			notes,
			truncated: current.truncated,
			fields
		}
	}

	const report = (event: AnalyticsQueryEvent<DS[number]['key']>, ctx: Ctx) =>
		quietly(() => options.onQuery?.(event, ctx))

	/** The cached result, or null; a failing or malformed cache entry is a miss. */
	const cachedResult = async (
		key: string,
		entry: CacheEntry<Ctx, DS[number]['key']>,
		batch: BatchPlanner | undefined,
		slot: BatchSlot | undefined,
		spanContext?: OtelSpanContextLike
	): Promise<ShapedResult | null> => {
		const validate = (value: unknown): ShapedResult | null => {
			if (value === null || value === undefined) return null
			const ds = byKey.get(entry.dataset)
			if (ds && isValidCachedResult(ds, value)) {
				return value as ShapedResult
			}
			const parsed = resultSchemaFor(entry.dataset).safeParse(value)
			return parsed.success ? (parsed.data as ShapedResult) : null
		}
		try {
			if (batch && cacheGetMany) {
				const value = await batch.cacheGet(
					key,
					entry,
					cacheGetMany,
					slot,
					spanContext
				)
				return validate(value)
			}
			slot?.reachedCache()
			if (!tracing) {
				return validate(await options.cache?.get(key, entry))
			}
			return await tracing.inSpan(
				'measurr.cache.get',
				{
					attributes: {
						'measurr.operation': 'cache_get',
						'measurr.dataset': entry.dataset,
						...(entry.metric !== undefined && {
							'measurr.metric': entry.metric
						})
					}
				},
				async (cacheSpan) => {
					const hit = validate(await options.cache?.get(key, entry))
					tracing.setAttributes(cacheSpan, {
						'measurr.cache': hit ? 'hit' : 'miss'
					})
					return hit
				}
			)
		} catch {
			slot?.reachedCache()
			return null
		}
	}

	// A cache that cannot store is a slower query, not a failed one.
	const store = (
		key: string,
		result: ShapedResult,
		entry: CacheEntry<Ctx, DS[number]['key']>
	) =>
		quietly(() =>
			options.cache?.set(key, result as QueryResult<Row, Row>, entry)
		)

	const query = async (
		input: unknown,
		ctx: Ctx,
		queryOptions: QueryOptions = {}
	): Promise<ShapedResult> => {
		const {
			signal: userSignal,
			timeoutMs,
			bypassCache: rawBypassCache,
			metric: explicitMetric,
			useRollups = true
		} = queryOptions
		const rawAmbient = currentBatchScope()
		const ownAmbient =
			rawAmbient && batches.has(rawAmbient.batch) ? rawAmbient : undefined
		const metric =
			explicitMetric ??
			(ownAmbient &&
			(queryOptions.batch === undefined ||
				(queryOptions.batch as unknown) === ownAmbient.batch)
				? ownAmbient.metric
				: undefined)
		const hasBatch =
			queryOptions.batch !== undefined || ownAmbient !== undefined
		const bypassCache = Boolean(rawBypassCache) || !useRollups
		const onCacheStatus = (
			queryOptions as { [ON_CACHE_STATUS]?: (cached: boolean) => void }
		)[ON_CACHE_STATUS]
		const startedAt = performance.now()
		const dataset = knownDatasetKey(input)
		let cache: AnalyticsQueryEvent['cache']
		let rollupUsed: string | undefined
		const heard = (rows: number) => ({
			dataset,
			...(metric !== undefined && { metric }),
			...(rollupUsed !== undefined && { rollup: rollupUsed }),
			durationMs: Math.round(performance.now() - startedAt),
			rows
		})
		let slot: BatchSlot | undefined
		const { signal, dispose } = createTimeoutSignal(userSignal, timeoutMs)

		const runBody = async (
			span: OtelSpanLike | undefined
		): Promise<ShapedResult> => {
			try {
				signal?.throwIfAborted()
				const batch = batchOf(queryOptions.batch)
				slot = batch?.join()
				const prepared = await prepare(input, ctx, batch, useRollups)
				rollupUsed = prepared.rollupKey ?? undefined
				if (span && tracing) {
					tracing.setAttributes(span, {
						'measurr.measures': [...prepared.query.measures],
						...(prepared.query.groupBy.length > 0 && {
							'measurr.group_by': [...prepared.query.groupBy]
						}),
						...(prepared.query.groupingSets !== null && {
							'measurr.grouping_sets': prepared.query.groupingSets.length
						}),
						...(prepared.query.compare !== null && {
							'measurr.compare': prepared.query.compare
						}),
						...(prepared.period
							? { 'measurr.period.days': prepared.period.days }
							: { 'measurr.period.all': true }),
						...(rollupUsed !== undefined && { 'measurr.rollup': rollupUsed })
					})
				}
				const entry: CacheEntry<Ctx, DS[number]['key']> = {
					dataset: prepared.dataset.key,
					ctx,
					...(metric !== undefined && { metric }),
					period: resultPeriod(prepared.period, prepared.timezone),
					historical: Boolean(
						prepared.period &&
							prepared.period.end.getTime() <= prepared.now.getTime()
					)
				}
				const fingerprint = fingerprints.get(prepared.dataset.key)
				const key =
					options.cache && fingerprint && useRollups
						? await cacheKey(prepared, await fingerprint)
						: null
				let result: ShapedResult | null = null
				if (key && !bypassCache) {
					result = await cachedResult(
						key,
						entry,
						batch,
						slot,
						spanContextOf(span)
					)
				} else {
					slot?.reachedCache()
				}
				if (key) {
					cache = result ? 'hit' : 'miss'
					if (span && tracing) {
						tracing.setAttributes(span, { 'measurr.cache': cache })
					}
					onCacheStatus?.(cache === 'hit')
				}
				if (!result) {
					const dedupeKey =
						deduplicateInFlight && !bypassCache
							? (key ?? inFlightKey(prepared))
							: null
					const runAndStore = async (runSignal: AbortSignal | undefined) => {
						const fresh = await runQuery(
							prepared,
							ctx,
							runSignal,
							batch,
							metric,
							bypassCache,
							span
						)
						if (key) store(key, fresh, entry)
						return fresh
					}
					const existing = dedupeKey ? inFlight.get(dedupeKey) : undefined
					if (existing && span && tracing) {
						tracing.setAttributes(span, { 'measurr.deduplicated': true })
						linkSpan(span, inFlightSpans?.get(existing))
					}
					const running = dedupeKey
						? share(inFlight, dedupeKey, runAndStore, signal)
						: runAndStore(signal)
					if (dedupeKey && !existing && span && inFlightSpans) {
						const created = inFlight.get(dedupeKey)
						const spanCtx = spanContextOf(span)
						if (created && spanCtx) inFlightSpans.set(created, spanCtx)
					}
					// Its statements are with the batch by now, or come after its label lookups.
					slot?.done()
					result = await running
				}

				if (span && tracing) {
					tracing.setAttributes(span, {
						'measurr.rows': result.rows.length,
						...(result.truncated && { 'measurr.truncated': true })
					})
				}
				report(
					{
						...heard(result.rows.length),
						outcome: 'success',
						...(cache && { cache })
					},
					ctx
				)
				return {
					...result,
					fields:
						result.fields ?? resultFields(prepared.dataset, prepared.query)
				}
			} catch (error) {
				report(
					{ ...heard(0), outcome: 'error', ...(cache && { cache }), error },
					ctx
				)
				throw error
			} finally {
				// A query that failed or was answered by the cache adds no statement.
				slot?.done()
			}
		}

		try {
			if (!tracing) return await runBody(undefined)
			const name = metric
				? `measurr.query ${metric}`
				: dataset !== null
					? `measurr.query ${dataset}`
					: 'measurr.query'
			return await tracing.inSpan(
				name,
				{
					attributes: {
						'measurr.operation': 'query',
						...(dataset !== null && { 'measurr.dataset': dataset }),
						...(metric !== undefined && { 'measurr.metric': metric }),
						...(hasBatch && { 'measurr.batch': true }),
						...(bypassCache && { 'measurr.bypass_cache': true }),
						...tracing.callAttributes(
							{
								operation: 'query',
								...(dataset !== null && { dataset }),
								...(metric !== undefined && { metric })
							},
							ctx
						)
					}
				},
				runBody,
				signal
			)
		} finally {
			dispose()
		}
	}

	/** The plan of a prepared query, with the keys its label lookups found (none to explain it). */
	const planOf = (
		prepared: Prepared,
		metric?: string,
		resolvedValues: PlanContext['resolvedValues'] = new Map()
	) =>
		planPrepared(
			prepared,
			// Its statements read `effectiveDataset`, so the row scope is rewritten onto it.
			planContextOf(prepared, prepared.effectiveRowScope, resolvedValues),
			sourceFor(prepared.dataset).source.dialect,
			metric,
			commentTags
		)

	const explain = async (
		input: unknown,
		ctx: Ctx,
		explainOptions?: { useRollups?: boolean | undefined }
	): Promise<CompiledStatement[]> => {
		const prepared = await prepare(
			input,
			ctx,
			undefined,
			explainOptions?.useRollups ?? true
		)
		const plan = planOf(prepared)
		// The statements the query runs on its own, even those it skips as provably empty.
		const statements =
			plan.kind === 'groupingSets'
				? [plan.current, plan.previous].flatMap((planned) =>
						planned ? groupingSetStatements(planned.plan) : []
					)
				: SLOT_NAMES.flatMap((name) => plan.statements[name]?.alone() ?? [])
		return statements.map((statement) =>
			// Statements read `effectiveDataset`, whose time fields bound their partitions.
			compileFor(
				prepared.effectiveDataset,
				withComment(statement, commentTags, prepared.dataset.key, [])
			)
		)
	}

	const explainBatch = async (
		inputs: readonly unknown[],
		ctx: Ctx,
		explainOptions?: { metrics?: readonly (string | undefined)[] | undefined }
	): Promise<ExplainedStatement[]> => {
		if (inputs.length === 0) return []
		const planner = new BatchPlanner()
		const preparedList = await Promise.all(
			inputs.map((input) => prepare(input, ctx, planner))
		)
		const captured: ExplainedStatement[] = []
		const submissions: Promise<readonly Row[]>[] = []

		for (const [index, prepared] of preparedList.entries()) {
			const metric = explainOptions?.metrics?.[index]
			const { dataset, rollupKey } = prepared
			const source = sourceFor(dataset).name
			const record = (statement: SelectStatement): Promise<readonly Row[]> => {
				captured.push({
					...compileFor(prepared.effectiveDataset, statement),
					source,
					dataset: dataset.key,
					...(rollupKey !== null && { rollup: rollupKey })
				})
				return Promise.resolve([])
			}
			const plan = planOf(prepared, metric)
			if (plan.kind === 'groupingSets') {
				for (const planned of [plan.current, plan.previous]) {
					if (!planned || planned.empty) continue
					if (planned.toBatchRequest) {
						submissions.push(
							planner.submit(
								planned.toBatchRequest({ execute: record, signal: undefined })
							)
						)
						continue
					}
					for (const statement of groupingSetStatements(planned.plan)) {
						void record(
							withComment(statement, commentTags, dataset.key, [metric])
						)
					}
				}
				continue
			}
			for (const name of SLOT_NAMES) {
				const slot = plan.statements[name]
				if (!slot || plan.skip[name]) continue
				submissions.push(
					planner.submit(
						slot.toBatchRequest({ execute: record, signal: undefined })
					)
				)
			}
		}

		await Promise.all(submissions)
		return captured
	}

	const listValues = async (
		datasetKey: string,
		dimensionKey: string,
		ctx: Ctx,
		listOptions: ListValuesOptions = {}
	): Promise<DimensionValueOption[]> => {
		const { signal, dispose } = createTimeoutSignal(
			listOptions.signal,
			listOptions.timeoutMs
		)
		const runBody = async (
			span: OtelSpanLike | undefined
		): Promise<DimensionValueOption[]> => {
			signal?.throwIfAborted()
			const limit = listOptions.limit ?? 50
			if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
				throw invalidQuery(
					`limit must be an integer between 1 and 500 (got ${limit})`
				)
			}
			const dataset = datasetOf(datasetKey)
			await authorizeUse(dataset, ctx, (restricted) => {
				const dimension: AnyDimension | undefined =
					dataset.dimensions[dimensionKey]
				if (!dimension) {
					throw invalidQuery(
						`Dataset ${dataset.key} has no dimension ${dimensionKey}${didYouMeanSuffix(dimensionKey, Object.keys(dataset.dimensions))}`
					)
				}
				if (dimension.category !== 'closed' && dimension.category !== 'open') {
					throw invalidQuery(
						`Dimension ${dimensionKey} of ${dataset.key} is not a discrete dimension and cannot list values`
					)
				}
				return restricted.filter(
					(field) => field.kind === 'dimension' && field.key === dimensionKey
				)
			})
			const tenant = tenantFor(dataset, ctx)
			const dimension = dataset.dimensions[dimensionKey] as AnyDimension

			if (dimension.category === 'closed') {
				const search = listOptions.search?.toLowerCase() ?? ''
				const values: DimensionValueOption[] = []
				for (const [key, label] of Object.entries(dimension.values)) {
					if (
						search !== '' &&
						!label.toLowerCase().includes(search) &&
						!key.toLowerCase().includes(search)
					) {
						continue
					}
					values.push({ key, label })
					if (values.length >= limit) break
				}
				if (span && tracing) {
					tracing.setAttributes(span, {
						'measurr.dimension.category': 'closed',
						'measurr.rows': values.length
					})
				}
				return values
			}

			const scope = await resolveRowScope(dataset, ctx)
			const { dialect } = sourceFor(dataset).source
			const statement = planLookup(dataset, dimensionKey, tenant, null, now(), {
				search: listOptions.search,
				limit,
				rowScope: scope.where?.node ?? null,
				timezone: await timezoneOf(ctx),
				semiJoin: dialect.capabilities?.semiJoinLookup
			})
			const rows = await execute(
				dataset,
				statement,
				signal,
				tenant,
				{},
				false,
				tracing ? { kind: 'lookup', dimension: dimensionKey } : undefined
			)
			const result = rows.map((row) => ({
				// Lookups read only non-null keys.
				key: decodeKey(dimension, row.key, dialect) as string | number,
				label: String(row.label ?? row.key)
			}))
			if (span && tracing) {
				tracing.setAttributes(span, {
					'measurr.dimension.category': 'open',
					'measurr.rows': result.length
				})
			}
			return result
		}
		try {
			if (!tracing) return await runBody(undefined)
			const knownDs = byKey.get(datasetKey)
			const knownDim =
				knownDs && Object.hasOwn(knownDs.dimensions, dimensionKey)
					? dimensionKey
					: null
			const name =
				knownDs && knownDim
					? `measurr.list_values ${knownDs.key}.${knownDim}`
					: knownDs
						? `measurr.list_values ${knownDs.key}`
						: 'measurr.list_values'
			return await tracing.inSpan(
				name,
				{
					attributes: {
						'measurr.operation': 'list_values',
						...(knownDs && { 'measurr.dataset': knownDs.key }),
						...(knownDim && { 'measurr.dimension': knownDim }),
						...tracing.callAttributes(
							{
								operation: 'list_values',
								...(knownDs && { dataset: knownDs.key }),
								...(knownDim && { dimension: knownDim })
							},
							ctx
						)
					}
				},
				runBody,
				signal
			)
		} finally {
			dispose()
		}
	}

	const prepareRows = async (
		input: unknown,
		ctx: Ctx,
		rawOptions?: RowsCallOptions
	): Promise<PreparedRows> => {
		if (typeof input !== 'object' || input === null || !('dataset' in input)) {
			throw invalidQuery('Rows query must specify a dataset')
		}
		const datasetKey = String((input as { dataset: unknown }).dataset)
		const dataset = datasetOf(datasetKey)
		if (!dataset.rows) {
			throw invalidQuery(
				`Dataset ${dataset.key} does not declare a rows drill-down configuration`
			)
		}
		const rowsConfig = dataset.rows
		const firstMeasure = Object.keys(dataset.measures)[0]
		if (!firstMeasure) {
			throw new Error(`Dataset ${dataset.key} has no measures`)
		}
		const baseObj = input as Record<string, unknown>
		const parsed = parseSchema.safeParse({
			dataset: dataset.key,
			measures: [firstMeasure],
			...(baseObj.filters !== undefined && { filters: baseObj.filters }),
			...(baseObj.period !== undefined && { period: baseObj.period }),
			...(baseObj.time !== undefined && { time: baseObj.time })
		})
		if (!parsed.success) {
			throw new AnalyticsError(
				'invalid_query',
				`Invalid rows query: ${z.prettifyError(parsed.error)}`,
				parsed.error.issues
			)
		}
		const parsedQuery = parsed.data as ParsedQuery

		const page = rawOptions?.page ?? 1
		if (!Number.isInteger(page) || page < 1) {
			throw invalidQuery(`page must be a positive integer (got ${page})`)
		}
		const pageSize = rawOptions?.pageSize ?? 50
		if (
			!Number.isInteger(pageSize) ||
			pageSize < 1 ||
			pageSize > maxRowsPageSize
		) {
			throw invalidQuery(
				`pageSize must be an integer between 1 and ${maxRowsPageSize} (got ${pageSize})`
			)
		}
		const offset = (page - 1) * pageSize
		if (offset > maxRowsOffset) {
			throw invalidQuery(
				`Row offset ${offset} exceeds maximum allowed offset ${maxRowsOffset}`
			)
		}

		const allRowColKeys = Object.keys(rowsConfig.columns)
		const explicitColumns = rawOptions?.columns !== undefined
		let columns = rawOptions?.columns
			? [...new Set(rawOptions.columns)]
			: allRowColKeys
		if (columns.length === 0) {
			throw invalidQuery('rows requires at least one column')
		}
		for (const colKey of columns) {
			if (!Object.hasOwn(rowsConfig.columns, colKey)) {
				throw invalidQuery(
					`Dataset ${dataset.key} has no row column ${colKey}${didYouMeanSuffix(colKey, allRowColKeys)}`
				)
			}
		}

		const cell = rawOptions?.cell
		const cellDims: string[] = []
		if (cell) {
			for (const [dimKey, val] of Object.entries(cell)) {
				if (val === undefined) continue
				const dim = dataset.dimensions[dimKey]
				if (!dim?.groupable) {
					throw invalidQuery(
						`Dataset ${dataset.key} has no groupable dimension ${dimKey} for cell`
					)
				}
				cellDims.push(dimKey)
			}
		}

		const measureKey = rawOptions?.measure
		if (measureKey !== undefined) {
			const entry = dataset.measures[measureKey]
			if (!entry || !Object.hasOwn(dataset.measures, measureKey)) {
				throw invalidQuery(
					`Dataset ${dataset.key} has no measure ${measureKey}`
				)
			}
			if (entry.kind === 'resolved') {
				throw invalidQuery(
					`Resolved measure ${measureKey} cannot filter drill-down rows`
				)
			}
		}

		const rawSort = rawOptions?.sort ?? rowsConfig.defaultSort
		const sort = rawSort.map((term) => {
			if (!Object.hasOwn(rowsConfig.columns, term.by)) {
				throw invalidQuery(
					`Dataset ${dataset.key} has no row column ${term.by} to sort by${didYouMeanSuffix(term.by, allRowColKeys)}`
				)
			}
			return {
				by: term.by,
				direction: term.direction ?? ('asc' as const),
				nulls: term.nulls ?? ('last' as const)
			}
		})

		const search = rawOptions?.search
		const allSearchable = allRowColKeys.filter(
			(k) => rowsConfig.columns[k]?.searchable === true
		)
		if (search !== undefined && search !== '' && allSearchable.length === 0) {
			throw invalidQuery(`Dataset ${dataset.key} has no searchable row columns`)
		}

		const usedDimensions = new Set<string>([
			...cellDims,
			...(parsedQuery.filters ?? []).map((f) => f.dimension)
		])
		const checkedRowCols = new Set<string>([
			...(explicitColumns ? columns : []),
			...sort.map((s) => s.by)
		])
		await authorizeUse(dataset, ctx, (restricted) =>
			restricted.filter((field) => {
				if (field.kind === 'measure') return measureKey === field.key
				if (field.kind === 'dimension') return usedDimensions.has(field.key)
				return checkedRowCols.has(field.key)
			})
		)
		/** Those of the row columns `keys` that `ctx` may read. */
		const readable = async (keys: readonly string[]) => {
			const marked = (restrictedOf.get(dataset.key) ?? []).filter(
				(field) => field.kind === 'rowColumn' && keys.includes(field.key)
			)
			const denied = new Set(
				(await deniedFields(dataset, ctx, marked)).map((field) => field.key)
			)
			return keys.filter((key) => !denied.has(key))
		}
		// Omitted columns are the ones the caller may read; asked ones were refused above.
		if (!explicitColumns) {
			columns = await readable(columns)
			if (columns.length === 0) {
				throw new AnalyticsError(
					'forbidden',
					`Not allowed to read any row columns of ${dataset.key}`
				)
			}
		}
		// Search only reads columns the caller may read.
		const searchableColumns =
			search !== undefined && search !== '' ? await readable(allSearchable) : []

		const tenant = tenantFor(dataset, ctx)

		const hasMoneyColumn = columns.some(
			(k) => rowsConfig.columns[k]?.moneyUnit !== undefined
		)
		const [timezone, scope, currencyScope] = await resolveHooks(
			dataset,
			ctx,
			undefined,
			hasMoneyColumn
		)
		const query = normalizeQuery(dataset, parsedQuery)
		const at = now()
		const period = periodOnField(
			dataset,
			query.time,
			resolveIn(query.period, timezone, at)
		)

		return {
			dataset,
			query,
			tenant,
			timezone,
			period,
			rowScope: scope.where?.node ?? null,
			rowScopeKey: scope.cacheKey,
			currencyScope,
			now: at,
			plan: {
				columns,
				cell,
				measure: measureKey,
				search,
				searchableColumns,
				sort,
				limit: pageSize,
				offset,
				includeCurrency: Boolean(hasMoneyColumn && dataset.currencyColumn)
			},
			page,
			includeTotal: Boolean(rawOptions?.includeTotal),
			hasMoneyColumn
		}
	}

	/** A rows call's page and count statements, and whether they provably match no rows. */
	const rowsStatements = (
		prepared: PreparedRows,
		resolvedValues: PlanContext['resolvedValues'] = new Map()
	) => {
		const { dataset, query, period, plan } = prepared
		const context = planContextOf(prepared, prepared.rowScope, resolvedValues)
		const comment = (statement: SelectStatement) =>
			withComment(statement, commentTags, dataset.key, [])
		// A search no readable column can match finds nothing.
		const unsearchable =
			plan.search !== undefined &&
			plan.search !== '' &&
			plan.searchableColumns?.length === 0
		const page = planRows(dataset, query, context, plan)
		return {
			page: comment(page),
			// The rows the page reads, counted.
			count: prepared.includeTotal
				? comment({
						...page,
						select: [ROW_COUNT],
						orderBy: [],
						limit: null,
						offset: null
					})
				: null,
			empty: unsearchable || isUnsatisfiable(dataset, query, context, period)
		}
	}

	const rows = async (
		input: unknown,
		ctx: Ctx,
		rawOptions?: RowsCallOptions & {
			signal?: AbortSignal | undefined
			timeoutMs?: number | undefined
		}
	): Promise<RowsResult<Row>> => {
		const startedAt = performance.now()
		const datasetKey = knownDatasetKey(input)
		const heard = (rows: number) => ({
			dataset: datasetKey,
			kind: 'rows' as const,
			durationMs: Math.round(performance.now() - startedAt),
			rows
		})
		const { signal, dispose } = createTimeoutSignal(
			rawOptions?.signal,
			rawOptions?.timeoutMs
		)
		const runBody = async (
			span: OtelSpanLike | undefined
		): Promise<RowsResult<Row>> => {
			try {
				signal?.throwIfAborted()
				const prepared = await prepareRows(input, ctx, rawOptions)
				const { dataset, query, tenant, timezone, period, plan } = prepared
				const { columns, limit: pageSize } = plan
				const { dialect } = sourceFor(dataset).source
				const run = (
					statement: SelectStatement,
					sig: AbortSignal | undefined,
					traceMeta?: StatementTraceMeta
				) => execute(dataset, statement, sig, tenant, {}, false, traceMeta)
				const open = openFilters(dataset, query)
				const resolvedValues =
					open.length > 0
						? await resolveOpenValues(prepared, open, run, {
								signal,
								batch: undefined,
								dialect,
								ttlCache: lookupCache
							})
						: new Map<NormalizedFilter, (string | number)[]>()
				const rowsConfig = dataset.rows as NonNullable<AnyDataset['rows']>
				const statements = rowsStatements(prepared, resolvedValues)
				const [rawRows, countRows] = statements.empty
					? [[], prepared.includeTotal ? [{ row_count: 0 }] : undefined]
					: await Promise.all([
							run(
								statements.page,
								signal,
								tracing ? { kind: 'rows' } : undefined
							),
							statements.count &&
								run(
									statements.count,
									signal,
									tracing ? { kind: 'rows_count' } : undefined
								)
						])

				const hasMore = rawRows.length > pageSize
				const kept = hasMore ? rawRows.slice(0, pageSize) : rawRows
				const totalCount =
					prepared.includeTotal && countRows
						? (dialect.decodeNumber(countRows[0]?.row_count) ?? 0)
						: undefined

				// Detect uniform currency across returned page when currencyColumn is present.
				let uniformCurrency: string | null = null
				if (prepared.hasMoneyColumn) {
					if (dataset.currencyColumn) {
						const found = new Set<string>()
						let sawEmpty = false
						for (const raw of kept) {
							const cur = raw[ROW_CURRENCY_ALIAS]
							const str = cur === null || cur === undefined ? '' : String(cur)
							if (str === '') sawEmpty = true
							else found.add(str)
						}
						if (!sawEmpty && found.size === 1) {
							uniformCurrency = [...found][0] ?? null
						}
					} else if (prepared.currencyScope?.kind === 'single') {
						uniformCurrency = prepared.currencyScope.code
					}
				}

				const inferredTypes = new Map<string, SqlType>()
				const outRows = kept.map((raw) => {
					const out: Row = {}
					for (const colKey of columns) {
						const col = rowsConfig.columns[colKey] as AnyRowColumn
						const val = raw[colKey]
						if (val === null || val === undefined) {
							setEntry(out, colKey, null)
							continue
						}
						if (col.moneyUnit !== undefined || col.sqlType === 'number') {
							setEntry(out, colKey, dialect.decodeNumber(val))
							inferredTypes.set(colKey, 'number')
						} else if (col.sqlType === 'timestamp' || val instanceof Date) {
							setEntry(
								out,
								colKey,
								val instanceof Date ? val : new Date(String(val))
							)
							inferredTypes.set(colKey, 'timestamp')
						} else if (col.sqlType === 'boolean' || typeof val === 'boolean') {
							setEntry(out, colKey, Boolean(val))
							inferredTypes.set(colKey, 'boolean')
						} else if (typeof val === 'number') {
							setEntry(out, colKey, val)
							inferredTypes.set(colKey, 'number')
						} else {
							setEntry(out, colKey, String(val))
							inferredTypes.set(colKey, 'string')
						}
					}
					return out
				})

				const fields: RowsField[] = columns.map((colKey) => {
					const col = rowsConfig.columns[colKey] as AnyRowColumn
					const sqlType = col.sqlType ?? inferredTypes.get(colKey) ?? 'string'
					if (col.moneyUnit !== undefined) {
						return {
							key: colKey,
							label: col.label,
							sqlType,
							moneyUnit: col.moneyUnit,
							...moneyOf(uniformCurrency, options.minorUnits)
						}
					}
					return { key: colKey, label: col.label, sqlType }
				})

				if (span && tracing) {
					tracing.setAttributes(span, {
						'measurr.rows': outRows.length,
						'measurr.rows.page': prepared.page,
						'measurr.rows.page_size': pageSize,
						'measurr.rows.has_more': hasMore,
						...(totalCount !== undefined && {
							'measurr.rows.total_count': totalCount
						})
					})
				}

				report({ ...heard(outRows.length), outcome: 'success' }, ctx)

				return {
					period: resultPeriod(period, timezone),
					rows: outRows,
					page: prepared.page,
					pageSize,
					hasMore,
					...(totalCount !== undefined && { totalCount }),
					fields
				}
			} catch (error) {
				report({ ...heard(0), outcome: 'error', error }, ctx)
				throw error
			}
		}

		try {
			if (!tracing) return await runBody(undefined)
			const name =
				datasetKey !== null ? `measurr.rows ${datasetKey}` : 'measurr.rows'
			return await tracing.inSpan(
				name,
				{
					attributes: {
						'measurr.operation': 'rows',
						...(datasetKey !== null && { 'measurr.dataset': datasetKey }),
						...tracing.callAttributes(
							{
								operation: 'rows',
								...(datasetKey !== null && { dataset: datasetKey })
							},
							ctx
						)
					}
				},
				runBody,
				signal
			)
		} finally {
			dispose()
		}
	}

	const explainRows = async (
		input: unknown,
		ctx: Ctx,
		rawOptions?: RowsCallOptions
	): Promise<CompiledStatement[]> => {
		const prepared = await prepareRows(input, ctx, rawOptions)
		const { page, count } = rowsStatements(prepared)
		return [page, ...(count ? [count] : [])].map((statement) =>
			compileFor(prepared.dataset, statement)
		)
	}

	type Instance = Analytics<DS, Ctx, QueryCaps<MaxM, MaxG>>
	const instance: Instance = {
		datasets: options.datasets,
		query: query as unknown as Instance['query'],
		defineQuery: ((input: unknown) => input) as Instance['defineQuery'],
		batch: () => {
			const batch = new BatchPlanner(tracing, backpressure)
			batches.add(batch)
			return batch as unknown as QueryBatch
		},
		explain: explain as Instance['explain'],
		explainBatch: explainBatch as Instance['explainBatch'],
		maxLimit,
		maxMeasures,
		maxGroupBy,
		maxPeriodDays,
		querySchema: ((schemaOptions?: { datasets?: readonly string[] }) =>
			schemaFor(
				schemaOptions?.datasets?.map(datasetOf) ?? datasets
			)) as Instance['querySchema'],
		querySchemaFor: async (ctx) => {
			const allowed = await allowedDatasets(ctx)
			if (allowed.length === 0)
				throw new AnalyticsError('forbidden', 'No dataset is allowed')
			return schemaFor(allowed) as z.ZodType<DatasetQuery<DS[number]>>
		},
		resultSchema: ((key: string) =>
			resultSchemaFor(key)) as Instance['resultSchema'],
		timezone: timezoneOf,
		period: periodOf,
		scope: scopeOf,
		hasRowScope: options.rowScope !== undefined,
		rowScope: ((key: string, ctx: Ctx) =>
			resolveRowScope(datasetOf(key), ctx)) as Instance['rowScope'],
		hasCurrency: currencyHook !== undefined,
		currency: async (ctx: Ctx) => {
			const resolved = await resolveCurrencyScope(ctx)
			return resolved ? resolved.raw : null
		},
		listDatasets: async (ctx) =>
			(await allowedDatasets(ctx)).map(
				(dataset) =>
					catalogEntry(dataset) as DatasetCatalogEntry<DS[number]['key']>
			),
		describe: async (ctx) =>
			describeDatasets((await allowedDatasets(ctx)).map(catalogEntry)),
		listValues: listValues as Instance['listValues'],
		rows: rows as unknown as Instance['rows'],
		explainRows: explainRows as unknown as Instance['explainRows']
	}
	if (tracing) Object.defineProperty(instance, TRACING, { value: tracing })
	return instance
}

/**
 * Fast canonical JSON for a prepared query's identity payload (byte-for-byte identical to
 * `stableJson({ [extraKey]: extraValue, ...identity(prepared) })`, avoiding intermediate objects
 * and repeated key sorting).
 */
function serializeIdentity(
	prepared: Prepared,
	extraKey: 'dataset' | 'definition',
	extraValue: string
): string {
	const {
		query,
		tenant,
		timezone,
		period,
		previous,
		rowScopeKey,
		currencyScopeKey
	} = prepared
	let out = '{'
	if (currencyScopeKey !== null) {
		out += `"currency":${JSON.stringify(currencyScopeKey)},`
	}
	out += `"${extraKey}":${JSON.stringify(extraValue)},`
	out += `"period":${period ? `[${JSON.stringify(period.from)},${JSON.stringify(period.to)}]` : 'null'},`
	out += `"previous":${previous ? `[${JSON.stringify(previous.from)},${JSON.stringify(previous.to)}]` : 'null'},`
	out += `"query":${serializeNormalizedQuery(query)},`
	if (rowScopeKey !== null) {
		out += `"rowScope":${JSON.stringify(rowScopeKey)},`
	}
	const tenantJson =
		tenant === allTenants
			? '{"all":true}'
			: typeof tenant === 'string'
				? JSON.stringify(tenant)
				: serializeStable(scopeKey(tenant))
	out += `"tenant":${tenantJson},"timezone":${JSON.stringify(timezone)}}`
	return out
}

function serializeNormalizedQuery(q: NormalizedQuery): string {
	const strArr = (xs: readonly string[]) => {
		let s = '['
		for (let i = 0; i < xs.length; i++) {
			if (i > 0) s += ','
			s += JSON.stringify(xs[i])
		}
		return `${s}]`
	}
	let out = `{"compare":${q.compare === null ? 'null' : JSON.stringify(q.compare)},`
	out += `"compareToPrevious":${q.compareToPrevious ? 'true' : 'false'},`
	out += `"dataset":${JSON.stringify(q.dataset)},`
	out += `"filters":${q.filters.length === 0 ? '[]' : serializeStable(q.filters)},`
	out += `"groupBy":${strArr(q.groupBy)},`
	out += `"groupingSets":${q.groupingSets === null ? 'null' : serializeStable(q.groupingSets)},`
	out += `"limit":${q.limit},`
	out += `"measures":${strArr(q.measures)},`
	out += `"period":${q.period === null ? 'null' : serializeStable(q.period)},`
	out += `"sort":${q.sort === null ? 'null' : `{"by":${JSON.stringify(q.sort.by)},"direction":${JSON.stringify(q.sort.direction)}}`},`
	out += `"time":${q.time === null ? 'null' : JSON.stringify(q.time)},`
	out += `"totals":${q.totals ? 'true' : 'false'}}`
	return out
}

/**
 * The cache key of a prepared query: its dataset, then a SHA-256 of everything that decides
 * the result. Resolved days are part of it, so `last 30 days` moves on at local midnight.
 */
async function cacheKey(
	prepared: Prepared,
	fingerprint: string
): Promise<string> {
	const text = serializeIdentity(prepared, 'definition', fingerprint)
	const digest = sha256Sync(text) ?? (await sha256(text))
	return `measurr:${prepared.dataset.key}:${digest}`
}

/** The key that lets identical queries in flight share one run: no hashing, no definition. */
function inFlightKey(prepared: Prepared): string {
	return serializeIdentity(prepared, 'dataset', prepared.dataset.key)
}

/**
 * Calls a hook that only watches (onQuery, onStatement, cache.set): what it throws or rejects
 * with is swallowed, so it never fails what it watches.
 */
function quietly(hook: () => unknown): void {
	try {
		Promise.resolve(hook()).catch(() => {})
	} catch {
		// Swallowed, as above.
	}
}

/** A tenant scope as JSON: a list is the same scope in any order. */
export function scopeKey(tenant: Tenant) {
	if (tenant === allTenants) return { all: true }
	return Array.isArray(tenant)
		? [...new Set(tenant.map((id) => JSON.stringify(id)))].sort()
		: tenant
}

/** The query's filters, with the keys the label lookups found in place of the values given. */
function resolvedFilters(
	query: NormalizedQuery,
	resolvedValues: PlanContext['resolvedValues']
): NormalizedFilter[] {
	return query.filters.map((filter) => {
		const resolved = resolvedValues.get(filter)
		return resolved && 'values' in filter
			? { ...filter, values: [...resolved] }
			: filter
	})
}

const textEncoder = new TextEncoder()
const HEX = Array.from({ length: 256 }, (_, byte) =>
	byte.toString(16).padStart(2, '0')
)
type BunCryptoHasherCtor = new (
	algorithm: string
) => { update(data: string): { digest(encoding: 'hex'): string } }
const BunCryptoHasher: BunCryptoHasherCtor | undefined = (
	globalThis as { Bun?: { CryptoHasher?: BunCryptoHasherCtor } }
).Bun?.CryptoHasher
const nativeSubtleDigest = crypto.subtle.digest

function sha256Sync(text: string): string | null {
	// Keep `crypto.subtle.digest` reachable when mocked/spied on in tests.
	if (!BunCryptoHasher || crypto.subtle.digest !== nativeSubtleDigest) {
		return null
	}
	return new BunCryptoHasher('sha256').update(text).digest('hex')
}

export async function sha256(text: string): Promise<string> {
	const fast = sha256Sync(text)
	if (fast !== null) return fast
	const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text))
	const bytes = new Uint8Array(digest)
	let hex = ''
	for (let i = 0; i < bytes.length; i++) {
		hex += HEX[bytes[i] as number]
	}
	return hex
}

// ---------------------------------------------------------------------------------------------
// Fast-path structural validators (fall back to Zod on any unexpected or invalid input so
// error messages, issue paths and extra-key stripping stay byte-for-byte identical).

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const PERIOD_PRESET_SET = new Set<string>(PERIOD_PRESETS)
const COMPARISON_MODE_SET = new Set<string>(COMPARISON_MODES)
const DIMENSION_KIND_SET = new Set<string>([
	'enum',
	'computed',
	'relation',
	'manyToMany',
	'number',
	'timeBucket',
	'timePart'
])
const TIME_BUCKET_UNIT_SET = new Set<string>([
	'hour',
	'day',
	'week',
	'month',
	'quarter',
	'year'
])
const MEASURE_RESULT_SET = new Set<string>([
	'count',
	'number',
	'ratio',
	'money'
])
const MONEY_UNIT_SET = new Set<string>(['major', 'minor'])
const ALLOWED_QUERY_KEYS = new Set<string>([
	'dataset',
	'measures',
	'groupBy',
	'groupingSets',
	'filters',
	'period',
	'time',
	'compareToPrevious',
	'compare',
	'sort',
	'limit',
	'totals'
])
const ALLOWED_RESULT_KEYS = new Set<string>([
	'period',
	'rows',
	'totals',
	'groupingSets',
	'previous',
	'notes',
	'truncated',
	'fields'
])

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isValidCalendarDate(s: unknown): s is IsoDate {
	if (typeof s !== 'string' || !ISO_DATE_RE.test(s)) return false
	const y = Number(s.slice(0, 4))
	const m = Number(s.slice(5, 7))
	const d = Number(s.slice(8, 10))
	if (m < 1 || m > 12 || d < 1 || d > 31) return false
	const dt = new Date(Date.UTC(y, m - 1, d))
	return (
		dt.getUTCFullYear() === y &&
		dt.getUTCMonth() === m - 1 &&
		dt.getUTCDate() === d
	)
}

function fastParsePeriod(
	input: unknown,
	hasTime: boolean,
	maxPeriodDays: number
): PeriodInput | null {
	if (!isPlainObject(input)) return null
	const keys = Object.keys(input)
	if (keys.length === 1) {
		const only = keys[0]
		if (only === 'all' && input.all === true) return { all: true }
		if (!hasTime) return null
		if (only === 'preset' && typeof input.preset === 'string') {
			return PERIOD_PRESET_SET.has(input.preset) ? (input as PeriodInput) : null
		}
		if (only === 'last' && isPlainObject(input.last)) {
			const lk = Object.keys(input.last)
			const days = input.last.days
			if (
				lk.length === 1 &&
				lk[0] === 'days' &&
				typeof days === 'number' &&
				Number.isInteger(days) &&
				days >= 1 &&
				days <= maxPeriodDays
			) {
				return input as PeriodInput
			}
		}
		return null
	}
	if (
		hasTime &&
		keys.length === 2 &&
		'from' in input &&
		'to' in input &&
		isValidCalendarDate(input.from) &&
		isValidCalendarDate(input.to)
	) {
		const fromMs = Date.UTC(
			Number(input.from.slice(0, 4)),
			Number(input.from.slice(5, 7)) - 1,
			Number(input.from.slice(8, 10))
		)
		const toMs = Date.UTC(
			Number(input.to.slice(0, 4)),
			Number(input.to.slice(5, 7)) - 1,
			Number(input.to.slice(8, 10))
		)
		const days = Math.round((toMs - fromMs) / 86_400_000) + 1
		if (days >= 1 && days <= maxPeriodDays) return input as PeriodInput
	}
	return null
}

function validBound(dim: AnyDimension, value: unknown): boolean {
	if (dim.category === 'numeric') return Number.isFinite(value)
	if (dim.category !== 'time') return false
	if (dim.kind === 'timeBucket' && dim.unit === 'hour') {
		return (
			typeof value === 'string' &&
			ISO_HOUR_RE.test(value) &&
			isValidCalendarDate(value.slice(0, 10))
		)
	}
	return isValidCalendarDate(value)
}

/** A miss delegates to the query schema, including unknown fields that need stripping. */
function isValidFilter(
	dataset: AnyDataset,
	raw: unknown
): raw is NormalizedFilter {
	if (!isPlainObject(raw) || typeof raw.dimension !== 'string') return false
	const dim = dataset.dimensions[raw.dimension]
	if (!dim?.filterable) return false
	const keys = Object.keys(raw)
	switch (raw.op) {
		case 'isEmpty':
		case 'isNotEmpty':
			return keys.length === 2
		case 'in':
		case 'notIn': {
			if (keys.length !== 3 || !Array.isArray(raw.values) || !raw.values.length)
				return false
			if (dim.category !== 'closed' && dim.category !== 'open') return false
			for (const value of raw.values) {
				if (dim.category === 'closed') {
					if (typeof value !== 'string' || !Object.hasOwn(dim.values, value))
						return false
				} else if (typeof value !== 'string' && !Number.isFinite(value))
					return false
			}
			return true
		}
		case 'between':
			return (
				keys.every(
					(key) =>
						key === 'dimension' ||
						key === 'op' ||
						key === 'from' ||
						key === 'to'
				) &&
				(raw.from !== undefined || raw.to !== undefined) &&
				(raw.from === undefined || validBound(dim, raw.from)) &&
				(raw.to === undefined || validBound(dim, raw.to))
			)
		case 'gt':
		case 'gte':
		case 'lt':
		case 'lte':
			return keys.length === 3 && validBound(dim, raw.value)
		default:
			return false
	}
}

function fastParseQuery(
	input: unknown,
	byKey: ReadonlyMap<string, AnyDataset>,
	maxLimit: number,
	maxMeasures: number,
	maxGroupBy: number,
	maxPeriodDays: number
): ParsedQuery | null {
	if (!isPlainObject(input)) return null
	for (const k in input) {
		if (!ALLOWED_QUERY_KEYS.has(k)) return null
	}
	if (typeof input.dataset !== 'string') return null
	const dataset = byKey.get(input.dataset)
	if (!dataset) return null

	if (!Array.isArray(input.measures)) return null
	if (input.measures.length < 1 || input.measures.length > maxMeasures) {
		return null
	}
	for (let i = 0; i < input.measures.length; i++) {
		const m = input.measures[i]
		if (typeof m !== 'string' || !Object.hasOwn(dataset.measures, m))
			return null
	}

	let groupBy: string[] | undefined
	if (input.groupBy !== undefined) {
		if (!Array.isArray(input.groupBy) || input.groupBy.length > maxGroupBy) {
			return null
		}
		for (let i = 0; i < input.groupBy.length; i++) {
			const g = input.groupBy[i]
			if (typeof g !== 'string') return null
			const dim = dataset.dimensions[g]
			if (!dim?.groupable) return null
		}
		groupBy = input.groupBy as string[]
	}

	let groupingSets: string[][] | undefined
	if (input.groupingSets !== undefined) {
		if (
			!Array.isArray(input.groupingSets) ||
			input.groupingSets.length < 1 ||
			input.groupingSets.length > MAX_GROUPING_SETS
		) {
			return null
		}
		const gb = groupBy ?? []
		const usedDims = new Set<string>()
		for (let s = 0; s < input.groupingSets.length; s++) {
			const set = input.groupingSets[s]
			if (!Array.isArray(set)) return null
			for (let j = 0; j < set.length; j++) {
				const dimKey = set[j]
				if (typeof dimKey !== 'string' || !gb.includes(dimKey)) return null
				const dim = dataset.dimensions[dimKey]
				if (!dim?.groupable || dim.kind === 'manyToMany') return null
				usedDims.add(dimKey)
			}
		}
		let distinctCols = 0
		for (const dimKey of usedDims) {
			distinctCols += dataset.dimensions[dimKey]?.kind === 'relation' ? 2 : 1
		}
		if (distinctCols > MAX_GROUPING_SET_COLUMNS) return null
		groupingSets = input.groupingSets as string[][]
	}

	const hasTime = Object.keys(dataset.time).length > 0
	if (input.time !== undefined) {
		if (
			!hasTime ||
			typeof input.time !== 'string' ||
			!Object.hasOwn(dataset.time, input.time)
		) {
			return null
		}
	}

	let period: PeriodInput | undefined
	if (input.period !== undefined && input.period !== null) {
		const p = fastParsePeriod(input.period, hasTime, maxPeriodDays)
		if (!p) return null
		period = p
	}

	if (
		input.compareToPrevious !== undefined &&
		typeof input.compareToPrevious !== 'boolean'
	) {
		return null
	}
	if (
		input.compare !== undefined &&
		(typeof input.compare !== 'string' ||
			!COMPARISON_MODE_SET.has(input.compare))
	) {
		return null
	}
	if (
		(input.compare || input.compareToPrevious) &&
		'all' in (period ?? dataset.defaultPeriod)
	) {
		return null
	}

	if (input.limit !== undefined) {
		if (
			typeof input.limit !== 'number' ||
			!Number.isInteger(input.limit) ||
			input.limit < 1 ||
			input.limit > maxLimit
		) {
			return null
		}
	}
	if (input.totals !== undefined && typeof input.totals !== 'boolean') {
		return null
	}

	if (input.sort !== undefined) {
		if (!isPlainObject(input.sort)) return null
		const sk = Object.keys(input.sort)
		for (const k of sk) {
			if (k !== 'by' && k !== 'direction') return null
		}
		const by = input.sort.by
		if (typeof by !== 'string') return null
		if (
			input.sort.direction !== undefined &&
			input.sort.direction !== 'asc' &&
			input.sort.direction !== 'desc'
		) {
			return null
		}
		const inMeasures = (input.measures as string[]).includes(by)
		const inGroup = groupBy ? groupBy.includes(by) : false
		if (!inMeasures && !inGroup) return null
		const mEntry = dataset.measures[by]
		if (mEntry && (mEntry.kind === 'resolved' || mEntry.kind === 'perDay')) {
			return null
		}
	}

	let cleanFilters: NormalizedFilter[] | undefined
	if (input.filters !== undefined) {
		if (!Array.isArray(input.filters)) return null
		cleanFilters = []
		for (let i = 0; i < input.filters.length; i++) {
			const raw = input.filters[i]
			if (!raw) continue // Matches z.preprocess falsy filter stripping.
			if (!isValidFilter(dataset, raw)) return null
			cleanFilters.push(raw)
		}
	}

	return {
		dataset: input.dataset,
		measures: input.measures as string[],
		...(groupBy !== undefined && { groupBy }),
		...(groupingSets !== undefined && { groupingSets }),
		...(cleanFilters !== undefined && { filters: cleanFilters }),
		...(period !== undefined && { period }),
		...(input.time !== undefined && { time: input.time as string }),
		...(input.compareToPrevious !== undefined && {
			compareToPrevious: input.compareToPrevious as boolean
		}),
		...(input.compare !== undefined && {
			compare: input.compare as ParsedQuery['compare']
		}),
		...(input.sort !== undefined && {
			sort: input.sort as ParsedQuery['sort']
		}),
		...(input.limit !== undefined && { limit: input.limit as number }),
		...(input.totals !== undefined && { totals: input.totals as boolean })
	}
}

function isValidCachedMeasureValue(v: unknown): boolean {
	return v === null || (typeof v === 'number' && Number.isFinite(v))
}

function isValidCachedPeriod(v: unknown, allowAll: boolean): boolean {
	if (!isPlainObject(v)) return false
	const keys = Object.keys(v)
	if (typeof v.timezone !== 'string') return false
	if (allowAll && keys.length === 2 && v.all === true) return true
	return (
		keys.length === 3 &&
		typeof v.from === 'string' &&
		ISO_DATE_RE.test(v.from) &&
		typeof v.to === 'string' &&
		ISO_DATE_RE.test(v.to)
	)
}

function isValidCachedTotals(dataset: AnyDataset, v: unknown): boolean {
	if (!isPlainObject(v)) return false
	for (const key in v) {
		if (!Object.hasOwn(dataset.measures, key)) return false
		if (!isValidCachedMeasureValue(v[key])) return false
	}
	return true
}

function isValidCachedRows(dataset: AnyDataset, v: unknown): boolean {
	if (!Array.isArray(v)) return false
	for (let i = 0; i < v.length; i++) {
		const row = v[i]
		if (!isPlainObject(row)) return false
		for (const key in row) {
			const val = row[key]
			if (Object.hasOwn(dataset.measures, key)) {
				if (!isValidCachedMeasureValue(val)) return false
			} else if (Object.hasOwn(dataset.dimensions, key)) {
				if (!isPlainObject(val)) return false
				let propCount = 0
				for (const dk in val) {
					if (dk !== 'key' && dk !== 'label') return false
					propCount++
				}
				if (propCount !== 2 || typeof val.label !== 'string') return false
				if (
					val.key !== null &&
					typeof val.key !== 'string' &&
					typeof val.key !== 'number'
				) {
					return false
				}
			} else {
				return false
			}
		}
	}
	return true
}

function isValidCachedGroupingSets(dataset: AnyDataset, v: unknown): boolean {
	if (!Array.isArray(v)) return false
	for (let i = 0; i < v.length; i++) {
		const gs = v[i]
		if (!isPlainObject(gs)) return false
		if (Object.keys(gs).length !== 2) return false
		if (!Array.isArray(gs.groupBy)) return false
		for (let j = 0; j < gs.groupBy.length; j++) {
			if (typeof gs.groupBy[j] !== 'string') return false
		}
		if (!isValidCachedRows(dataset, gs.rows)) return false
	}
	return true
}

function isValidCachedFields(v: unknown): boolean {
	if (!isPlainObject(v)) return false
	if (Object.keys(v).length !== 2) return false
	if (!Array.isArray(v.groupBy) || !Array.isArray(v.measures)) return false
	for (let i = 0; i < v.groupBy.length; i++) {
		const g = v.groupBy[i]
		if (!isPlainObject(g)) return false
		if (
			typeof g.key !== 'string' ||
			typeof g.label !== 'string' ||
			typeof g.kind !== 'string' ||
			!DIMENSION_KIND_SET.has(g.kind)
		) {
			return false
		}
		for (const k of Object.keys(g)) {
			if (
				k !== 'key' &&
				k !== 'label' &&
				k !== 'kind' &&
				k !== 'unit' &&
				k !== 'values'
			) {
				return false
			}
		}
		if (
			g.unit !== undefined &&
			(typeof g.unit !== 'string' || !TIME_BUCKET_UNIT_SET.has(g.unit))
		) {
			return false
		}
		if (g.values !== undefined) {
			if (!Array.isArray(g.values)) return false
			for (let j = 0; j < g.values.length; j++) {
				const item = g.values[j]
				if (
					!isPlainObject(item) ||
					Object.keys(item).length !== 2 ||
					typeof item.key !== 'string' ||
					typeof item.label !== 'string'
				) {
					return false
				}
			}
		}
	}
	for (let i = 0; i < v.measures.length; i++) {
		const m = v.measures[i]
		if (!isPlainObject(m)) return false
		if (
			typeof m.key !== 'string' ||
			typeof m.label !== 'string' ||
			typeof m.valueType !== 'string' ||
			!MEASURE_RESULT_SET.has(m.valueType)
		) {
			return false
		}
		for (const k of Object.keys(m)) {
			if (k !== 'key' && k !== 'label' && k !== 'valueType' && k !== 'money') {
				return false
			}
		}
		if (m.money !== undefined) {
			if (!isPlainObject(m.money) || Object.keys(m.money).length !== 3) {
				return false
			}
			if (
				typeof m.money.unit !== 'string' ||
				!MONEY_UNIT_SET.has(m.money.unit) ||
				(m.money.currency !== null && typeof m.money.currency !== 'string') ||
				(m.money.minorUnits !== null &&
					(typeof m.money.minorUnits !== 'number' ||
						!Number.isInteger(m.money.minorUnits) ||
						m.money.minorUnits < 0))
			) {
				return false
			}
		}
	}
	return true
}

function isValidCachedResult(dataset: AnyDataset, value: unknown): boolean {
	if (!isPlainObject(value)) return false
	for (const key of Object.keys(value)) {
		if (!ALLOWED_RESULT_KEYS.has(key)) return false
	}
	if (!isValidCachedPeriod(value.period, true)) return false
	if (!isValidCachedRows(dataset, value.rows)) return false
	if (typeof value.truncated !== 'boolean') return false
	if (!Array.isArray(value.notes)) return false
	for (let i = 0; i < value.notes.length; i++) {
		if (typeof value.notes[i] !== 'string') return false
	}
	if (
		value.totals !== undefined &&
		!isValidCachedTotals(dataset, value.totals)
	) {
		return false
	}
	if (
		value.groupingSets !== undefined &&
		!isValidCachedGroupingSets(dataset, value.groupingSets)
	) {
		return false
	}
	if (value.previous !== undefined) {
		const prev = value.previous
		if (!isPlainObject(prev)) return false
		for (const k of Object.keys(prev)) {
			if (
				k !== 'period' &&
				k !== 'rows' &&
				k !== 'totals' &&
				k !== 'groupingSets'
			) {
				return false
			}
		}
		if (!isValidCachedPeriod(prev.period, false)) return false
		if (!isValidCachedRows(dataset, prev.rows)) return false
		if (
			prev.totals !== undefined &&
			!isValidCachedTotals(dataset, prev.totals)
		) {
			return false
		}
		if (
			prev.groupingSets !== undefined &&
			!isValidCachedGroupingSets(dataset, prev.groupingSets)
		) {
			return false
		}
	}
	if (value.fields !== undefined && !isValidCachedFields(value.fields)) {
		return false
	}
	return true
}

/** `value`, or a startup error unless it is an integer of at least `min`. */
function checkInteger(
	value: number,
	min: 0 | 1,
	name: string,
	kind = min === 0 ? 'a non-negative integer' : 'a positive integer'
): number {
	if (!Number.isInteger(value) || value < min) {
		throw new Error(`${name} must be ${kind}, not ${value}`)
	}
	return value
}

type Acquire = (signal: AbortSignal | undefined) => Promise<() => void>
type Limiter = {
	acquire: Acquire
	available: () => number
	onAvailable: (cb: () => void) => void
}

/** At most `max` holders at once; the rest wait in order, and leave the queue on abort. */
function semaphore(max: number): Limiter {
	checkInteger(max, 1, 'concurrency', 'a whole number of at least 1')
	let active = 0
	// Set preserves insertion order with O(1) FIFO dequeue and O(1) removal on abort.
	const queue = new Set<() => void>()
	const available = new Set<() => void>()
	const release = () => {
		const next = queue.values().next().value
		if (next) {
			queue.delete(next)
			next()
		} else {
			active--
			if (active < max && available.size > 0) {
				const listeners = [...available]
				available.clear()
				for (const cb of listeners) cb()
			}
		}
	}

	return {
		acquire: async (signal) => {
			if (active < max) {
				active++
				return release
			}
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					queue.delete(wake)
					reject(signal?.reason)
				}
				const wake = () => {
					signal?.removeEventListener('abort', onAbort)
					resolve()
				}
				queue.add(wake)
				signal?.addEventListener('abort', onAbort, { once: true })
			})
			return release
		},
		available: () => Math.max(0, max - active - queue.size),
		onAvailable: (cb) => {
			if (active < max) {
				cb()
				return
			}
			available.add(cb)
		}
	}
}

/** JSON with object keys sorted, so equal values give equal text. */
export function stableJson(value: unknown): string {
	return serializeStable(value) ?? 'undefined'
}

function serializeStable(value: unknown): string | undefined {
	if (value === null) return 'null'
	const type = typeof value
	if (type === 'boolean') return value ? 'true' : 'false'
	if (type === 'number') {
		return Number.isFinite(value as number) ? String(value) : 'null'
	}
	if (type === 'string') return JSON.stringify(value)
	if (type !== 'object') return undefined

	if (
		'toJSON' in (value as object) &&
		typeof (value as { toJSON?: unknown }).toJSON === 'function'
	) {
		return serializeStable((value as { toJSON(): unknown }).toJSON())
	}

	if (Array.isArray(value)) {
		let out = '['
		for (let i = 0; i < value.length; i++) {
			if (i > 0) out += ','
			out += serializeStable(value[i]) ?? 'null'
		}
		return `${out}]`
	}

	const record = value as Record<string, unknown>
	const keys = Object.keys(record).sort()
	let out = '{'
	let first = true
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i] as string
		const serialized = serializeStable(record[key])
		if (serialized === undefined) continue
		if (!first) out += ','
		first = false
		out += `${JSON.stringify(key)}:${serialized}`
	}
	return `${out}}`
}

/**
 * Fails closed: only a non-empty string, a finite number, a list of those or `allTenants`
 * scopes a query, even when a JavaScript caller's hook returns something its type does not
 * allow.
 */
function isTenant(value: unknown): value is Tenant {
	return (
		value === allTenants ||
		isTenantId(value) ||
		(Array.isArray(value) && value.every(isTenantId))
	)
}

function isTenantId(value: unknown): value is TenantId {
	return (
		(typeof value === 'string' && value !== '') ||
		(typeof value === 'number' && Number.isFinite(value))
	)
}

/** What `rows` and `explainRows` take besides the query, before validation. */
type RowsCallOptions = {
	cell?: Record<string, string | number | null | undefined> | undefined
	measure?: string | undefined
	columns?: readonly string[] | undefined
	search?: string | undefined
	sort?:
		| readonly {
				by: string
				direction?: 'asc' | 'desc' | undefined
				nulls?: 'first' | 'last' | undefined
		  }[]
		| undefined
	page?: number | undefined
	pageSize?: number | undefined
	includeTotal?: boolean | undefined
}

type PlannedSlot = {
	grouped: boolean
	alone: () => SelectStatement
	toBatchRequest: (runtime: {
		execute: (
			statement: SelectStatement,
			signal: AbortSignal | undefined,
			trace?: StatementTraceMeta
		) => Promise<readonly Row[]>
		sourceName?: string | undefined
		signal: AbortSignal | undefined
		spanContext?: OtelSpanContextLike | undefined
		queryId?: object | undefined
		dispatch?: ContextDispatcher | undefined
	}) => BatchRequest
}

type PlannedStatements = Record<SlotName, PlannedSlot | null> & {
	/** True when `totalsCurrent` is `planComparison` and holds both current and previous columns. */
	combinedComparison: boolean
	/** True when every period's grouped totals are rolled up from its grouped rows in JS (no totals SQL). */
	rollupTotals: boolean
	/** True when `rowsComparison` is a CTE + `UNION ALL` statement tagged by `__part`. */
	comparisonUnion: boolean
	/** True when `comparisonUnion` also carries grand totals in `__part = 2, 3`. */
	comparisonUnionTotals: boolean
}

/** Per-set query slice for an explicit `groupingSets` query: keeps `sort` when applicable to `dims`. */
function setQueryFor(
	dataset: AnyDataset,
	query: NormalizedQuery,
	dims: readonly string[]
): NormalizedQuery {
	const setSort =
		query.sort &&
		(Object.hasOwn(dataset.measures, query.sort.by) ||
			dims.includes(query.sort.by))
			? query.sort
			: null
	return { ...query, groupBy: [...dims], sort: setSort }
}

type ExplicitGroupingSetsPlan =
	| {
			mode: 'native'
			planned: ReturnType<typeof planGroupingSets>
	  }
	| {
			mode: 'fallback'
			statements: Map<string, SelectStatement>
			setKeys: string[]
			totalsKey: string | null
	  }

/** Each grouping set's statement (or one statement for all), for a query with `groupingSets`. */
function planExplicitGroupingSets(
	prepared: Prepared,
	context: PlanContext,
	dialect: Dialect
): ExplicitGroupingSetsPlan {
	const { dataset, effectiveDataset, query } = prepared
	const includeTotals = needsTotals(dataset, query)
	if (dialect.capabilities?.groupingSets) {
		return {
			mode: 'native',
			planned: planGroupingSets(effectiveDataset, query, context, includeTotals)
		}
	}
	const sets = query.groupingSets ?? []
	const statements = new Map<string, SelectStatement>()
	const register = (dims: readonly string[]): string => {
		const key = dims.join('\u0000')
		if (!statements.has(key)) {
			const setQuery = setQueryFor(effectiveDataset, query, dims)
			statements.set(
				key,
				planQuery(effectiveDataset, setQuery, context, dims.length > 0)
			)
		}
		return key
	}
	const setKeys = sets.map(register)
	const totalsKey = includeTotals ? register([]) : null
	return { mode: 'fallback', statements, setKeys, totalsKey }
}

function groupingSetStatements(
	plan: ExplicitGroupingSetsPlan
): SelectStatement[] {
	return plan.mode === 'native'
		? [plan.planned.statement]
		: [...plan.statements.values()]
}

/**
 * Each set's raw rows and the raw totals (when planned) from running `plan`, or from no rows
 * at all when its period is `empty`. The grand-total set has a row even over no rows, as an
 * ungrouped query does.
 */
async function groupingSetRows(
	plan: ExplicitGroupingSetsPlan,
	sets: readonly (readonly string[])[],
	empty: boolean,
	run: (statement: SelectStatement) => Promise<readonly Row[]>,
	dialect: Dialect
): Promise<{ perSet: (readonly Row[])[]; totals: Row | undefined }> {
	const found = new Map<string | number, Row[]>()
	if (empty) {
		// Nothing to read.
	} else if (plan.mode === 'native') {
		const { statement, setGids } = plan.planned
		// When every set is `[]`, the statement is ungrouped and has no mask: all is gid -1.
		const ungrouped = setGids[0] === -1
		for (const row of await run(statement)) {
			const gid = ungrouped
				? -1
				: dialect.decodeNumber(row[GROUPING_MASK_ALIAS])
			if (gid !== null) pushTo(found, gid, row)
		}
	} else {
		const entries = [...plan.statements]
		const results = await Promise.all(entries.map(([, stmt]) => run(stmt)))
		for (const [index, [key]] of entries.entries()) {
			found.set(key, [...(results[index] ?? [])])
		}
	}

	const setKeys: readonly (string | number)[] =
		plan.mode === 'native' ? plan.planned.setGids : plan.setKeys
	const totalsKey =
		plan.mode === 'native' ? plan.planned.totalsGid : plan.totalsKey
	return {
		perSet: sets.map((dims, index) => {
			const rows = found.get(setKeys[index] as string | number) ?? []
			return rows.length === 0 && dims.length === 0 ? [{}] : rows
		}),
		totals: totalsKey === null ? undefined : (found.get(totalsKey)?.[0] ?? {})
	}
}

type GroupingSetsPeriod = {
	period: ResolvedPeriod | null
	plan: ExplicitGroupingSetsPlan
	/** True when the period provably matches no rows, so nothing need run. */
	empty: boolean
	/** Present when a native uncapped `GROUPING SETS` statement can coalesce in `BatchPlanner`. */
	toBatchRequest?: PlannedSlot['toBatchRequest'] | undefined
}

const SLOT_NAMES = [
	'rowsComparison',
	'rowsCurrent',
	'rowsPrevious',
	'totalsCurrent',
	'totalsPrevious'
] as const
type SlotName = (typeof SLOT_NAMES)[number]

/** What a prepared query runs, planned once for running it, explaining it and batching it. */
type QueryPlan =
	| {
			kind: 'groupingSets'
			current: GroupingSetsPeriod
			previous: GroupingSetsPeriod | null
	  }
	| {
			kind: 'slots'
			statements: PlannedStatements
			/** The slots that need not run, as their periods provably match no rows. */
			skip: Record<SlotName, boolean>
			empty: { current: boolean; previous: boolean }
	  }

function planPrepared(
	prepared: Prepared,
	context: PlanContext,
	dialect: Dialect,
	metric: string | undefined,
	commentTags: boolean
): QueryPlan {
	const { effectiveDataset, query, period, previous } = prepared
	const emptyIn = (target: ResolvedPeriod | null) =>
		isUnsatisfiable(effectiveDataset, query, context, target)
	const empty = {
		current: emptyIn(period),
		previous: previous ? emptyIn(previous) : false
	}

	if (query.groupingSets !== null) {
		const requestedSets = query.groupingSets
		const firstSqlMeasure =
			query.measures.find(
				(key) => effectiveDataset.measures[key]?.kind !== 'resolved'
			) ?? sqlMeasures(effectiveDataset, query.measures)[0]
		const groupedSortBy =
			query.sort && Object.hasOwn(effectiveDataset.measures, query.sort.by)
				? query.sort.by
				: firstSqlMeasure
		const gsMeasures = sqlMeasures(
			effectiveDataset,
			query.measures,
			groupedSortBy
		)
		let sharedBatchInputs:
			| {
					tenantKey: string
					filters: NormalizedQuery['filters']
					filterKeys: string[]
					filterNodes: ExprNode[]
			  }
			| undefined
		const getBatchInputs = () => {
			if (sharedBatchInputs) return sharedBatchInputs
			const filters = resolvedFilters(query, context.resolvedValues)
			sharedBatchInputs = {
				tenantKey: stableJson(scopeKey(prepared.tenant)),
				filters,
				filterKeys: filters.map(stableJson),
				filterNodes: query.filters.map((filter) =>
					filterNode(effectiveDataset, filter, context)
				)
			}
			return sharedBatchInputs
		}
		const plan = (
			target: ResolvedPeriod | null,
			isEmpty: boolean
		): GroupingSetsPeriod => {
			const gsPlan = planExplicitGroupingSets(
				prepared,
				{ ...context, period: target },
				dialect
			)
			const canBatch =
				gsPlan.mode === 'native' &&
				gsPlan.planned.setGids[0] !== -1 &&
				!gsPlan.planned.statement.perGroupingSetLimit
			const toBatchRequest: PlannedSlot['toBatchRequest'] | undefined = canBatch
				? (runtime) => {
						const { tenantKey, filters, filterKeys, filterNodes } =
							getBatchInputs()
						return {
							...runtime,
							dataset: effectiveDataset,
							dialect,
							query: { ...query, filters },
							tenant: prepared.tenant,
							tenantKey,
							timezone: prepared.timezone,
							rowScope: prepared.effectiveRowScope,
							rowScopeKey: prepared.rowScopeKey,
							currencyKey: prepared.currencyScopeKey,
							rollupKey: prepared.rollupKey,
							now: prepared.now,
							filterKeys,
							filterNodes,
							period: target,
							previous: null,
							grouped: true,
							measures: gsMeasures,
							explicitGroupingSets: {
								sets: requestedSets,
								setGids: gsPlan.planned.setGids,
								totalsGid: gsPlan.planned.totalsGid
							},
							metric,
							commentTags,
							alone: () => gsPlan.planned.statement
						}
					}
				: undefined
			return {
				period: target,
				plan: gsPlan,
				empty: isEmpty,
				...(toBatchRequest && { toBatchRequest })
			}
		}
		return {
			kind: 'groupingSets',
			current: plan(period, empty.current),
			previous: previous && plan(previous, empty.previous)
		}
	}

	const statements = queryStatements(
		prepared,
		context,
		dialect,
		metric,
		commentTags,
		empty
	)
	// A slot reading both periods (a comparison) is skipped only when both are empty.
	const both = empty.current && empty.previous
	return {
		kind: 'slots',
		statements,
		skip: {
			rowsComparison: both,
			rowsCurrent: empty.current,
			rowsPrevious: empty.previous,
			totalsCurrent: statements.combinedComparison ? both : empty.current,
			totalsPrevious: empty.previous
		},
		empty
	}
}

/** The plan context of a scoped call whose statements read `rowScope`. */
function planContextOf(
	{ tenant, timezone, period, now }: Scoped,
	rowScope: ExprNode | null,
	resolvedValues: PlanContext['resolvedValues']
): PlanContext {
	return { tenant, timezone, period, now, resolvedValues, rowScope }
}

/** A period as a result reports it. */
function resultPeriod(
	period: ResolvedPeriod,
	timezone: string
): Extract<ResultPeriod, { from: IsoDate }>
function resultPeriod(
	period: ResolvedPeriod | null,
	timezone: string
): ResultPeriod
function resultPeriod(
	period: ResolvedPeriod | null,
	timezone: string
): ResultPeriod {
	return period
		? { from: period.from, to: period.to, timezone }
		: { all: true, timezone }
}

/**
 * The statements of a query, prepared for either standalone execution or multi-query batch
 * coalescing. Eliminates redundant totals statements via JS rollup when bounded and additive,
 * and collapses bounded adjacent grouped comparisons into a single scan.
 */
function queryStatements(
	prepared: Prepared,
	context: PlanContext,
	dialect: Dialect,
	metric: string | undefined,
	commentTags: boolean,
	empty: { current: boolean; previous: boolean }
): PlannedStatements {
	const {
		effectiveDataset: dataset,
		query,
		tenant,
		timezone,
		period,
		previous,
		effectiveRowScope: rowScope,
		rowScopeKey,
		currencyScopeKey,
		rollupKey,
		now
	} = prepared
	const grouped = query.groupBy.length > 0
	const sort = grouped ? resolvedSort(dataset, query) : null
	const allTimeBucketsOnQueryTime = query.groupBy.every((key) => {
		const dim = dataset.dimensions[key]
		return dim?.kind !== 'timeBucket' || dim.time === query.time
	})
	// Only batches compare tenant and filter keys. Share this work across their slots.
	const batchInputs = () => {
		const filters = resolvedFilters(query, context.resolvedValues)
		return {
			tenantKey: stableJson(scopeKey(tenant)),
			filters,
			filterKeys: filters.map(stableJson),
			filterNodes: query.filters.map((filter) =>
				filterNode(dataset, filter, context)
			)
		}
	}
	let shared: ReturnType<typeof batchInputs> | undefined
	const includeTotals = !grouped || needsTotals(dataset, query)
	// Bounded additive groups give the totals of every period without a statement for them.
	const rollupTotals =
		grouped &&
		includeTotals &&
		canRollupTotals(dataset, query, period) &&
		(!previous || canRollupTotals(dataset, query, previous))

	const groupedLeafMeasures = sqlMeasures(
		dataset,
		query.measures,
		grouped && sort ? sort.by : undefined,
		rollupTotals
	)
	const ungroupedLeafMeasures = sqlMeasures(dataset, query.measures)

	const rollupHelpers =
		rollupTotals && needsRollupHelpers(dataset, query.measures)

	const makeSlot = (spec: {
		grouped: boolean
		period: ResolvedPeriod | null
		previous: ResolvedPeriod | null
		measures: readonly string[]
		rollupHelpers?: boolean | undefined
		comparisonUnion?: boolean | undefined
		alone: () => SelectStatement
	}): PlannedSlot => ({
		grouped: spec.grouped,
		alone: spec.alone,
		toBatchRequest: (runtime) => {
			shared ??= batchInputs()
			const { tenantKey, filters, filterKeys, filterNodes } = shared
			return {
				...runtime,
				dataset,
				dialect,
				query: spec.grouped
					? { ...query, filters, sort }
					: { ...query, filters, groupBy: [], sort: null },
				tenant,
				tenantKey,
				timezone,
				rowScope,
				rowScopeKey,
				currencyKey: currencyScopeKey,
				rollupKey,
				now,
				filterKeys,
				filterNodes,
				period: spec.period,
				previous: spec.previous,
				grouped: spec.grouped,
				measures: spec.measures,
				...(spec.rollupHelpers && { rollupHelpers: true }),
				...(spec.comparisonUnion && { comparisonUnion: true }),
				metric,
				commentTags,
				alone: spec.alone
			}
		}
	})

	const groupedOf = (target: ResolvedPeriod | null): PlannedSlot =>
		makeSlot({
			grouped: true,
			period: target,
			previous: null,
			measures: groupedLeafMeasures,
			rollupHelpers,
			alone: () =>
				planQuery(
					dataset,
					{ ...query, sort },
					{ ...context, period: target },
					true
				)
		})

	const ungroupedOf = (target: ResolvedPeriod | null): PlannedSlot =>
		makeSlot({
			grouped: false,
			period: target,
			previous: null,
			measures: ungroupedLeafMeasures,
			alone: () =>
				planQuery(dataset, query, { ...context, period: target }, false)
		})

	// Adjacent periods (including 7/14/28-day `sameWeekdays`) share a single contiguous scan;
	// non-adjacent comparisons (`previousYear`, `previousYearSameWeekdays`, non-multiple-of-7
	// `sameWeekdays`) run separate scans so unused gap days are never scanned.
	// With history the previous period is not read again, so it keeps a statement of its own.
	const adjacent = Boolean(
		prepared.historyTtlMs === null &&
			period &&
			previous &&
			previous.end.getTime() === period.start.getTime()
	)

	// Single-scan grouped comparison for adjacent comparisons when every group
	// (including `timeBucket` series on `query.time`) fits inside `limit` and is one-pass.
	const singleScanGroupedComparison = Boolean(
		grouped &&
			adjacent &&
			period &&
			previous &&
			allTimeBucketsOnQueryTime &&
			maxPossibleGroups(dataset, query.groupBy, period, query.time) <=
				query.limit &&
			maxPossibleGroups(dataset, query.groupBy, previous, query.time) <=
				query.limit &&
			ungroupedLeafMeasures.every((m) => isOnePass(dataset, m, dialect))
	)

	// Single-scan CTE + UNION ALL for unbounded adjacent grouped comparisons (top-N leaderboards)
	// on dialects that support materialized CTE union (Postgres), also folding in additive grand
	// totals when needed so a 3-scan leaderboard + totals comparison collapses to 1 scan.
	const comparisonUnion = Boolean(
		grouped &&
			!singleScanGroupedComparison &&
			adjacent &&
			period &&
			previous &&
			!empty.current &&
			!empty.previous &&
			dialect.capabilities?.comparisonUnion &&
			allTimeBucketsOnQueryTime &&
			!query.groupBy.some(
				(key) => dimensionOf(dataset, key).kind === 'manyToMany'
			) &&
			groupedLeafMeasures.every((m) => isOnePass(dataset, m, dialect))
	)
	const comparisonUnionTotals = Boolean(
		comparisonUnion &&
			includeTotals &&
			!rollupTotals &&
			query.measures.every((key) => isRollupAdditive(dataset, key))
	)

	let totalsCurrent: PlannedSlot | null = null
	let totalsPrevious: PlannedSlot | null = null
	let combinedComparison = false

	if (includeTotals && !rollupTotals && !comparisonUnionTotals) {
		if (adjacent && period && previous) {
			combinedComparison = true
			totalsCurrent = makeSlot({
				grouped: false,
				period,
				previous,
				measures: ungroupedLeafMeasures,
				alone: () =>
					planComparison(
						dataset,
						{ ...query, groupBy: [] },
						{ ...context, period },
						previous
					)
			})
		} else {
			totalsCurrent = ungroupedOf(period)
			if (previous) totalsPrevious = ungroupedOf(previous)
		}
	}

	const rowsComparison =
		singleScanGroupedComparison && period && previous
			? makeSlot({
					grouped: true,
					period,
					previous,
					measures: ungroupedLeafMeasures,
					rollupHelpers,
					alone: () =>
						planComparison(dataset, query, { ...context, period }, previous)
				})
			: comparisonUnion && period && previous
				? makeSlot({
						grouped: true,
						period,
						previous,
						measures: groupedLeafMeasures,
						comparisonUnion: true,
						alone: () =>
							planComparisonUnion(
								dataset,
								{ ...query, sort },
								{ ...context, period },
								previous,
								comparisonUnionTotals
							)
					})
				: null

	return {
		rowsComparison,
		rowsCurrent: grouped && !rowsComparison ? groupedOf(period) : null,
		rowsPrevious:
			grouped && previous && !rowsComparison ? groupedOf(previous) : null,
		totalsCurrent,
		totalsPrevious,
		combinedComparison,
		rollupTotals,
		comparisonUnion,
		comparisonUnionTotals
	}
}

function resolveSource(
	dataset: AnyDataset,
	sources: Record<string, AnalyticsSource>,
	sourceNames: string[]
): { name: string; source: AnalyticsSource } {
	const name =
		dataset.source ?? (sourceNames.length === 1 ? sourceNames[0] : undefined)
	if (!name) {
		throw new Error(
			`Dataset ${dataset.key} names no source, and there are several: ${sourceNames.join(', ')}`
		)
	}

	const source = sources[name]
	if (!source)
		throw new Error(
			`Dataset ${dataset.key} uses unknown source ${name}${didYouMeanSuffix(name, sourceNames)}`
		)

	return { name, source }
}

const EPOCH_NOW = new Date(0)
const EPOCH_PERIOD: ResolvedPeriod = {
	from: '1970-01-01',
	to: '1970-01-01',
	timezone: 'UTC',
	start: EPOCH_NOW,
	end: new Date(86_400_000),
	days: 1
}

/**
 * Compiles every measure, grouping and filter once, so a definition the dialect cannot render
 * fails when the app starts instead of on the first query.
 */
function compileEverything(
	dataset: AnyDataset,
	dialect: Dialect,
	fingerprint: boolean
): string[] {
	const context: PlanContext = {
		tenant: dataset.tenantColumn ? 'tenant' : allTenants,
		timezone: 'UTC',
		// A timeless dataset has no time field for a period to filter on.
		period: Object.keys(dataset.time).length > 0 ? EPOCH_PERIOD : null,
		now: EPOCH_NOW,
		resolvedValues: new Map()
	}
	const measures = Object.keys(dataset.measures)
	const base = normalizeQuery(dataset, { dataset: dataset.key, measures })
	const texts: string[] = []
	const compile = (statement: SelectStatement) => {
		const compiled = dialect.compile(withPartitionBounds(dataset, statement))
		// Reading text also validates lazy renderers at startup.
		const text = compiled.text
		if (fingerprint) texts.push(text, stableJson(compiled.values))
	}

	try {
		compile(planQuery(dataset, base, context, true))

		for (const [key, dimension] of Object.entries<AnyDimension>(
			dataset.dimensions
		)) {
			if (dimension.groupable) {
				compile(planQuery(dataset, { ...base, groupBy: [key] }, context, true))
			}
			if (dimension.filterable) {
				const filter =
					dimension.category === 'numeric'
						? { dimension: key, op: 'between' as const, from: 0, to: 1 }
						: dimension.category === 'time'
							? dimension.kind === 'timeBucket' && dimension.unit === 'hour'
								? {
										dimension: key,
										op: 'between' as const,
										from: '2000-01-01T00:00',
										to: '2000-01-01T01:00'
									}
								: {
										dimension: key,
										op: 'between' as const,
										from: '2000-01-01',
										to: '2000-01-02'
									}
							: { dimension: key, op: 'in' as const, values: ['value'] }
				compile(
					planQuery(dataset, { ...base, filters: [filter] }, context, true)
				)
			}
		}
		if (dataset.rows) {
			compile(
				planRows(dataset, base, context, {
					columns: Object.keys(dataset.rows.columns),
					sort: dataset.rows.defaultSort.map((s) => ({
						by: s.by,
						direction: s.direction ?? 'asc',
						nulls: s.nulls ?? 'last'
					})),
					limit: 10,
					offset: 0,
					includeCurrency: Boolean(dataset.currencyColumn)
				})
			)
		}
		if (dataset.rollups) {
			for (const rollup of dataset.rollups) {
				const rollupDs = materializeRollupDataset(dataset, rollup)
				const mappedMeasures = Object.keys(rollup.measures)
				if (mappedMeasures.length > 0) {
					const rollupBase = normalizeQuery(rollupDs, {
						dataset: rollupDs.key,
						measures: mappedMeasures,
						time: rollup.time.field
					})
					compile(planQuery(rollupDs, rollupBase, context, true))
					for (const dimKey of Object.keys(rollup.dimensions)) {
						if (rollupDs.dimensions[dimKey]?.groupable) {
							compile(
								planQuery(
									rollupDs,
									{ ...rollupBase, groupBy: [dimKey] },
									context,
									true
								)
							)
						}
					}
				}
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(
			`Dataset ${dataset.key} does not compile for ${dialect.name}: ${message}`
		)
	}
	return texts
}

type OpenFilter = {
	filter: Extract<NormalizedFilter, { values: unknown }>
	dimension: AnyDimension
	wanted: string[]
}

/** The filters that name values of an open dimension (tags, teams), by key or by label. */
function openFilters(
	dataset: AnyDataset,
	query: NormalizedQuery
): OpenFilter[] {
	return query.filters.flatMap((filter) => {
		if (filter.op !== 'in' && filter.op !== 'notIn') return []
		const dimension: AnyDimension | undefined =
			dataset.dimensions[filter.dimension]
		if (dimension?.category !== 'open') return []
		return [{ filter, dimension, wanted: filter.values.map(String) }]
	})
}

type LookupTtlConfig = {
	store: Map<string, { rows: readonly Row[]; expiresAt: number }>
	ttlMs: number
	maxEntries: number
}

/**
 * Turns the keys or labels given for open dimensions into keys. An unknown value fails with
 * the valid values listed, so a model can fix its query in one retry.
 */
async function resolveOpenValues(
	scoped: Scoped,
	open: readonly OpenFilter[],
	runWithSignal: (
		statement: SelectStatement,
		signal: AbortSignal | undefined,
		traceMeta?: StatementTraceMeta
	) => Promise<readonly Row[]>,
	runtime: {
		signal: AbortSignal | undefined
		batch: BatchPlanner | undefined
		dialect: Dialect
		ttlCache: LookupTtlConfig | undefined
		querySpan?: OtelSpanLike | undefined
	}
): Promise<PlanContext['resolvedValues']> {
	const { dataset, tenant, now, timezone, rowScope, rowScopeKey } = scoped
	const { signal, batch, dialect, ttlCache, querySpan } = runtime
	const tenantKey = scopeKey(tenant)
	const nowMs = now.getTime()
	const runLookup = async (
		dimensionKey: string,
		wanted: readonly string[] | null
	): Promise<readonly Row[]> => {
		const key = stableJson({
			dataset: dataset.key,
			dimension: dimensionKey,
			tenant: tenantKey,
			// A lookup period is days in the tenant's timezone.
			...(lookupHasWindow(dataset, dimensionKey, rowScope) && { timezone }),
			rowScope: rowScopeKey,
			wanted: wanted ? [...wanted].sort() : null
		})
		if (ttlCache) {
			const cached = ttlCache.store.get(key)
			if (cached && cached.expiresAt > nowMs) {
				signal?.throwIfAborted()
				return cached.rows
			}
			if (cached) ttlCache.store.delete(key)
		}
		const statement = planLookup(dataset, dimensionKey, tenant, wanted, now, {
			rowScope,
			timezone,
			semiJoin: dialect.capabilities?.semiJoinLookup
		})
		const lookupMeta: StatementTraceMeta = {
			kind: 'lookup',
			dimension: dimensionKey
		}
		const rows = batch
			? await batch.lookup(
					key,
					(shared) => runWithSignal(statement, shared, lookupMeta),
					signal,
					querySpan
				)
			: await runWithSignal(statement, signal, lookupMeta)
		if (ttlCache) {
			if (ttlCache.store.size >= ttlCache.maxEntries) {
				const oldest = ttlCache.store.keys().next().value
				if (oldest !== undefined) ttlCache.store.delete(oldest)
			}
			ttlCache.store.set(key, { rows, expiresAt: nowMs + ttlCache.ttlMs })
		}
		return rows
	}

	// One lookup per filter, all at once (deduplicated across queries in the same batch).
	const lookups = await Promise.all(
		open.map(({ filter, wanted }) => runLookup(filter.dimension, wanted))
	)
	const resolved = new Map<NormalizedFilter, (string | number)[]>()

	for (const [index, { filter, dimension, wanted }] of open.entries()) {
		const found = lookups[index] ?? []
		// Index keys and lowercased labels once so resolution is O(W + F) instead of O(W * F).
		const byExactKey = new Map<string, (string | number)[]>()
		const byLowerLabel = new Map<string, (string | number)[]>()
		for (const row of found) {
			const decoded = decodeKey(dimension, row.key, dialect) as string | number
			pushTo(byExactKey, String(row.key), decoded)
			pushTo(byLowerLabel, String(row.label ?? '').toLowerCase(), decoded)
		}

		const keys = new Set<string | number>()
		const unknown: string[] = []
		for (const value of wanted) {
			const matches = [
				...(byExactKey.get(value) ?? []),
				...(byLowerLabel.get(value.toLowerCase()) ?? [])
			]
			if (matches.length === 0) unknown.push(value)
			for (const key of matches) keys.add(key)
		}

		if (unknown.length > 0) {
			const valid = (await runLookup(filter.dimension, null)).map((row) => ({
				key: String(decodeKey(dimension, row.key, dialect)),
				label: String(row.label ?? row.key)
			}))
			const list = valid
				.map((entry) => `${entry.label} (${entry.key})`)
				.join(', ')
			const quoted = unknown.map((value) => `"${value}"`).join(', ')
			throw new AnalyticsError(
				'unknown_value',
				`Unknown ${dimension.label.toLowerCase()}: ${quoted}. Valid values: ${list || 'none'}.`,
				{ dimension: filter.dimension, unknown, valid }
			)
		}

		resolved.set(filter, [...keys])
	}

	return resolved
}

/**
 * Every marked field of `dataset` with the access keys it needs: its own, and for a ratio
 * those of the measures it divides, which it would leak otherwise.
 */
function restrictedFields(dataset: AnyDataset): RestrictedField[] {
	const measures: Record<string, AnyMeasure> = dataset.measures
	// defineDataset refuses ratio cycles, and resolved measures use only SQL measures.
	const accessOf = (key: string): string[] => {
		const entry = measures[key]
		if (!entry) return []
		const own = entry.access === undefined ? [] : [entry.access]
		switch (entry.kind) {
			case 'ratio':
				return [
					...own,
					...accessOf(entry.numerator),
					...accessOf(entry.denominator)
				]
			case 'formula':
				return [...own, ...entry.refs.flatMap(accessOf)]
			case 'resolved':
				return [...own, ...entry.uses.flatMap(accessOf)]
			case 'perDay':
				return [
					...own,
					...accessOf(entry.of),
					...(entry.per === undefined ? [] : accessOf(entry.per))
				]
			default:
				return own
		}
	}

	return [
		...Object.keys(measures).map((key) => ({
			kind: 'measure' as const,
			key,
			access: [...new Set(accessOf(key))]
		})),
		...Object.entries<AnyDimension>(dataset.dimensions).map(([key, entry]) => ({
			kind: 'dimension' as const,
			key,
			access: entry.access === undefined ? [] : [entry.access]
		})),
		...(dataset.rows
			? Object.entries<AnyRowColumn>(dataset.rows.columns).map(
					([key, col]) => ({
						kind: 'rowColumn' as const,
						key,
						access: col.access === undefined ? [] : [col.access]
					})
				)
			: [])
	].filter((field) => field.access.length > 0)
}

/** `dataset` without the given fields; the dataset itself when there are none. */
function withoutFields(
	dataset: AnyDataset,
	fields: readonly RestrictedField[]
): AnyDataset {
	if (fields.length === 0) return dataset

	const deniedMeasures = new Set<string>()
	const deniedDimensions = new Set<string>()
	for (const field of fields) {
		if (field.kind === 'measure') deniedMeasures.add(field.key)
		else if (field.kind === 'dimension') deniedDimensions.add(field.key)
	}
	const keep = <Field>(
		denied: ReadonlySet<string>,
		entries: Readonly<Record<string, Field>>
	): Record<string, Field> => {
		if (denied.size === 0) return entries as Record<string, Field>
		const kept: Record<string, Field> = {}
		for (const [key, entry] of Object.entries(entries)) {
			if (!denied.has(key)) setEntry(kept, key, entry)
		}
		return kept
	}
	return {
		...dataset,
		measures: keep(deniedMeasures, dataset.measures),
		dimensions: keep(deniedDimensions, dataset.dimensions)
	}
}

/**
 * One markdown line per dataset: its key, label, the first sentence of its description and its
 * default period. The fields are left to the schema (`querySchema`, `querySchemaFor`), which
 * describes each of them, so a tool description does not spend a model's tokens twice.
 *
 * Give it `listDatasets(ctx)` for one caller (or call `analytics.describe(ctx)`), or the
 * datasets themselves for a description built once at startup, shown to everyone. Then
 * `excludeRestricted: true` leaves out every field marked with `access`, and the datasets left
 * with no measure, so it never advertises staff-only data.
 */
export function describeDatasets(
	input:
		| readonly DatasetCatalogEntry[]
		| { datasets: readonly AnyDataset[]; excludeRestricted: boolean }
): string {
	const entries =
		'datasets' in input
			? input.datasets.flatMap((dataset) => {
					if (!input.excludeRestricted) return [catalogEntry(dataset)]
					const view = withoutFields(
						dataset,
						restrictedFields(dataset).filter((field) => field.access.length > 0)
					)
					return Object.keys(view.measures).length > 0
						? [catalogEntry(view)]
						: []
				})
			: input
	return entries
		.map((entry) => {
			const [sentence] = entry.description
				.trim()
				.match(/^.*?[.!?](?=\s|$)/s) ?? [entry.description.trim()]
			const period = entry.defaultPeriod
				? ` Default period: ${describePeriod(entry.defaultPeriod)}.`
				: ''
			return `- \`${entry.key}\` (${entry.label}): ${sentence}${period}`
		})
		.join('\n')
}

function catalogEntry(dataset: AnyDataset): DatasetCatalogEntry {
	return {
		key: dataset.key,
		label: dataset.label,
		description: dataset.description,
		defaultPeriod: dataset.defaultPeriod,
		time: Object.entries<TimeField>(dataset.time).map(([key, field]) => ({
			key,
			label: field.label,
			...(field.grain && { grain: field.grain, timezone: field.timezone })
		})),
		measures: Object.entries<AnyMeasure>(dataset.measures).map(
			([key, entry]) => ({
				key,
				label: entry.label,
				description: entry.description,
				valueType: entry.result,
				...(entry.result === 'money' &&
					'moneyUnit' in entry &&
					entry.moneyUnit !== undefined && { moneyUnit: entry.moneyUnit })
			})
		),
		dimensions: Object.entries<AnyDimension>(dataset.dimensions).map(
			([key, entry]) => ({
				key,
				label: entry.label,
				description: entry.description,
				kind: entry.kind,
				category: entry.category,
				groupable: entry.groupable,
				filterable: entry.filterable,
				values: closedValues(entry)
			})
		)
	}
}

function closedValues(dimension: AnyDimension) {
	return dimension.kind === 'enum' || dimension.kind === 'computed'
		? Object.entries(dimension.values).map(([key, label]) => ({ key, label }))
		: undefined
}

function verifyMoneyAndBuildFields(input: {
	dataset: AnyDataset
	query: NormalizedQuery
	currencyScope: ResolvedCurrencyScope | null
	minorUnitsOverrides: Readonly<Record<string, number>> | undefined
	grouped: boolean
	currentRows: readonly Row[]
	previousRows: readonly Row[] | null
	currentTotalsRaw: Row | undefined
	previousTotalsRaw: Row | undefined
	currentTotalsShaped: Row | undefined
	previousTotalsShaped: Row | undefined
	notes: string[]
}): ResultFields {
	const {
		dataset,
		query,
		currencyScope,
		minorUnitsOverrides,
		grouped,
		currentRows,
		previousRows,
		currentTotalsRaw,
		previousTotalsRaw,
		currentTotalsShaped,
		previousTotalsShaped,
		notes
	} = input
	const moneyLeaves = moneyLeafMeasures(dataset, query.measures)
	const leafCurrency = new Map<string, string | null>()
	const mixedLeaves = new Map<string, string[]>()

	const readCur = (raw: Row, alias: string): string | null => {
		const v = raw[alias]
		return v === null || v === undefined ? null : String(v)
	}

	const expectedSingle =
		currencyScope?.kind === 'single' ? currencyScope.code : null
	const carriers = currencyCarrierMap(dataset, query.measures)

	for (const m of moneyLeaves) {
		if (!dataset.currencyColumn) {
			leafCurrency.set(m, expectedSingle)
			continue
		}
		const carrier = carriers.get(m) ?? m
		const ownMinAlias = columnAlias.currencyMin(m)
		const ownMaxAlias = columnAlias.currencyMax(m)
		const minAlias = columnAlias.currencyMin(carrier)
		const maxAlias = columnAlias.currencyMax(carrier)
		const currSet = new Set<string>()
		const prevSet = new Set<string>()
		const totalsSet = new Set<string>()
		let totalsMixed = false

		/**
		 * The one currency an aggregated row of `m` holds, null when it holds none, or the two
		 * it mixes for the caller to refuse or note. A missing or unexpected one throws.
		 */
		const currencyOf = (row: Row): string | [string, string] | null => {
			const min = readCur(row, ownMinAlias) ?? readCur(row, minAlias)
			const max = readCur(row, ownMaxAlias) ?? readCur(row, maxAlias)
			if (min === null && max === null) return null
			if (!min || !max) {
				const found = [min, max].filter((c): c is string => Boolean(c))
				throw new AnalyticsError(
					'mixed_currency',
					`Measure ${m} encountered rows with missing currency`,
					{ measure: m, currencies: [...new Set(found)] }
				)
			}
			if (min !== max) return [min, max]
			if (expectedSingle !== null && min !== expectedSingle) {
				throw new AnalyticsError(
					'mixed_currency',
					`Measure ${m} returned currency ${min}, expected ${expectedSingle}`,
					{ measure: m, currencies: [expectedSingle, min] }
				)
			}
			return min
		}

		const inspectRows = (rows: readonly Row[], seen: Set<string>) => {
			for (const row of rows) {
				const currency = currencyOf(row)
				if (Array.isArray(currency)) {
					throw new AnalyticsError(
						'mixed_currency',
						`Measure ${m} aggregates multiple currencies (${currency[0]}, ${currency[1]})`,
						{ measure: m, currencies: currency }
					)
				}
				if (currency !== null) seen.add(currency)
			}
		}

		inspectRows(currentRows, currSet)
		if (previousRows) inspectRows(previousRows, prevSet)

		if (grouped) {
			// Totals across groups may mix currencies: noted below instead of refused.
			for (const totals of [currentTotalsRaw, previousTotalsRaw]) {
				const currency = totals ? currencyOf(totals) : null
				if (Array.isArray(currency)) {
					totalsMixed = true
					totalsSet.add(currency[0]).add(currency[1])
				} else if (currency !== null) {
					totalsSet.add(currency)
				}
			}
		}

		if (previousRows !== null && currSet.size === 1 && prevSet.size === 1) {
			const [currOnly] = currSet
			const [prevOnly] = prevSet
			if (
				currOnly !== undefined &&
				prevOnly !== undefined &&
				currOnly !== prevOnly
			) {
				throw new AnalyticsError(
					'mixed_currency',
					`Measure ${m} changed currency between comparison periods (${prevOnly} vs ${currOnly})`,
					{ measure: m, currencies: [currOnly, prevOnly] }
				)
			}
		}

		const all = new Set<string>([...currSet, ...prevSet, ...totalsSet])
		if (totalsMixed || all.size > 1) {
			leafCurrency.set(m, null)
			mixedLeaves.set(m, [...all].sort())
		} else if (all.size === 1) {
			const [only] = all
			leafCurrency.set(m, only ?? null)
		} else {
			leafCurrency.set(m, expectedSingle)
		}
	}

	const measureCurrency = new Map<string, string | null>()
	const notedMeasures = new Set<string>()
	for (const key of query.measures) {
		const entry = dataset.measures[key]
		if (!entry) continue
		const leaves = moneyLeafMeasures(dataset, [key])
		const conflicting: string[] = []
		for (const leaf of leaves) {
			const mix = mixedLeaves.get(leaf)
			if (mix) conflicting.push(...mix)
		}
		if (conflicting.length > 0) {
			if (currentTotalsShaped && key in currentTotalsShaped) {
				currentTotalsShaped[key] = null
			}
			if (previousTotalsShaped && key in previousTotalsShaped) {
				previousTotalsShaped[key] = null
			}
			if (!notedMeasures.has(key)) {
				notedMeasures.add(key)
				const uniq = [...new Set(conflicting)].sort()
				notes.push(
					`${entry.label} spans multiple currencies (${uniq.join(', ')}), so totals are omitted.`
				)
			}
			if (entry.result === 'money') measureCurrency.set(key, null)
			continue
		}
		if (entry.result === 'money') {
			const codes = new Set<string>()
			for (const leaf of leaves) {
				const c = leafCurrency.get(leaf)
				if (c) codes.add(c)
			}
			if (codes.size > 1) {
				const list = [...codes].sort()
				throw new AnalyticsError(
					'mixed_currency',
					`Measure ${key} combines multiple currencies (${list.join(', ')})`,
					{ measure: key, currencies: list }
				)
			}
			const [only] = codes
			measureCurrency.set(key, only ?? expectedSingle)
		}
	}

	return resultFields(dataset, query, measureCurrency, minorUnitsOverrides)
}

/** What a result's keys are, from the definitions: grouped dimensions, then measures. */
function resultFields(
	dataset: AnyDataset,
	query: NormalizedQuery,
	measureCurrency?: ReadonlyMap<string, string | null>,
	minorUnitsOverrides?: Readonly<Record<string, number>>
): ResultFields {
	return {
		groupBy: query.groupBy.map((key) => {
			const dimension = dimensionOf(dataset, key)
			const values = closedValues(dimension)
			return {
				key,
				label: dimension.label,
				kind: dimension.kind,
				...(dimension.kind === 'timeBucket' && { unit: dimension.unit }),
				...(values && { values })
			}
		}),
		measures: query.measures.map((key) => {
			const entry = measureOf(dataset, key)
			if (entry.result !== 'money') {
				return { key, label: entry.label, valueType: entry.result }
			}
			const unit: MoneyUnit =
				'moneyUnit' in entry && entry.moneyUnit !== undefined
					? entry.moneyUnit
					: 'major'
			return {
				key,
				label: entry.label,
				valueType: 'money',
				money: {
					unit,
					...moneyOf(measureCurrency?.get(key) ?? null, minorUnitsOverrides)
				}
			}
		})
	}
}

/** A money field's currency and minor units: null when no one currency is known. */
function moneyOf(
	currency: string | null,
	overrides: Readonly<Record<string, number>> | undefined
) {
	return {
		currency,
		minorUnits: currency !== null ? minorUnitsOf(currency, overrides) : null
	}
}
