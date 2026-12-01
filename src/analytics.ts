import { z } from 'zod'
import type { CompiledStatement, Dialect, SelectStatement } from './compile.js'
import {
	type AnyDataset,
	type AnyDimension,
	type AnyMeasure,
	type Dataset,
	type DimensionValue,
	type MeasureValue,
	type ResolvedMeasure,
	validateExprColumns
} from './dataset.js'
import { Expr, type ExprNode } from './expr.js'
import {
	type IsoDate,
	type PeriodInput,
	PeriodError,
	type ResolvedPeriod,
	type TimeBucketKey,
	isValidTimezone,
	previousPeriod,
	previousYearPeriod,
	resolvePeriod
} from './period.js'
import {
	type NormalizedFilter,
	type NormalizedQuery,
	type ParsedQuery,
	type PlanContext,
	type Tenant,
	type TenantId,
	allTenants,
	canRollupTotals,
	filterNode,
	isOnePass,
	isUnsatisfiable,
	maxPossibleGroups,
	normalizeQuery,
	planComparison,
	planGroupedComparison,
	planLookup,
	planQuery,
	previousRow,
	resolvedSort,
	resultNotes,
	rollupRawTotals,
	shapeMeasures,
	shapeRows,
	sqlMeasures,
	withComment,
	withPartitionBounds
} from './plan.js'
import {
	BatchPlanner,
	type BatchRequest,
	type BatchSlot,
	splitGroupedComparisonRows
} from './planner.js'
import {
	type DatasetFilter,
	type DatasetQuery,
	type DatasetResult,
	type FilterableKey,
	type GroupableKey,
	type QueryResult,
	type QueryRules,
	type ResultFields,
	type ResultOf,
	type ResultPeriod,
	type ResultWithoutTotals,
	MAX_LIMIT,
	buildQuerySchema,
	datasetResultSchema,
	periodSchema
} from './query.js'

import { type Shared, createTimeoutSignal, share } from './share.js'
import { didYouMeanSuffix } from './suggest.js'

/** Internal channel for `metrics.ts` to observe cache hit/miss on `analytics.query`. */
export const ON_CACHE_STATUS: unique symbol = Symbol('measurr.onCacheStatus')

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
	| 'invalid_timezone'
	| 'invalid_period'
	| 'unknown_value'

/** What `details` holds for each error code. */
export type AnalyticsErrorDetails = {
	/** The schema's issues, for a model to fix its query. */
	invalid_query: readonly z.core.$ZodIssue[]
	forbidden: undefined
	missing_tenant: undefined
	invalid_timezone: undefined
	invalid_period: undefined
	/** The values that matched nothing, and the values that exist. */
	unknown_value: {
		dimension: string
		unknown: string[]
		valid: { key: string; label: string }[]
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

/** What `onQuery` hears about each `analytics.query` call. Narrow on `outcome` for `error`. */
export type AnalyticsQueryEvent<Key extends string = string> = {
	/** The dataset asked for; null when the input named no known dataset. */
	dataset: Key | null
	/** The metric the query ran for, when a metric registry ran it. */
	metric?: string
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

/** The measure and dimension keys of a dataset (of any dataset, for a union). */
export type FieldKey<D> =
	D extends Dataset<string, infer M, infer Dm> ? keyof (M & Dm) & string : never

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
							: never)

/**
 * The measure and dimension keys of `D` that require `authorizeField` (marked directly with
 * `access`, or a ratio/resolved measure that depends on a marked measure).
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
		: never

/** The access keys a dataset's measures and dimensions are marked with. */
export type AccessKey<D> =
	D extends Dataset<string, infer M, infer Dm>
		? NonNullable<(M & Dm)[keyof (M & Dm)]['access']>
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

type MeasureResult = ResolvedMeasure['result']

type MeasureResultOf<D, K> =
	D extends Dataset<string, infer M>
		? M[K & keyof M] extends ResolvedMeasure<infer R>
			? R
			: MeasureResult
		: MeasureResult

type ResolvedTimeKey<Dim> = Dim extends { keyType?: infer K }
	? NonNullable<K> extends TimeBucketKey
		? NonNullable<K>
		: IsoDate
	: IsoDate

/** Filters after open-dimension labels have been resolved to keys, typed per dimension of `Dm`. */
export type ResolvedFilter<Dm> = [string] extends [keyof Dm & string]
	? NormalizedFilter
	: {
			[Name in FilterableKey<Dm>]: Dm[Name] extends {
				category: 'closed'
				keyType?: infer K
			}
				?
						| { dimension: Name; op: 'in' | 'notIn'; values: NonNullable<K>[] }
						| { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }
				: Dm[Name] extends { category: 'open'; keyType?: infer K }
					?
							| {
									dimension: Name
									op: 'in' | 'notIn'
									values: (NonNullable<K> extends string | number
										? NonNullable<K>
										: string | number)[]
							  }
							| { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }
					: Dm[Name] extends { category: 'numeric' }
						?
								| {
										dimension: Name
										op: 'between'
										from?: number | undefined
										to?: number | undefined
								  }
								| {
										dimension: Name
										op: 'gt' | 'gte' | 'lt' | 'lte'
										value: number
								  }
								| { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }
						:
								| {
										dimension: Name
										op: 'between'
										from?: ResolvedTimeKey<Dm[Name]> | undefined
										to?: ResolvedTimeKey<Dm[Name]> | undefined
								  }
								| {
										dimension: Name
										op: 'gt' | 'gte' | 'lt' | 'lte'
										value: ResolvedTimeKey<Dm[Name]>
								  }
								| { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }
		}[FilterableKey<Dm>]

/** What a resolver gets for one period of one query. */
export type ResolverInput<D, K, Ctx> =
	D extends Dataset<string, infer _M, infer Dm>
		? {
				/**
				 * The result rows in order: their grouped dimensions and the measures `K` uses. One
				 * row when the query has no `groupBy`.
				 */
				rows: readonly {
					dimensions: { [G in keyof Dm]?: DimensionValue<Dm[G]> }
					values: UsedValues<D, K>
				}[]
				/** The used measures over every row of the period, ungrouped. */
				totals: UsedValues<D, K>
				groupBy: readonly GroupableKey<Dm>[]
				/** The query's filters, open-dimension labels already resolved to keys. */
				filters: readonly ResolvedFilter<Dm>[]
				/** The period being resolved: the query's, or its previous one. */
				period: ResultPeriod
				tenant: Tenant
				ctx: Ctx
			}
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

type IsUnion<T, Whole = T> = T extends unknown
	? [Whole] extends [T]
		? false
		: true
	: never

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

/** Per-caller row filter returned by `createAnalytics({ rowScope })`. */
export type RowScopeResult =
	| Expr<'boolean'>
	| {
			readonly where: Expr<'boolean'>
			/** Optional cache and batch discriminator; derived from the compiled predicate when omitted. */
			readonly cacheKey?: string | undefined
	  }
	| null
	| undefined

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
	>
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
	 * requests in a bounded in-memory LRU cache (max 1,000 entries, scoped per tenant and
	 * `rowScope`). Eliminates repeat pre-flight lookup queries when changing date ranges while
	 * keeping a dimension filter active.
	 */
	lookupCacheTtlMs?: number | undefined
	/**
	 * Prefix compiled SQL statements with a sanitized observability comment tag identifying the
	 * dataset and contributing metrics (`/* measurr: dataset=... metrics=... *\/`). Useful for
	 * `pg_stat_statements` and ClickHouse `system.query_log`. Defaults to `false`.
	 */
	commentTags?: boolean | undefined
} & CheckDatasets<NoInfer<DS>> &
	CheckDefaultSource<NoInfer<DS>, NoInfer<Sources>> &
	AuthorizeFieldOption<DS, Ctx> &
	ResolversOption<DS, Ctx>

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
}

export type DatasetCatalogEntry<Key extends string = string> = {
	key: Key
	label: string
	description: string
	time: { key: string; label: string }[]
	measures: {
		key: string
		label: string
		description: string | undefined
		/** `count`: a whole number, never null. `ratio`: 0-1 (`share`, `ratio`). `number`: the rest. */
		valueType: 'count' | 'number' | 'ratio'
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

export type Analytics<DS extends readonly AnyDataset[], Ctx> = {
	readonly datasets: DS
	/** The highest `limit` a query may ask for: the `maxLimit` option, or 100. */
	readonly maxLimit: number
	/** Parses, authorizes, plans, compiles, runs and shapes one query. */
	query<const Q extends QueryRules<DS[number], Q> & DatasetQuery<DS[number]>>(
		input: Q,
		ctx: Ctx,
		options?: QueryOptions
	): Promise<ResultOf<DS[number], Q>>
	/**
	 * Identity helper for extracting reusable queries into variables or helpers with full
	 * autocomplete, `QueryRules` checking and literal tuple inference (no `as const` needed).
	 */
	defineQuery<
		const Q extends QueryRules<DS[number], Q> & DatasetQuery<DS[number]>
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
	explain<const Q extends QueryRules<DS[number], Q> & DatasetQuery<DS[number]>>(
		input: Q,
		ctx: Ctx
	): Promise<CompiledStatement[]>
	/**
	 * Plans a batch of queries through the real `BatchPlanner` (including `GROUPING SETS`,
	 * `FILTER` pushdowns, limit merging and unsatisfiable short-circuiting) without executing
	 * against any source, returning the exact coalesced statements tagged by `source` and `dataset`.
	 */
	explainBatch<const Q extends readonly unknown[]>(
		inputs: Q & {
			readonly [I in keyof Q]: QueryRules<DS[number], Q[I]> &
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
	/** The datasets `ctx` may query, with the measures and dimensions it may use. */
	listDatasets(ctx: Ctx): Promise<DatasetCatalogEntry<DS[number]['key']>[]>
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
}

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
	A extends Analytics<infer DS, never>
		? DatasetQuery<DS[number]> & QueryRules<DS[number], Q>
		: never

/** Query type narrowed to a single dataset `K` of analytics instance `A`. */
export type AnalyticsQueryFor<
	A,
	K extends AnalyticsDatasetKey<A>
> = DatasetQuery<AnalyticsDataset<A, K>>

/** Filter union for a single dataset `K` of analytics instance `A` (useful for filter UIs). */
export type AnalyticsFilterFor<A, K extends AnalyticsDatasetKey<A>> =
	AnalyticsDataset<A, K> extends Dataset<
		string,
		Record<string, AnyMeasure>,
		infer Dm
	>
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
		const Q extends QueryRules<A['datasets'][number], Q> &
			DatasetQuery<A['datasets'][number]>
	>(
		input: Q
	): Q => input
}

export type AnalyticsResult<A, Q> =
	A extends Analytics<infer DS, never> ? ResultOf<DS[number], Q> : never

/** The dataset keys registered on an analytics instance. */
export type AnalyticsDatasetKey<A> =
	A extends Analytics<infer DS, never> ? DS[number]['key'] : never

/** The caller context type of an analytics instance. */
export type AnalyticsContext<A> = A extends { scope(ctx: infer Ctx): unknown }
	? Ctx
	: never

/** The dataset type(s) registered on an analytics instance, optionally narrowed by key. */
export type AnalyticsDataset<
	A,
	K extends AnalyticsDatasetKey<A> = AnalyticsDatasetKey<A>
> =
	A extends Analytics<infer DS, never>
		? Extract<DS[number], { readonly key: K }>
		: never

/** A result as the engine builds it: `totals` absent for `totals: false`. */
type ShapedResult = {
	period: ResultPeriod
	rows: Row[]
	totals?: Row
	previous?: {
		period: Extract<ResultPeriod, { from: IsoDate }>
		rows: Row[]
		totals?: Row
	}
	notes: string[]
	truncated: boolean
	fields?: ResultFields
}

// biome-ignore lint/suspicious/noExplicitAny: resolvers are typed per dataset where they are declared.
type AnyResolver = (input: any) => ResolverOutput | Promise<ResolverOutput>

/** A measure or dimension marked with `access`, with every access key it needs. */
type RestrictedField = {
	kind: 'measure' | 'dimension'
	key: string
	access: readonly string[]
}

/** A parsed, authorized query with everything the hooks decide resolved. */
type Prepared = {
	dataset: AnyDataset
	query: NormalizedQuery
	tenant: Tenant
	timezone: string
	/** Null for all time. */
	period: ResolvedPeriod | null
	previous: ResolvedPeriod | null
	rowScope: ExprNode | null
	rowScopeKey: string | null
	now: Date
}

export function createAnalytics<
	const DS extends readonly AnyDataset[],
	Ctx,
	const Sources extends Record<string, AnalyticsSource> = Record<
		string,
		AnalyticsSource
	>
>(options: AnalyticsOptions<DS, Ctx, Sources>): Analytics<DS, Ctx> {
	const datasets: readonly AnyDataset[] = options.datasets
	const sourceNames = Object.keys(options.sources)
	const byKey = new Map<string, AnyDataset>()
	const sourceOf = new Map<string, AnalyticsSource>()
	const sourceNameOf = new Map<string, string>()
	const restrictedOf = new Map<string, RestrictedField[]>()
	/** A hash of each definition, so a deploy that changes a measure misses the cache. */
	const fingerprints = new Map<string, Promise<string>>()

	for (const dataset of datasets) {
		if (byKey.has(dataset.key))
			throw new Error(`Two datasets use the key ${dataset.key}`)
		byKey.set(dataset.key, dataset)

		const { name: sourceName, source } = resolveSource(
			dataset,
			options.sources,
			sourceNames
		)
		sourceOf.set(dataset.key, source)
		sourceNameOf.set(dataset.key, sourceName)
		const compiled = compileEverything(dataset, source.dialect)
		if (options.cache) {
			fingerprints.set(
				dataset.key,
				sha256(compiled + stableJson(catalogEntry(dataset)))
			)
		}

		const restricted = restrictedFields(dataset)
		if (restricted.length > 0 && !options.authorizeField) {
			throw new Error(
				`Dataset ${dataset.key} marks fields with access, but createAnalytics has no authorizeField`
			)
		}
		restrictedOf.set(dataset.key, restricted)
	}

	const resolvers = (options.resolvers ?? {}) as Record<
		string,
		Record<string, AnyResolver> | undefined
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
	for (const dataset of datasets) {
		for (const [key, entry] of Object.entries<AnyMeasure>(dataset.measures)) {
			if (entry.kind === 'resolved' && !resolvers[dataset.key]?.[key]) {
				throw new Error(
					`Dataset ${dataset.key} resolves ${key} in the app, but createAnalytics has no resolver for it`
				)
			}
		}
	}

	const now = options.now ?? (() => new Date())
	const querySchemas = new Map<string, z.ZodType>()
	const resultSchemas = new Map<string, z.ZodType>()
	const maxLimit = options.maxLimit ?? MAX_LIMIT
	// What `query` parses: every dataset, the app-only fields, and the app's `maxLimit`.
	const parseSchema = buildQuerySchema(datasets, { parse: true, maxLimit })
	const limiters = new Map<AnalyticsSource, Acquire>()
	if (options.concurrency !== undefined) {
		for (const source of new Set(Object.values(options.sources)))
			limiters.set(source, semaphore(options.concurrency))
	}
	/** Runs in flight by canonical key, so identical queries at the same time share one run. */
	const inFlight = new Map<string, Shared<ShapedResult>>()
	const deduplicateInFlight = options.deduplicateInFlight ?? true
	const commentTags = options.commentTags ?? false
	const lookupCacheTtlMs =
		options.lookupCacheTtlMs !== undefined && options.lookupCacheTtlMs > 0
			? options.lookupCacheTtlMs
			: 0
	const lookupTtlStore = new Map<
		string,
		{ rows: readonly Row[]; expiresAt: number }
	>()
	const MAX_LOOKUP_CACHE = 1000
	const cacheGetMany = options.cache?.getMany
		? (
				keys: readonly string[],
				entries: readonly CacheEntry<Ctx, DS[number]['key']>[]
			) => options.cache?.getMany?.(keys, entries) ?? []
		: null
	/** The batches this instance made: a statement is only shared between its own queries. */
	const batches = new WeakSet<object>()
	const batchOf = (batch: QueryBatch | undefined) => {
		if (batch && !batches.has(batch))
			throw new Error('The batch was made by another analytics instance')
		return batch as unknown as BatchPlanner | undefined
	}

	/** A statement of `dataset` in its source's SQL, with the partition bounds its period implies. */
	const compileFor = (dataset: AnyDataset, statement: SelectStatement) =>
		sourceFor(dataset).dialect.compile(withPartitionBounds(dataset, statement))

	const reportStatement = (
		event: AnalyticsStatementEvent<DS[number]['key']>
	) => {
		try {
			Promise.resolve(options.onStatement?.(event)).catch(() => {})
		} catch {
			// Like onQuery: watching a statement must never fail it.
		}
	}

	/** Runs one statement of `dataset` within its source's concurrency, unless `signal` has aborted. */
	const execute = async (
		dataset: AnyDataset,
		statement: SelectStatement,
		signal: AbortSignal | undefined,
		tenant?: Tenant,
		batch?: object,
		bypassCache?: boolean
	) => {
		const source = sourceFor(dataset)
		const compiled = compileFor(dataset, statement)
		signal?.throwIfAborted()
		const release = await limiters.get(source)?.(signal)
		let stats: StatementStats | undefined
		const startedAt = performance.now()
		const heard = (
			outcome: { rows: number } & (
				| { outcome: 'success' }
				| { outcome: 'error'; error: unknown }
			)
		) => {
			if (!options.onStatement) return
			reportStatement({
				dataset: dataset.key,
				source: sourceNameOf.get(dataset.key) ?? 'default',
				durationMs: Math.round(performance.now() - startedAt),
				...(stats && { stats }),
				...outcome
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
			heard({ outcome: 'success', rows: rows.length })
			return rows
		} catch (error) {
			heard({ outcome: 'error', error, rows: 0 })
			throw error
		} finally {
			release?.()
		}
	}

	const datasetOf = (key: string): AnyDataset => {
		const dataset = byKey.get(key)
		if (!dataset) {
			const hint = options.authorize ? '' : didYouMeanSuffix(key, byKey.keys())
			throw new AnalyticsError(
				'invalid_query',
				`Unknown dataset ${key}${hint}`,
				[]
			)
		}
		return dataset
	}

	const sourceFor = (dataset: AnyDataset) => {
		const source = sourceOf.get(dataset.key)
		if (!source) throw new Error(`No source for ${dataset.key}`)
		return source
	}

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

	const resolveIn = (
		input: PeriodInput,
		timezone: string,
		at: Date
	): ResolvedPeriod | null => {
		if ('all' in input) return null
		try {
			return resolvePeriod(input, timezone, at)
		} catch (error) {
			if (error instanceof PeriodError) {
				throw new AnalyticsError('invalid_period', error.message)
			}
			throw error
		}
	}

	const periodOf = async (input: PeriodInput, ctx: Ctx) => {
		const parsed = periodSchema.safeParse(input)
		if (!parsed.success) {
			throw new AnalyticsError(
				'invalid_period',
				`Invalid period: ${z.prettifyError(parsed.error)}`
			)
		}
		return resolveIn(parsed.data, await timezoneOf(ctx), now())
	}

	/** Parse, authorize, and resolve everything that comes from hooks. */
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
	): Promise<{ node: ExprNode | null; key: string | null }> => {
		if (!options.rowScope) return { node: null, key: null }
		const raw = await options.rowScope(dataset, ctx)
		if (raw === null || raw === undefined) return { node: null, key: null }
		const where = raw instanceof Expr ? raw : raw.where
		const explicitKey = raw instanceof Expr ? undefined : raw.cacheKey
		validateExprColumns(where.node, dataset.from, `rowScope for ${dataset.key}`)
		if (explicitKey !== undefined) {
			return { node: where.node, key: explicitKey }
		}
		const compiled = sourceFor(dataset).dialect.compile({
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
			node: where.node,
			key: stableJson({ text: compiled.text, values: compiled.values })
		}
	}

	const prepare = async (
		input: unknown,
		ctx: Ctx,
		batch?: BatchPlanner
	): Promise<Prepared> => {
		const parsed = parseSchema.safeParse(input)
		if (!parsed.success) {
			throw new AnalyticsError(
				'invalid_query',
				`Invalid analytics query: ${z.prettifyError(parsed.error)}${unknownDatasetHint(input)}`,
				parsed.error.issues
			)
		}

		const parsedQuery = parsed.data as ParsedQuery
		const dataset = datasetOf(parsedQuery.dataset)
		if (options.authorize) {
			const authorize = options.authorize
			const ok = batch
				? await batch.memo(ctx, `auth:${dataset.key}`, async () =>
						Boolean(await authorize(dataset, ctx))
					)
				: await authorize(dataset, ctx)
			if (!ok) {
				throw new AnalyticsError(
					'forbidden',
					`Not allowed to query ${dataset.key}`
				)
			}
		}

		const restricted = restrictedOf.get(dataset.key)
		if (restricted && restricted.length > 0) {
			// Sorting names only asked measures and grouped dimensions, so these cover it.
			const dimensionsUsed = [
				...(parsedQuery.groupBy ?? []),
				...(parsedQuery.filters ?? []).map((filter) => filter.dimension)
			]
			// Only the marked fields the query names: the hook may be a database lookup.
			const marked = restricted.filter((field) =>
				field.kind === 'measure'
					? parsedQuery.measures.includes(field.key)
					: dimensionsUsed.includes(field.key)
			)
			const refused = batch
				? (
						await Promise.all(
							marked.map(async (field) => {
								const denied = await batch.memo(
									ctx,
									`field:${dataset.key}:${field.kind}:${field.key}`,
									async () =>
										(await deniedFields(dataset, ctx, [field])).length > 0
								)
								return denied ? field : null
							})
						)
					).filter((field): field is RestrictedField => field !== null)
				: await deniedFields(dataset, ctx, marked)
			if (refused.length > 0) {
				const names = refused.map((field) => `${field.kind} ${field.key}`)
				throw new AnalyticsError(
					'forbidden',
					`Not allowed to use ${names.join(', ')} of ${dataset.key}`
				)
			}
		}

		const tenant = scopeOf(ctx)
		// Never drop a narrower scope: rows without a tenant are only for every-tenant callers.
		if (!dataset.tenantColumn && tenant !== allTenants) {
			throw new AnalyticsError(
				'forbidden',
				`${dataset.key} has no tenant column; only a caller allowed to see every tenant may query it`
			)
		}

		const [timezone, scope] = await Promise.all([
			batch ? batch.memo(ctx, 'tz', () => timezoneOf(ctx)) : timezoneOf(ctx),
			batch
				? batch.memo(ctx, `scope:${dataset.key}`, () =>
						resolveRowScope(dataset, ctx)
					)
				: resolveRowScope(dataset, ctx)
		])
		const query = normalizeQuery(dataset, parsedQuery)
		const at = now()
		const period = resolveIn(query.period, timezone, at)
		// The schema refuses compare / compareToPrevious with an all-time period.
		const previous =
			query.compare && period
				? query.compare === 'previousYear'
					? previousYearPeriod(period)
					: previousPeriod(period)
				: null

		return {
			dataset,
			query,
			tenant,
			timezone,
			period,
			previous,
			rowScope: scope.node,
			rowScopeKey: scope.key,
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
		bypassCache: boolean
	): Promise<ShapedResult> => {
		const {
			dataset,
			query,
			tenant,
			timezone,
			period,
			previous,
			rowScope,
			rowScopeKey,
			now
		} = prepared
		const source = sourceFor(dataset)
		const { dialect } = source
		const executionBatch: object = batch ?? {}
		const runWithSignal = (
			statement: SelectStatement,
			sig: AbortSignal | undefined
		) => execute(dataset, statement, sig, tenant, executionBatch, bypassCache)
		const run = (statement: SelectStatement) =>
			runWithSignal(
				withComment(statement, commentTags, dataset.key, [metric]),
				signal
			)

		const open = openFilters(dataset, query)
		const resolvedValues =
			open.length > 0
				? await resolveOpenValues(
						dataset,
						open,
						tenant,
						now,
						timezone,
						rowScope,
						rowScopeKey,
						runWithSignal,
						signal,
						batch,
						dialect,
						lookupCacheTtlMs > 0 && !bypassCache
							? {
									store: lookupTtlStore,
									ttlMs: lookupCacheTtlMs,
									maxEntries: MAX_LOOKUP_CACHE
								}
							: undefined
					)
				: new Map<string, (string | number)[]>()
		const filters = resolvedFilters(query, resolvedValues)
		const planContext: PlanContext = {
			tenant,
			timezone,
			period,
			now,
			resolvedValues,
			rowScope
		}
		const grouped = query.groupBy.length > 0
		const emptyCurrent = isUnsatisfiable(dataset, query, planContext, period)
		const emptyPrevious = previous
			? isUnsatisfiable(dataset, query, planContext, previous)
			: false

		const plan = queryStatements(
			prepared,
			filters,
			planContext,
			dialect,
			metric,
			commentTags
		)

		const executeRequest = (req: BatchRequest): Promise<readonly Row[]> =>
			batch ? batch.submit(req) : run(req.alone())

		const runPlanned = (
			slot: PlannedSlot | null,
			skipEmpty: boolean
		): Promise<readonly Row[]> | null => {
			if (!slot) return null
			if (skipEmpty) return Promise.resolve(slot.grouped ? [] : [{}])
			return executeRequest(
				slot.toBatchRequest({ execute: runWithSignal, signal })
			)
		}

		let currentRows: readonly Row[] = []
		let previousRows: readonly Row[] = []
		let totalsRow: Row | undefined
		let previousTotalsRow: Row | undefined

		if (plan.rowsComparison) {
			const skipBoth = emptyCurrent && emptyPrevious
			const [compRows, totalsCurrRes, totalsPrevRes] = await Promise.all([
				skipBoth
					? Promise.resolve<readonly Row[]>([])
					: executeRequest(
							plan.rowsComparison.toBatchRequest({
								execute: runWithSignal,
								signal
							})
						),
				runPlanned(
					plan.totalsCurrent,
					plan.combinedComparison ? skipBoth : emptyCurrent
				),
				runPlanned(plan.totalsPrevious, emptyPrevious)
			])
			const split = splitGroupedComparisonRows(
				dataset,
				query,
				compRows,
				dialect
			)
			currentRows = emptyCurrent ? [] : split.currentRows
			previousRows = emptyPrevious ? [] : split.previousRows
			totalsRow = plan.rollupCurrent
				? rollupRawTotals(dataset, query.measures, currentRows, dialect)
				: totalsCurrRes?.[0]
			previousTotalsRow = plan.rollupPrevious
				? rollupRawTotals(dataset, query.measures, previousRows, dialect)
				: plan.combinedComparison
					? totalsRow && previousRow(totalsRow)
					: totalsPrevRes?.[0]
		} else {
			const skipTotalsCurrent = plan.combinedComparison
				? emptyCurrent && emptyPrevious
				: emptyCurrent
			const [
				rowsCurrentRes,
				rowsPreviousRes,
				totalsCurrentRes,
				totalsPreviousRes
			] = await Promise.all([
				runPlanned(plan.rowsCurrent, emptyCurrent),
				runPlanned(plan.rowsPrevious, emptyPrevious),
				runPlanned(plan.totalsCurrent, skipTotalsCurrent),
				runPlanned(plan.totalsPrevious, emptyPrevious)
			])
			currentRows = (grouped ? rowsCurrentRes : totalsCurrentRes) ?? []
			// Adjacent ungrouped comparisons read both periods in one statement; YoY reads two.
			previousRows = grouped
				? (rowsPreviousRes ?? [])
				: plan.combinedComparison
					? emptyPrevious
						? [{}]
						: currentRows.map(previousRow)
					: (totalsPreviousRes ?? [])
			if (!grouped && emptyCurrent && plan.combinedComparison) {
				currentRows = [{}]
			}
			totalsRow = grouped
				? plan.rollupCurrent
					? rollupRawTotals(dataset, query.measures, currentRows, dialect)
					: totalsCurrentRes?.[0]
				: undefined
			previousTotalsRow = grouped
				? plan.rollupPrevious
					? rollupRawTotals(dataset, query.measures, previousRows, dialect)
					: plan.combinedComparison
						? totalsRow && previousRow(totalsRow)
						: totalsPreviousRes?.[0]
				: undefined
		}

		const range = ({ from, to }: ResolvedPeriod) => ({ from, to, timezone })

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

			for (const key of query.measures) {
				const entry: AnyMeasure | undefined = dataset.measures[key]
				if (entry?.kind !== 'resolved') continue

				const used = (raw: Row) =>
					shapeMeasures(dataset, entry.uses, raw, dialect)
				const resolver = resolvers[dataset.key]?.[key]
				if (!resolver) throw new Error(`No resolver for ${dataset.key}.${key}`)

				const output = await resolver({
					rows: kept.map((raw, index) => ({
						dimensions: Object.fromEntries(
							query.groupBy.map((group) => [group, rows[index]?.[group]])
						),
						values: used(raw)
					})),
					totals: used(totalsOf),
					groupBy: query.groupBy,
					filters,
					period: target ? range(target) : { all: true, timezone },
					tenant,
					ctx
				})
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
					row[key] = value(output.rows[index])
				})
				totals[key] = value(output.totals)
			}

			return { rows, ...(query.totals && { totals }), truncated }
		}

		const [current, before] = await Promise.all([
			shapePeriod(period, currentRows, totalsRow),
			previous &&
				shapePeriod(previous, previousRows, previousTotalsRow).then(
					({ rows, totals }) => ({
						period: range(previous),
						rows,
						...(totals && { totals })
					})
				)
		])

		return {
			period: period ? range(period) : { all: true, timezone },
			rows: current.rows,
			...(current.totals && { totals: current.totals }),
			...(before && { previous: before }),
			notes: resultNotes(dataset, query),
			truncated: current.truncated
		}
	}

	/** `. Did you mean "orders"?` for a query naming a dataset that is not there. */
	const unknownDatasetHint = (input: unknown) => {
		// With `authorize`, the closest key may be one the caller is not allowed to know of.
		if (options.authorize || typeof input !== 'object' || input === null) {
			return ''
		}
		const key = 'dataset' in input ? input.dataset : undefined
		return typeof key === 'string' && !byKey.has(key)
			? didYouMeanSuffix(key, byKey.keys())
			: ''
	}

	const datasetKeyOf = (input: unknown) => {
		if (typeof input !== 'object' || input === null) return null
		const key = 'dataset' in input ? input.dataset : undefined
		return typeof key === 'string' && byKey.has(key) ? key : null
	}

	const report = (event: AnalyticsQueryEvent<DS[number]['key']>, ctx: Ctx) => {
		try {
			// Promise.resolve covers async hooks, which reject instead of throwing.
			Promise.resolve(options.onQuery?.(event, ctx)).catch(() => {})
		} catch {
			// Metrics and logs must never fail the query they describe.
		}
	}

	/** The cached result, or null; a failing or malformed cache entry is a miss. */
	const cachedResult = async (
		key: string,
		entry: CacheEntry<Ctx, DS[number]['key']>,
		batch: BatchPlanner | undefined,
		slot: BatchSlot | undefined
	): Promise<ShapedResult | null> => {
		try {
			let value: unknown
			if (batch && cacheGetMany) {
				value = await batch.cacheGet(key, entry, cacheGetMany, slot)
			} else {
				slot?.reachedCache()
				value = await options.cache?.get(key, entry)
			}
			if (value === null || value === undefined) return null
			const parsed = resultSchemaFor(entry.dataset).safeParse(value)
			return parsed.success ? (parsed.data as ShapedResult) : null
		} catch {
			slot?.reachedCache()
			return null
		}
	}

	const store = (
		key: string,
		result: ShapedResult,
		entry: CacheEntry<Ctx, DS[number]['key']>
	) => {
		try {
			Promise.resolve(
				options.cache?.set(key, result as QueryResult<Row, Row>, entry)
			).catch(() => {})
		} catch {
			// A cache that cannot store is a slower query, not a failed one.
		}
	}

	const query = async (
		input: unknown,
		ctx: Ctx,
		queryOptions: QueryOptions = {}
	): Promise<ShapedResult> => {
		const { signal: userSignal, timeoutMs, bypassCache, metric } = queryOptions
		const onCacheStatus = (
			queryOptions as { [ON_CACHE_STATUS]?: (cached: boolean) => void }
		)[ON_CACHE_STATUS]
		const startedAt = performance.now()
		const dataset = datasetKeyOf(input)
		const durationMs = () => Math.round(performance.now() - startedAt)
		let cache: AnalyticsQueryEvent['cache']
		let slot: BatchSlot | undefined
		const { signal, dispose } = createTimeoutSignal(userSignal, timeoutMs)

		try {
			signal?.throwIfAborted()
			const batch = batchOf(queryOptions.batch)
			slot = batch?.join()
			const prepared = await prepare(input, ctx, batch)
			const entryPeriod: ResultPeriod = prepared.period
				? {
						from: prepared.period.from,
						to: prepared.period.to,
						timezone: prepared.period.timezone
					}
				: { all: true, timezone: prepared.timezone }
			const entry: CacheEntry<Ctx, DS[number]['key']> = {
				dataset: prepared.dataset.key,
				ctx,
				...(metric !== undefined && { metric }),
				period: entryPeriod,
				historical: Boolean(
					prepared.period &&
						prepared.period.end.getTime() <= prepared.now.getTime()
				)
			}
			const fingerprint = fingerprints.get(prepared.dataset.key)
			const key =
				options.cache && fingerprint
					? await cacheKey(prepared, await fingerprint)
					: null
			let result: ShapedResult | null = null
			if (key && !bypassCache) {
				result = await cachedResult(key, entry, batch, slot)
			} else {
				slot?.reachedCache()
			}
			if (key) {
				cache = result ? 'hit' : 'miss'
				onCacheStatus?.(cache === 'hit')
			}
			if (!result) {
				const dedupeKey =
					deduplicateInFlight && !bypassCache
						? (key ?? inFlightKey(prepared))
						: null
				const running = dedupeKey
					? share(
							inFlight,
							dedupeKey,
							async (shared) => {
								const fresh = await runQuery(
									prepared,
									ctx,
									shared,
									batch,
									metric,
									Boolean(bypassCache)
								)
								if (key) store(key, fresh, entry)
								return fresh
							},
							signal
						)
					: runQuery(
							prepared,
							ctx,
							signal,
							batch,
							metric,
							Boolean(bypassCache)
						).then((fresh) => {
							if (key) store(key, fresh, entry)
							return fresh
						})
				// Its statements are with the batch by now, or come after its label lookups.
				slot?.done()
				result = await running
			}

			report(
				{
					dataset,
					...(metric !== undefined && { metric }),
					durationMs: durationMs(),
					rows: result.rows.length,
					outcome: 'success',
					...(cache && { cache })
				},
				ctx
			)
			return {
				...result,
				fields: resultFields(prepared.dataset, prepared.query)
			}
		} catch (error) {
			report(
				{
					dataset,
					...(metric !== undefined && { metric }),
					durationMs: durationMs(),
					rows: 0,
					outcome: 'error',
					...(cache && { cache }),
					error
				},
				ctx
			)
			throw error
		} finally {
			// A query that failed or was answered by the cache adds no statement.
			slot?.done()
			dispose()
		}
	}

	const explain = async (
		input: unknown,
		ctx: Ctx
	): Promise<CompiledStatement[]> => {
		const prepared = await prepare(input, ctx)
		const { dataset, query, tenant, timezone, period, rowScope, now } = prepared
		const { dialect } = sourceFor(dataset)
		const plan = queryStatements(
			prepared,
			query.filters,
			{
				tenant,
				timezone,
				period,
				now,
				resolvedValues: new Map(),
				rowScope
			},
			dialect,
			undefined,
			commentTags
		)
		const slots = [
			plan.rowsComparison,
			plan.rowsCurrent,
			plan.rowsPrevious,
			plan.totalsCurrent,
			plan.totalsPrevious
		].filter((slot): slot is PlannedSlot => slot !== null)

		return slots.map((slot) =>
			compileFor(
				dataset,
				withComment(slot.alone(), commentTags, dataset.key, [])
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

		for (let i = 0; i < preparedList.length; i++) {
			const prepared = preparedList[i]
			if (!prepared) continue
			const metric = explainOptions?.metrics?.[i]
			const {
				dataset,
				query,
				tenant,
				timezone,
				period,
				previous,
				rowScope,
				now
			} = prepared
			const source = sourceFor(dataset)
			const sourceName = sourceNameOf.get(dataset.key) ?? 'default'
			const { dialect } = source
			const planContext: PlanContext = {
				tenant,
				timezone,
				period,
				now,
				resolvedValues: new Map(),
				rowScope
			}
			const emptyCurrent = isUnsatisfiable(dataset, query, planContext, period)
			const emptyPrevious = previous
				? isUnsatisfiable(dataset, query, planContext, previous)
				: false
			const plan = queryStatements(
				prepared,
				query.filters,
				planContext,
				dialect,
				metric,
				commentTags
			)
			const recordExecute = (
				statement: SelectStatement,
				_sig: AbortSignal | undefined
			): Promise<readonly Row[]> => {
				captured.push({
					...compileFor(dataset, statement),
					source: sourceName,
					dataset: dataset.key
				})
				return Promise.resolve([])
			}
			const enqueue = (slot: PlannedSlot | null, skip: boolean) => {
				if (!slot || skip) return
				submissions.push(
					planner.submit(
						slot.toBatchRequest({ execute: recordExecute, signal: undefined })
					)
				)
			}
			if (plan.rowsComparison) {
				const skipBoth = emptyCurrent && emptyPrevious
				enqueue(plan.rowsComparison, skipBoth)
				enqueue(
					plan.totalsCurrent,
					plan.combinedComparison ? skipBoth : emptyCurrent
				)
				enqueue(plan.totalsPrevious, emptyPrevious)
			} else {
				const skipTotalsCurrent = plan.combinedComparison
					? emptyCurrent && emptyPrevious
					: emptyCurrent
				enqueue(plan.rowsCurrent, emptyCurrent)
				enqueue(plan.rowsPrevious, emptyPrevious)
				enqueue(plan.totalsCurrent, skipTotalsCurrent)
				enqueue(plan.totalsPrevious, emptyPrevious)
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
		try {
			signal?.throwIfAborted()
			const limit = listOptions.limit ?? 50
			if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
				throw new AnalyticsError(
					'invalid_query',
					`limit must be an integer between 1 and 500 (got ${limit})`,
					[]
				)
			}
			const dataset = datasetOf(datasetKey)
			if (options.authorize && !(await options.authorize(dataset, ctx))) {
				throw new AnalyticsError(
					'forbidden',
					`Not allowed to query ${dataset.key}`
				)
			}
			const dimension: AnyDimension | undefined =
				dataset.dimensions[dimensionKey]
			if (!dimension) {
				throw new AnalyticsError(
					'invalid_query',
					`Dataset ${dataset.key} has no dimension ${dimensionKey}${didYouMeanSuffix(dimensionKey, Object.keys(dataset.dimensions))}`,
					[]
				)
			}
			if (dimension.category !== 'closed' && dimension.category !== 'open') {
				throw new AnalyticsError(
					'invalid_query',
					`Dimension ${dimensionKey} of ${dataset.key} is not a discrete dimension and cannot list values`,
					[]
				)
			}
			const restricted = (restrictedOf.get(dataset.key) ?? []).filter(
				(field) => field.kind === 'dimension' && field.key === dimensionKey
			)
			if (restricted.length > 0) {
				const refused = await deniedFields(dataset, ctx, restricted)
				if (refused.length > 0) {
					throw new AnalyticsError(
						'forbidden',
						`Not allowed to use dimension ${dimensionKey} of ${dataset.key}`
					)
				}
			}
			const tenant = scopeOf(ctx)
			if (!dataset.tenantColumn && tenant !== allTenants) {
				throw new AnalyticsError(
					'forbidden',
					`${dataset.key} has no tenant column; only a caller allowed to see every tenant may query it`
				)
			}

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
				return values
			}

			const scope = await resolveRowScope(dataset, ctx)
			const source = sourceFor(dataset)
			const statement = planLookup(dataset, dimensionKey, tenant, null, now(), {
				search: listOptions.search,
				limit,
				rowScope: scope.node,
				timezone: await timezoneOf(ctx)
			})
			const rows = await execute(dataset, statement, signal, tenant, {})
			return rows.map((row) => ({
				key: decodeKey(row.key, source.dialect),
				label: String(row.label ?? row.key)
			}))
		} finally {
			dispose()
		}
	}

	return {
		datasets: options.datasets,
		query: query as Analytics<DS, Ctx>['query'],
		defineQuery: (<
			const Q extends QueryRules<DS[number], Q> & DatasetQuery<DS[number]>
		>(
			input: Q
		) => input) as Analytics<DS, Ctx>['defineQuery'],
		batch: () => {
			const batch = new BatchPlanner()
			batches.add(batch)
			return batch as unknown as QueryBatch
		},
		explain: explain as Analytics<DS, Ctx>['explain'],
		explainBatch: explainBatch as Analytics<DS, Ctx>['explainBatch'],
		maxLimit,
		querySchema: ((schemaOptions?: { datasets?: readonly string[] }) =>
			schemaFor(
				schemaOptions?.datasets?.map(datasetOf) ?? datasets
			)) as Analytics<DS, Ctx>['querySchema'],
		querySchemaFor: async (ctx) => {
			const allowed = await allowedDatasets(ctx)
			if (allowed.length === 0)
				throw new AnalyticsError('forbidden', 'No dataset is allowed')
			return schemaFor(allowed) as z.ZodType<DatasetQuery<DS[number]>>
		},
		resultSchema: ((key: string) => resultSchemaFor(key)) as Analytics<
			DS,
			Ctx
		>['resultSchema'],
		timezone: timezoneOf,
		period: periodOf,
		scope: scopeOf,
		listDatasets: async (ctx) =>
			(await allowedDatasets(ctx)).map(
				(dataset) =>
					catalogEntry(dataset) as DatasetCatalogEntry<DS[number]['key']>
			),
		listValues: listValues as Analytics<DS, Ctx>['listValues']
	}
}

/**
 * The cache key of a prepared query: its dataset, then a SHA-256 of everything that decides
 * the result. Resolved days are part of it, so `last 30 days` moves on at local midnight.
 */
async function cacheKey(
	prepared: Prepared,
	fingerprint: string
): Promise<string> {
	const { dataset, query, tenant, timezone, period, previous, rowScopeKey } =
		prepared
	const days = (target: ResolvedPeriod | null) =>
		target && [target.from, target.to]
	const text = stableJson({
		definition: fingerprint,
		query,
		tenant: scopeKey(tenant),
		timezone,
		period: days(period),
		previous: days(previous),
		...(rowScopeKey !== null && { rowScope: rowScopeKey })
	})

	return `measurr:${dataset.key}:${await sha256(text)}`
}

/** Fast synchronous key for in-flight cross-request deduplication (no SHA-256 overhead). */
function inFlightKey(prepared: Prepared): string {
	const { dataset, query, tenant, timezone, period, previous, rowScopeKey } =
		prepared
	const days = (target: ResolvedPeriod | null) =>
		target && [target.from, target.to]
	return stableJson({
		dataset: dataset.key,
		query,
		tenant: scopeKey(tenant),
		timezone,
		period: days(period),
		previous: days(previous),
		...(rowScopeKey !== null && { rowScope: rowScopeKey })
	})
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
	resolvedValues: ReadonlyMap<string, readonly (string | number)[]>
): NormalizedFilter[] {
	return query.filters.map((filter) => {
		const resolved = resolvedValues.get(filter.dimension)
		return resolved && 'values' in filter
			? { ...filter, values: [...resolved] }
			: filter
	})
}

const textEncoder = new TextEncoder()
const HEX = Array.from({ length: 256 }, (_, byte) =>
	byte.toString(16).padStart(2, '0')
)

export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text))
	const bytes = new Uint8Array(digest)
	let hex = ''
	for (let i = 0; i < bytes.length; i++) {
		hex += HEX[bytes[i] as number]
	}
	return hex
}

type Acquire = (signal: AbortSignal | undefined) => Promise<() => void>

/** At most `max` holders at once; the rest wait in order, and leave the queue on abort. */
function semaphore(max: number): Acquire {
	if (!Number.isInteger(max) || max < 1)
		throw new Error(
			`concurrency must be a whole number of at least 1, not ${max}`
		)
	let active = 0
	// Set preserves insertion order with O(1) FIFO dequeue and O(1) removal on abort.
	const queue = new Set<() => void>()
	const release = () => {
		const next = queue.values().next().value
		if (next) {
			queue.delete(next)
			next()
		} else {
			active--
		}
	}

	return async (signal) => {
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
	}
}

/** JSON with object keys sorted, so equal values give equal text. */
export function stableJson(value: unknown): string {
	return serializeStable(value) ?? 'undefined'
}

function serializeStable(value: unknown): string | undefined {
	if (value === null) return 'null'
	const type = typeof value
	if (type === 'string' || type === 'number' || type === 'boolean') {
		return JSON.stringify(value)
	}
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

type PlannedSlot = {
	grouped: boolean
	alone: () => SelectStatement
	toBatchRequest: (runtime: {
		execute: (
			statement: SelectStatement,
			signal: AbortSignal | undefined
		) => Promise<readonly Row[]>
		signal: AbortSignal | undefined
	}) => BatchRequest
}

type PlannedStatements = {
	rowsComparison: PlannedSlot | null
	rowsCurrent: PlannedSlot | null
	rowsPrevious: PlannedSlot | null
	totalsCurrent: PlannedSlot | null
	totalsPrevious: PlannedSlot | null
	/** True when `totalsCurrent` is `planComparison` and holds both current and previous columns. */
	combinedComparison: boolean
	/** True when current grouped totals are rolled up from grouped rows in JS (no totals SQL). */
	rollupCurrent: boolean
	/** True when previous grouped totals are rolled up from grouped rows in JS (no totals SQL). */
	rollupPrevious: boolean
}

/**
 * The statements of a query, prepared for either standalone execution or multi-query batch
 * coalescing. Eliminates redundant totals statements via JS rollup when bounded and additive,
 * and collapses bounded adjacent grouped comparisons into a single scan.
 */
function queryStatements(
	prepared: Prepared,
	filters: readonly NormalizedFilter[],
	context: PlanContext,
	dialect: Dialect,
	metric?: string,
	commentTags?: boolean
): PlannedStatements {
	const {
		dataset,
		query,
		tenant,
		timezone,
		period,
		previous,
		rowScope,
		rowScopeKey,
		now
	} = prepared
	const grouped = query.groupBy.length > 0
	const resolved = query.measures.some(
		(key) =>
			(dataset.measures[key] as AnyMeasure | undefined)?.kind === 'resolved'
	)
	const sort = grouped ? resolvedSort(dataset, query) : null
	const hasManyToMany = query.groupBy.some(
		(key) => dataset.dimensions[key]?.kind === 'manyToMany'
	)
	const hasTimeBucket = query.groupBy.some(
		(key) => dataset.dimensions[key]?.kind === 'timeBucket'
	)
	const allTimeBucketsOnQueryTime = query.groupBy.every((key) => {
		const dim = dataset.dimensions[key]
		return dim?.kind !== 'timeBucket' || dim.time === query.time
	})
	const tenantKey = stableJson(scopeKey(tenant))
	const filterKeys = filters.map((filter) => stableJson(filter))
	const filterNodes = filters.map((filter) =>
		filterNode(dataset, filter, context)
	)
	const needsTotals = !grouped || query.totals || resolved
	const rollupCurrent = Boolean(
		grouped && needsTotals && canRollupTotals(dataset, query, period)
	)
	const rollupPrevious = Boolean(
		grouped &&
			needsTotals &&
			previous &&
			canRollupTotals(dataset, query, previous)
	)
	const skipTotalsSql =
		grouped && rollupCurrent && (!previous || rollupPrevious)

	const groupedLeafMeasures = sqlMeasures(
		dataset,
		query.measures,
		grouped && sort ? sort.by : undefined,
		skipTotalsSql
	)
	const ungroupedLeafMeasures = sqlMeasures(dataset, query.measures)

	const makeSlot = (spec: {
		grouped: boolean
		period: ResolvedPeriod | null
		previous: ResolvedPeriod | null
		measures: readonly string[]
		alone: () => SelectStatement
	}): PlannedSlot => ({
		grouped: spec.grouped,
		alone: spec.alone,
		toBatchRequest: ({ execute, signal }) => {
			let maxGroups = 1
			let isBounded = true
			if (spec.grouped) {
				const currMax = maxPossibleGroups(
					dataset,
					query.groupBy,
					spec.period,
					query.time
				)
				if (spec.previous && spec.period) {
					const prevMax = maxPossibleGroups(
						dataset,
						query.groupBy,
						spec.previous,
						query.time
					)
					maxGroups = hasTimeBucket ? currMax + prevMax : currMax
					isBounded = currMax <= query.limit && prevMax <= query.limit
				} else {
					maxGroups = currMax
					isBounded = currMax <= query.limit
				}
			}
			return {
				dataset,
				dialect,
				execute,
				query,
				tenant,
				tenantKey,
				timezone,
				rowScope,
				rowScopeKey,
				now,
				filters,
				filterKeys,
				filterNodes,
				period: spec.period,
				previous: spec.previous,
				grouped: spec.grouped,
				groupBy: spec.grouped ? query.groupBy : [],
				sort: spec.grouped ? sort : null,
				limit: query.limit,
				maxGroups,
				isBounded,
				hasManyToMany: spec.grouped && hasManyToMany,
				measures: spec.measures,
				metric,
				commentTags,
				signal,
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

	const adjacent = Boolean(
		period && previous && query.compare === 'previousPeriod'
	)
	const yoy = Boolean(period && previous && query.compare === 'previousYear')

	// Single-scan grouped comparison for adjacent `previousPeriod` queries when every group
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

	let totalsCurrent: PlannedSlot | null = null
	let totalsPrevious: PlannedSlot | null = null
	let combinedComparison = false

	if (needsTotals && !skipTotalsSql) {
		if (adjacent && period && previous) {
			combinedComparison = true
			totalsCurrent = makeSlot({
				grouped: false,
				period,
				previous,
				measures: ungroupedLeafMeasures,
				alone: () =>
					planComparison(dataset, query, { ...context, period }, previous)
			})
		} else {
			totalsCurrent = ungroupedOf(period)
			if (yoy && previous) {
				totalsPrevious = ungroupedOf(previous)
			}
		}
	}

	const rowsComparison =
		singleScanGroupedComparison && period && previous
			? makeSlot({
					grouped: true,
					period,
					previous,
					measures: ungroupedLeafMeasures,
					alone: () =>
						planGroupedComparison(
							dataset,
							query,
							{ ...context, period },
							previous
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
		rollupCurrent: skipTotalsSql && rollupCurrent,
		rollupPrevious: skipTotalsSql && rollupPrevious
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
function compileEverything(dataset: AnyDataset, dialect: Dialect): string {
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
		texts.push(dialect.compile(withPartitionBounds(dataset, statement)).text)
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
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(
			`Dataset ${dataset.key} does not compile for ${dialect.name}: ${message}`
		)
	}
	return texts.join('\n')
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
	dataset: AnyDataset,
	open: readonly OpenFilter[],
	tenant: Tenant,
	now: Date,
	timezone: string,
	rowScope: ExprNode | null,
	rowScopeKey: string | null,
	runWithSignal: (
		statement: SelectStatement,
		signal: AbortSignal | undefined
	) => Promise<readonly Row[]>,
	signal: AbortSignal | undefined,
	batch: BatchPlanner | undefined,
	dialect: Dialect,
	ttlCache?: LookupTtlConfig
): Promise<Map<string, (string | number)[]>> {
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
			timezone
		})
		const rows = batch
			? await batch.lookup(
					key,
					(shared) => runWithSignal(statement, shared),
					signal
				)
			: await runWithSignal(statement, signal)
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
	const resolved = new Map<string, (string | number)[]>()

	for (const [index, { filter, dimension, wanted }] of open.entries()) {
		const found = lookups[index] ?? []
		// Index keys and lowercased labels once so resolution is O(W + F) instead of O(W * F).
		const byExactKey = new Map<string, (string | number)[]>()
		const byLowerLabel = new Map<string, (string | number)[]>()
		for (let i = 0; i < found.length; i++) {
			const row = found[i]
			if (!row) continue
			const decoded = decodeKey(row.key, dialect)
			const exact = String(row.key)
			let exactList = byExactKey.get(exact)
			if (!exactList) {
				exactList = []
				byExactKey.set(exact, exactList)
			}
			exactList.push(decoded)

			const lower = String(row.label ?? '').toLowerCase()
			let lowerList = byLowerLabel.get(lower)
			if (!lowerList) {
				lowerList = []
				byLowerLabel.set(lower, lowerList)
			}
			lowerList.push(decoded)
		}

		const keys = new Set<string | number>()
		const unknown: string[] = []
		for (let i = 0; i < wanted.length; i++) {
			const value = wanted[i] as string
			const exactMatches = byExactKey.get(value)
			const labelMatches = byLowerLabel.get(value.toLowerCase())
			if (!exactMatches && !labelMatches) {
				unknown.push(value)
				continue
			}
			if (exactMatches) {
				for (const key of exactMatches) keys.add(key)
			}
			if (labelMatches) {
				for (const key of labelMatches) keys.add(key)
			}
		}

		if (unknown.length > 0) {
			const valid = (await runLookup(filter.dimension, null)).map((row) => ({
				key: String(decodeKey(row.key, dialect)),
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

		resolved.set(filter.dimension, [...keys])
	}

	return resolved
}

function decodeKey(value: unknown, dialect: Dialect): string | number {
	if (typeof value === 'string') return value

	return dialect.decodeNumber(value) ?? String(value)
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
		}))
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
		else deniedDimensions.add(field.key)
	}
	const keep = <Field>(
		denied: ReadonlySet<string>,
		entries: Readonly<Record<string, Field>>
	): Record<string, Field> => {
		if (denied.size === 0) return entries as Record<string, Field>
		const kept: Record<string, Field> = {}
		for (const [key, entry] of Object.entries(entries)) {
			if (!denied.has(key)) kept[key] = entry
		}
		return kept
	}
	return {
		...dataset,
		measures: keep(deniedMeasures, dataset.measures),
		dimensions: keep(deniedDimensions, dataset.dimensions)
	}
}

function catalogEntry(dataset: AnyDataset): DatasetCatalogEntry {
	return {
		key: dataset.key,
		label: dataset.label,
		description: dataset.description,
		time: Object.entries<{ label: string }>(dataset.time).map(
			([key, field]) => ({
				key,
				label: field.label
			})
		),
		measures: Object.entries<AnyMeasure>(dataset.measures).map(
			([key, entry]) => ({
				key,
				label: entry.label,
				description: entry.description,
				valueType: entry.result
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

/** What a result's keys are, from the definitions: grouped dimensions, then measures. */
function resultFields(
	dataset: AnyDataset,
	query: NormalizedQuery
): ResultFields {
	return {
		groupBy: query.groupBy.map((key) => {
			const dimension = dataset.dimensions[key]
			if (!dimension)
				throw new Error(`Dataset ${dataset.key} has no dimension ${key}`)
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
			const entry = dataset.measures[key]
			if (!entry)
				throw new Error(`Dataset ${dataset.key} has no measure ${key}`)
			return { key, label: entry.label, valueType: entry.result }
		})
	}
}
