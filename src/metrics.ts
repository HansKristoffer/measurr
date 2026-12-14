/**
 * Named dashboard metrics: a query over a dataset and the shape it is drawn in, or a `resolve`
 * function for numbers a dataset cannot give. The registry runs a batch of them for a caller
 * and yields each as it finishes; the period, the previous period and the tenant scope come
 * from the request and `ctx`, never from a metric.
 */
import { z } from 'zod'
import {
	type Analytics,
	type AnalyticsCaps,
	AnalyticsError,
	type AnalyticsErrorCode,
	type ExplainedStatement,
	ON_CACHE_STATUS,
	type QueryBatch,
	mixedCurrency,
	scopeKey,
	sha256,
	stableJson,
	tracingOf
} from './analytics.js'
import { runWithBatchScope } from './context.js'
import { type AnyDataset, MONEY_UNITS } from './dataset.js'
import { TIME_BUCKET_UNITS, type TimeBucketUnit } from './expr.js'
import {
	type OtelSpanContextLike,
	type OtelSpanLike,
	linkSpan,
	spanContextOf
} from './otel.js'
import {
	type IsoDate,
	type PeriodInput,
	PeriodError,
	type ResolvedPeriod,
	comparisonPeriod,
	periodFromInstants
} from './period.js'
import type { Tenant } from './plan.js'
import type { BatchPlanner, BatchSlot } from './planner.js'
import { didYouMeanSuffix } from './suggest.js'
import {
	COMPARISON_MODES,
	type ComparisonMode,
	type DatasetQuery,
	type DefaultQueryCaps,
	type IsUnion,
	type QueryCaps,
	type QueryRules,
	type ResultOf,
	type ResultPeriod,
	buildPeriodSchema,
	periodOutput
} from './query.js'
import { setEntry } from './records.js'
import { type Shared, createRunSignal, share, streamSettled } from './share.js'
import type {
	MetricOutput,
	OutputForKind,
	OutputKind,
	OutputKindMap,
	TimeGranularity
} from './shapes.js'

/** The buckets a time series is grouped by. */
export type MetricBucket = Exclude<TimeBucketUnit, 'quarter' | 'year'>

/** What a metric's `query` and `shape` are run with. */
export type MetricRun<Filters, Ctx = unknown> = {
	/** The metric's own filters, parsed with its `filterSchema`. */
	filters: Filters
	/** The time-bucket dimension to group a series by: the granularity, as near as it gets. */
	bucket: MetricBucket
	granularity: TimeGranularity
	/** The caller, for a filter such as "assigned to me". Its tenant scope is applied anyway. */
	ctx: Ctx
}

/** What a `resolve` metric runs with: also the period, the tenant scope, the dashboard batch and a signal. */
export type MetricResolveRun<Filters, Ctx = unknown> = MetricRun<
	Filters,
	Ctx
> & {
	/** The local days to count, or null for all time (a snapshot, or no period asked). */
	period: ResolvedPeriod | null
	/** What `analytics.scope(ctx)` gives: filter every read by it. */
	tenant: Tenant
	/** Aborts when the caller stops listening. */
	signal: AbortSignal
	/**
	 * The active dashboard batch. Pass `{ batch, signal }` to any `analytics.query(...)` calls
	 * inside `resolve` so custom or cross-source metrics coalesce with sibling dashboard widgets.
	 */
	batch: QueryBatch
}

/**
 * The query the registry runs for a metric's `query`: a grouped query gets no totals unless it
 * says `totals: true`, since they cost a statement per period and the presenters do not read
 * them. A query that does not group has them for free.
 */
type AsRun<Q> = Q extends { totals: boolean }
	? Q
	: Q extends { groupBy: readonly [] }
		? Q
		: Q extends { groupBy: readonly unknown[] }
			? Q & { totals: false }
			: Q

/** A result as `shape` receives it: one period, without `previous`. */
export type MetricQueryResult<DS, Q> = ForShape<ResultOf<DS, AsRun<Q>>>
type ForShape<R> = R extends unknown
	? Omit<R, 'previous' | 'period'> & { period: ResultPeriod }
	: never

/** A metric that takes no filters. */
type NoFilters = z.ZodType<Record<string, never>, Record<string, never>>

type MetricBase<
	Key extends string,
	Kind extends OutputKind,
	Schema extends z.ZodType,
	SupportsTimeRange extends boolean = boolean
> = {
	key: Key
	kind: Kind
	description: string
	/**
	 * False for a snapshot of now: it counts all time and has no previous period. True when
	 * omitted.
	 */
	supportsTimeRange?: SupportsTimeRange | undefined
	/** Parses the request's filters for this metric; no filters when omitted. */
	filterSchema?: Schema | undefined
}

/** A metric over a dataset: the query, and the output its result is drawn in. */
export type MetricDefinition<
	DS extends AnyDataset,
	Key extends string,
	Kind extends OutputKind,
	Schema extends z.ZodType,
	Q extends DatasetQuery<DS>,
	Output extends OutputForKind<Kind>,
	Ctx = unknown,
	SupportsTimeRange extends boolean = boolean
> = MetricBase<Key, Kind, Schema, SupportsTimeRange> & {
	/**
	 * The query, without `period` or `compareToPrevious`: the registry sets those. A grouped
	 * query runs without totals unless it says `totals: true`, and a `timeseries` or `pivot`
	 * metric that names no `limit` gets the highest one the analytics instance allows.
	 */
	query: (run: MetricRun<z.output<Schema>, Ctx>) => Q
	/** Called once for the period and once for the previous period. */
	shape: (
		result: MetricQueryResult<DS, Q>,
		run: MetricRun<z.output<Schema>, Ctx>
	) => Output
	resolve?: undefined
}

/**
 * A metric the app computes itself (Prisma, another database), with the period, the previous
 * period and the tenant scope still decided by the registry.
 */
export type ResolveMetricDefinition<
	Key extends string,
	Kind extends OutputKind,
	Schema extends z.ZodType,
	Output extends OutputForKind<Kind>,
	Ctx = unknown,
	SupportsTimeRange extends boolean = boolean
> = MetricBase<Key, Kind, Schema, SupportsTimeRange> & {
	/** Called once for the period and, with `compareToPrevious`, once for the previous one. */
	resolve: (
		run: MetricResolveRun<z.output<Schema>, Ctx>
	) => Output | Promise<Output>
	query?: undefined
	shape?: undefined
}

/** What a metric's query leaves out: the registry sets these from the request. */
type SetByRegistry = {
	period?: undefined
	compareToPrevious?: undefined
	compare?: undefined
}

/** The datasets (as a union) and the context of an analytics instance's type. */
type DatasetOf<A> = A extends {
	readonly datasets: infer DS extends readonly AnyDataset[]
}
	? DS[number]
	: never
type CtxOf<A> = A extends { scope(ctx: infer Ctx): unknown } ? Ctx : never

/**
 * `defineMetric` for the metrics of an analytics instance: queries are typed by its datasets
 * and `run.ctx` by its context. `Extra` is the app's own fields (the roles a metric allows,
 * catalog metadata), which the registry carries to `canRun` and `available` without reading
 * them. Types only, so metric modules import nothing at runtime:
 *
 * ```ts
 * export const defineMetric = metricDefiner<
 * 	typeof analytics,
 * 	{ allowedRoles?: readonly Role[] }
 * >()
 * ```
 */
export function metricDefiner<
	A extends { readonly datasets: readonly AnyDataset[] },
	Extra extends object = Record<never, never>
>() {
	return <
		const Key extends string,
		const Kind extends OutputKind,
		const Q extends QueryRules<DatasetOf<A>, Q, AnalyticsCaps<A>> &
			SetByRegistry &
			DatasetQuery<DatasetOf<A>>,
		Output extends OutputForKind<Kind>,
		Schema extends z.ZodType = NoFilters,
		const SupportsTimeRange extends boolean = true
	>(
		definition: (
			| MetricDefinition<
					DatasetOf<A>,
					Key,
					Kind,
					Schema,
					Q,
					Output,
					CtxOf<A>,
					SupportsTimeRange
			  >
			| ResolveMetricDefinition<
					Key,
					Kind,
					Schema,
					Output,
					CtxOf<A>,
					SupportsTimeRange
			  >
		) &
			Extra
	) => definition
}

/** Any metric, as the registry holds them. */
export type AnyMetric = {
	key: string
	kind: OutputKind
	description: string
	supportsTimeRange?: boolean | undefined
	// biome-ignore lint/suspicious/noExplicitAny: every metric has its own filters and result
	filterSchema?: z.ZodType<any> | undefined
} & (
	| {
			// biome-ignore lint/suspicious/noExplicitAny: every metric has its own filters and result
			query: (run: MetricRun<any, any>) => DatasetQuery<AnyDataset>
			// biome-ignore lint/suspicious/noExplicitAny: every metric has its own filters and result
			shape: (result: any, run: MetricRun<any, any>) => MetricOutput
			resolve?: undefined
	  }
	| {
			resolve: (
				// biome-ignore lint/suspicious/noExplicitAny: every metric has its own filters and result
				run: MetricResolveRun<any, any>
			) => MetricOutput | Promise<MetricOutput>
			query?: undefined
			shape?: undefined
	  }
)

/** What metric `M` draws. */
export type OutputOfMetric<M> = M extends {
	resolve: (run: never) => infer O
}
	? Awaited<O>
	: M extends { shape: (result: never, run: never) => infer O }
		? O
		: never

export type MetricKeyOf<R extends { metrics: readonly AnyMetric[] }> =
	R['metrics'][number]['key']

export type MetricOf<
	R extends { metrics: readonly AnyMetric[] },
	K extends MetricKeyOf<R>
> = Extract<R['metrics'][number], { key: K }>

export type MetricOutputOf<
	R extends { metrics: readonly AnyMetric[] },
	K extends MetricKeyOf<R>
> = OutputOfMetric<MetricOf<R, K>>

/** The filters metric `K` runs with: what its `filterSchema` parses to. */
export type MetricFiltersOf<
	R extends { metrics: readonly AnyMetric[] },
	K extends MetricKeyOf<R>
> = z.output<FilterSchemaOf<MetricOf<R, K>>>

/** The filters a request gives metric `K`: what its `filterSchema` accepts. */
export type MetricFiltersInputOf<
	R extends { metrics: readonly AnyMetric[] },
	K extends MetricKeyOf<R>
> = z.input<FilterSchemaOf<MetricOf<R, K>>>

type FilterSchemaOf<M> = M extends { filterSchema?: infer S }
	? Exclude<S, undefined> extends z.ZodType
		? Exclude<S, undefined>
		: NoFilters
	: NoFilters

/**
 * What `registry.one(K, ...)` resolves to for metric `K`, for any request: for a component's
 * props or a hook's return type.
 */
export type MetricResultOf<
	R extends { metrics: readonly AnyMetric[] },
	K extends MetricKeyOf<R>
> = MetricResult<MetricOutputOf<R, K>>

/**
 * A request for registry `R` as it travels: each entry's `filters` typed for its metric. For
 * an API procedure's input or a frontend hook, where the request is not a literal.
 */
export type MetricRequestOf<R extends { metrics: readonly AnyMetric[] }> =
	RequestPeriod & {
		metrics: readonly {
			[K in MetricKeyOf<R>]: {
				key: K
				requestKey?: string | undefined
				filters?: MetricFiltersInputOf<R, K> | undefined
			}
		}[MetricKeyOf<R>][]
	}

export type MetricKeysOfKind<
	R extends { metrics: readonly AnyMetric[] },
	Kind extends OutputKind
> = Extract<R['metrics'][number], { kind: Kind }>['key']

/** One metric's numbers: the period, and the previous period on the same buckets. */
export type MetricResult<
	Output = MetricOutput,
	Period extends ResultPeriod = ResultPeriod,
	Compared extends boolean = boolean
> = {
	current: Output
	supportsTimeRange: boolean
	/** The local days counted: all time for a snapshot or a request without a period. */
	period: Period
} & ([Compared] extends [true]
	? { previous: Output }
	: [Compared] extends [false]
		? { previous?: undefined }
		: { previous?: Output })

/** Why a metric failed: the registry's own codes, or the engine's. */
export type MetricErrorCode =
	| 'unknown_metric'
	| 'invalid_filters'
	/** A time series whose query hit its `limit`: drawn, it would show zeros for real days. */
	| 'truncated'
	| 'shape_failed'
	/** Anything else that threw; the message does not say what. */
	| 'internal'
	| AnalyticsErrorCode

/** A failed metric, as `one` throws it and `onError` hears it for the registry's own codes. */
export class MetricError extends Error {
	override readonly name = 'MetricError'
	constructor(
		readonly code: MetricErrorCode,
		message: string,
		readonly key: string
	) {
		super(message)
	}
}

/** Per-chunk execution timings attached when `RunOptions.includeExecution` is true. */
export type MetricExecution = {
	durationMs: number
	/** Present when a cache was checked (dataset cache or resolve metric cache). */
	cached?: boolean | undefined
}

/** One metric's result or error, as each finishes. */
export type MetricChunk<M extends AnyMetric = AnyMetric> = M extends AnyMetric
	? {
			key: M['key']
			/** The request's name for it; the key unless one request asks for a metric twice. */
			requestKey: string
			/** Whether this is the last chunk of the request. */
			done: boolean
			/** Attached only when `RunOptions.includeExecution` is true. */
			execution?: MetricExecution | undefined
		} & (
			| {
					result: MetricResult<OutputOfMetric<M>>
					error?: undefined
					code?: undefined
			  }
			| { error: string; code: MetricErrorCode; result?: undefined }
		)
	: never

/** Results by request key (a metric's key unless the request renamed it), typed per key. */
export type MetricResults<M extends readonly AnyMetric[]> = {
	[K in M[number]['key']]?: MetricResult<
		OutputOfMetric<Extract<M[number], { key: K }>>
	>
} & { [requestKey: string]: MetricResult | undefined }

export type MetricsCollection<M extends readonly AnyMetric[]> = {
	results: MetricResults<M>
	errors: { [requestKey: string]: { code: MetricErrorCode; message: string } }
}

/** The period of a request: `period`, or `from` with an optional `to`, or neither. */
type RequestPeriod = {
	/** Local days in `analytics.timezone(ctx)`, as `analytics.query` takes them. */
	period?: PeriodInput | undefined
	/** Instants; the registry counts the local days they fall on. `to` defaults to today. */
	from?: Date | undefined
	to?: Date | undefined
	/** Inferred from the days when omitted: day up to 31 days, week up to 90, else month. */
	granularity?: TimeGranularity | undefined
	compareToPrevious?: boolean | undefined
	/**
	 * Compare against `'previousPeriod'` (same length immediately before) or `'previousYear'`
	 * (same local dates one year earlier). Takes precedence over `compareToPrevious`.
	 */
	compare?: ComparisonMode | undefined
}

export type MetricsRequest<Key extends string = string> = RequestPeriod & {
	metrics: readonly {
		key: Key
		requestKey?: string | undefined
		filters?: unknown
	}[]
}

/** Per call: cancellation, timeout, cache bypass and opt-in execution metadata. */
export type RunOptions = {
	signal?: AbortSignal | undefined
	/** Per-call timeout in milliseconds; aborts statements and ends the run when exceeded. */
	timeoutMs?: number | undefined
	/** Skip reading dataset and resolve metric caches; still stores fresh results back. */
	bypassCache?: boolean | undefined
	/** Attach `{ durationMs, cached? }` onto every yielded `MetricChunk`. */
	includeExecution?: boolean | undefined
}

type HasDefinite<R, K extends string> = K extends keyof R
	? undefined extends R[K]
		? false
		: true
	: false

/** Rejects passing both `period` and `from`/`to`, or passing `to` without `from`. */
type CheckRequestPeriod<Req> =
	HasDefinite<Req, 'period'> extends true
		? HasDefinite<Req, 'from'> extends true
			? { readonly from?: never; readonly to?: never }
			: HasDefinite<Req, 'to'> extends true
				? { readonly to?: never }
				: unknown
		: HasDefinite<Req, 'to'> extends true
			? 'from' extends keyof Req
				? undefined extends Req['from']
					? { readonly from: Date }
					: unknown
				: { readonly from: Date }
			: unknown

type HasConcreteMetricKey<K> = [K] extends [never]
	? false
	: string extends K
		? false
		: true

type DuplicateMetricKey<
	Items extends readonly AnyMetric[],
	Seen extends string = never
> = number extends Items['length']
	? never
	: Items extends readonly [
				infer Head extends AnyMetric,
				...infer Tail extends readonly AnyMetric[]
			]
		? Head['key'] extends Seen
			? Head['key']
			: DuplicateMetricKey<Tail, Seen | Head['key']>
		: never

type CheckMetrics<M extends readonly AnyMetric[]> = M extends readonly []
	? { readonly metrics: readonly [AnyMetric, ...AnyMetric[]] }
	: HasConcreteMetricKey<DuplicateMetricKey<M>> extends true
		? { readonly duplicateMetricKey: DuplicateMetricKey<M> }
		: unknown

/** A request entry for any metric of `M`, its filters unchecked. */
type AnyMetricItem<M extends readonly AnyMetric[]> = {
	readonly key: M[number]['key']
	readonly requestKey?: string | undefined
	readonly filters?: unknown
}

type CheckedMetricItem<M extends readonly AnyMetric[], Item> = Item extends {
	readonly key: infer K extends M[number]['key']
}
	? IsUnion<K> extends true
		? AnyMetricItem<M>
		: {
				readonly key: K
				readonly requestKey?: string | undefined
				readonly filters?:
					| z.input<FilterSchemaOf<Extract<M[number], { key: K }>>>
					| undefined
			}
	: AnyMetricItem<M>

export type CheckedMetricsRequest<
	M extends readonly AnyMetric[],
	Req
> = MetricsRequest<M[number]['key']> &
	CheckRequestPeriod<Req> & {
		readonly metrics: Req extends {
			readonly metrics: infer Items extends readonly unknown[]
		}
			? number extends Items['length']
				? readonly CheckedMetricItem<M, Items[number]>[]
				: { readonly [I in keyof Items]: CheckedMetricItem<M, Items[I]> }
			: readonly AnyMetricItem<M>[]
	}

type IsSnapshotMetric<Metric> = Metric extends {
	readonly supportsTimeRange?: infer TR
}
	? [Exclude<TR, undefined>] extends [false]
		? true
		: false
	: false

type MetricPeriodFor<Metric, Req> =
	IsSnapshotMetric<Metric> extends true
		? Extract<ResultPeriod, { all: true }>
		: HasDefinite<Req, 'period'> extends true
			? Req extends { readonly period: infer P }
				? P extends { readonly all: true }
					? Extract<ResultPeriod, { all: true }>
					: Exclude<ResultPeriod, { all: true }>
				: ResultPeriod
			: HasDefinite<Req, 'from'> extends true
				? Exclude<ResultPeriod, { all: true }>
				: 'period' extends keyof Req
					? ResultPeriod
					: 'from' extends keyof Req
						? ResultPeriod
						: Extract<ResultPeriod, { all: true }>

type MetricComparedFor<Metric, Req> =
	IsSnapshotMetric<Metric> extends true
		? false
		: Req extends
					| { readonly compare: ComparisonMode }
					| { readonly compareToPrevious: true }
			? MetricPeriodFor<Metric, Req> extends { from: IsoDate }
				? true
				: MetricPeriodFor<Metric, Req> extends { all: true }
					? false
					: boolean
			: 'compare' extends keyof Req
				? Req extends { readonly compare: undefined }
					? ComparedByFlag<Req>
					: boolean
				: ComparedByFlag<Req>

/** Whether a request without a definite `compare` compares, by its `compareToPrevious`. */
type ComparedByFlag<Req> = 'compareToPrevious' extends keyof Req
	? Req extends { readonly compareToPrevious: false | undefined }
		? false
		: boolean
	: false

type RequestedEntries<Req> = Req extends {
	readonly metrics: infer Items extends readonly unknown[]
}
	? Items
	: readonly unknown[]

/** A request is returned under `requestKey ?? key`, including a name supplied at runtime. */
type RequestKeyOf<Item> = Item extends { readonly key: infer K extends string }
	? 'requestKey' extends keyof Item
		?
				| Extract<Item['requestKey'], string>
				| (undefined extends Item['requestKey'] ? K : never)
		: K
	: string

type MetricForItem<M extends readonly AnyMetric[], Item> = Item extends {
	readonly key: infer K extends M[number]['key']
}
	? Extract<M[number], { key: K }>
	: M[number]

export type MetricChunkFor<
	M extends readonly AnyMetric[],
	Req
> = number extends RequestedEntries<Req>['length']
	? MetricChunk<M[number]>
	: MetricChunk<MetricForItem<M, RequestedEntries<Req>[number]>>

export type MetricsCollectionFor<
	M extends readonly AnyMetric[],
	Req
> = number extends RequestedEntries<Req>['length']
	? MetricsCollection<M>
	: {
			results: {
				[Item in RequestedEntries<Req>[number] as RequestKeyOf<Item>]?: MetricResult<
					OutputOfMetric<MetricForItem<M, Item>>,
					MetricPeriodFor<MetricForItem<M, Item>, Req>,
					MetricComparedFor<MetricForItem<M, Item>, Req>
				>
			}
			errors: {
				[Item in RequestedEntries<Req>[number] as RequestKeyOf<Item>]?: {
					code: MetricErrorCode
					message: string
				}
			}
		}

export type MetricRegistry<M extends readonly AnyMetric[], Ctx> = {
	readonly metrics: M
	/** The keys, for a request schema or a catalog. */
	readonly keys: [M[number]['key'], ...M[number]['key'][]]
	/** The request schema; `.extend` it with the app's own fields. */
	readonly requestSchema: z.ZodObject<{
		metrics: z.ZodArray<
			z.ZodObject<{
				key: z.ZodEnum<{ [K in M[number]['key']]: K }>
				requestKey: z.ZodOptional<z.ZodString>
				filters: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>
			}>
		>
		period: z.ZodOptional<z.ZodType<PeriodInput>>
		from: z.ZodOptional<z.ZodDate>
		to: z.ZodOptional<z.ZodDate>
		granularity: z.ZodOptional<z.ZodEnum<{ [G in TimeGranularity]: G }>>
		compareToPrevious: z.ZodDefault<z.ZodBoolean>
		compare: z.ZodOptional<z.ZodEnum<{ [C in ComparisonMode]: C }>>
	}>
	get<K extends M[number]['key']>(key: K): Extract<M[number], { key: K }>
	/**
	 * Returns `request` as given, checked like a request written in place in `run`: for a
	 * request kept in a variable or shared between files, without `as const`.
	 */
	defineRequest<const Req extends CheckedMetricsRequest<M, Req>>(
		request: Req
	): Req
	/** The metrics `canRun` allows for `ctx`. */
	available(ctx: Ctx): Promise<M[number][]>
	/**
	 * Runs the requested metrics in parallel and yields each as it finishes. Metrics that count
	 * the same rows without grouping (the same dataset, filters and period) are read in one
	 * statement. A metric `ctx` may not run, or whose filters do not parse, fails alone. A metric that supports a time range
	 * counts the request's period (all time without one) and compares with the previous period
	 * when asked; a snapshot counts all time. A request with `period` and `from`, or `to`
	 * without `from`, rejects with `invalid_period`.
	 */
	run<const Req extends CheckedMetricsRequest<M, Req>>(
		request: Req,
		ctx: Ctx,
		options?: RunOptions
	): AsyncGenerator<MetricChunkFor<M, Req>, void, undefined>
	/** `run`, collected: results and errors by request key. */
	collect<const Req extends CheckedMetricsRequest<M, Req>>(
		request: Req,
		ctx: Ctx,
		options?: RunOptions
	): Promise<MetricsCollectionFor<M, Req>>
	/** One metric's result; rejects with a `MetricError` when it fails. */
	one<
		K extends M[number]['key'],
		const Req extends RequestPeriod &
			CheckRequestPeriod<Req> & {
				filters?:
					| z.input<FilterSchemaOf<Extract<M[number], { key: K }>>>
					| undefined
			}
	>(
		key: K,
		request: Req,
		ctx: Ctx,
		options?: RunOptions
	): Promise<
		MetricResult<
			OutputOfMetric<Extract<M[number], { key: K }>>,
			MetricPeriodFor<Extract<M[number], { key: K }>, Req>,
			MetricComparedFor<Extract<M[number], { key: K }>, Req>
		>
	>
	/**
	 * Plans all authorized dataset-backed metrics in `request` through `analytics.explainBatch`
	 * without hitting any database, returning the exact coalesced statements across sources.
	 */
	explain<const Req extends CheckedMetricsRequest<M, Req>>(
		request: Req,
		ctx: Ctx
	): Promise<ExplainedStatement[]>
}

/** What `onError` hears with each failure. */
export type MetricFailure<Metric> = {
	key: string
	requestKey: string
	code: MetricErrorCode
	/** Undefined for an unknown key. */
	metric: Metric | undefined
}

/** What `MetricCache` is told about a `resolve` metric output besides its key. */
export type MetricCacheEntry<Ctx, Key extends string = string> = {
	metric: Key
	ctx: Ctx
	/** The resolved period (local days or `{ all: true }`). */
	period?: ResultPeriod | undefined
	/** True when the resolved period ended before today in the caller's timezone. */
	historical?: boolean | undefined
}

/**
 * Store for finished `resolve` metric outputs, such as Redis. Keys hash the metric key, output
 * kind, tenant scope, timezone, granularity, parsed filters and resolved local days. Stored
 * values are validated against `metricOutputSchemas[metric.kind]`; errors are swallowed so a
 * failing cache is a miss, never a failed metric. Dataset-backed metrics use
 * `createAnalytics({ cache })`.
 */
export type MetricCache<Ctx, Key extends string = string> = {
	get(key: string, entry: MetricCacheEntry<Ctx, Key>): unknown
	/**
	 * Optional batch lookup (e.g. Redis `MGET`). Coalesces concurrent `resolve` metric cache reads
	 * in one `run` / `collect` call into a single batch request.
	 */
	getMany?:
		| ((
				keys: readonly string[],
				entries: readonly MetricCacheEntry<Ctx, Key>[]
		  ) => Promise<readonly unknown[]> | readonly unknown[])
		| undefined
	set(
		key: string,
		output: MetricOutput,
		entry: MetricCacheEntry<Ctx, Key>
	): unknown
}

export type MetricRegistryOptions<
	DS extends readonly AnyDataset[],
	M extends readonly AnyMetric[],
	Ctx,
	Caps extends QueryCaps = DefaultQueryCaps
> = {
	analytics: Analytics<DS, Ctx, Caps>
	metrics: M
	/** Whether `ctx` may run `metric`. Every metric runs when omitted. */
	canRun?:
		| ((metric: M[number], ctx: Ctx) => boolean | Promise<boolean>)
		| undefined
	/**
	 * Optional cache for `resolve` metrics (dataset-backed metrics use `createAnalytics({ cache })`).
	 * Also deduplicates concurrent in-flight runs of the same `resolve` metric key.
	 */
	cache?: MetricCache<Ctx, M[number]['key']> | undefined
	/**
	 * Cache discriminator for `resolve` metrics when `analytics` uses `rowScope`. Required at
	 * startup when `cache` is set, at least one metric uses `resolve`, and `analytics.hasRowScope`
	 * is true, so cached `resolve` outputs can never collide across row scopes.
	 */
	rowScopeKey?:
		| ((ctx: Ctx) => string | null | Promise<string | null>)
		| undefined
	/**
	 * Hears every failed metric: the registry's own errors as `MetricError`, a failed query or
	 * `resolve` and a throwing `shape` with what they threw. What it throws is swallowed.
	 */
	onError?:
		| ((error: unknown, failure: MetricFailure<M[number]>, ctx: Ctx) => unknown)
		| undefined
} & CheckMetrics<NoInfer<M>>

const NO_FILTERS = z.object({})

export function createMetricRegistry<
	DS extends readonly AnyDataset[],
	const M extends readonly AnyMetric[],
	Ctx,
	Caps extends QueryCaps = DefaultQueryCaps
>(options: MetricRegistryOptions<DS, M, Ctx, Caps>): MetricRegistry<M, Ctx> {
	type Metric = M[number]
	type Chunk = MetricChunk<Metric>
	const { analytics, metrics } = options
	const byKey = new Map<string, Metric>()
	for (const metric of metrics) {
		if (byKey.has(metric.key))
			throw new Error(`Two metrics use the key ${metric.key}`)
		byKey.set(metric.key, metric)
	}
	const keys = metrics.map((metric) => metric.key) as [
		Metric['key'],
		...Metric['key'][]
	]
	if (keys.length === 0) throw new Error('A registry needs a metric')
	const hasResolveMetric = metrics.some((metric) => Boolean(metric.resolve))
	if (
		options.cache &&
		hasResolveMetric &&
		analytics.hasRowScope &&
		!options.rowScopeKey
	) {
		throw new Error(
			'createMetricRegistry: analytics uses rowScope and cache is set for resolve metrics; pass rowScopeKey so cached resolve outputs are isolated per row scope'
		)
	}

	const canRun = (metric: Metric, ctx: Ctx) =>
		options.canRun ? options.canRun(metric, ctx) : true

	const requestSchema = z.object({
		metrics: z
			.array(
				z.object({
					key: z.enum(keys),
					requestKey: z.string().optional(),
					filters: z.record(z.string(), z.unknown()).optional()
				})
			)
			.min(1, 'At least one metric required'),
		period: (
			buildPeriodSchema(analytics.maxPeriodDays) as z.ZodType<PeriodInput>
		).optional(),
		from: z.date().optional(),
		to: z.date().optional(),
		granularity: z.enum(TIME_BUCKET_UNITS).optional(),
		compareToPrevious: z.boolean().default(false),
		compare: z.enum(COMPARISON_MODES).optional()
	})

	const tracing = tracingOf<Ctx>(analytics)

	/** In-flight `resolve` metric runs by cache key, for deduplication when `cache` is set. */
	const resolveInFlight = new Map<string, Shared<MetricOutput>>()
	const resolveInFlightSpans = tracing
		? new WeakMap<Shared<MetricOutput>, OtelSpanContextLike>()
		: null

	/**
	 * The cached output, or null; a failing or malformed entry is a miss. With `getMany`, every
	 * read of the run goes in one call: `slot` joined the batch before the key was hashed.
	 */
	const cachedResolve = async (
		metric: Metric,
		key: string,
		entry: MetricCacheEntry<Ctx, Metric['key']>,
		batch: BatchPlanner,
		slot: BatchSlot | undefined,
		spanContext?: OtelSpanContextLike
	): Promise<MetricOutput | null> => {
		const getMany = options.cache?.getMany
		const parse = (value: unknown): MetricOutput | null => {
			if (value === null || value === undefined) return null
			const parsed = metricOutputSchemas[metric.kind].safeParse(value)
			return parsed.success ? parsed.data : null
		}
		try {
			if (getMany && slot) {
				const pending = batch.cacheGet(key, entry, getMany, slot, spanContext)
				// After the read is queued, or the batch's other reads and statements wait for it.
				slot.done()
				return parse(await pending)
			}
			slot?.done()
			if (!tracing) {
				return parse(await options.cache?.get(key, entry))
			}
			return await tracing.inSpan(
				'measurr.cache.get',
				{
					attributes: {
						'measurr.operation': 'cache_get',
						'measurr.metric': metric.key
					}
				},
				async (cacheSpan) => {
					const hit = parse(await options.cache?.get(key, entry))
					tracing.setAttributes(cacheSpan, {
						'measurr.cache': hit ? 'hit' : 'miss'
					})
					return hit
				}
			)
		} catch {
			slot?.done()
			return null
		}
	}

	const storeResolve = (
		key: string,
		output: MetricOutput,
		entry: MetricCacheEntry<Ctx, Metric['key']>
	) => {
		try {
			Promise.resolve(options.cache?.set(key, output, entry)).catch(() => {})
		} catch {
			// A cache that cannot store is a slower metric, not a failed one.
		}
	}

	const report = async (
		error: unknown,
		failure: MetricFailure<Metric>,
		ctx: Ctx
	) => {
		try {
			await options.onError?.(error, failure, ctx)
		} catch {
			// A log that fails must not fail the metric it describes.
		}
	}

	/** The request's local days, or null for all time. */
	const periodOf = async (
		request: RequestPeriod,
		timezone: string,
		ctx: Ctx
	): Promise<ResolvedPeriod | null> => {
		const { period, from, to } = request
		if (period && (from || to)) {
			throw new AnalyticsError(
				'invalid_period',
				'Give either period or from and to, not both'
			)
		}
		if (period) return analytics.period(period, ctx)
		// Today by the analytics clock, needed only for a range without an end.
		const today =
			from && !to
				? (await analytics.period({ preset: 'today' }, ctx))?.start
				: undefined
		let days: ReturnType<typeof periodFromInstants>
		try {
			days = periodFromInstants({ from, to }, timezone, today ?? from)
		} catch (error) {
			if (error instanceof PeriodError)
				throw new AnalyticsError('invalid_period', error.message)
			throw error
		}
		return days && analytics.period(days, ctx)
	}

	/** The request's period, its granularity and bucket, and the comparison it asks for. */
	const planPeriod = async (
		request: MetricsRequest<Metric['key']>,
		ctx: Ctx
	) => {
		const timezone = await analytics.timezone(ctx)
		const period = await periodOf(request, timezone, ctx)
		const granularity =
			request.granularity ?? inferGranularity(period?.days ?? null)
		const compare: ComparisonMode | null =
			request.compare ?? (request.compareToPrevious ? 'previousPeriod' : null)
		return {
			timezone,
			period,
			granularity,
			bucket: bucketFor(granularity),
			compare
		}
	}

	type Planned =
		| {
				key: string
				requestKey: string
				metric: Metric
				metricRun: MetricRun<unknown, Ctx>
				/** The request's period, or null for a snapshot. */
				period: ResolvedPeriod | null
				code?: undefined
		  }
		| {
				key: string
				requestKey: string
				metric: Metric | undefined
				code: MetricErrorCode
				error: string
		  }

	/** Each requested metric ready to run, or why it cannot. */
	const planMetrics = async (
		request: MetricsRequest<Metric['key']>,
		ctx: Ctx,
		{ period, granularity, bucket }: Awaited<ReturnType<typeof planPeriod>>
	): Promise<Planned[]> => {
		// Asked up front, so every metric then starts in the same tick and the queries that
		// count the same rows share a statement.
		const allowed = await Promise.all(
			request.metrics.map((requested) => {
				const metric = byKey.get(requested.key)
				return metric ? canRun(metric, ctx) : false
			})
		)
		return request.metrics.map((requested, index): Planned => {
			const { key } = requested
			const requestKey = requested.requestKey ?? key
			const metric = byKey.get(key)
			const fail = (code: MetricErrorCode, error: string): Planned => ({
				key,
				requestKey,
				metric,
				code,
				error
			})
			// The keys are public in `requestSchema`, so naming the closest one leaks nothing.
			if (!metric)
				return fail(
					'unknown_metric',
					`Unknown metric${didYouMeanSuffix(String(key), keys)}`
				)
			if (!allowed[index]) return fail('forbidden', 'Access denied')
			let parsedFilters: unknown
			if (!metric.filterSchema) {
				const raw = requested.filters
				if (raw === undefined) {
					parsedFilters = {}
				} else if (
					typeof raw === 'object' &&
					raw !== null &&
					!Array.isArray(raw) &&
					Object.keys(raw).length === 0
				) {
					parsedFilters = {}
				} else {
					const filters = NO_FILTERS.safeParse(raw)
					if (!filters.success) {
						return fail(
							'invalid_filters',
							`Invalid filters: ${filters.error.message}`
						)
					}
					parsedFilters = filters.data
				}
			} else {
				const filters = metric.filterSchema.safeParse(requested.filters ?? {})
				if (!filters.success) {
					return fail(
						'invalid_filters',
						`Invalid filters: ${filters.error.message}`
					)
				}
				parsedFilters = filters.data
			}
			return {
				key,
				requestKey,
				metric,
				metricRun: runOver(metric, {
					filters: parsedFilters,
					bucket,
					granularity,
					ctx
				}),
				period: metric.supportsTimeRange !== false ? period : null
			}
		})
	}

	/**
	 * `metricRun` as `metric` runs it: an hour granularity becomes day when the metric's query
	 * reads a day-grain time field, which has no hours. A "today" dashboard asks every widget
	 * for hours, and the daily ones still draw, saying `granularity: 'day'`.
	 */
	const runOver = (
		metric: Metric,
		metricRun: MetricRun<unknown, Ctx>
	): MetricRun<unknown, Ctx> => {
		if (metricRun.bucket !== 'hour' || !metric.query) return metricRun
		let query: { dataset: string; time?: string | undefined }
		try {
			query = metric.query(metricRun)
		} catch {
			// It throws again when the metric runs, and fails that metric alone.
			return metricRun
		}
		const dataset = analytics.datasets.find(
			(entry: AnyDataset) => entry.key === query.dataset
		)
		const time = query.time ?? dataset?.defaultTime
		return time && dataset?.time[time]?.grain === 'day'
			? { ...metricRun, bucket: 'day', granularity: 'day' }
			: metricRun
	}

	/**
	 * The query a dataset metric runs: the request's period and comparison, no totals for a
	 * grouped query unless it asks, and every row for a series or a grid.
	 */
	const datasetQuery = (
		metricQuery: NonNullable<Metric['query']>,
		kind: OutputKind,
		metricRun: MetricRun<unknown, Ctx>,
		period: ResolvedPeriod | null,
		compare: ComparisonMode | null
	) => {
		const query = metricQuery(metricRun)
		const grouped = (query.groupBy?.length ?? 0) > 0
		// A series or a grid needs every row: 20 groups would cut it short.
		const everyRow = kind === 'timeseries' || kind === 'pivot'
		return {
			...query,
			...(grouped && query.totals === undefined && { totals: false }),
			...(everyRow &&
				query.limit === undefined && { limit: analytics.maxLimit }),
			period: period ? { from: period.from, to: period.to } : { all: true },
			...(compare !== null && period !== null
				? { compare }
				: { compareToPrevious: false })
		} as DatasetQuery<DS[number]>
	}

	async function* run(
		request: MetricsRequest<Metric['key']>,
		ctx: Ctx,
		runOptions: RunOptions = {}
	): AsyncGenerator<Chunk, void, undefined> {
		const { signal, dispose } = createRunSignal(
			runOptions.signal,
			runOptions.timeoutMs
		)
		const bypassCache = runOptions.bypassCache ?? false
		const includeExecution = runOptions.includeExecution ?? false

		type ChunkBody = (
			| { key: string; requestKey: string; result: MetricResult }
			| {
					key: string
					requestKey: string
					error: string
					code: MetricErrorCode
			  }
		) & { execution?: MetricExecution }

		const start = async () => {
			const planned = await planPeriod(request, ctx)
			const { timezone, compare } = planned
			const rowScopeCacheKey =
				options.cache && options.rowScopeKey
					? await options.rowScopeKey(ctx)
					: null
			const currencyCacheKey =
				options.cache && analytics.hasCurrency
					? currencyKey(await analytics.currency(ctx))
					: null
			const todayStartMs = options.cache
				? ((
						await analytics.period({ preset: 'today' }, ctx)
					)?.start.getTime() ?? Number.NEGATIVE_INFINITY)
				: Number.NEGATIVE_INFINITY
			const items = await planMetrics(request, ctx, planned)
			const batch = analytics.batch()

			const failed: ChunkBody[] = []
			for (const item of items) {
				if (item.code === undefined) continue
				const { key, requestKey, code, error, metric } = item
				failed.push({
					key,
					requestKey,
					error,
					code,
					...(includeExecution && { execution: { durationMs: 0 } })
				})
				void report(
					new MetricError(code, error, key),
					{ key, requestKey, code, metric },
					ctx
				)
			}

			const tasks = new Map<string, Promise<ChunkBody>>()
			const launchSlot = (batch as unknown as BatchPlanner).join()
			try {
				for (const item of items) {
					if (item.code !== undefined) continue
					const { key, requestKey, metric, metricRun, period } = item
					const startedAt = performance.now()
					let sawCache = false
					let allCached = true
					const onCache = (hit: boolean) => {
						sawCache = true
						if (!hit) allCached = false
					}
					const executionOf = (): MetricExecution => ({
						durationMs: Math.round(performance.now() - startedAt),
						...(sawCache && { cached: allCached })
					})

					tasks.set(
						requestKey,
						runMetric(
							metric,
							metricRun,
							period,
							timezone,
							todayStartMs,
							compare,
							signal,
							batch,
							bypassCache,
							onCache,
							rowScopeCacheKey,
							currencyCacheKey
						).then(
							(result): ChunkBody => ({
								key,
								requestKey,
								result: {
									...result,
									supportsTimeRange: metric.supportsTimeRange !== false,
									period: period
										? {
												from: period.from,
												to: period.to,
												timezone: period.timezone
											}
										: { all: true, timezone }
								},
								...(includeExecution && { execution: executionOf() })
							}),
							(error: unknown): ChunkBody => {
								const { code, message } = describe(error)
								void report(
									error instanceof ShapeError ? error.cause : error,
									{ key, requestKey, code, metric },
									ctx
								)
								return {
									key,
									requestKey,
									error: message,
									code,
									...(includeExecution && { execution: executionOf() })
								}
							}
						)
					)
				}
			} finally {
				launchSlot.done()
			}

			return { failed, tasks }
		}

		let span: OtelSpanLike | undefined
		let total = request.metrics.length
		let yielded = 0
		let errors = 0
		let threw = false
		try {
			const ready = tracing
				? (() => {
						const started = tracing.startSync(
							'measurr.metrics',
							{
								attributes: {
									'measurr.operation': 'metrics',
									'measurr.metrics.count': request.metrics.length
								}
							},
							start
						)
						span = started.span
						return started.value
					})()
				: start()

			const { failed, tasks } = await ready
			total = failed.length + tasks.size
			const next = (chunk: ChunkBody) => {
				if ('error' in chunk && chunk.error !== undefined) errors++
				return { ...chunk, done: ++yielded === total } as Chunk
			}

			for (const chunk of failed) yield next(chunk)

			for await (const chunk of streamSettled([...tasks.values()], signal)) {
				yield next(chunk)
			}
		} catch (error) {
			threw = true
			tracing?.recordError(span, error, signal)
			throw error
		} finally {
			dispose()
			if (tracing && span) {
				tracing.setAttributes(span, {
					...(errors > 0 && { 'measurr.metrics.errors': errors }),
					...(!threw && yielded < total && { 'measurr.cancelled': true })
				})
				tracing.end(span)
			}
		}
	}

	/** One metric's current and previous outputs; throws what failed. */
	const runMetric = async (
		metric: Metric,
		metricRun: MetricRun<unknown, Ctx>,
		period: ResolvedPeriod | null,
		timezone: string,
		todayStartMs: number,
		compare: ComparisonMode | null,
		signal: AbortSignal,
		batch: QueryBatch,
		bypassCache: boolean,
		onCache: (hit: boolean) => void,
		rowScopeCacheKey: string | null,
		currencyCacheKey: string | null
	): Promise<{ current: MetricOutput; previous?: MetricOutput }> => {
		if (metric.resolve) {
			const resolve = metric.resolve
			const runResolve = async (metricSpan: OtelSpanLike | undefined) => {
				const tenant = analytics.scope(metricRun.ctx)
				const call = (target: ResolvedPeriod | null, callSignal: AbortSignal) =>
					runWithBatchScope(batch as unknown as BatchPlanner, metric.key, () =>
						resolve({
							...metricRun,
							period: target,
							tenant,
							signal: callSignal,
							batch
						})
					)
				let sawCache = false
				let allCached = true
				const runOne = async (
					target: ResolvedPeriod | null
				): Promise<MetricOutput> => {
					if (!options.cache) return call(target, signal)
					const planner = batch as unknown as BatchPlanner
					// Joined before hashing, so every read of the run goes in one `getMany`.
					const slot =
						options.cache.getMany && !bypassCache ? planner.join() : undefined
					let cacheKey: string
					try {
						const text = stableJson({
							metric: metric.key,
							kind: metric.kind,
							tenant: scopeKey(tenant),
							timezone,
							granularity: metricRun.granularity,
							filters: metricRun.filters,
							period: target ? [target.from, target.to] : null,
							...(rowScopeCacheKey !== null && { rowScope: rowScopeCacheKey }),
							...(currencyCacheKey !== null && { currency: currencyCacheKey })
						})
						cacheKey = `measurr:metric:${metric.key}:${await sha256(text)}`
					} catch (error) {
						slot?.done()
						throw error
					}
					const entry: MetricCacheEntry<Ctx, Metric['key']> = {
						metric: metric.key,
						ctx: metricRun.ctx,
						period: target
							? { from: target.from, to: target.to, timezone: target.timezone }
							: { all: true, timezone },
						historical: Boolean(target && target.end.getTime() <= todayStartMs)
					}
					const cached = bypassCache
						? null
						: await cachedResolve(
								metric,
								cacheKey,
								entry,
								planner,
								slot,
								spanContextOf(metricSpan)
							)
					sawCache = true
					if (cached === null) allCached = false
					onCache(cached !== null)
					if (cached) return cached
					const fresh = async (freshSignal: AbortSignal) => {
						const output = await call(target, freshSignal)
						storeResolve(cacheKey, output, entry)
						return output
					}
					if (bypassCache) return fresh(signal)
					const existing = resolveInFlight.get(cacheKey)
					if (existing && metricSpan && tracing) {
						tracing.setAttributes(metricSpan, { 'measurr.deduplicated': true })
						linkSpan(metricSpan, resolveInFlightSpans?.get(existing))
					}
					const running = share(resolveInFlight, cacheKey, fresh, signal)
					if (!existing && metricSpan && resolveInFlightSpans) {
						const created = resolveInFlight.get(cacheKey)
						const spanCtx = spanContextOf(metricSpan)
						if (created && spanCtx) resolveInFlightSpans.set(created, spanCtx)
					}
					return running
				}

				const previousPeriod =
					compare && period ? comparisonPeriod(period, compare) : null
				try {
					const [current, previous] = await Promise.all([
						runOne(period),
						previousPeriod ? runOne(previousPeriod) : undefined
					])
					return previous
						? { current, previous: alignPrevious(previous, current) }
						: { current }
				} finally {
					if (sawCache && metricSpan && tracing) {
						tracing.setAttributes(metricSpan, {
							'measurr.cache': allCached ? 'hit' : 'miss'
						})
					}
				}
			}
			if (!tracing) return runResolve(undefined)
			return tracing.inSpan(
				`measurr.metric ${metric.key}`,
				{
					attributes: {
						'measurr.operation': 'metric',
						'measurr.metric': metric.key,
						'measurr.metric.kind': metric.kind,
						...tracing.callAttributes(
							{ operation: 'metric', metric: metric.key },
							metricRun.ctx
						)
					}
				},
				runResolve,
				signal
			)
		}

		// Built here, so `query` checks it when it runs: `never` skips the rules for a query
		// written in place, which cannot be shown for a generic `DS`.
		const queryOptions = {
			signal,
			metric: metric.key,
			batch,
			...(bypassCache && { bypassCache: true }),
			[ON_CACHE_STATUS]: onCache
		}
		const result: { truncated: boolean; previous?: object } & Record<
			string,
			unknown
		> = await analytics.query(
			datasetQuery(
				metric.query,
				metric.kind,
				metricRun,
				period,
				compare
			) as never,
			metricRun.ctx,
			queryOptions
		)
		if (metric.kind === 'timeseries' && result.truncated) {
			throw new MetricError(
				'truncated',
				'The series has more points than its query returns; raise its limit or shorten the period',
				metric.key
			)
		}

		const shape = metric.shape
		const { previous, ...current } = result
		try {
			const output = shape(current, metricRun)
			return previous
				? {
						current: output,
						previous: alignPrevious(
							shape({ ...current, ...previous }, metricRun),
							output
						)
					}
				: { current: output }
		} catch (error) {
			throw new ShapeError(error)
		}
	}

	const collect = async (
		request: MetricsRequest<Metric['key']>,
		ctx: Ctx,
		runOptions?: RunOptions
	): Promise<MetricsCollection<M>> => {
		const results: Record<string, MetricResult> = {}
		const errors: MetricsCollection<M>['errors'] = {}
		for await (const chunk of run(request, ctx, runOptions)) {
			if (chunk.error !== undefined) {
				setEntry(errors, chunk.requestKey, {
					code: chunk.code,
					message: chunk.error
				})
			} else setEntry(results, chunk.requestKey, chunk.result)
		}
		return { results: results as MetricResults<M>, errors }
	}

	const explain = async (
		request: MetricsRequest<Metric['key']>,
		ctx: Ctx
	): Promise<ExplainedStatement[]> => {
		const planned = await planPeriod(request, ctx)
		const queries: DatasetQuery<DS[number]>[] = []
		const metricKeys: string[] = []
		for (const item of await planMetrics(request, ctx, planned)) {
			if (item.code !== undefined) continue
			const { metric, metricRun, period } = item
			if (!metric.query) continue
			queries.push(
				datasetQuery(
					metric.query,
					metric.kind,
					metricRun,
					period,
					planned.compare
				)
			)
			metricKeys.push(metric.key)
		}
		return analytics.explainBatch(queries as never, ctx, {
			metrics: metricKeys
		})
	}

	return {
		metrics,
		keys,
		requestSchema: requestSchema as MetricRegistry<M, Ctx>['requestSchema'],
		get: (key) => byKey.get(key) as never,
		defineRequest: (request) => request,
		available: async (ctx) => {
			const allowed = await Promise.all(
				metrics.map((metric) => canRun(metric, ctx))
			)
			return metrics.filter((_, index) => allowed[index])
		},
		run: run as MetricRegistry<M, Ctx>['run'],
		collect: collect as MetricRegistry<M, Ctx>['collect'],
		one: async (key, request, ctx, runOptions) => {
			const { filters, ...period } = request
			for await (const chunk of run(
				{ ...period, metrics: [{ key, filters }] },
				ctx,
				runOptions
			)) {
				if (chunk.error !== undefined)
					throw new MetricError(chunk.code, chunk.error, key)
				return chunk.result as never
			}
			throw new MetricError('internal', 'The metric gave no result', key)
		},
		explain: explain as MetricRegistry<M, Ctx>['explain']
	}
}

/** The caller's currency scope, as a `resolve` metric's cache key holds it. */
function currencyKey(scope: unknown): string | null {
	if (scope === null) return null
	if (scope === mixedCurrency) return 'mixed'
	if (Array.isArray(scope))
		return `list:${[...new Set(scope)].sort().join(',')}`
	return `single:${String(scope)}`
}

/** A `shape` that threw, kept apart from a failed query. */
class ShapeError extends Error {
	constructor(override readonly cause: unknown) {
		super('The metric could not be drawn')
	}
}

/** The code and the message a failed metric is sent with; only engine messages pass. */
function describe(error: unknown): { code: MetricErrorCode; message: string } {
	if (error instanceof MetricError || error instanceof AnalyticsError)
		return { code: error.code, message: error.message }
	if (error instanceof ShapeError)
		return { code: 'shape_failed', message: error.message }
	return { code: 'internal', message: 'The query failed' }
}

function bucketFor(granularity: TimeGranularity): MetricBucket {
	return granularity === 'quarter' || granularity === 'year'
		? 'month'
		: granularity
}

function inferGranularity(days: number | null): TimeGranularity {
	if (days === null || days <= 31) return 'day'
	if (days <= 90) return 'week'
	return 'month'
}

/**
 * The previous period's points on the current period's buckets, so a chart overlays them.
 * The two periods have as many days but can differ by a week or month bucket, so points pair
 * from the end; a previous point before the current period's first bucket is dropped.
 */
function alignPrevious(
	previous: MetricOutput,
	current: MetricOutput
): MetricOutput {
	if (previous.kind !== 'timeseries' || current.kind !== 'timeseries')
		return previous
	// Every series of a period has the same buckets; a series only in the previous period
	// takes them from any current series.
	const fallback = current.series[0]?.points ?? []
	const currentPointsByKey = new Map(
		current.series.map((entry) => [entry.key, entry.points])
	)

	return {
		...previous,
		series: previous.series.map((series) => {
			const points = currentPointsByKey.get(series.key) ?? fallback
			const offset = series.points.length - points.length
			const alignedPoints: typeof series.points = []
			for (let index = 0; index < series.points.length; index++) {
				const point = series.points[index]
				const target = points[index - offset]
				if (!point || !target) continue
				const aligned = { ...point, ts: target.ts }
				if (target.bucket === undefined) delete aligned.bucket
				else aligned.bucket = target.bucket
				alignedPoints.push(aligned)
			}
			return { ...series, points: alignedPoints }
		})
	}
}

// ---------------------------------------------------------------------------------------------
// Output schemas: for an endpoint's output contract and for parsing cached outputs.

const truncatedFlag = z.literal(true).optional()
const scalarMeta = z.record(
	z.string(),
	z.union([z.string(), z.number(), z.boolean(), z.null()])
)
const moneyMetaSchema = z.object({
	currency: z.string().nullable(),
	minorUnits: z.number().int().min(0).nullable(),
	unit: z.enum(MONEY_UNITS)
})

const kpiSchema = z.object({
	kind: z.literal('kpi'),
	value: z.number(),
	label: z.string().optional(),
	unit: z.string().optional(),
	prefix: z.string().optional(),
	suffix: z.string().optional(),
	trend: z.enum(['up', 'down', 'flat']).optional(),
	money: moneyMetaSchema.optional()
})
const timeseriesSchema = z.object({
	kind: z.literal('timeseries'),
	granularity: z.enum(TIME_BUCKET_UNITS),
	series: z.array(
		z.object({
			key: z.string(),
			label: z.string().optional(),
			points: z.array(
				z.object({
					// Coerced, so a result read back from JSON parses too.
					ts: z.coerce.date(),
					bucket: z.string().optional(),
					value: z.number(),
					label: z.string().optional()
				})
			),
			chartType: z.enum(['line', 'bar']).optional(),
			axis: z.enum(['left', 'right']).optional(),
			meta: scalarMeta.optional()
		})
	),
	money: moneyMetaSchema.optional(),
	truncated: truncatedFlag
})
const distributionSchema = z.object({
	kind: z.literal('distribution'),
	total: z.number(),
	segments: z.array(
		z.object({
			key: z.string(),
			label: z.string(),
			value: z.number(),
			percent: z.number().optional()
		})
	),
	chartType: z.enum(['bar', 'donut', 'pie', 'funnel']).optional(),
	money: moneyMetaSchema.optional(),
	truncated: truncatedFlag
})
const tableSchema = z.object({
	kind: z.literal('table'),
	columns: z.array(
		z.object({
			key: z.string(),
			label: z.string(),
			type: z.enum(['string', 'number', 'date', 'boolean']).optional(),
			nullable: z.boolean().optional(),
			money: moneyMetaSchema.optional()
		})
	),
	rows: z.array(z.record(z.string(), z.unknown())),
	total: z.number().optional(),
	truncated: truncatedFlag
})
const leaderboardSchema = z.object({
	kind: z.literal('leaderboard'),
	items: z.array(
		z.object({
			rank: z.number(),
			id: z.string(),
			label: z.string(),
			value: z.number(),
			meta: scalarMeta.optional()
		})
	),
	total: z.number().optional(),
	money: moneyMetaSchema.optional(),
	truncated: truncatedFlag
})
const dimensionRef = z.object({ key: z.string(), label: z.string() })
const pivotSchema = z.object({
	kind: z.literal('pivot'),
	rowDimension: dimensionRef,
	columnDimension: dimensionRef,
	rows: z.array(z.string()),
	columns: z.array(z.string()),
	values: z.array(z.array(z.number())),
	cellTooltips: z.array(z.array(z.string())).optional(),
	totals: z
		.object({
			rowTotals: z.array(z.number()).optional(),
			columnTotals: z.array(z.number()).optional(),
			grandTotal: z.number().optional()
		})
		.optional(),
	money: moneyMetaSchema.optional(),
	truncated: truncatedFlag
})

const outputSchemas = {
	kpi: kpiSchema,
	timeseries: timeseriesSchema,
	distribution: distributionSchema,
	table: tableSchema,
	leaderboard: leaderboardSchema,
	pivot: pivotSchema
}

/** True when `A` and `B` are the same type. */
type Same<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false
// A schema that drifts from the output type it parses to fails here.
const schemasMatchOutputs: {
	[K in OutputKind]: Same<z.output<(typeof outputSchemas)[K]>, OutputKindMap[K]>
} = {
	kpi: true,
	timeseries: true,
	distribution: true,
	table: true,
	leaderboard: true,
	pivot: true
}
void schemasMatchOutputs

/** One schema per output kind. */
export const metricOutputSchemas: {
	[K in OutputKind]: z.ZodType<OutputKindMap[K]>
} = outputSchemas

/** Any metric output, discriminated by `kind`. */
export const MetricOutputSchema: z.ZodType<MetricOutput> = z.discriminatedUnion(
	'kind',
	[
		kpiSchema,
		timeseriesSchema,
		distributionSchema,
		tableSchema,
		leaderboardSchema,
		pivotSchema
	]
)

/**
 * A `MetricResult`, as `run`, `collect` and `one` give it. Cast: its period parses to plain
 * strings, not the `IsoDate` template `ResultPeriod` holds.
 */
export const MetricResultSchema = z.object({
	current: MetricOutputSchema,
	previous: MetricOutputSchema.optional(),
	supportsTimeRange: z.boolean(),
	period: periodOutput
}) as unknown as z.ZodType<MetricResult>
