/**
 * Multi-query batch planner: coalesces statements submitted together in one tick so a dashboard
 * of many KPIs and charts runs in far fewer database scans.
 *
 * Optimizations performed at batch flush time:
 * 1. Open-dimension lookup deduplication across queries in the same batch.
 * 2. Splitting a mixed one-pass / multi-pass ungrouped query when a one-pass sibling can share
 *    its one-pass half; otherwise a query with a measure that is not one pass for the dialect
 *    keeps a statement of its own.
 * 3. Exact grouped coalescing (same groupBy, resolved sort, filters, period).
 * 4. Multi-widget `GROUP BY GROUPING SETS` scan sharing on dialects that support it (Postgres,
 *    ClickHouse, `rows`), combining ungrouped KPIs and bounded-cardinality grouped charts into
 *    one scan.
 * 5. Filter-pushed (`FILTER (WHERE ...)` / `-If`) and period-contained ungrouped coalescing,
 *    merging unfiltered, narrowed-filter, sibling-filter and adjacent-comparison KPIs into one
 *    scan without widening the scanned row set.
 */
import {
	type BucketDistinctBitmask,
	type BucketPivot,
	COMPARISON_PART_ALIAS,
	type Dialect,
	GROUPING_MASK_ALIAS,
	type SelectStatement,
	canonicalPredicateKey,
	collectJoins,
	distinctDependentTableSet,
	flattenAndConjuncts
} from './compile.js'
import type { AnyDataset } from './dataset.js'
import { canonicalTableRef, type ExprNode, hasExists, walk } from './expr.js'
import { type ResolvedPeriod, bucketStarts, localDate } from './period.js'
import {
	GROUPING_CURRENT_COUNT,
	GROUPING_PREVIOUS_COUNT,
	type NormalizedQuery,
	type PlanContext,
	ROW_COUNT,
	type Tenant,
	addComparisonColumns,
	allTenants,
	and,
	baseWhere,
	bucketBounds,
	canonicalJson,
	columnAlias,
	currencyCarrierMap,
	deferrableRelationTables,
	fieldZone,
	groupColumns,
	groupingSets,
	isOnePass,
	isRollupAdditive,
	maxPossibleGroups,
	measureColumns,
	measureNode,
	moneyLeafMeasures,
	planComparison,
	planComparisonUnion,
	planQuery,
	previousRow,
	resolvedSort,
	rollupRawTotals,
	sortRawRows,
	timeBound,
	timeFieldOf,
	withComment
} from './plan.js'
import {
	type AnalyticsTracing,
	type ContextDispatcher,
	type OtelSpanContextLike,
	type OtelSpanLike,
	type OtelSpanLinkLike,
	type StatementStrategy,
	type StatementTraceMeta,
	createContextDispatcher,
	dedupeLinks,
	linkSpan,
	spanContextOf,
	spanLink
} from './otel.js'
import { MAX_GROUPING_SET_COLUMNS } from './query.js'
import { type Shared, pushTo, share } from './share.js'

type Row = Record<string, unknown>

export type BatchRequest = {
	dataset: AnyDataset
	dialect: Dialect
	execute: (
		statement: SelectStatement,
		signal: AbortSignal | undefined,
		trace?: StatementTraceMeta
	) => Promise<readonly Row[]>
	/**
	 * The query this statement reads, with its filters' resolved keys, and its resolved sort and
	 * `groupBy` only when grouped.
	 */
	query: NormalizedQuery
	tenant: Tenant
	tenantKey: string
	timezone: string
	rowScope: ExprNode | null
	rowScopeKey: string | null
	currencyKey: string | null
	/** Active rollup key, or `null` for the base table; partitions batch coalescing. */
	rollupKey?: string | null | undefined
	now: Date
	filterKeys: readonly string[]
	filterNodes: readonly ExprNode[]
	period: ResolvedPeriod | null
	/** Non-null only for adjacent comparison requests (`previous.end === period.start`). */
	previous: ResolvedPeriod | null
	grouped: boolean
	/** Leaf SQL measures required by this statement. */
	measures: readonly string[]
	/** True when grouped rows must include hidden `avg`/`share` rollup helper columns. */
	rollupHelpers?: boolean | undefined
	/** True when `alone()` is a standalone CTE `comparisonUnion` statement (never merged with standard slots). */
	comparisonUnion?: boolean | undefined
	/** Present for uncapped native explicit `groupingSets` queries eligible for batch coalescing. */
	explicitGroupingSets?:
		| {
				readonly sets: readonly (readonly string[])[]
				readonly setGids: readonly number[]
				readonly totalsGid: number | null
		  }
		| undefined
	metric?: string | undefined
	commentTags?: boolean | undefined
	signal: AbortSignal | undefined
	/** Active query span context, when tracing is enabled. */
	spanContext?: OtelSpanContextLike | undefined
	/** Per-query identity token for counting distinct queries in a coalesced statement. */
	queryId?: object | undefined
	/** Context dispatcher captured in the owning query's span (for solo runs and solo retries). */
	dispatch?: ContextDispatcher | undefined
	/** Source name in `createAnalytics({ sources })`, used for concurrency-aware backpressure batching. */
	sourceName?: string | undefined
	/** Internal time-bucket distinct bitmask half created by decomposing a grouped distinct scan. */
	bucketBitmask?: BucketBitmaskRequest | undefined
	/** Which part of a split period this reads, with the mergeable measures of `history.ts`. */
	part?: 'history' | 'today' | undefined
	/** Internal hint: caller's recombiner performs final `sortRawRows`, so avoid sorting twice. */
	skipSort?: boolean | undefined
	/** Builds the standalone statement (used when uncoalesced or on shared failure retry). */
	alone: () => SelectStatement
}

type BucketBitmaskSpec = {
	readonly alias: string
	readonly unit: 'day' | 'week' | 'month'
	readonly timeExpr: ExprNode
	readonly timezone: string
	readonly dateOnly: boolean
	readonly firstBucket: string
	readonly bucketCount: number
	readonly where: ExprNode | null
	readonly presenceOnly?: boolean | undefined
}

type BucketBitmaskRequest = {
	readonly distinctArg: ExprNode
	readonly specs: readonly BucketBitmaskSpec[]
}

export type BatchBackpressure = {
	/** Identity key of the underlying concurrency limiter (pools aliased source names together). */
	limiterKey?: (source: string) => unknown
	/** Number of immediately free concurrency slots for `source` (`0` when saturated). */
	available: (source: string) => number
	/** Invokes `cb` once when `source` frees a concurrency slot. */
	onAvailable: (source: string, cb: () => void) => void
}

type PlannedDispatch = {
	sourceName: string | undefined
	entries: readonly PendingEntry[]
	priority: number
	dispatch: () => void
}

let activeDispatchCollector: PlannedDispatch[] | null = null

type PendingEntry = {
	request: BatchRequest
	resolve: (rows: readonly Row[]) => void
	reject: (error: unknown) => void
	aborted: boolean
	onAbort?: (() => void) | undefined
}

type Span = { startMs: number; endMs: number }

/** Output alias -> the shared statement's column holding it, for one query. */
type Projection = Map<string, string>

const MAX_GROUPING_SET_ROWS = 1000
const MAX_OPEN_GROUPING_SET_ROWS = 4000
const PIVOT_ALIAS = '__pivot'

const joinListCache = new WeakMap<
	BatchRequest,
	readonly { readonly key: string; readonly type: 'left' | 'inner' }[]
>()
const joinSignatureCache = new WeakMap<BatchRequest, string>()

/** The expressions a request filters by, groups by and counts. */
export function requestNodes(
	req: BatchRequest,
	groups = groupColumns(req.dataset, req.query.groupBy, req.timezone)
): ExprNode[] {
	const { dataset } = req
	const nodes: ExprNode[] = [
		...req.filterNodes,
		...groups.select.map((item) => item.node),
		...req.measures.map((m) => measureNode(dataset, m))
	]
	if (req.rowScope) nodes.push(req.rowScope)
	if (dataset.scope) nodes.push(dataset.scope)
	if (dataset.tenantColumn) nodes.push(dataset.tenantColumn)
	return nodes
}

function requestJoinList(
	req: BatchRequest
): readonly { readonly key: string; readonly type: 'left' | 'inner' }[] {
	const cached = joinListCache.get(req)
	if (cached !== undefined) return cached
	const groups = groupColumns(req.dataset, req.query.groupBy, req.timezone)
	const nodes = requestNodes(req, groups)
	if (req.bucketBitmask) {
		nodes.push(req.bucketBitmask.distinctArg)
		for (const spec of req.bucketBitmask.specs) {
			nodes.push(spec.timeExpr)
			if (spec.where) nodes.push(spec.where)
		}
	}
	if (
		req.dataset.currencyColumn &&
		moneyLeafMeasures(req.dataset, req.measures).length > 0
	) {
		nodes.push(req.dataset.currencyColumn)
	}
	const where = [
		...baseWhere(req.dataset, req.tenant, null, req.rowScope),
		...req.filterNodes
	]
	const list = collectJoins(
		nodes,
		req.dataset.from,
		groups.virtualJoins,
		where
	).map((join) => ({
		key: canonicalTableRef(join.table),
		type: join.type
	}))
	joinListCache.set(req, list)
	return list
}

/** Stable identifier for the join tables a request's statement pulls in. */
function requestJoinSignature(req: BatchRequest): string {
	const cached = joinSignatureCache.get(req)
	if (cached !== undefined) return cached
	const sig = requestJoinList(req)
		.map((join) => `${join.type}:${join.key}`)
		.sort()
		.join('|')
	joinSignatureCache.set(req, sig)
	return sig
}

/**
 * Classifies a multi-pass request for deduplication/coalescing:
 * - Requests whose only multi-pass aggregates are `countDistinct`/`approxCountDistinct` over one
 *   shared expression (no ordered-set percentiles or `exists`) coalesce onto one 2-stage hash scan.
 * - Other multi-pass requests (percentiles, `exists` measures, multi-key distincts) still deduplicate
 *   when their measure sets match identically.
 */
function multiPassSignature(req: BatchRequest): string {
	let distinctKey: string | null = req.bucketBitmask
		? canonicalJson(req.bucketBitmask.distinctArg)
		: null
	let hashEligible = true
	for (const m of req.measures) {
		walk(measureNode(req.dataset, m), (node) => {
			if (!hashEligible) return
			if (node.kind === 'exists') {
				hashEligible = false
				return
			}
			if (node.kind !== 'aggregate') return
			if (
				node.fn === 'median' ||
				node.fn === 'percentile' ||
				node.fn === 'approxPercentile'
			) {
				hashEligible = false
				return
			}
			if (node.fn === 'countDistinct' || node.fn === 'approxCountDistinct') {
				if (!node.arg) {
					hashEligible = false
					return
				}
				const key = canonicalJson(node.arg)
				if (distinctKey === null) distinctKey = key
				else if (distinctKey !== key) hashEligible = false
			}
		})
	}
	if (hashEligible && distinctKey !== null) return `distinct:${distinctKey}`
	return `exact:${[...req.measures].sort().join(',')}`
}

function spanOf(req: BatchRequest): Span {
	if (!req.period) {
		return {
			startMs: Number.NEGATIVE_INFINITY,
			endMs: Number.POSITIVE_INFINITY
		}
	}
	return {
		startMs: (req.previous ?? req.period).start.getTime(),
		endMs: req.period.end.getTime()
	}
}

type Slice = {
	current: ExprNode[]
	previous: ExprNode[] | null
	/** True when the slice counts exactly what the shared statement does. */
	whole: boolean
}

/**
 * The conditions that narrow a scan of `span` down to `req`'s rows: its `extra` filters and
 * whichever of its period bounds the span does not already apply. A comparison has a current
 * and a previous slice.
 */
function sliceOf(
	req: BatchRequest,
	extra: readonly ExprNode[],
	span: Span
): Slice {
	const { period, previous } = req
	const own = spanOf(req)
	const whole =
		extra.length === 0 &&
		own.startMs === span.startMs &&
		own.endMs === span.endMs
	if (!period) return { current: [...extra], previous: null, whole }
	const field = timeFieldOf(req.dataset, req.query.time)
	const within = ({ start, end }: ResolvedPeriod): ExprNode[] => [
		...extra,
		...(start.getTime() > span.startMs
			? [timeBound(field, '>=', start, req.timezone)]
			: []),
		...(end.getTime() < span.endMs
			? [timeBound(field, '<', end, req.timezone)]
			: [])
	]
	return {
		current: within(period),
		previous: previous && within(previous),
		whole
	}
}

/** Adds `measures` over `slice` to `columns`, returning where to read them. */
function addSlice(
	columns: ReturnType<typeof measureColumns>,
	measures: readonly string[],
	slice: Slice,
	includeRollupHelpers = false
): Projection {
	const projection: Projection = new Map()
	const add = (where: ExprNode | null, previous: boolean) => {
		const reads = [
			columns.measures(measures, where, previous, slice.whole),
			columns.currencies(measures, where, previous, slice.whole)
		]
		if (includeRollupHelpers) {
			reads.push(columns.rollupHelpers(measures, where, previous, slice.whole))
		}
		for (const read of reads) {
			for (const [alias, column] of read) projection.set(alias, column)
		}
	}
	add(slice.current.length > 0 ? and(slice.current) : null, false)
	if (slice.previous) add(and(slice.previous), true)
	return projection
}

/** Copies deduplicated carrier currency aliases onto any sibling money measure alias in `rows`. */
function expandCurrencyAliases(
	dataset: AnyDataset,
	measures: readonly string[],
	rows: readonly Row[],
	hasPrevious: boolean
): readonly Row[] {
	if (!dataset.currencyColumn || rows.length === 0) return rows
	const carriers = currencyCarrierMap(dataset, measures)
	const pairs: [string, string][] = []
	for (const [m, carrier] of carriers) {
		if (m === carrier) continue
		pairs.push(
			[columnAlias.currencyMin(m), columnAlias.currencyMin(carrier)],
			[columnAlias.currencyMax(m), columnAlias.currencyMax(carrier)]
		)
		if (hasPrevious) {
			pairs.push(
				[columnAlias.prevCurrencyMin(m), columnAlias.prevCurrencyMin(carrier)],
				[columnAlias.prevCurrencyMax(m), columnAlias.prevCurrencyMax(carrier)]
			)
		}
	}
	if (pairs.length === 0) return rows
	return rows.map((row) => {
		const copy: Row = { ...row }
		for (const [alias, src] of pairs) {
			if (!(alias in copy) && src in copy) copy[alias] = copy[src]
		}
		return copy
	})
}

function project(row: Row, projection: Projection): Row {
	const out: Row = {}
	for (const [alias, column] of projection) out[alias] = row[column]
	return out
}

/** The filters of `req` that a shared statement's WHERE does not apply. */
function extraFilters(
	req: BatchRequest,
	shared: ReadonlySet<string>
): ExprNode[] {
	return req.filterNodes.filter(
		(_, i) => !shared.has(req.filterKeys[i] as string)
	)
}

function sortedFilterKey(filterKeys: readonly string[]): string {
	return [...filterKeys].sort().join('\u0000')
}

/** Runs `req`'s own statement, as when nothing shares it. */
function runAlone(
	req: BatchRequest,
	signal: AbortSignal | undefined,
	retrySolo = false
): Promise<readonly Row[]> {
	const trace: StatementTraceMeta | undefined =
		req.spanContext || req.dispatch || retrySolo
			? {
					kind: 'query',
					...(req.rollupKey && { rollup: req.rollupKey }),
					...(req.metric !== undefined && { metrics: [req.metric] }),
					...(retrySolo && { retrySolo: true })
				}
			: undefined
	return req.execute(
		withComment(req.alone(), req.commentTags, req.dataset.key, [req.metric]),
		signal,
		trace
	)
}

/** Runs `work` in `dispatch`'s async context when given, settling with its result. */
function onDispatch<T>(
	dispatch: ContextDispatcher | null | undefined,
	work: () => Promise<T>
): Promise<T> {
	if (!dispatch) return work()
	return new Promise<T>((resolve, reject) => {
		dispatch(() => {
			try {
				work().then(resolve, reject)
			} catch (error) {
				reject(error)
			}
		})
	})
}

function buildSharedTraceMeta(
	entries: readonly PendingEntry[],
	strategy: StatementStrategy,
	shared: boolean,
	queryCount: number
): StatementTraceMeta {
	const first = entries[0]?.request
	const metrics: string[] = []
	const links: OtelSpanLinkLike[] = []
	for (const { request } of entries) {
		if (request.metric !== undefined) metrics.push(request.metric)
		if (shared && request.spanContext) {
			links.push(
				spanLink(request.spanContext, { 'measurr.metric': request.metric })
			)
		}
	}
	const uniqueLinks = shared ? dedupeLinks(links) : []
	return {
		kind: 'query',
		...(first?.rollupKey && { rollup: first.rollupKey }),
		...(shared && { shared: true, queryCount }),
		strategy,
		...(metrics.length > 0 && { metrics }),
		...(uniqueLinks.length > 0 && { links: uniqueLinks })
	}
}

/** Stops `entry` hearing its signal's abort while queued: what runs it listens from then on. */
function detach(entry: PendingEntry): void {
	const { signal } = entry.request
	if (entry.onAbort && signal) {
		signal.removeEventListener('abort', entry.onAbort)
		entry.onAbort = undefined
	}
}

/**
 * Static LPT (Longest Processing Time first) complexity score used when concurrency slots are
 * contended so heavy scans start in Wave 1 while lightweight queries fill behind them (and stay
 * un-frozen to coalesce with staggered arrivals).
 */
function dispatchPriority(
	entries: readonly PendingEntry[],
	strategy: StatementStrategy | undefined
): number {
	let score = entries.length * 4
	if (strategy === 'multi_pass') score += 40
	else if (strategy === 'grouping_sets') score += 25
	else if (strategy === 'comparison_union') score += 20
	else if (strategy === 'grouped') score += 15
	let maxSpanDays = 0
	let hasGrouped = false
	let hasTimeBucket = false
	let maxJoins = 0
	for (const entry of entries) {
		const req = entry.request
		if (req.grouped || req.explicitGroupingSets) hasGrouped = true
		const span = spanOf(req)
		if (Number.isFinite(span.startMs) && Number.isFinite(span.endMs)) {
			const days = Math.max(0, (span.endMs - span.startMs) / 86_400_000)
			if (days > maxSpanDays) maxSpanDays = days
		}
		for (const dim of allGroupDimsOf(req)) {
			if (req.dataset.dimensions[dim]?.kind === 'timeBucket') {
				hasTimeBucket = true
			}
		}
		const joins = requestJoinList(req).length
		if (joins > maxJoins) maxJoins = joins
	}
	if (hasGrouped && !strategy) score += 15
	if (hasTimeBucket) score += 15
	if (maxSpanDays > 0) score += Math.log1p(maxSpanDays) * 10
	score += maxJoins * 8
	return score
}

/** Runs `statement` for a group of callers with shared abort & isolated retry on error. */
function runShared(
	entries: readonly PendingEntry[],
	executeShared: (
		signal: AbortSignal,
		trace: StatementTraceMeta | undefined
	) => Promise<readonly Row[]>,
	demux: (
		entry: PendingEntry,
		rows: readonly Row[]
	) => readonly Row[] | Promise<readonly Row[]>,
	dispatchOrigin: ContextDispatcher | null = null,
	strategy?: StatementStrategy
): void {
	if (activeDispatchCollector !== null) {
		activeDispatchCollector.push({
			sourceName: entries[0]?.request.sourceName,
			entries,
			priority: dispatchPriority(entries, strategy),
			dispatch: () =>
				runShared(entries, executeShared, demux, dispatchOrigin, strategy)
		})
		return
	}
	const active = entries.filter((entry) => !entry.aborted)
	if (active.length === 0) return

	// Clean up queue-phase abort listeners and attach execution-phase ones.
	const controller = new AbortController()
	let remaining = active.length
	const cleanups: (() => void)[] = []

	for (const entry of active) {
		detach(entry)
		const { signal } = entry.request
		if (!signal) continue
		const onAbort = () => {
			if (entry.aborted) return
			entry.aborted = true
			entry.reject(signal.reason)
			if (--remaining === 0) controller.abort(signal.reason)
		}
		if (signal.aborted) {
			onAbort()
			continue
		}
		signal.addEventListener('abort', onAbort, { once: true })
		cleanups.push(() => signal.removeEventListener('abort', onAbort))
	}

	if (remaining === 0) {
		for (const cleanup of cleanups) cleanup()
		return
	}

	const live = active.filter((entry) => !entry.aborted)
	const queryIds = new Set<object>()
	for (const entry of live) {
		queryIds.add(entry.request.queryId ?? entry.request)
	}
	const queryCount = queryIds.size
	const shared = queryCount > 1
	const trace =
		strategy && (dispatchOrigin || live[0]?.request.dispatch)
			? buildSharedTraceMeta(live, strategy, shared, queryCount)
			: undefined
	const dispatch = shared
		? dispatchOrigin
		: (live[0]?.request.dispatch ?? dispatchOrigin)

	const canRetryAlone = active.length > 1
	const pending = onDispatch(dispatch, () =>
		executeShared(controller.signal, trace)
	)

	pending.then(
		(rows) => {
			for (const cleanup of cleanups) cleanup()
			for (const entry of active) {
				if (entry.aborted) continue
				try {
					const out = demux(entry, rows)
					if (out instanceof Promise) {
						out.then(entry.resolve, entry.reject)
					} else {
						entry.resolve(out)
					}
				} catch (error) {
					entry.reject(error)
				}
			}
		},
		(error: unknown) => {
			for (const cleanup of cleanups) cleanup()
			for (const entry of active) {
				if (entry.aborted) continue
				if (!canRetryAlone) {
					entry.reject(error)
					continue
				}
				// Retry solo so one failing measure never fails sibling queries in the batch.
				onDispatch(entry.request.dispatch, () =>
					runAlone(entry.request, entry.request.signal, true)
				).then(entry.resolve, entry.reject)
			}
		}
	)
}

function runSolo(entry: PendingEntry): void {
	runShared(
		[entry],
		(signal) => runAlone(entry.request, signal),
		(_e, rows) => rows
	)
}

type CacheGetMany<E> = (
	keys: readonly string[],
	entries: readonly E[]
) => Promise<readonly unknown[]> | readonly unknown[]

type PendingCacheGet = {
	key: string
	entry: unknown
	resolve: (value: unknown) => void
	spanContext?: OtelSpanContextLike | undefined
}

export type BatchSlot = {
	/** Marks that this query has reached (or bypassed) the cache lookup gate. */
	reachedCache: () => void
	/** Marks that this query has submitted its statements, hit cache, or failed. */
	done: () => void
}

/**
 * Coordinates hook memoization, cache MGET batching, lookup deduplication and multi-query SQL
 * coalescing for queries started together in one batch (`analytics.batch()`, `queryBatch`,
 * `streamBatch`, `metrics.run`).
 */
export class BatchPlanner {
	private preparing = 0
	private preCache = 0
	private flushScheduled = false
	private pending: PendingEntry[] = []
	private readonly lookups = new Map<string, Shared<readonly Row[]>>()
	private readonly lookupCache = new Map<string, readonly Row[]>()
	private readonly lookupSpans = new Map<string, OtelSpanContextLike>()
	private readonly memos = new WeakMap<object, Map<string, Promise<unknown>>>()
	private readonly pendingCacheGets = new Map<
		CacheGetMany<never>,
		PendingCacheGet[]
	>()
	private cacheFlushScheduled = false
	private readonly tracing: AnalyticsTracing | null
	private readonly dispatchOrigin: ContextDispatcher | null
	private readonly backpressure: BatchBackpressure | null
	private readonly waitingSources = new Set<unknown>()

	constructor(
		tracing?: AnalyticsTracing | null,
		backpressure?: BatchBackpressure | null
	) {
		this.tracing = tracing ?? null
		this.dispatchOrigin = this.tracing ? createContextDispatcher() : null
		this.backpressure = backpressure ?? null
	}

	/**
	 * Memoizes an async hook (`timezone`, `authorize`, `rowScope`, `canUseField`) per `ctx` object
	 * identity for the lifetime of this batch so N dashboard widgets invoke each hook once.
	 */
	memo<T>(ctx: unknown, key: string, compute: () => Promise<T>): Promise<T> {
		if (typeof ctx !== 'object' || ctx === null) return compute()
		let byKey = this.memos.get(ctx)
		if (!byKey) {
			byKey = new Map()
			this.memos.set(ctx, byKey)
		}
		const existing = byKey.get(key)
		if (existing) return existing as Promise<T>
		const promise = compute()
		byKey.set(key, promise)
		return promise
	}

	/**
	 * Coalesces cache reads across all joined queries in this batch into one `cache.getMany(...)`
	 * call once every joined query reaches (or skips) the cache gate, even across async hooks and
	 * `crypto.subtle.digest` hashing.
	 */
	cacheGet<E>(
		key: string,
		entry: E,
		getMany: CacheGetMany<E>,
		slot?: BatchSlot,
		spanContext?: OtelSpanContextLike
	): Promise<unknown> {
		return new Promise<unknown>((resolve) => {
			const fn = getMany as unknown as CacheGetMany<never>
			pushTo(this.pendingCacheGets, fn, { key, entry, resolve, spanContext })
			if (slot) {
				slot.reachedCache()
			} else if (this.preCache === 0 && !this.cacheFlushScheduled) {
				this.cacheFlushScheduled = true
				queueMicrotask(() => {
					this.cacheFlushScheduled = false
					if (this.preCache === 0) this.flushCacheGets()
				})
			}
		})
	}

	private flushCacheGets(): void {
		if (this.pendingCacheGets.size === 0) return
		const groups = [...this.pendingCacheGets.entries()]
		this.pendingCacheGets.clear()
		const tracing = this.tracing
		const dispatchOrigin = this.dispatchOrigin
		for (const [fn, items] of groups) {
			const keys = items.map((item) => item.key)
			const entries = items.map((item) => item.entry)
			const deliver = (values: unknown) => {
				for (let i = 0; i < items.length; i++) {
					items[i]?.resolve(Array.isArray(values) ? values[i] : null)
				}
			}
			const missAll = () => {
				for (const item of items) item.resolve(null)
			}
			if (!tracing || !dispatchOrigin) {
				Promise.resolve()
					.then(() => (fn as unknown as CacheGetMany<unknown>)(keys, entries))
					.then(deliver, missAll)
				continue
			}
			const links = dedupeLinks(
				items.map((item) =>
					item.spanContext ? { context: item.spanContext } : undefined
				)
			)
			dispatchOrigin(() => {
				void tracing
					.inSpan(
						'measurr.cache.get_many',
						{
							attributes: {
								'measurr.operation': 'cache_get_many',
								'measurr.cache.keys': keys.length
							},
							...(links.length > 0 && { links })
						},
						async (span) => {
							const values = await (fn as unknown as CacheGetMany<unknown>)(
								keys,
								entries
							)
							let hits = 0
							if (Array.isArray(values)) {
								for (let i = 0; i < items.length; i++) {
									if (values[i] !== null && values[i] !== undefined) hits++
								}
							}
							tracing.setAttributes(span, {
								'measurr.cache.hits': hits,
								'measurr.cache.misses': items.length - hits
							})
							return values
						}
					)
					.then(deliver, missAll)
			})
		}
	}

	/** Joins a query before async preparation; call `reachedCache()` at cache gate and `done()` once submitted or skipped. */
	join(): BatchSlot {
		this.preparing++
		this.preCache++
		let passedCache = false
		let arrived = false
		const reachedCache = () => {
			if (passedCache) return
			passedCache = true
			if (--this.preCache === 0 && !this.cacheFlushScheduled) {
				this.cacheFlushScheduled = true
				queueMicrotask(() => {
					this.cacheFlushScheduled = false
					if (this.preCache === 0) this.flushCacheGets()
				})
			}
		}
		const done = () => {
			reachedCache()
			if (arrived) return
			arrived = true
			if (--this.preparing === 0 && !this.flushScheduled) {
				this.flushScheduled = true
				queueMicrotask(() => {
					this.flushScheduled = false
					if (this.preparing === 0) this.flush()
				})
			}
		}
		return { reachedCache, done }
	}

	/** Deduplicates identical open-dimension lookups across queries in this batch. */
	lookup(
		key: string,
		start: (signal: AbortSignal) => Promise<readonly Row[]>,
		signal: AbortSignal | undefined,
		querySpan?: OtelSpanLike
	): Promise<readonly Row[]> {
		const linkLeader = () => {
			if (!this.tracing || !querySpan) return
			const leaderCtx = this.lookupSpans.get(key)
			const ownCtx = spanContextOf(querySpan)
			if (
				leaderCtx &&
				(!ownCtx ||
					leaderCtx.traceId !== ownCtx.traceId ||
					leaderCtx.spanId !== ownCtx.spanId)
			) {
				linkSpan(querySpan, leaderCtx)
			}
		}
		const cached = this.lookupCache.get(key)
		if (cached) {
			signal?.throwIfAborted()
			linkLeader()
			return Promise.resolve(cached)
		}
		const joining = this.lookups.has(key)
		if (joining) {
			linkLeader()
		} else if (this.tracing && querySpan) {
			const ctx = spanContextOf(querySpan)
			if (ctx) this.lookupSpans.set(key, ctx)
		}
		return share(
			this.lookups,
			key,
			async (shared) => {
				const rows = await start(shared)
				this.lookupCache.set(key, rows)
				return rows
			},
			signal
		)
	}

	/** Enqueues a statement request to be planned and executed with sibling requests. */
	submit(request: BatchRequest): Promise<readonly Row[]> {
		if (request.signal?.aborted) {
			return Promise.reject(request.signal.reason)
		}
		return new Promise<readonly Row[]>((resolve, reject) => {
			const entry: PendingEntry = {
				request,
				resolve,
				reject,
				aborted: false
			}
			if (request.signal) {
				const onAbort = () => {
					if (entry.aborted) return
					entry.aborted = true
					reject(request.signal?.reason)
				}
				entry.onAbort = onAbort
				request.signal.addEventListener('abort', onAbort, { once: true })
			}
			this.pending.push(entry)
			this.scheduleFlush()
		})
	}

	private scheduleFlush(): void {
		if (this.preparing === 0 && !this.flushScheduled) {
			this.flushScheduled = true
			queueMicrotask(() => {
				this.flushScheduled = false
				if (this.preparing === 0) this.flush()
			})
		}
	}

	private flush(): void {
		if (this.pending.length === 0) return
		const batch = this.pending
		this.pending = []

		const live = batch.filter((entry) => !entry.aborted)
		if (live.length === 0) return

		// When a source's concurrency semaphore is saturated (`available === 0`), keep its newly
		// arrived entries buffered until a slot frees up so staggered dashboard arrivals coalesce
		// instead of waiting separately in a FIFO queue. Free sources flush immediately.
		const limiterKeyOf = (src: string): unknown =>
			this.backpressure?.limiterKey?.(src) ?? src
		const waitForSource = (src: string) => {
			if (!this.backpressure) return
			const key = limiterKeyOf(src)
			if (this.waitingSources.has(key)) return
			this.waitingSources.add(key)
			this.backpressure.onAvailable(src, () => {
				this.waitingSources.delete(key)
				this.scheduleFlush()
			})
		}
		const reenqueue = (entry: PendingEntry) => {
			if (entry.aborted) return
			const sig = entry.request.signal
			if (sig && !entry.onAbort) {
				if (sig.aborted) {
					entry.aborted = true
					entry.reject(sig.reason)
					return
				}
				const onAbort = () => {
					if (entry.aborted) return
					entry.aborted = true
					entry.reject(sig.reason)
				}
				entry.onAbort = onAbort
				sig.addEventListener('abort', onAbort, { once: true })
			}
			this.pending.push(entry)
		}

		const ready: PendingEntry[] = []
		const deferred: PendingEntry[] = []
		for (const entry of live) {
			const src = entry.request.sourceName
			if (src && this.backpressure && this.backpressure.available(src) <= 0) {
				deferred.push(entry)
				waitForSource(src)
			} else {
				ready.push(entry)
			}
		}
		if (deferred.length > 0) {
			this.pending.unshift(...deferred)
		}
		if (ready.length === 0) return

		// Partition by dataset, tenant, timezone, rowScope and time field.
		const partitions = new Map<string, PendingEntry[]>()
		for (const entry of ready) {
			const req = entry.request
			const key = JSON.stringify([
				req.dataset.key,
				req.rollupKey ?? null,
				req.part ?? null,
				req.tenantKey,
				req.timezone,
				req.rowScopeKey,
				req.currencyKey,
				req.query.time
			])
			pushTo(partitions, key, entry)
		}

		if (!this.backpressure) {
			for (const entries of partitions.values()) {
				this.planPartition(entries)
			}
			return
		}

		// Collect planned statements before dispatching so that when a source has more statements
		// than free concurrency slots, we launch the heaviest scans first (LPT) and keep overflow
		// entries un-frozen in `this.pending` so staggered arrivals can still coalesce with them.
		const collected: PlannedDispatch[] = []
		const prevCollector = activeDispatchCollector
		activeDispatchCollector = collected
		try {
			for (const entries of partitions.values()) {
				this.planPartition(entries)
			}
		} finally {
			activeDispatchCollector = prevCollector
		}

		const byLimiter = new Map<
			unknown,
			{ repSource: string | undefined; items: PlannedDispatch[] }
		>()
		for (const item of collected) {
			const key = item.sourceName ? limiterKeyOf(item.sourceName) : undefined
			let group = byLimiter.get(key)
			if (!group) {
				group = { repSource: item.sourceName, items: [] }
				byLimiter.set(key, group)
			}
			group.items.push(item)
		}
		for (const { repSource: src, items } of byLimiter.values()) {
			if (!src) {
				for (const item of items) item.dispatch()
				continue
			}
			const slots = this.backpressure.available(src)
			if (items.length <= slots) {
				for (const item of items) item.dispatch()
				continue
			}
			items.sort((a, b) => b.priority - a.priority)
			const launch = Math.max(0, slots)
			for (let i = 0; i < launch; i++) {
				items[i]?.dispatch()
			}
			for (let i = launch; i < items.length; i++) {
				const overflow = items[i]
				if (!overflow) continue
				for (const entry of overflow.entries) reenqueue(entry)
			}
			if (launch > 0 && this.backpressure.available(src) > 0) {
				// Traced `onDispatch` acquires semaphore slots on a microtask; register after those
				// microtasks run so we don't trigger a spurious immediate re-flush.
				queueMicrotask(() => {
					if (this.pending.length > 0) waitForSource(src)
				})
			} else {
				waitForSource(src)
			}
		}
	}

	private planPartition(entries: PendingEntry[]): void {
		// A measure that is not one pass for the dialect costs as much in a shared statement as
		// alone, and alone it runs side by side with the rest — but identical or shared-distinct
		// multi-pass requests still deduplicate/coalesce in `multiPassPool`.
		const coalesceable: PendingEntry[] = []
		const comparisonUnionEntries: PendingEntry[] = []
		const multiPassPool: PendingEntry[] = []
		const onePassExplicitGs: PendingEntry[] = []
		const mixed: {
			entry: PendingEntry
			onePass: string[]
			multiPass: string[]
		}[] = []
		for (const entry of entries) {
			const {
				dataset,
				dialect,
				measures,
				grouped,
				comparisonUnion,
				explicitGroupingSets
			} = entry.request
			if (comparisonUnion) {
				comparisonUnionEntries.push(entry)
				continue
			}
			if (entry.request.bucketBitmask) {
				multiPassPool.push(entry)
				continue
			}
			const onePass = measures.filter((m) => isOnePass(dataset, m, dialect))
			if (explicitGroupingSets) {
				if (onePass.length === measures.length) {
					onePassExplicitGs.push(entry)
				} else {
					multiPassPool.push(entry)
				}
				continue
			}
			if (onePass.length === measures.length) {
				coalesceable.push(entry)
			} else if (!grouped && onePass.length > 0) {
				const multiPass = measures.filter((m) => !onePass.includes(m))
				mixed.push({ entry, onePass, multiPass })
			} else {
				const decomposed = tryDecomposeBucketBitmask(entry)
				if (decomposed) {
					if (decomposed.halfA) coalesceable.push(decomposed.halfA)
					multiPassPool.push(decomposed.halfB)
				} else {
					multiPassPool.push(entry)
				}
			}
		}
		if (onePassExplicitGs.length > 0) {
			this.coalesceExplicitGroupingSets(onePassExplicitGs)
		}
		// The one-pass half of a mixed ungrouped query can join a one-pass sibling's statement
		// (and give a grouping-sets or comparison-union scan its totals); without a sibling,
		// splitting only adds a statement.
		const canShare =
			coalesceable.length > 0 || comparisonUnionEntries.length > 0
		for (const { entry, onePass, multiPass } of mixed) {
			// When a single-key distinct sibling exists in `multiPassPool` on a hash-distinct
			// dialect, keeping the entry whole lets it share the 2-stage distinct scan directly.
			const canShareInDistinct =
				Boolean(entry.request.dialect.capabilities?.hashCountDistinct) &&
				multiPassSignature(entry.request).startsWith('distinct:') &&
				multiPassPool.some(
					(other) =>
						multiPassSignature(other.request) ===
						multiPassSignature(entry.request)
				)
			if (!canShare || canShareInDistinct) {
				multiPassPool.push(entry)
				continue
			}
			const [onePassEntry, multiPassEntry] = splitEntry(entry, [
				onePass,
				multiPass
			])
			if (onePassEntry) coalesceable.push(onePassEntry)
			if (multiPassEntry) multiPassPool.push(multiPassEntry)
		}

		if (multiPassPool.length > 0) {
			this.coalesceMultiPass(multiPassPool)
		}

		if (coalesceable.length + comparisonUnionEntries.length < 2) {
			for (const entry of coalesceable) this.runBucketPivotOrSolo(entry)
			for (const entry of comparisonUnionEntries) runSolo(entry)
			return
		}

		// Grouped queries over the same groups, filters and period share a statement. When every
		// possible group fits within `limit` (no truncation), callers with different sorts also
		// share one scan and sort independently in JS.
		const groupedBuckets = new Map<string, PendingEntry[]>()
		const ungroupedEntries: PendingEntry[] = []
		for (const entry of coalesceable) {
			const req = entry.request
			if (!req.grouped) {
				ungroupedEntries.push(entry)
				continue
			}
			const bounded =
				!hasManyToMany(req) && groupBounds(req).perPeriod <= req.query.limit
			const key = JSON.stringify([
				req.period && [req.period.start.getTime(), req.period.end.getTime()],
				req.previous?.start.getTime() ?? null,
				req.query.groupBy,
				requestJoinSignature(req),
				bounded
					? null
					: req.query.sort && [req.query.sort.by, req.query.sort.direction],
				sortedFilterKey(req.filterKeys)
			])
			pushTo(groupedBuckets, key, entry)
		}

		const groupedSlots = [...groupedBuckets.values()]
		const usedUngrouped = new Set<PendingEntry>()
		const usedGroupedSlots = new Set<PendingEntry[]>()

		const sample = coalesceable[0]?.request
		if (sample?.dialect.capabilities?.groupingSets && groupedSlots.length > 0) {
			this.coalesceGroupingSets(
				groupedSlots,
				ungroupedEntries,
				usedGroupedSlots,
				usedUngrouped
			)
		}

		const remainingGroupedSlots = groupedSlots.filter(
			(slot) => !usedGroupedSlots.has(slot)
		)
		if (remainingGroupedSlots.length > 0) {
			this.coalesceSameGroupSlots(remainingGroupedSlots)
		}

		if (comparisonUnionEntries.length > 0) {
			this.coalesceComparisonUnions(
				comparisonUnionEntries,
				ungroupedEntries,
				usedUngrouped
			)
		}

		const remainingUngrouped = ungroupedEntries.filter(
			(entry) => !usedUngrouped.has(entry)
		)
		if (remainingUngrouped.length > 0) {
			this.coalesceUngrouped(remainingUngrouped)
		}
	}

	/**
	 * Absorbs compatible same-span, same-filter ungrouped additive KPIs into a sibling
	 * `comparisonUnion` CTE's totals branches (`__part = 2, 3`), avoiding a duplicate scan.
	 */
	private coalesceComparisonUnions(
		cuEntries: PendingEntry[],
		ungroupedEntries: PendingEntry[],
		usedUngrouped: Set<PendingEntry>
	): void {
		for (const cuEntry of cuEntries) {
			const cu = cuEntry.request
			if (!cu.period || !cu.previous) {
				runSolo(cuEntry)
				continue
			}
			const cuPeriod = cu.period
			const cuPrevious = cu.previous
			const cuFilters = sortedFilterKey(cu.filterKeys)
			const cuJoins = requestJoinList(cu)
			const cuJoinMap = new Map(cuJoins.map((j) => [j.key, j.type]))

			const absorbed: PendingEntry[] = []
			for (const uEntry of ungroupedEntries) {
				if (usedUngrouped.has(uEntry)) continue
				const u = uEntry.request
				if (!u.period) continue
				const samePeriod =
					u.period.start.getTime() === cuPeriod.start.getTime() &&
					u.period.end.getTime() === cuPeriod.end.getTime()
				const samePrev =
					!u.previous ||
					u.previous.start.getTime() === cuPrevious.start.getTime()
				if (!samePeriod || !samePrev) continue
				if (sortedFilterKey(u.filterKeys) !== cuFilters) continue
				if (
					!u.measures.every(
						(m) =>
							isOnePass(u.dataset, m, u.dialect) &&
							isRollupAdditive(u.dataset, m)
					)
				) {
					continue
				}
				// Every join `u` needs must match in `cu`, and any extra joins `cu` adds for its
				// `groupBy` must be `left` joins (preserving row count and multiplicity).
				const uJoins = requestJoinList(u)
				const uJoinKeys = new Set(uJoins.map((j) => j.key))
				const uSubsetOfCu = uJoins.every((j) => cuJoinMap.get(j.key) === j.type)
				const extraAreLeft = cuJoins.every(
					(j) => uJoinKeys.has(j.key) || j.type === 'left'
				)
				if (!uSubsetOfCu || !extraAreLeft) continue
				absorbed.push(uEntry)
			}

			if (absorbed.length === 0) {
				runSolo(cuEntry)
				continue
			}

			for (const uEntry of absorbed) usedUngrouped.add(uEntry)
			const allMeasures = new Set<string>(cu.measures)
			for (const uEntry of absorbed) {
				for (const m of uEntry.request.measures) allMeasures.add(m)
			}
			const mergedMeasures = definitionOrder(cu.dataset, allMeasures)
			const planned = planComparisonUnion(
				cu.dataset,
				{ ...cu.query, measures: mergedMeasures },
				{
					tenant: cu.tenant,
					timezone: cu.timezone,
					period: cuPeriod,
					now: cu.now,
					resolvedValues: new Map(),
					rowScope: cu.rowScope
				},
				cuPrevious,
				true
			)
			// Reuse `cu`'s pre-built `filterNodes` so lookup-resolved FK pruning is preserved.
			const statement = withComment(
				{
					...planned,
					where: [
						...baseWhere(
							cu.dataset,
							cu.tenant,
							{
								time: cu.query.time,
								start: cuPrevious.start,
								end: cuPeriod.end,
								timezone: cu.timezone
							},
							cu.rowScope
						),
						...cu.filterNodes
					]
				},
				[cuEntry, ...absorbed].some((e) => e.request.commentTags),
				cu.dataset.key,
				[cuEntry, ...absorbed].map((e) => e.request.metric)
			)

			runShared(
				[cuEntry, ...absorbed],
				(signal, trace) =>
					cu
						.execute(statement, signal, trace)
						.then((rows) =>
							expandCurrencyAliases(cu.dataset, mergedMeasures, rows, true)
						),
				(entry, rows) => {
					if (entry === cuEntry) return rows
					const u = entry.request
					let currTot: Row | undefined
					let prevTot: Row | undefined
					for (const row of rows) {
						const part = u.dialect.decodeNumber(row[COMPARISON_PART_ALIAS])
						if (part === 2) currTot = row
						else if (part === 3) prevTot = row
					}
					const out: Row = rollupRawTotals(
						u.dataset,
						u.measures,
						currTot ? [currTot] : [],
						u.dialect
					)
					if (u.previous) {
						const prev = rollupRawTotals(
							u.dataset,
							u.measures,
							prevTot ? [prevTot] : [],
							u.dialect
						)
						for (const [k, v] of Object.entries(prev)) {
							if (k.startsWith('m_')) out[`p_${k.slice(2)}`] = v
							else if (k.startsWith('__cur_min_')) {
								out[`__pcur_min_${k.slice(10)}`] = v
							} else if (k.startsWith('__cur_max_')) {
								out[`__pcur_max_${k.slice(10)}`] = v
							}
						}
					}
					return [out]
				},
				this.dispatchOrigin,
				'comparison_union'
			)
		}
	}

	/**
	 * Coalesces one-pass explicit `groupingSets` queries sharing filters, join footprint and
	 * contiguous/contained finite spans (e.g. current + previous period pivot tables).
	 */
	private coalesceExplicitGroupingSets(entries: PendingEntry[]): void {
		if (entries.length === 1) {
			runSolo(entries[0] as PendingEntry)
			return
		}
		const byBase = new Map<string, PendingEntry[]>()
		for (const entry of entries) {
			const req = entry.request
			if (hasManyToMany(req) || req.previous !== null) {
				runSolo(entry)
				continue
			}
			const key = [
				baseJoinSignature(req),
				sortedFilterKey(req.filterKeys)
			].join('\u0001')
			pushTo(byBase, key, entry)
		}
		for (const group of byBase.values()) {
			const clusters = clusterContiguousEntries(group)
			for (const cluster of clusters) {
				for (const sub of packByGroupingColumns(cluster.entries)) {
					if (sub.length === 1) {
						runSolo(sub[0] as PendingEntry)
					} else {
						this.runMultiSetCluster(cluster.span, sub, 'grouping_sets')
					}
				}
			}
		}
	}

	/**
	 * Deduplicates identical multi-pass statements and coalesces single-key `count(DISTINCT expr)`
	 * statements across contiguous/contained periods, different sorts, explicit grouping sets and
	 * functionally-determined to-one groupings into shared 2-stage hash-distinct scans.
	 */
	private coalesceMultiPass(entries: PendingEntry[]): void {
		if (entries.length === 1) {
			runSolo(entries[0] as PendingEntry)
			return
		}

		const distinctPool: PendingEntry[] = []
		const otherPool: PendingEntry[] = []
		for (const entry of entries) {
			const req = entry.request
			const sig = multiPassSignature(req)
			const canHashDistinct =
				sig.startsWith('distinct:') &&
				Boolean(req.dialect.capabilities?.hashCountDistinct) &&
				Boolean(req.dialect.capabilities?.groupingSets) &&
				req.previous === null &&
				!hasManyToMany(req)
			if (canHashDistinct) {
				distinctPool.push(entry)
			} else {
				otherPool.push(entry)
			}
		}

		if (distinctPool.length > 0) {
			this.coalesceDistinctPool(distinctPool)
		}

		if (otherPool.length === 0) return

		const buckets = new Map<string, PendingEntry[]>()
		for (const entry of otherPool) {
			const req = entry.request
			if (req.explicitGroupingSets) {
				runSolo(entry)
				continue
			}
			const bounded =
				!req.grouped ||
				(!hasManyToMany(req) && groupBounds(req).perPeriod <= req.query.limit)
			const key = JSON.stringify([
				req.period && [req.period.start.getTime(), req.period.end.getTime()],
				req.previous?.start.getTime() ?? null,
				req.grouped ? req.query.groupBy : null,
				bounded
					? null
					: req.query.sort && [req.query.sort.by, req.query.sort.direction],
				sortedFilterKey(req.filterKeys),
				requestJoinSignature(req),
				multiPassSignature(req)
			])
			pushTo(buckets, key, entry)
		}
		for (const bucket of buckets.values()) {
			const first = bucket[0]?.request
			if (!first) continue
			if (bucket.length === 1) {
				runSolo(bucket[0] as PendingEntry)
				continue
			}
			if (first.grouped) {
				this.runGroupedSlot(bucket)
				continue
			}
			const measures = new Set<string>()
			for (const { request } of bucket) {
				for (const m of request.measures) measures.add(m)
			}
			const statement = withComment(
				plannedStatement(first, definitionOrder(first.dataset, measures)),
				bucket.some((e) => e.request.commentTags),
				first.dataset.key,
				bucket.map((e) => e.request.metric)
			)
			runShared(
				bucket,
				(signal, trace) => first.execute(statement, signal, trace),
				(_entry, rows) => rows,
				this.dispatchOrigin,
				'multi_pass'
			)
		}
	}

	/**
	 * Coalesces single-key `count(DISTINCT expr)` requests sharing base joins, filters and inner
	 * non-FD grouping grain across contiguous/contained periods, sorts and grouping sets.
	 * Partitioning by non-FD inner grain ensures pure-FD groupings (e.g. `organization`,
	 * `organizationType`, `placement`, `()`) share a single inner `GROUP BY <distinctKey>` scan
	 * without widening their grain to time-series dimensions like `day`.
	 */
	private coalesceDistinctPool(entries: PendingEntry[]): void {
		const byGrain = new Map<
			string,
			{ entries: PendingEntry[]; hasNonFd: boolean }
		>()
		for (const entry of entries) {
			const req = entry.request
			const sig = multiPassSignature(req)
			const distinctArg = singleDistinctArgOf(req)
			// Today alone is few rows: its time buckets need no scan of their own.
			const nonFdDims =
				req.part === 'today'
					? ['today']
					: distinctArg
						? nonFdGroupDimsOf(req, distinctArg)
						: allGroupDimsOf(req)
			const smallUnbounded =
				req.grouped &&
				!req.explicitGroupingSets &&
				groupBounds(req).perPeriod > req.query.limit &&
				req.query.limit < 100
			// Keep small top-N leaderboards over unbounded dimensions isolated to their exact groupBy.
			const isolation = smallUnbounded
				? `topN:${JSON.stringify(req.query.groupBy)}`
				: ''
			const key = JSON.stringify([
				sig,
				baseJoinSignature(req),
				sortedFilterKey(req.filterKeys),
				nonFdDims,
				isolation
			])
			let bucket = byGrain.get(key)
			if (!bucket) {
				bucket = { entries: [], hasNonFd: nonFdDims.length > 0 }
				byGrain.set(key, bucket)
			}
			bucket.entries.push(entry)
		}

		// Always coalesce strictly overlapping periods (shared row scans). For broad multi-tenant
		// or platform-wide distinct scans, avoid merging disjoint touching periods on non-FD
		// grains (e.g. time-series `day`/`week`) or spans wider than 62 days: splitting lets
		// Postgres keep inner HashAggregates in memory, use Bitmap Index Scans, execute periods in
		// parallel, and avoid hitting outer `maxLimit` truncation retries. Narrow single/few-tenant
		// queries stay merged to save statement round-trips.
		const MAX_BROAD_DISJOINT_FD_SPAN_MS = 62 * 86_400_000
		for (const { entries: grainEntries, hasNonFd } of byGrain.values()) {
			const sampleTenant = grainEntries[0]?.request.tenant
			const broad =
				sampleTenant === allTenants ||
				(Array.isArray(sampleTenant) && sampleTenant.length > 5)
			const maxDisjointSpanMs = !broad
				? Number.POSITIVE_INFINITY
				: hasNonFd
					? 0
					: MAX_BROAD_DISJOINT_FD_SPAN_MS
			const clusters = clusterContiguousEntries(grainEntries, maxDisjointSpanMs)
			for (const cluster of clusters) {
				if (cluster.entries.length === 1) {
					runSolo(cluster.entries[0] as PendingEntry)
					continue
				}
				this.runDistinctCluster(cluster.span, cluster.entries)
			}
		}
	}

	/**
	 * Splits a contiguous distinct cluster into column-budgeted batches and executes each batch
	 * as an ungrouped scan, a plain `GROUP BY` scan, or a 2-stage `GROUPING SETS` scan.
	 */
	private runDistinctCluster(span: Span, entries: PendingEntry[]): void {
		const subClusters = packByGroupingColumns(entries)

		for (const sub of subClusters) {
			if (sub.length === 1) {
				runSolo(sub[0] as PendingEntry)
				continue
			}
			const setKeys = new Set<string>()
			let hasExplicit = false
			for (const e of sub) {
				const req = e.request
				if (req.explicitGroupingSets) {
					hasExplicit = true
					for (const dims of req.explicitGroupingSets.sets) {
						setKeys.add([...dims].sort().join('\u0000'))
					}
					if (req.explicitGroupingSets.totalsGid !== null) setKeys.add('')
				} else if (req.grouped) {
					setKeys.add([...req.query.groupBy].sort().join('\u0000'))
				} else {
					setKeys.add('')
				}
			}

			if (!hasExplicit && setKeys.size === 1 && setKeys.has('')) {
				// Pure ungrouped distinct KPIs sharing span + filters.
				const anchor = sub[0]?.request
				if (!anchor) continue
				this.runUngroupedCluster(
					{
						span,
						joinSig: baseJoinSignature(anchor),
						commonKeys: new Set(anchor.filterKeys),
						entries: sub
					},
					'multi_pass'
				)
			} else if (!hasExplicit && setKeys.size === 1) {
				// All entries share the same grouping dimension set; only use `runGroupedSlot`
				// when their `groupBy` order also matches (so SQL tie-break order stays exact).
				const anchor = sub[0]?.request
				if (!anchor) continue
				const anchorGroupBy = JSON.stringify(anchor.query.groupBy)
				const sameGroupOrder = sub.every(
					(e) => JSON.stringify(e.request.query.groupBy) === anchorGroupBy
				)
				const allExact = sub.every((e) => {
					const s = spanOf(e.request)
					return s.startMs === span.startMs && s.endMs === span.endMs
				})
				const hasBitmasks = sub.some((e) => Boolean(e.request.bucketBitmask))
				if (sameGroupOrder && allExact && !hasBitmasks) {
					this.runGroupedSlot(sub, 'multi_pass')
				} else if (sameGroupOrder) {
					this.runSlicedGroupedCluster(
						{
							span,
							commonKeys: new Set(anchor.filterKeys),
							entries: sub
						},
						'multi_pass'
					)
				} else {
					this.runMultiSetCluster(span, sub, 'multi_pass')
				}
			} else {
				this.runMultiSetCluster(span, sub, 'multi_pass')
			}
		}
	}

	/**
	 * Runs a mix of explicit `groupingSets`, regular grouped queries and ungrouped KPIs over one
	 * shared `GROUP BY GROUPING SETS (...)` scan (with per-entry period slices and gid remapping).
	 */
	private runMultiSetCluster(
		span: Span,
		entries: PendingEntry[],
		strategy: StatementStrategy
	): void {
		const anchor = entries[0]?.request
		if (!anchor) return
		const { dataset } = anchor

		const groupDims: string[] = []
		for (const { request } of entries) {
			for (const d of allGroupDimsOf(request)) {
				if (!groupDims.includes(d)) groupDims.push(d)
			}
		}

		const groups = groupColumns(dataset, groupDims, anchor.timezone)
		const sets = groupingSets(groups)
		const columns = measureColumns(dataset, [...groups.select])
		const bitmasks = createBitmaskCollector()

		const emptySharedGid = sets.register([])
		let usesEmptySet = false

		type EntryDemux = {
			projection: Projection
			countCol: string | null
			gid: number
			explicitGidMap: Map<number, number> | null
			groupAliases: string[]
		}
		const demuxMeta = new Map<PendingEntry, EntryDemux>()

		for (const entry of entries) {
			const req = entry.request
			const slice = sliceOf(req, [], span)
			const projection = addSlice(
				columns,
				req.measures,
				slice,
				Boolean(req.rollupHelpers)
			)
			const countCol =
				slice.current.length > 0 ? columns.countWhere(and(slice.current)) : null

			if (req.explicitGroupingSets) {
				const explicitGidMap = new Map<number, number>()
				const eg = req.explicitGroupingSets
				for (let k = 0; k < eg.sets.length; k++) {
					const dims = eg.sets[k] as readonly string[]
					const origGid = eg.setGids[k] as number
					const sharedGid = sets.register(dims)
					if (sharedGid === emptySharedGid) usesEmptySet = true
					explicitGidMap.set(sharedGid, origGid)
				}
				if (eg.totalsGid !== null) {
					usesEmptySet = true
					explicitGidMap.set(emptySharedGid, eg.totalsGid)
				}
				const dimsUsed = allGroupDimsOf(req)
				demuxMeta.set(entry, {
					projection,
					countCol,
					gid: -1,
					explicitGidMap,
					groupAliases: dimsUsed.flatMap((key) => [
						columnAlias.groupKey(key),
						columnAlias.groupLabel(key)
					])
				})
			} else if (req.grouped) {
				const sharedGid = sets.register(req.query.groupBy)
				bitmasks.add(req, slice, projection, sharedGid)
				demuxMeta.set(entry, {
					projection,
					countCol,
					gid: sharedGid,
					explicitGidMap: null,
					groupAliases: req.query.groupBy.flatMap((key) => [
						columnAlias.groupKey(key),
						columnAlias.groupLabel(key)
					])
				})
			} else {
				usesEmptySet = true
				bitmasks.add(req, slice, projection, emptySharedGid)
				demuxMeta.set(entry, {
					projection,
					countCol: null,
					gid: emptySharedGid,
					explicitGidMap: null,
					groupAliases: []
				})
			}
		}

		// Trim the pre-registered `()` set if no entry actually needed it.
		const finalSets = usesEmptySet
			? sets.sets
			: sets.sets.filter((s) => s.length > 0)
		if (columns.select.length === groups.select.length) {
			columns.select.push(ROW_COUNT)
		}

		const scanPeriod = syntheticPeriodForSpan(span, anchor)
		const openDims = openDimensionsOf(
			dataset,
			groupDims,
			scanPeriod,
			anchor.query.time
		)
		const hasOpen = openDims.length > 0
		const openCap = hasOpen ? MAX_OPEN_GROUPING_SET_ROWS : null

		const deferrableJoins = deferrableRelationTables(dataset)
		const statement = withComment(
			{
				from: dataset.from,
				virtualJoins: [],
				where: [
					...baseWhere(
						dataset,
						anchor.tenant,
						Number.isFinite(span.startMs)
							? {
									time: anchor.query.time,
									start: new Date(span.startMs),
									end: new Date(span.endMs),
									timezone: anchor.timezone
								}
							: null,
						anchor.rowScope
					),
					...anchor.filterNodes
				],
				select: columns.select,
				groupBy: [],
				groupingSets: finalSets,
				orderBy: [],
				limit: openCap !== null ? openCap + 1 : null,
				now: anchor.now,
				...(deferrableJoins.length > 0 && { deferrableJoins }),
				...bitmasks.finish()
			},
			entries.some((e) => e.request.commentTags),
			dataset.key,
			entries.map((e) => e.request.metric)
		)

		runShared(
			entries,
			(signal, trace) => anchor.execute(statement, signal, trace),
			(entry, rows) => {
				if (openCap !== null && rows.length > openCap) {
					return onDispatch(entry.request.dispatch, () =>
						runAlone(entry.request, entry.request.signal, true)
					)
				}
				const req = entry.request
				const meta = demuxMeta.get(entry)
				if (!meta) return []
				const { projection, countCol, gid, explicitGidMap, groupAliases } = meta

				if (explicitGidMap) {
					const out: Row[] = []
					for (const row of rows) {
						const rowGid = req.dialect.decodeNumber(row[GROUPING_MASK_ALIAS])
						if (rowGid === null) continue
						const origGid = explicitGidMap.get(rowGid)
						if (origGid === undefined) continue
						if (
							rowGid !== emptySharedGid &&
							countCol &&
							(req.dialect.decodeNumber(row[countCol]) ?? 0) <= 0
						) {
							continue
						}
						const projected = project(row, projection)
						for (const ga of groupAliases) {
							if (ga in row) projected[ga] = row[ga]
						}
						projected[GROUPING_MASK_ALIAS] = origGid
						out.push(projected)
					}
					return out
				}

				if (!req.grouped) {
					const matched = rows.find(
						(row) => req.dialect.decodeNumber(row[GROUPING_MASK_ALIAS]) === gid
					)
					return [project(matched ?? {}, projection)]
				}

				const out: Row[] = []
				for (const row of rows) {
					if (req.dialect.decodeNumber(row[GROUPING_MASK_ALIAS]) !== gid) {
						continue
					}
					if (countCol && (req.dialect.decodeNumber(row[countCol]) ?? 0) <= 0) {
						continue
					}
					const projected = project(row, projection)
					for (const ga of groupAliases) {
						if (ga in row) projected[ga] = row[ga]
					}
					out.push(projected)
				}
				if (req.bucketBitmask) return out.slice(0, req.query.limit + 1)
				return sortRawRows(req.dataset, req.query, out, req.dialect).slice(
					0,
					req.query.limit + 1
				)
			},
			this.dispatchOrigin,
			strategy
		)
	}

	/**
	 * Coalesces remaining one-pass grouped slots sharing the same `(groupBy, joinSig)` across
	 * different sorts, subset/sibling filters, and contiguous/overlapping finite period spans.
	 * On unbounded open dimensions, transparently falls back to a solo run only if the merged
	 * scan actually truncates at `maxLimit`.
	 */
	private coalesceSameGroupSlots(slots: PendingEntry[][]): void {
		const byGroup = new Map<string, PendingEntry[]>()
		const passthrough: PendingEntry[][] = []

		for (const slot of slots) {
			const lead = slot[0]?.request
			if (!lead || lead.previous !== null) {
				passthrough.push(slot)
				continue
			}
			const key = JSON.stringify([
				lead.query.groupBy,
				requestJoinSignature(lead)
			])
			for (const entry of slot) pushTo(byGroup, key, entry)
		}

		for (const slot of passthrough) this.runGroupedSlot(slot)

		type GroupedCluster = {
			span: Span
			commonKeys: ReadonlySet<string>
			entries: PendingEntry[]
		}

		for (const groupEntries of byGroup.values()) {
			if (groupEntries.length === 1) {
				this.runBucketPivotOrSolo(groupEntries[0] as PendingEntry)
				continue
			}

			const infos = groupEntries.map((entry) => ({
				entry,
				span: spanOf(entry.request),
				filterSet: new Set(entry.request.filterKeys),
				bounded:
					groupBounds(entry.request).perPeriod <= entry.request.query.limit
			}))

			const width = (span: Span) => span.endMs - span.startMs
			infos.sort(
				(a, b) =>
					width(b.span) - width(a.span) ||
					a.filterSet.size - b.filterSet.size ||
					a.span.startMs - b.span.startMs
			)

			const canJoinCluster = (
				cluster: GroupedCluster,
				info: (typeof infos)[number]
			): Set<string> | null => {
				if (
					info.span.startMs < cluster.span.startMs ||
					info.span.endMs > cluster.span.endMs
				) {
					return null
				}
				const sameSpan =
					info.span.startMs === cluster.span.startMs &&
					info.span.endMs === cluster.span.endMs
				const common = new Set(
					[...cluster.commonKeys].filter((key) => info.filterSet.has(key))
				)
				if (!sameSpan && common.size < cluster.commonKeys.size) return null
				const members = [...cluster.entries, info.entry]
				if (
					members.some((m) => extraFilters(m.request, common).some(hasExists))
				) {
					return null
				}
				const sliced =
					!sameSpan ||
					common.size < cluster.commonKeys.size ||
					common.size < info.filterSet.size
				if (
					sliced &&
					!info.bounded &&
					members.some((m) => m.request.query.limit < 10)
				) {
					return null
				}
				return common
			}

			const clusters: GroupedCluster[] = []
			for (const info of infos) {
				let placed = false
				for (const cluster of clusters) {
					const common = canJoinCluster(cluster, info)
					if (!common) continue
					cluster.commonKeys = common
					cluster.entries.push(info.entry)
					placed = true
					break
				}
				if (!placed) {
					clusters.push({
						span: info.span,
						commonKeys: info.filterSet,
						entries: [info.entry]
					})
				}
			}

			// Merge contiguous finite-span clusters with identical filters (e.g. current + previous
			// period calls from `resolve` metrics with `compareToPrevious: true`). On unscoped
			// platform-wide (`allTenants`) queries grouping by both a time bucket and an open
			// dimension, disjoint periods share zero output keys and risk doubling past `limit`,
			// so only merge strictly overlapping spans there.
			const sampleReq = groupEntries[0]?.request
			const skipDisjointTimeOpen = Boolean(
				sampleReq &&
					sampleReq.tenant === allTenants &&
					sampleReq.query.groupBy.some(
						(d) => sampleReq.dataset.dimensions[d]?.kind === 'timeBucket'
					) &&
					openDimensionsOf(
						sampleReq.dataset,
						sampleReq.query.groupBy,
						sampleReq.period,
						sampleReq.query.time
					).length > 0
			)
			let mergedContiguous = true
			while (mergedContiguous) {
				mergedContiguous = false
				for (let i = 0; i < clusters.length && !mergedContiguous; i++) {
					const a = clusters[i]
					if (!a || hasDisjunctionGuard(a.entries, a.commonKeys)) continue
					for (let j = i + 1; j < clusters.length; j++) {
						const b = clusters[j]
						if (!b || hasDisjunctionGuard(b.entries, b.commonKeys)) continue
						if (!sameStringSet(a.commonKeys, b.commonKeys)) continue
						if (!spansContiguous(a.span, b.span)) continue
						if (skipDisjointTimeOpen && !spansOverlap(a.span, b.span)) continue
						const combined = [...a.entries, ...b.entries]
						const anySmallUnbounded = combined.some(
							(e) =>
								groupBounds(e.request).perPeriod > e.request.query.limit &&
								e.request.query.limit < 10
						)
						if (anySmallUnbounded) continue
						a.span = unionSpans(a.span, b.span)
						a.entries.push(...b.entries)
						clusters.splice(j, 1)
						mergedContiguous = true
						break
					}
				}
			}

			for (const cluster of clusters) {
				if (cluster.entries.length === 1) {
					this.runBucketPivotOrSolo(cluster.entries[0] as PendingEntry)
					continue
				}
				const allExact = cluster.entries.every((e) => {
					const s = spanOf(e.request)
					return (
						s.startMs === cluster.span.startMs &&
						s.endMs === cluster.span.endMs &&
						sameStringSet(new Set(e.request.filterKeys), cluster.commonKeys)
					)
				})
				if (allExact) {
					this.runGroupedSlot(cluster.entries)
				} else {
					this.runSlicedGroupedCluster(cluster)
				}
			}
		}
	}

	/**
	 * Executes a single-`groupBy` cluster whose members differ in period slices and/or filters
	 * via one `GROUP BY` scan with per-slice `FILTER (WHERE ...)` projections and row-count guards.
	 */
	private runSlicedGroupedCluster(
		{
			span,
			commonKeys,
			entries
		}: {
			span: Span
			commonKeys: ReadonlySet<string>
			entries: PendingEntry[]
		},
		strategy: StatementStrategy = 'grouped'
	): void {
		const anchor = entries[0]?.request
		if (!anchor) return
		const { dataset } = anchor

		const where = baseWhere(
			dataset,
			anchor.tenant,
			Number.isFinite(span.startMs)
				? {
						time: anchor.query.time,
						start: new Date(span.startMs),
						end: new Date(span.endMs),
						timezone: anchor.timezone
					}
				: null,
			anchor.rowScope
		)
		for (const key of [...commonKeys].sort()) {
			const node = anchor.filterNodes[anchor.filterKeys.indexOf(key)]
			if (node) where.push(node)
		}
		const extras = entries.map((entry) =>
			extraFilters(entry.request, commonKeys)
		)
		if (extras.every((nodes) => nodes.length > 0)) {
			const guard = simplifyDisjunction(extras.map(and))
			if (guard) where.push(guard)
		}

		const groups = groupColumns(dataset, anchor.query.groupBy, anchor.timezone)
		const columns = measureColumns(dataset, [...groups.select])
		const bitmasks = createBitmaskCollector()
		const slices = entries.map((entry, i) =>
			sliceOf(entry.request, extras[i] ?? [], span)
		)
		const projections = new Map<PendingEntry, Projection>()
		const countCols = new Map<PendingEntry, string | null>()
		let maxLimit = anchor.query.limit
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i] as PendingEntry
			const slice = slices[i] as Slice
			maxLimit = Math.max(maxLimit, entry.request.query.limit)
			const countCol =
				slice.current.length > 0 ? columns.countWhere(and(slice.current)) : null
			countCols.set(entry, countCol)
			const projection = addSlice(
				columns,
				entry.request.measures,
				slice,
				Boolean(entry.request.rollupHelpers)
			)
			bitmasks.add(entry.request, slice, projection)
			projections.set(entry, projection)
		}
		if (columns.select.length === groups.select.length) {
			columns.select.push(ROW_COUNT)
		}

		const deferrableJoins = deferrableRelationTables(dataset)
		const statement = withComment(
			{
				from: dataset.from,
				virtualJoins: groups.virtualJoins,
				where,
				select: columns.select,
				groupBy: groups.select.map((_, i) => i),
				orderBy: [],
				limit: maxLimit + 1,
				now: anchor.now,
				...(deferrableJoins.length > 0 && { deferrableJoins }),
				...bitmasks.finish()
			},
			entries.some((e) => e.request.commentTags),
			dataset.key,
			entries.map((e) => e.request.metric)
		)

		const groupAliases = anchor.query.groupBy.flatMap((key) => [
			columnAlias.groupKey(key),
			columnAlias.groupLabel(key)
		])

		runShared(
			entries,
			(signal, trace) => anchor.execute(statement, signal, trace),
			(entry, rows) => {
				if (rows.length > maxLimit) {
					return onDispatch(entry.request.dispatch, () =>
						runAlone(entry.request, entry.request.signal, true)
					)
				}
				const req = entry.request
				const projection = projections.get(entry) ?? new Map<string, string>()
				const countCol = countCols.get(entry)
				const out: Row[] = []
				for (const row of rows) {
					if (countCol && (req.dialect.decodeNumber(row[countCol]) ?? 0) <= 0) {
						continue
					}
					const projected = project(row, projection)
					for (const ga of groupAliases) {
						if (ga in row) projected[ga] = row[ga]
					}
					out.push(projected)
				}
				if (req.bucketBitmask) return out.slice(0, req.query.limit + 1)
				return sortRawRows(req.dataset, req.query, out, req.dialect).slice(
					0,
					req.query.limit + 1
				)
			},
			this.dispatchOrigin,
			strategy
		)
	}

	/**
	 * Runs exact-match grouped callers as one statement with every caller's measures at
	 * `max(limit) + 1`, slicing (and sorting when untruncated callers have distinct sorts) per caller.
	 */
	private runGroupedSlot(
		entries: PendingEntry[],
		strategy: StatementStrategy = 'grouped'
	): void {
		const first = entries[0]?.request
		if (!first) return
		if (entries.length === 1) {
			this.runBucketPivotOrSolo(entries[0] as PendingEntry)
			return
		}
		if (strategy === 'grouped' && this.tryRunBucketPivot(entries)) {
			return
		}
		const measures = new Set<string>()
		let maxLimit = first.query.limit
		const firstSortKey = first.query.sort
			? `${first.query.sort.by}:${first.query.sort.direction}`
			: ''
		let sameSort = true
		for (const { request } of entries) {
			maxLimit = Math.max(maxLimit, request.query.limit)
			for (const m of request.measures) measures.add(m)
			const sortKey = request.query.sort
				? `${request.query.sort.by}:${request.query.sort.direction}`
				: ''
			if (sortKey !== firstSortKey) sameSort = false
		}
		const mergedMeasures = definitionOrder(first.dataset, measures)
		const needsHelpers = entries.some((e) => e.request.rollupHelpers)
		const statement = withComment(
			plannedStatement(first, mergedMeasures, maxLimit, needsHelpers),
			entries.some((e) => e.request.commentTags),
			first.dataset.key,
			entries.map((e) => e.request.metric)
		)
		runShared(
			entries,
			(signal, trace) =>
				first
					.execute(statement, signal, trace)
					.then((rows) =>
						expandCurrencyAliases(
							first.dataset,
							mergedMeasures,
							rows,
							Boolean(first.previous)
						)
					),
			(entry, rows) => {
				if (entry.request.previous) return rows
				const entrySortKey = entry.request.query.sort
					? `${entry.request.query.sort.by}:${entry.request.query.sort.direction}`
					: ''
				if (!sameSort && entrySortKey !== firstSortKey) {
					if (rows.length > maxLimit) {
						return onDispatch(entry.request.dispatch, () =>
							runAlone(entry.request, entry.request.signal, true)
						)
					}
					return sortRawRows(
						entry.request.dataset,
						entry.request.query,
						[...rows],
						entry.request.dialect
					).slice(0, entry.request.query.limit + 1)
				}
				return rows.slice(0, entry.request.query.limit + 1)
			},
			this.dispatchOrigin,
			strategy
		)
	}

	/**
	 * Combines compatible bounded grouped slots + ungrouped KPIs (uncompared OR compared over the
	 * same period window, base filters and join footprint, no many-to-many) into a single
	 * `GROUP BY GROUPING SETS (...)` scan, absorbing filtered and sub-period bounded grouped slots
	 * and ungrouped KPIs via per-slice `FILTER (WHERE ...)` projections and row-count guards.
	 */
	private coalesceGroupingSets(
		groupedSlots: PendingEntry[][],
		ungroupedEntries: PendingEntry[],
		usedGroupedSlots: Set<PendingEntry[]>,
		usedUngrouped: Set<PendingEntry>
	): void {
		type Candidate = {
			entries: PendingEntry[]
			lead: BatchRequest
			maxGroups: number
			openDims: readonly string[]
		}

		const byScan = new Map<string, Candidate[]>()
		const addCandidate = (candidate: Candidate) => {
			const { lead } = candidate
			const window = !lead.period
				? 'all'
				: lead.previous
					? `cmp:${lead.previous.start.getTime()}:${lead.period.start.getTime()}:${lead.period.end.getTime()}`
					: `std:${lead.period.start.getTime()}:${lead.period.end.getTime()}`
			const key = [
				window,
				sortedFilterKey(lead.filterKeys),
				baseJoinSignature(lead)
			].join('\u0001')
			pushTo(byScan, key, candidate)
		}

		for (const slot of groupedSlots) {
			const lead = slot[0]?.request
			if (!lead || hasManyToMany(lead)) continue
			const { total, perPeriod } = groupBounds(lead)
			const bounded =
				total <= MAX_GROUPING_SET_ROWS &&
				slot.every((e) => perPeriod <= e.request.query.limit)
			if (bounded) {
				addCandidate({
					entries: slot,
					lead,
					maxGroups: total,
					openDims: []
				})
				continue
			}
			// Open-dimension grouped slots with at most one open dimension and reasonable limits
			// can share a `GROUPING SETS` scan with a hard outer `LIMIT` + solo fallback on cap.
			if (
				lead.previous !== null ||
				slot.some((e) => e.request.query.limit < 10)
			) {
				continue
			}
			const openDims = openDimensionsOf(
				lead.dataset,
				lead.query.groupBy,
				lead.period,
				lead.query.time
			)
			if (openDims.length !== 1) continue
			const closedDims = lead.query.groupBy.filter((d) => !openDims.includes(d))
			const closedBound = maxPossibleGroups(
				lead.dataset,
				closedDims,
				lead.period,
				lead.query.time
			)
			if (closedBound > MAX_GROUPING_SET_ROWS) continue
			addCandidate({
				entries: slot,
				lead,
				maxGroups: closedBound,
				openDims
			})
		}
		for (const entry of ungroupedEntries) {
			addCandidate({
				entries: [entry],
				lead: entry.request,
				maxGroups: 1,
				openDims: []
			})
		}

		// Merge contiguous finite-span scan buckets that share exact filters and base join footprint
		// (e.g. current + previous period dashboard widgets run as separate `query()` calls).
		type ScanBucket = {
			span: Span
			commonKeys: ReadonlySet<string>
			disjunctionGuard: ExprNode | null
			candidates: Candidate[]
		}
		const scanBuckets: ScanBucket[] = [...byScan.values()].map((cands) => ({
			span: spanOf((cands[0] as Candidate).lead),
			commonKeys: new Set((cands[0] as Candidate).lead.filterKeys),
			disjunctionGuard: null,
			candidates: cands
		}))
		let mergedBucket = true
		while (mergedBucket) {
			mergedBucket = false
			for (let i = 0; i < scanBuckets.length && !mergedBucket; i++) {
				const a = scanBuckets[i]
				const la = a?.candidates[0]?.lead
				if (!a || !la || la.previous !== null || a.disjunctionGuard) continue
				const aJoin = baseJoinSignature(la)
				for (let j = i + 1; j < scanBuckets.length; j++) {
					const b = scanBuckets[j]
					const lb = b?.candidates[0]?.lead
					if (!b || !lb || lb.previous !== null || b.disjunctionGuard) continue
					if (
						!sameStringSet(a.commonKeys, b.commonKeys) ||
						baseJoinSignature(lb) !== aJoin ||
						!spansContiguous(a.span, b.span)
					) {
						continue
					}
					a.span = unionSpans(a.span, b.span)
					a.candidates.push(...b.candidates)
					scanBuckets.splice(j, 1)
					mergedBucket = true
					break
				}
			}
		}

		// Merge exact-span sibling buckets that share base joins and differ only on positive `IN`
		// values of one column (`status IN (A,B)` + `status = C` -> `status IN (A,B,C)`).
		let mergedSibling = true
		while (mergedSibling) {
			mergedSibling = false
			for (let i = 0; i < scanBuckets.length && !mergedSibling; i++) {
				const a = scanBuckets[i]
				const la = a?.candidates[0]?.lead
				if (!a || !la || la.previous !== null) continue
				const aJoin = baseJoinSignature(la)
				for (let j = i + 1; j < scanBuckets.length; j++) {
					const b = scanBuckets[j]
					const lb = b?.candidates[0]?.lead
					if (!b || !lb || lb.previous !== null) continue
					if (
						a.span.startMs !== b.span.startMs ||
						a.span.endMs !== b.span.endMs ||
						baseJoinSignature(lb) !== aJoin
					) {
						continue
					}
					const common = new Set(
						[...a.commonKeys].filter((k) => b.commonKeys.has(k))
					)
					const combined = [...a.candidates, ...b.candidates]
					if (!combined.some((c) => c.lead.grouped)) continue
					const openSet = new Set<string>()
					for (const c of combined) {
						for (const d of c.openDims) openSet.add(d)
					}
					if (openSet.size > 1) continue
					const extras = combined.map((c) => extraFilters(c.lead, common))
					if (
						extras.some((nodes) => nodes.length === 0 || nodes.some(hasExists))
					) {
						continue
					}
					const guard = simplifyDisjunction(extras.map(and))
					if (guard?.kind !== 'in' || guard.negated) continue
					a.commonKeys = common
					a.disjunctionGuard = guard
					a.candidates.push(...b.candidates)
					scanBuckets.splice(j, 1)
					mergedSibling = true
					break
				}
			}
		}

		// Widest spans and fewest filters first so unfiltered anchors absorb filtered/sub-period
		// grouped slots (e.g. `order.byStatus` absorbing `revenueTrend` + `byChannel` + `byWeekday`).
		const width = (span: Span) => span.endMs - span.startMs
		scanBuckets.sort((a, b) => {
			const la = a.candidates[0]?.lead
			const lb = b.candidates[0]?.lead
			if (!la || !lb) return 0
			return (
				width(b.span) - width(a.span) || a.commonKeys.size - b.commonKeys.size
			)
		})

		for (const bucket of scanBuckets) {
			const candidates = bucket.candidates.filter((c) =>
				c.lead.grouped
					? !usedGroupedSlots.has(c.entries)
					: !c.entries.some((e) => usedUngrouped.has(e))
			)
			// Prefer bounded grouped anchors, then open grouped anchors (finest grain first).
			candidates.sort((a, b) => {
				const rank = (c: Candidate) =>
					!c.lead.grouped ? 2 : c.openDims.length === 0 ? 0 : 1
				return (
					rank(a) - rank(b) ||
					b.lead.query.groupBy.length - a.lead.query.groupBy.length
				)
			})
			// Require at least one grouped candidate; pure ungrouped scans use `coalesceUngrouped`.
			const anchor = candidates.find((c) => c.lead.grouped)?.lead
			if (!anchor) continue

			const lead = anchor
			const initialSpanWidth = bucket.span.endMs - bucket.span.startMs
			let span = bucket.span
			let scanPeriod = syntheticPeriodForSpan(span, lead)
			const shared = bucket.commonKeys

			// Take scan candidates while the grouping columns, bounded rows and open-dim budget fit.
			const groupDims: string[] = []
			const openDimSet = new Set<string>()
			let columnCount = 0
			let rowCount = 0
			let openSetCount = 0
			let maxOpenLimit = 0
			const picked: Candidate[] = []
			const pickedEntries = new Set<PendingEntry>()
			const pickedSlots = new Set<PendingEntry[]>()
			const seenGroupSets = new Set<string>()
			for (const candidate of candidates) {
				const candOpen = openDimensionsOf(
					anchor.dataset,
					candidate.lead.query.groupBy,
					scanPeriod,
					anchor.query.time
				)
				const newOpen = candOpen.filter((d) => !openDimSet.has(d))
				if (openDimSet.size + newOpen.length > 1) continue

				const added = candidate.lead.query.groupBy.filter(
					(d) => !groupDims.includes(d)
				)
				if (
					bucket.disjunctionGuard !== null &&
					added.length > 0 &&
					groupDimsHaveExists(anchor.dataset, added, anchor.timezone)
				) {
					continue
				}
				const addedColumns = groupColumns(
					anchor.dataset,
					added,
					anchor.timezone
				).select.length
				const groupSetKey = [...candidate.lead.query.groupBy]
					.sort()
					.join('\u0000')
				const isNewSet = !seenGroupSets.has(groupSetKey)
				const addedRows =
					isNewSet && candOpen.length === 0
						? candidate.lead.grouped
							? groupBounds({
									...candidate.lead,
									period: scanPeriod,
									previous: null
								}).total
							: 1
						: 0
				if (
					columnCount + addedColumns > MAX_GROUPING_SET_COLUMNS ||
					rowCount + addedRows > MAX_GROUPING_SET_ROWS
				) {
					continue
				}
				groupDims.push(...added)
				for (const d of newOpen) openDimSet.add(d)
				columnCount += addedColumns
				rowCount += addedRows
				if (isNewSet && candOpen.length > 0) openSetCount++
				if (candOpen.length > 0) {
					for (const e of candidate.entries) {
						maxOpenLimit = Math.max(maxOpenLimit, e.request.query.limit)
					}
				}
				seenGroupSets.add(groupSetKey)
				picked.push(candidate)
				if (candidate.lead.grouped) pickedSlots.add(candidate.entries)
				for (const e of candidate.entries) pickedEntries.add(e)
			}
			if (!picked.some((c) => c.lead.grouped)) continue

			const joinSig = baseJoinSignature(lead)

			const MAX_PARALLEL_GS_PRODUCT = 4096
			const productFor = (dims: readonly string[]) =>
				dims.length === 0
					? 1
					: groupBounds({
							...lead,
							period: scanPeriod,
							previous: lead.previous,
							query: { ...lead.query, groupBy: [...dims] }
						}).total

			// Anchor's guaranteed WHERE filter predicates (canonicalized so `in([v]) === eq(v)`).
			const anchorFilterNodes: ExprNode[] = []
			for (const key of [...shared].sort()) {
				const node = lead.filterNodes[lead.filterKeys.indexOf(key)]
				if (node) anchorFilterNodes.push(node)
			}
			const anchorPredKeys = new Set(
				flattenAndConjuncts(anchorFilterNodes).map(canonicalPredicateKey)
			)

			// Absorb filtered or sub-period grouped slots contained within `span` (skip on
			// sibling-disjunction buckets where all branches were already merged above).
			const absorbedGrouped: {
				slot: PendingEntry[]
				lead: BatchRequest
				extra: ExprNode[]
			}[] = []
			if (bucket.disjunctionGuard === null) {
				for (const slot of groupedSlots) {
					if (usedGroupedSlots.has(slot) || pickedSlots.has(slot)) continue
					const req = slot[0]?.request
					if (!req || hasManyToMany(req)) continue
					const reqSpan = spanOf(req)
					if (reqSpan.startMs < span.startMs || reqSpan.endMs > span.endMs) {
						continue
					}
					if (baseJoinSignature(req) !== joinSig) continue
					if (![...shared].every((key) => req.filterKeys.includes(key))) {
						continue
					}
					const extra = extraFilters(req, shared)
					if (extra.some(hasExists)) continue
					const ownBounds = groupBounds(req)
					const bounded =
						ownBounds.total <= MAX_GROUPING_SET_ROWS &&
						slot.every((e) => ownBounds.perPeriod <= e.request.query.limit)
					const reqOpen = bounded
						? []
						: openDimensionsOf(
								lead.dataset,
								req.query.groupBy,
								scanPeriod,
								lead.query.time
							)
					if (!bounded) {
						if (
							req.previous !== null ||
							slot.some((e) => e.request.query.limit < 10) ||
							reqOpen.length !== 1
						) {
							continue
						}
						const closedDims = req.query.groupBy.filter(
							(d) => !reqOpen.includes(d)
						)
						const closedBound = maxPossibleGroups(
							lead.dataset,
							closedDims,
							scanPeriod,
							lead.query.time
						)
						if (closedBound > MAX_GROUPING_SET_ROWS) continue
					}
					const newOpen = reqOpen.filter((d) => !openDimSet.has(d))
					if (openDimSet.size + newOpen.length > 1) continue

					const added = req.query.groupBy.filter((d) => !groupDims.includes(d))
					if (
						extra.length > 0 &&
						added.length > 0 &&
						groupDimsHaveExists(lead.dataset, added, lead.timezone)
					) {
						continue
					}
					const addedColumns = groupColumns(lead.dataset, added, lead.timezone)
						.select.length
					const groupSetKey = [...req.query.groupBy].sort().join('\u0000')
					const isNewSet = !seenGroupSets.has(groupSetKey)
					const overAnchor = bounded
						? groupBounds({
								...req,
								period: scanPeriod,
								previous: lead.previous
							})
						: null
					const addedRows = isNewSet && overAnchor ? overAnchor.total : 0
					if (
						columnCount + addedColumns > MAX_GROUPING_SET_COLUMNS ||
						rowCount + addedRows > MAX_GROUPING_SET_ROWS
					) {
						continue
					}
					groupDims.push(...added)
					for (const d of newOpen) openDimSet.add(d)
					columnCount += addedColumns
					rowCount += addedRows
					if (isNewSet && reqOpen.length > 0) openSetCount++
					if (reqOpen.length > 0) {
						for (const e of slot) {
							maxOpenLimit = Math.max(maxOpenLimit, e.request.query.limit)
						}
					}
					seenGroupSets.add(groupSetKey)
					absorbedGrouped.push({ slot, lead: req, extra })
				}
			}

			// Also absorb ungrouped KPIs whose rows this scan already reads (including KPIs whose
			// measures imply the anchor's WHERE predicates via their own `where` clauses, or whose
			// finite span overlaps/adjoins a bounded grouped scan within a modest 1.5x bound).
			const absorbedUngrouped: {
				entry: PendingEntry
				extra: ExprNode[]
			}[] = []
			if (bucket.disjunctionGuard === null) {
				for (const entry of ungroupedEntries) {
					if (usedUngrouped.has(entry) || pickedEntries.has(entry)) continue
					const req = entry.request
					if (baseJoinSignature(req) !== joinSig) continue
					let extra: ExprNode[]
					if ([...shared].every((key) => req.filterKeys.includes(key))) {
						extra = extraFilters(req, shared)
					} else {
						const reqConjuncts = flattenAndConjuncts(req.filterNodes)
						const guaranteed = new Set(reqConjuncts.map(canonicalPredicateKey))
						for (const key of commonMeasurePredicateKeys(req)) {
							guaranteed.add(key)
						}
						if (![...anchorPredKeys].every((k) => guaranteed.has(k))) continue
						extra = reqConjuncts.filter(
							(c) => !anchorPredKeys.has(canonicalPredicateKey(c))
						)
					}
					if (extra.some(hasExists)) continue
					const reqSpan = spanOf(req)
					const contained =
						reqSpan.startMs >= span.startMs && reqSpan.endMs <= span.endMs
					if (!contained) {
						if (
							lead.previous !== null ||
							req.previous !== null ||
							openDimSet.size > 0 ||
							!spansContiguous(span, reqSpan)
						) {
							continue
						}
						const union = unionSpans(span, reqSpan)
						if (
							initialSpanWidth <= 0 ||
							union.endMs - union.startMs > initialSpanWidth * 1.5
						) {
							continue
						}
						const nextPeriod = syntheticPeriodForSpan(union, lead)
						const checkedSets = new Set<string>()
						let nextRows = 1
						let fits = true
						for (const gReq of [
							...picked.filter((c) => c.lead.grouped).map((c) => c.lead),
							...absorbedGrouped.map((a) => a.lead)
						]) {
							const setKey = [...gReq.query.groupBy].sort().join('\u0000')
							if (checkedSets.has(setKey)) continue
							checkedSets.add(setKey)
							nextRows += groupBounds({
								...gReq,
								period: nextPeriod,
								previous: null
							}).total
							if (nextRows > MAX_GROUPING_SET_ROWS) {
								fits = false
								break
							}
						}
						if (!fits) continue
						span = union
						scanPeriod = nextPeriod
						rowCount = nextRows
					}
					absorbedUngrouped.push({ entry, extra })
				}
			}

			// Need at least 2 distinct grouping sets (otherwise `coalesceSameGroupSlots` runs a
			// simpler plain `GROUP BY` without GROUPING SETS overhead) and >= 2 slots/entries.
			// Avoid pulling a standalone ungrouped KPI into an extra join + cap-fallback risk
			// when the only grouped set is an open dimension with a wider join footprint.
			const distinctSets = new Set(seenGroupSets)
			if (absorbedUngrouped.length > 0) distinctSets.add('')
			const nonEmptySets = [...distinctSets].filter((s) => s !== '')
			const allPickedEntries = [
				...picked.flatMap((c) => c.entries),
				...absorbedGrouped.flatMap((a) => a.slot),
				...absorbedUngrouped.map((s) => s.entry)
			]
			const onlyOpenPlusUngroupedWithExtraJoin =
				openDimSet.size > 0 &&
				nonEmptySets.length === 1 &&
				new Set(allPickedEntries.map((e) => requestJoinSignature(e.request)))
					.size > 1
			if (
				distinctSets.size < 2 ||
				picked.length + absorbedGrouped.length + absorbedUngrouped.length < 2 ||
				onlyOpenPlusUngroupedWithExtraJoin
			) {
				continue
			}

			const groups = groupColumns(lead.dataset, groupDims, lead.timezone)
			const sets = groupingSets(groups)
			const columns = measureColumns(lead.dataset, [...groups.select])
			const gidOf = new Map<PendingEntry, number>()
			const projections = new Map<PendingEntry, Projection>()
			const sliceCounts = new Map<
				PendingEntry,
				{ current: string | null; previous: string | null }
			>()

			const unslicedPicked: Candidate[] = []
			const slicedPicked: { candidate: Candidate; slice: Slice }[] = []
			const pickedExtras: ExprNode[][] = []
			for (const candidate of picked) {
				const candSpan = spanOf(candidate.lead)
				const candExtra = extraFilters(candidate.lead, shared)
				pickedExtras.push(candExtra)
				const wholeScan =
					candExtra.length === 0 &&
					candSpan.startMs === span.startMs &&
					candSpan.endMs === span.endMs
				if (wholeScan) {
					unslicedPicked.push(candidate)
				} else {
					slicedPicked.push({
						candidate,
						slice: sliceOf(candidate.lead, candExtra, span)
					})
				}
				if (candidate.lead.grouped) {
					usedGroupedSlots.add(candidate.entries)
				} else {
					for (const entry of candidate.entries) usedUngrouped.add(entry)
				}
			}

			const unslicedMeasures = new Set<string>()
			for (const candidate of unslicedPicked) {
				const gid = sets.register(candidate.lead.query.groupBy)
				for (const entry of candidate.entries) {
					gidOf.set(entry, gid)
					for (const m of entry.request.measures) unslicedMeasures.add(m)
				}
			}
			const ordered = definitionOrder(lead.dataset, unslicedMeasures)
			if (ordered.length > 0) {
				const pickedNeedsHelpers = unslicedPicked.some((c) =>
					c.entries.some((e) => e.request.rollupHelpers)
				)
				if (lead.previous && lead.period) {
					addComparisonColumns(
						columns,
						ordered,
						timeFieldOf(lead.dataset, lead.query.time),
						lead.period.start,
						lead.timezone,
						unslicedPicked.some((c) => c.lead.grouped),
						pickedNeedsHelpers
					)
				} else {
					columns.measures(ordered, null)
					columns.currencies(ordered, null)
					if (pickedNeedsHelpers) columns.rollupHelpers(ordered, null)
				}
			}

			for (const { candidate, slice } of slicedPicked) {
				const gid = sets.register(candidate.lead.query.groupBy)
				const currentCount =
					candidate.lead.grouped && slice.current.length > 0
						? columns.countWhere(and(slice.current))
						: null
				const previousCount =
					candidate.lead.grouped && slice.previous
						? columns.countWhere(and(slice.previous))
						: null
				for (const entry of candidate.entries) {
					gidOf.set(entry, gid)
					projections.set(
						entry,
						addSlice(
							columns,
							entry.request.measures,
							slice,
							Boolean(entry.request.rollupHelpers)
						)
					)
					if (candidate.lead.grouped) {
						sliceCounts.set(entry, {
							current: currentCount,
							previous: previousCount
						})
					}
				}
			}

			for (const { slot, lead: req, extra } of absorbedGrouped) {
				const slice = sliceOf(req, extra, span)
				usedGroupedSlots.add(slot)
				const gid = sets.register(req.query.groupBy)
				const currentCount =
					slice.current.length > 0
						? columns.countWhere(and(slice.current))
						: null
				const previousCount = slice.previous
					? columns.countWhere(and(slice.previous))
					: null
				for (const entry of slot) {
					gidOf.set(entry, gid)
					projections.set(
						entry,
						addSlice(
							columns,
							entry.request.measures,
							slice,
							Boolean(entry.request.rollupHelpers)
						)
					)
					sliceCounts.set(entry, {
						current: currentCount,
						previous: previousCount
					})
				}
			}

			const emptyGid = absorbedUngrouped.length > 0 ? sets.register([]) : -1
			for (const { entry, extra } of absorbedUngrouped) {
				const slice = sliceOf(entry.request, extra, span)
				usedUngrouped.add(entry)
				gidOf.set(entry, emptyGid)
				projections.set(entry, addSlice(columns, entry.request.measures, slice))
			}
			if (columns.select.length === groups.select.length) {
				columns.select.push(ROW_COUNT)
			}

			const allEntries = [
				...picked.flatMap((c) => c.entries),
				...absorbedGrouped.flatMap((a) => a.slot),
				...absorbedUngrouped.map((s) => s.entry)
			]
			const hasOpen = openDimSet.size > 0
			const openCap = hasOpen
				? maxOpenLimit < 200
					? Math.min(
							MAX_OPEN_GROUPING_SET_ROWS,
							rowCount + openSetCount * Math.max(maxOpenLimit * 4, 250)
						)
					: MAX_OPEN_GROUPING_SET_ROWS
				: null
			const where = [
				...baseWhere(
					lead.dataset,
					lead.tenant,
					Number.isFinite(span.startMs)
						? {
								time: lead.query.time,
								start: new Date(span.startMs),
								end: new Date(span.endMs),
								timezone: lead.timezone
							}
						: null,
					lead.rowScope
				),
				...anchorFilterNodes
			]
			if (
				bucket.disjunctionGuard !== null &&
				pickedExtras.every((nodes) => nodes.length > 0)
			) {
				const guard = simplifyDisjunction(pickedExtras.map(and))
				if (guard) where.push(guard)
			}
			const deferrableJoins = deferrableRelationTables(lead.dataset)
			const parallelGroupingSets =
				!hasOpen &&
				sets.sets.length >= 2 &&
				productFor(groupDims) <= MAX_PARALLEL_GS_PRODUCT
			const statement = withComment(
				{
					from: lead.dataset.from,
					virtualJoins: [],
					where,
					select: columns.select,
					groupBy: [],
					groupingSets: sets.sets,
					orderBy: [],
					limit: openCap !== null ? openCap + 1 : null,
					now: lead.now,
					...(deferrableJoins.length > 0 && { deferrableJoins }),
					...(parallelGroupingSets && { parallelGroupingSets: true })
				},
				allEntries.some((e) => e.request.commentTags),
				lead.dataset.key,
				allEntries.map((e) => e.request.metric)
			)

			runShared(
				allEntries,
				(signal, trace) =>
					lead
						.execute(statement, signal, trace)
						.then((rows) =>
							expandCurrencyAliases(
								lead.dataset,
								ordered,
								rows,
								Boolean(lead.previous)
							)
						),
				(entry, rows) => {
					if (openCap !== null && rows.length > openCap) {
						return onDispatch(entry.request.dispatch, () =>
							runAlone(entry.request, entry.request.signal, true)
						)
					}
					const gid = gidOf.get(entry)
					const matched = rows.filter(
						(row) => lead.dialect.decodeNumber(row[GROUPING_MASK_ALIAS]) === gid
					)
					const req = entry.request
					const projection = projections.get(entry)
					if (!req.grouped) {
						const row = matched[0] ?? {}
						return [projection ? project(row, projection) : row]
					}
					const counts = sliceCounts.get(entry)
					if (projection && counts) {
						const groupAliases = req.query.groupBy.flatMap((key) => [
							columnAlias.groupKey(key),
							columnAlias.groupLabel(key)
						])
						const out: Row[] = []
						for (const row of matched) {
							if (req.previous) {
								const cc = counts.current
									? (req.dialect.decodeNumber(row[counts.current]) ?? 0)
									: 1
								const pc = counts.previous
									? (req.dialect.decodeNumber(row[counts.previous]) ?? 0)
									: 0
								if (cc <= 0 && pc <= 0) continue
								const projected = project(row, projection)
								for (const ga of groupAliases) {
									if (ga in row) projected[ga] = row[ga]
								}
								projected[GROUPING_CURRENT_COUNT] = cc
								projected[GROUPING_PREVIOUS_COUNT] = pc
								out.push(projected)
							} else {
								if (
									counts.current &&
									(req.dialect.decodeNumber(row[counts.current]) ?? 0) <= 0
								) {
									continue
								}
								const projected = project(row, projection)
								for (const ga of groupAliases) {
									if (ga in row) projected[ga] = row[ga]
								}
								out.push(projected)
							}
						}
						if (req.previous) return out
						return sortRawRows(req.dataset, req.query, out, req.dialect).slice(
							0,
							req.query.limit + 1
						)
					}
					// Compared grouped entries are split + sorted by `splitGroupedComparisonRows`.
					if (req.previous) return matched
					return sortRawRows(
						req.dataset,
						req.query,
						matched,
						req.dialect
					).slice(0, req.query.limit + 1)
				},
				this.dispatchOrigin,
				'grouping_sets'
			)
		}
	}

	/**
	 * Coalesces ungrouped one-pass requests by span containment and filter pushing
	 * (`FILTER (WHERE ...)` / `-If`), never widening the scanned row set, and pivots sibling
	 * clusters differing only on a scalar `EXISTS`-based computed dimension into one `GROUP BY`.
	 */
	private coalesceUngrouped(entries: PendingEntry[]): void {
		const infos = entries.map((entry) => {
			const req = entry.request
			return {
				entry,
				span: spanOf(req),
				joinSig: requestJoinSignature(req),
				filterSet: new Set(req.filterKeys)
			}
		})

		// Widest spans first, then fewest filters first so unfiltered queries anchor clusters.
		const width = (span: Span) => span.endMs - span.startMs
		infos.sort(
			(a, b) =>
				width(b.span) - width(a.span) || a.filterSet.size - b.filterSet.size
		)

		// The filters `cluster` would keep in WHERE with `info` in it, or null if it cannot join.
		const joinedFilters = (
			cluster: UngroupedCluster,
			info: (typeof infos)[number]
		): Set<string> | null => {
			if (cluster.joinSig !== info.joinSig) return null
			if (
				info.span.startMs < cluster.span.startMs ||
				info.span.endMs > cluster.span.endMs
			) {
				return null
			}
			const sameSpan =
				info.span.startMs === cluster.span.startMs &&
				info.span.endMs === cluster.span.endMs
			const common = new Set(
				[...cluster.commonKeys].filter((key) => info.filterSet.has(key))
			)
			// A narrower span joins only with every common filter, so the wider scan never
			// widens to unfiltered rows.
			if (!sameSpan && common.size < cluster.commonKeys.size) return null
			// A filter left out of WHERE moves into FILTER (WHERE ...), where `exists` is costly.
			const members = [...cluster.entries, info.entry]
			return members.some((member) =>
				extraFilters(member.request, common).some(hasExists)
			)
				? null
				: common
		}

		const clusters: UngroupedCluster[] = []
		for (const info of infos) {
			let placed = false
			for (const cluster of clusters) {
				const common = joinedFilters(cluster, info)
				if (!common) continue
				cluster.commonKeys = common
				cluster.entries.push(info.entry)
				placed = true
				break
			}
			if (!placed) {
				clusters.push({
					span: info.span,
					joinSig: info.joinSig,
					commonKeys: info.filterSet,
					entries: [info.entry]
				})
			}
		}

		// Merge contiguous (adjacent or overlapping) finite-span clusters with identical WHERE
		// filters and join footprint (scans zero extra rows and unlocks cross-period EXISTS pivots).
		let mergedUngrouped = true
		while (mergedUngrouped) {
			mergedUngrouped = false
			for (let i = 0; i < clusters.length && !mergedUngrouped; i++) {
				const a = clusters[i]
				if (!a || hasDisjunctionGuard(a.entries, a.commonKeys)) continue
				for (let j = i + 1; j < clusters.length; j++) {
					const b = clusters[j]
					if (!b || hasDisjunctionGuard(b.entries, b.commonKeys)) continue
					if (
						a.joinSig !== b.joinSig ||
						!sameStringSet(a.commonKeys, b.commonKeys) ||
						!spansContiguous(a.span, b.span)
					) {
						continue
					}
					a.span = unionSpans(a.span, b.span)
					a.entries.push(...b.entries)
					clusters.splice(j, 1)
					mergedUngrouped = true
					break
				}
			}
		}

		// Pivot sibling clusters differing only by a single scalar value on the same EXISTS-based
		// computed dimension into one `GROUP BY <dimExpr>` scan so the EXISTS subquery runs once.
		const pivoted = new Set<UngroupedCluster>()
		const pivotGroups = new Map<
			string,
			{
				dimExpr: ExprNode
				sharedKeys: readonly string[]
				members: {
					cluster: UngroupedCluster
					pivotKey: string
					pivotValue: string
				}[]
			}
		>()
		for (const cluster of clusters) {
			const candidate = extractExistsPivot(cluster)
			if (!candidate) continue
			let group = pivotGroups.get(candidate.groupKey)
			if (!group) {
				group = {
					dimExpr: candidate.dimExpr,
					sharedKeys: candidate.sharedKeys,
					members: []
				}
				pivotGroups.set(candidate.groupKey, group)
			}
			group.members.push({
				cluster,
				pivotKey: candidate.pivotKey,
				pivotValue: candidate.pivotValue
			})
		}
		for (const group of pivotGroups.values()) {
			if (group.members.length < 2) continue
			for (const member of group.members) pivoted.add(member.cluster)
			this.runPivotedCluster(group.dimExpr, group.sharedKeys, group.members)
		}

		for (const cluster of clusters) {
			if (pivoted.has(cluster)) continue
			if (cluster.entries.length === 1) {
				runSolo(cluster.entries[0] as PendingEntry)
			} else {
				this.runUngroupedCluster(cluster)
			}
		}
	}

	/**
	 * Executes sibling EXISTS-dimension clusters in a single `GROUP BY <dimExpr>` statement so
	 * Postgres evaluates the correlated EXISTS expression once per row instead of once per KPI.
	 */
	private runPivotedCluster(
		dimExpr: ExprNode,
		sharedKeys: readonly string[],
		members: readonly {
			cluster: UngroupedCluster
			pivotKey: string
			pivotValue: string
		}[]
	): void {
		const firstCluster = members[0]?.cluster
		const anchor = firstCluster?.entries[0]?.request
		if (!firstCluster || !anchor) return
		const { dataset } = anchor
		const { span } = firstCluster

		const where = baseWhere(
			dataset,
			anchor.tenant,
			Number.isFinite(span.startMs)
				? {
						time: anchor.query.time,
						start: new Date(span.startMs),
						end: new Date(span.endMs),
						timezone: anchor.timezone
					}
				: null,
			anchor.rowScope
		)
		for (const key of sharedKeys) {
			const node = anchor.filterNodes[anchor.filterKeys.indexOf(key)]
			if (node) where.push(node)
		}

		const columns = measureColumns(dataset, [
			{ alias: PIVOT_ALIAS, node: dimExpr }
		])
		const allEntries: PendingEntry[] = []
		const entryMeta = new Map<
			PendingEntry,
			{ pivotValue: string; projection: Projection }
		>()
		const entrySlices: {
			entry: PendingEntry
			pivotValue: string
			slice: Slice
		}[] = []
		const measures = new Set<string>()
		for (const { cluster, pivotValue } of members) {
			for (const entry of cluster.entries) {
				allEntries.push(entry)
				const extra = extraFilters(entry.request, cluster.commonKeys)
				entrySlices.push({
					entry,
					pivotValue,
					slice: sliceOf(entry.request, extra, span)
				})
				for (const m of entry.request.measures) measures.add(m)
			}
		}
		for (const item of entrySlices) {
			entryMeta.set(item.entry, {
				pivotValue: item.pivotValue,
				projection: new Map()
			})
		}
		for (const m of definitionOrder(dataset, measures)) {
			for (const { entry, slice } of entrySlices) {
				if (!entry.request.measures.includes(m)) continue
				const meta = entryMeta.get(entry)
				if (!meta) continue
				for (const [alias, col] of addSlice(columns, [m], slice)) {
					meta.projection.set(alias, col)
				}
			}
		}
		if (columns.select.length === 1) columns.select.push(ROW_COUNT)

		const statement = withComment(
			{
				from: dataset.from,
				virtualJoins: [],
				where,
				select: columns.select,
				groupBy: [0],
				orderBy: [],
				limit: null,
				now: anchor.now
			},
			allEntries.some((e) => e.request.commentTags),
			dataset.key,
			allEntries.map((e) => e.request.metric)
		)

		runShared(
			allEntries,
			(signal, trace) => anchor.execute(statement, signal, trace),
			(entry, rows) => {
				const meta = entryMeta.get(entry)
				if (!meta) return [{}]
				const matched = rows.find(
					(r) =>
						r[PIVOT_ALIAS] !== null &&
						r[PIVOT_ALIAS] !== undefined &&
						String(r[PIVOT_ALIAS]) === meta.pivotValue
				)
				return [project(matched ?? {}, meta.projection)]
			},
			this.dispatchOrigin,
			'exists_pivot'
		)
	}

	private runBucketPivotOrSolo(entry: PendingEntry): void {
		if (!this.tryRunBucketPivot([entry])) runSolo(entry)
	}

	/**
	 * Executes an exact-match broad-tenant open-dimension time-series slot (4..62 day/week/month
	 * buckets, simple `count`/`sum`/`min`/`max` measures) as a compact `BucketPivot` scan grouped
	 * solely by the non-time dimensions, expanding the dense per-group bucket vectors in JS.
	 */
	private tryRunBucketPivot(entries: PendingEntry[]): boolean {
		const first = entries[0]?.request
		if (
			!first?.grouped ||
			first.explicitGroupingSets ||
			first.previous !== null ||
			!first.period ||
			hasManyToMany(first) ||
			!first.dialect.capabilities?.bucketDistinctBitmask
		) {
			return false
		}
		if (entries.some((e) => e.request.rollupHelpers)) return false
		const broad =
			first.tenant === allTenants ||
			(Array.isArray(first.tenant) && first.tenant.length > 5)
		if (!broad) return false

		const timeBucketDims = first.query.groupBy.filter(
			(d) => first.dataset.dimensions[d]?.kind === 'timeBucket'
		)
		if (timeBucketDims.length !== 1) return false
		const bucketDimKey = timeBucketDims[0] as string
		const bucketDim = first.dataset.dimensions[bucketDimKey]
		if (
			bucketDim?.kind !== 'timeBucket' ||
			bucketDim.time !== first.query.time ||
			(bucketDim.unit !== 'day' &&
				bucketDim.unit !== 'week' &&
				bucketDim.unit !== 'month')
		) {
			return false
		}
		const unit = bucketDim.unit
		const otherDims = first.query.groupBy.filter((d) => d !== bucketDimKey)
		if (otherDims.length === 0) return false
		if (
			openDimensionsOf(first.dataset, otherDims, first.period, first.query.time)
				.length === 0
		) {
			return false
		}
		let maxLimit = first.query.limit
		const measureSet = new Set<string>()
		for (const { request } of entries) {
			if (request.query.limit < 500) return false
			maxLimit = Math.max(maxLimit, request.query.limit)
			for (const m of request.measures) measureSet.add(m)
		}
		const measures = definitionOrder(first.dataset, measureSet)
		if (measures.length === 0 || measures.length > 3) return false
		if (
			first.dataset.currencyColumn &&
			moneyLeafMeasures(first.dataset, measures).length > 0
		) {
			return false
		}

		const pivotMeasures: BucketPivot['measures'][number][] = []
		for (const m of measures) {
			const node = measureNode(first.dataset, m)
			if (
				node.kind !== 'aggregate' ||
				(node.fn !== 'count' &&
					node.fn !== 'sum' &&
					node.fn !== 'min' &&
					node.fn !== 'max') ||
				(node.where && hasExists(node.where))
			) {
				return false
			}
			pivotMeasures.push({
				alias: columnAlias.measure(m),
				fn: node.fn,
				arg: node.arg,
				where: node.where
			})
		}

		const field = timeFieldOf(first.dataset, bucketDim.time)
		const zone = fieldZone(field, first.timezone)
		const starts = bucketStarts(first.period.from, first.period.to, unit, zone)
		if (
			starts.length < 4 ||
			starts.length > MAX_BITMASK_BUCKETS ||
			pivotMeasures.length * starts.length > 128
		) {
			return false
		}

		const dateOnly = field.columnType === 'date'
		const buckets: { start: Date | string; end: Date | string }[] = []
		for (const key of starts) {
			const bounds = bucketBounds(key, unit, zone)
			const startAt = bounds[0]?.at
			const endAt = bounds[1]?.at
			if (!startAt || !endAt) return false
			buckets.push(
				dateOnly
					? { start: localDate(startAt, zone), end: localDate(endAt, zone) }
					: { start: startAt, end: endAt }
			)
		}

		const groups = groupColumns(first.dataset, otherDims, first.timezone)
		const deferrableJoins = deferrableRelationTables(first.dataset)
		const where = [
			...baseWhere(
				first.dataset,
				first.tenant,
				{
					time: first.query.time,
					start: first.period.start,
					end: first.period.end,
					timezone: first.timezone
				},
				first.rowScope
			),
			...first.filterNodes
		]
		const statement = withComment(
			{
				from: first.dataset.from,
				virtualJoins: groups.virtualJoins,
				where,
				select: groups.select,
				groupBy: groups.select.map((_, i) => i),
				orderBy: [],
				limit: maxLimit + 1,
				now: first.now,
				...(deferrableJoins.length > 0 && { deferrableJoins }),
				bucketPivot: {
					unit,
					timeExpr: field.column,
					timezone: zone,
					...(dateOnly && { dateOnly: true }),
					firstBucket: starts[0] as string,
					buckets,
					presenceAlias: BITMASK_PRESENCE_ALIAS,
					measures: pivotMeasures
				}
			},
			entries.some((e) => e.request.commentTags),
			first.dataset.key,
			entries.map((e) => e.request.metric)
		)

		const bucketKeyAlias = columnAlias.groupKey(bucketDimKey)
		const otherGroupAliases = otherDims.flatMap((key) => [
			columnAlias.groupKey(key),
			columnAlias.groupLabel(key)
		])
		const bitMasks = Array.from(
			{ length: starts.length },
			(_, k) => 1n << BigInt(k)
		)
		const otherSortQuery: NormalizedQuery = {
			...first.query,
			groupBy: otherDims,
			sort: { by: otherDims[0] as string, direction: 'asc' }
		}

		let expandedCache: Row[] | null = null
		const expandRows = (rows: readonly Row[]): Row[] => {
			if (expandedCache) return expandedCache
			// Sort the compact non-time groups once (`~400` rows) and emit buckets outer ×
			// groups inner so the expanded rows are already ordered by `(bucket ASC, ...otherDims ASC)`.
			const sortedGroups = sortRawRows(
				first.dataset,
				otherSortQuery,
				[...rows],
				first.dialect
			)
			const prepared: {
				row: Row
				presMask: bigint
				parsed: string[][]
			}[] = []
			for (let i = 0; i < sortedGroups.length; i++) {
				const row = sortedGroups[i] as Row
				const rawPres = row[BITMASK_PRESENCE_ALIAS]
				if (rawPres === null || rawPres === undefined) continue
				const presMask = BigInt(rawPres as string | number | bigint)
				if (presMask === 0n) continue
				const parsed = new Array<string[]>(pivotMeasures.length)
				for (let mi = 0; mi < pivotMeasures.length; mi++) {
					const pm = pivotMeasures[mi] as BucketPivot['measures'][number]
					const raw = row[pm.alias]
					parsed[mi] =
						raw === null || raw === undefined || raw === ''
							? []
							: String(raw).split(',')
				}
				prepared.push({ row, presMask, parsed })
			}
			const out: Row[] = []
			const gLen = otherGroupAliases.length
			const mLen = pivotMeasures.length
			for (let k = 0; k < starts.length; k++) {
				const mask = bitMasks[k] as bigint
				const bucketVal = starts[k]
				for (let i = 0; i < prepared.length; i++) {
					const prep = prepared[i] as (typeof prepared)[number]
					if ((prep.presMask & mask) === 0n) continue
					const src = prep.row
					const item: Row = { [bucketKeyAlias]: bucketVal }
					for (let g = 0; g < gLen; g++) {
						const ga = otherGroupAliases[g] as string
						if (ga in src) item[ga] = src[ga]
					}
					for (let mi = 0; mi < mLen; mi++) {
						const pm = pivotMeasures[mi] as BucketPivot['measures'][number]
						const tok = prep.parsed[mi]?.[k] ?? ''
						item[pm.alias] =
							tok === '' ? (pm.fn === 'count' ? 0 : null) : Number(tok)
					}
					out.push(item)
				}
			}
			expandedCache = out
			return out
		}

		const exclusive = entries.length === 1
		runShared(
			entries,
			(signal, trace) => first.execute(statement, signal, trace),
			(entry, rows) => {
				if (rows.length > maxLimit) {
					return onDispatch(entry.request.dispatch, () =>
						runAlone(entry.request, entry.request.signal, true)
					)
				}
				const req = entry.request
				const expanded = expandRows(rows)
				const sort = resolvedSort(req.dataset, req.query)
				const reqOtherDims = req.query.groupBy.filter((d) => d !== bucketDimKey)
				const sameOtherDimsOrder =
					otherDims.length === 1 ||
					(reqOtherDims.length === otherDims.length &&
						reqOtherDims.every((d, i) => d === otherDims[i]))
				const alreadyOrdered =
					sort.by === bucketDimKey &&
					sort.direction === 'asc' &&
					sameOtherDimsOrder
				if (req.skipSort) {
					const sliced =
						expanded.length > req.query.limit + 1
							? expanded.slice(0, req.query.limit + 1)
							: expanded
					if (alreadyOrdered) preSortedBucketRows.add(sliced)
					if (exclusive) ownedPivotRows.add(sliced)
					return sliced
				}
				if (alreadyOrdered) {
					return expanded.length > req.query.limit + 1
						? expanded.slice(0, req.query.limit + 1)
						: exclusive
							? expanded
							: [...expanded]
				}
				return sortRawRows(
					req.dataset,
					req.query,
					[...expanded],
					req.dialect
				).slice(0, req.query.limit + 1)
			},
			this.dispatchOrigin,
			'grouped'
		)
		return true
	}

	private runUngroupedCluster(
		{ span, commonKeys, entries }: UngroupedCluster,
		strategy: StatementStrategy = 'ungrouped'
	): void {
		const anchor = entries[0]?.request
		if (!anchor) return
		const { dataset } = anchor
		const where = baseWhere(
			dataset,
			anchor.tenant,
			Number.isFinite(span.startMs)
				? {
						time: anchor.query.time,
						start: new Date(span.startMs),
						end: new Date(span.endMs),
						timezone: anchor.timezone
					}
				: null,
			anchor.rowScope
		)

		// Filters every request shares go into WHERE.
		for (const key of [...commonKeys].sort()) {
			const node = anchor.filterNodes[anchor.filterKeys.indexOf(key)]
			if (node) where.push(node)
		}
		// When every request has filters of its own, WHERE still skips rows that match none.
		const extras = entries.map((entry) =>
			extraFilters(entry.request, commonKeys)
		)
		if (extras.every((nodes) => nodes.length > 0)) {
			const guard = simplifyDisjunction(extras.map(and))
			if (guard) where.push(guard)
		}

		// Measures in definition order across the cluster, whichever request came first.
		const columns = measureColumns(dataset)
		const bitmasks = createBitmaskCollector()
		const slices = entries.map((entry, i) =>
			sliceOf(entry.request, extras[i] ?? [], span)
		)
		const projections = entries.map((): Projection => new Map())
		const measures = new Set(entries.flatMap((entry) => entry.request.measures))
		for (const m of definitionOrder(dataset, measures)) {
			entries.forEach((entry, i) => {
				const slice = slices[i]
				const projection = projections[i]
				if (!slice || !projection || !entry.request.measures.includes(m)) return
				for (const [alias, column] of addSlice(columns, [m], slice)) {
					projection.set(alias, column)
				}
			})
		}
		entries.forEach((entry, i) => {
			const slice = slices[i]
			const projection = projections[i]
			if (slice && projection) bitmasks.add(entry.request, slice, projection)
		})
		if (columns.select.length === 0) columns.select.push(ROW_COUNT)

		const statement = withComment(
			{
				from: dataset.from,
				virtualJoins: [],
				where,
				select: columns.select,
				groupBy: [],
				orderBy: [],
				limit: null,
				now: anchor.now,
				...bitmasks.finish()
			},
			entries.some((e) => e.request.commentTags),
			dataset.key,
			entries.map((e) => e.request.metric)
		)

		runShared(
			entries,
			(signal, trace) => anchor.execute(statement, signal, trace),
			(entry, rows) => [
				project(rows[0] ?? {}, projections[entries.indexOf(entry)] ?? new Map())
			],
			this.dispatchOrigin,
			strategy
		)
	}
}

type UngroupedCluster = {
	span: Span
	joinSig: string
	commonKeys: ReadonlySet<string>
	entries: PendingEntry[]
}

function spansContiguous(a: Span, b: Span): boolean {
	return (
		Number.isFinite(a.startMs) &&
		Number.isFinite(a.endMs) &&
		Number.isFinite(b.startMs) &&
		Number.isFinite(b.endMs) &&
		a.startMs <= b.endMs &&
		b.startMs <= a.endMs
	)
}

function unionSpans(a: Span, b: Span): Span {
	return {
		startMs: Math.min(a.startMs, b.startMs),
		endMs: Math.max(a.endMs, b.endMs)
	}
}

function sameStringSet(
	a: ReadonlySet<string>,
	b: ReadonlySet<string>
): boolean {
	if (a.size !== b.size) return false
	for (const item of a) if (!b.has(item)) return false
	return true
}

function hasDisjunctionGuard(
	entries: readonly PendingEntry[],
	commonKeys: ReadonlySet<string>
): boolean {
	return (
		entries.length > 0 &&
		entries.every((entry) => extraFilters(entry.request, commonKeys).length > 0)
	)
}

function syntheticPeriodForSpan(
	span: Span,
	lead: BatchRequest
): ResolvedPeriod | null {
	if (!Number.isFinite(span.startMs) || !Number.isFinite(span.endMs)) {
		return null
	}
	const start = new Date(span.startMs)
	const end = new Date(span.endMs)
	const inclusiveEnd = new Date(Math.max(span.startMs, span.endMs - 1))
	return {
		from: localDate(start, lead.timezone),
		to: localDate(inclusiveEnd, lead.timezone),
		start,
		end,
		days: Math.max(1, Math.round((span.endMs - span.startMs) / 86_400_000)),
		timezone: lead.timezone
	}
}

/**
 * Packs entries into sub-clusters whose union of grouping SQL columns fits within
 * `MAX_GROUPING_SET_COLUMNS` (preventing 32-bit `GROUPING(...)` bitmask overflow).
 */
function packByGroupingColumns(
	entries: readonly PendingEntry[]
): PendingEntry[][] {
	const subClusters: PendingEntry[][] = []
	const subDimCols: { dims: string[]; cols: number }[] = []

	for (const entry of entries) {
		const req = entry.request
		const entryDims = allGroupDimsOf(req)
		let placed = false
		for (let i = 0; i < subClusters.length; i++) {
			const meta = subDimCols[i] as { dims: string[]; cols: number }
			const added = entryDims.filter((d) => !meta.dims.includes(d))
			const addedCols = groupColumns(req.dataset, added, req.timezone).select
				.length
			if (meta.cols + addedCols <= MAX_GROUPING_SET_COLUMNS) {
				meta.dims.push(...added)
				meta.cols += addedCols
				subClusters[i]?.push(entry)
				placed = true
				break
			}
		}
		if (!placed) {
			const cols = groupColumns(req.dataset, entryDims, req.timezone).select
				.length
			subClusters.push([entry])
			subDimCols.push({ dims: [...entryDims], cols })
		}
	}
	return subClusters
}

/**
 * Join signature excluding proven to-one `LEFT JOIN`s that are only pulled in by `groupBy`
 * (and therefore preserve row count and multiplicity of the base scan).
 */
function baseJoinSignature(req: BatchRequest): string {
	const deferrable = new Set(deferrableRelationTables(req.dataset))
	const nodes: ExprNode[] = [
		...req.filterNodes,
		...req.measures.map((m) => measureNode(req.dataset, m))
	]
	if (req.rowScope) nodes.push(req.rowScope)
	if (req.dataset.scope) nodes.push(req.dataset.scope)
	if (req.dataset.tenantColumn) nodes.push(req.dataset.tenantColumn)
	if (req.bucketBitmask) {
		nodes.push(req.bucketBitmask.distinctArg)
		for (const spec of req.bucketBitmask.specs) {
			nodes.push(spec.timeExpr)
			if (spec.where) nodes.push(spec.where)
		}
	}
	if (
		req.dataset.currencyColumn &&
		moneyLeafMeasures(req.dataset, req.measures).length > 0
	) {
		nodes.push(req.dataset.currencyColumn)
	}
	const where = [
		...baseWhere(req.dataset, req.tenant, null, req.rowScope),
		...req.filterNodes
	]
	const baseJoins = collectJoins(nodes, req.dataset.from, [], where)
	const neededKeys = new Set(baseJoins.map((j) => canonicalTableRef(j.table)))
	return requestJoinList(req)
		.filter((j) => {
			if (j.type !== 'left' || neededKeys.has(j.key)) return true
			return ![...deferrable].some((t) => canonicalTableRef(t) === j.key)
		})
		.map((j) => `${j.type}:${j.key}`)
		.sort()
		.join('|')
}

function allGroupDimsOf(req: BatchRequest): string[] {
	if (req.explicitGroupingSets) {
		const dims: string[] = []
		for (const set of req.explicitGroupingSets.sets) {
			for (const d of set) if (!dims.includes(d)) dims.push(d)
		}
		return dims
	}
	return req.grouped ? [...req.query.groupBy] : []
}

function singleDistinctArgOf(req: BatchRequest): ExprNode | null {
	if (req.bucketBitmask) return req.bucketBitmask.distinctArg
	let found: ExprNode | null = null
	let foundKey: string | null = null
	let ok = true
	for (const m of req.measures) {
		walk(measureNode(req.dataset, m), (node) => {
			if (!ok || node.kind !== 'aggregate') return
			if (node.fn !== 'countDistinct' && node.fn !== 'approxCountDistinct') {
				return
			}
			if (!node.arg) {
				ok = false
				return
			}
			const key = canonicalJson(node.arg)
			if (foundKey === null) {
				foundKey = key
				found = node.arg
			} else if (foundKey !== key) {
				ok = false
			}
		})
	}
	return ok ? found : null
}

function nonFdGroupDimsOf(req: BatchRequest, distinctArg: ExprNode): string[] {
	const dims = allGroupDimsOf(req)
	if (dims.length === 0) return []
	const groups = groupColumns(req.dataset, dims, req.timezone)
	const where = [
		...baseWhere(req.dataset, req.tenant, null, req.rowScope),
		...req.filterNodes
	]
	const joins = collectJoins(
		[
			distinctArg,
			...req.filterNodes,
			...groups.select.map((s) => s.node),
			...req.measures.map((m) => measureNode(req.dataset, m))
		],
		req.dataset.from,
		groups.virtualJoins,
		where
	)
	const fdTables = distinctDependentTableSet(
		joins,
		deferrableRelationTables(req.dataset),
		distinctArg
	)
	if (fdTables.size === 0) return [...dims].sort()
	const nonFd: string[] = []
	for (const dim of dims) {
		const cols = groupColumns(req.dataset, [dim], req.timezone).select
		let allFd = cols.length > 0
		for (const item of cols) {
			let hasCol = false
			walk(item.node, (inner) => {
				if (inner.kind === 'exists') allFd = false
				else if (inner.kind === 'column') {
					hasCol = true
					if (!fdTables.has(inner.table)) allFd = false
				}
			})
			if (!hasCol) allFd = false
		}
		if (!allFd) nonFd.push(dim)
	}
	return nonFd.sort()
}

function spansOverlap(a: Span, b: Span): boolean {
	return (
		Number.isFinite(a.startMs) &&
		Number.isFinite(a.endMs) &&
		Number.isFinite(b.startMs) &&
		Number.isFinite(b.endMs) &&
		a.startMs < b.endMs &&
		b.startMs < a.endMs
	)
}

function clusterContiguousEntries(
	entries: PendingEntry[],
	maxDisjointSpanMs = Number.POSITIVE_INFINITY
): { span: Span; entries: PendingEntry[] }[] {
	const clusters: { span: Span; entries: PendingEntry[] }[] = entries.map(
		(entry) => ({
			span: spanOf(entry.request),
			entries: [entry]
		})
	)
	const mergePass = (canMerge: (a: Span, b: Span) => boolean): void => {
		let merged = true
		while (merged) {
			merged = false
			for (let i = 0; i < clusters.length && !merged; i++) {
				const a = clusters[i]
				if (!a) continue
				for (let j = i + 1; j < clusters.length; j++) {
					const b = clusters[j]
					if (!b) continue
					if (!canMerge(a.span, b.span)) continue
					a.span = unionSpans(a.span, b.span)
					a.entries.push(...b.entries)
					clusters.splice(j, 1)
					merged = true
					break
				}
			}
		}
	}
	// Pass 1: always merge identical infinite spans and strictly overlapping finite spans.
	mergePass(
		(a, b) =>
			(a.startMs === b.startMs && a.endMs === b.endMs) || spansOverlap(a, b)
	)
	// Pass 2: merge disjoint touching spans only within `maxDisjointSpanMs`.
	if (maxDisjointSpanMs > 0) {
		mergePass((a, b) => {
			if (!spansContiguous(a, b)) return false
			const u = unionSpans(a, b)
			return u.endMs - u.startMs <= maxDisjointSpanMs
		})
	}
	return clusters
}

/**
 * Extracts a single-value positive `IN` filter over an `EXISTS`-bearing expression from a
 * cluster's shared filters so sibling clusters over other values of the same expression can
 * pivot into one `GROUP BY <expr>` scan.
 */
function extractExistsPivot(cluster: UngroupedCluster): {
	groupKey: string
	dimExpr: ExprNode
	pivotKey: string
	pivotValue: string
	sharedKeys: string[]
} | null {
	const anchor = cluster.entries[0]?.request
	if (!anchor?.dialect.capabilities?.pivotExistsFilters) return null
	let found: {
		pivotKey: string
		dimExpr: ExprNode
		pivotValue: string
	} | null = null
	for (const key of cluster.commonKeys) {
		const idx = anchor.filterKeys.indexOf(key)
		const node = idx >= 0 ? anchor.filterNodes[idx] : undefined
		if (!node || !hasExists(node)) continue
		if (
			node.kind === 'in' &&
			!node.negated &&
			node.values.length === 1 &&
			node.values[0]?.kind === 'param' &&
			(typeof node.values[0].value === 'string' ||
				typeof node.values[0].value === 'number') &&
			hasExists(node.item)
		) {
			if (found) return null // Ambiguous: multiple EXISTS-based scalar filters.
			found = {
				pivotKey: key,
				dimExpr: node.item,
				pivotValue: String(node.values[0].value)
			}
		}
	}
	if (!found) return null
	const sharedKeys = [...cluster.commonKeys]
		.filter((k) => k !== found.pivotKey)
		.sort()
	const groupKey = JSON.stringify([
		cluster.span.startMs,
		cluster.span.endMs,
		cluster.joinSig,
		canonicalJson(found.dimExpr),
		sharedKeys
	])
	return {
		groupKey,
		dimExpr: found.dimExpr,
		pivotKey: found.pivotKey,
		pivotValue: found.pivotValue,
		sharedKeys
	}
}

function hasManyToMany({ dataset, query }: BatchRequest): boolean {
	return query.groupBy.some(
		(key) => dataset.dimensions[key]?.kind === 'manyToMany'
	)
}

/** The most groups grouped `req` returns over both its periods, and over either one. */
function groupBounds({ dataset, query, period, previous }: BatchRequest): {
	total: number
	perPeriod: number
} {
	const groupsIn = (target: ResolvedPeriod | null) =>
		maxPossibleGroups(dataset, query.groupBy, target, query.time)
	const current = groupsIn(period)
	const before = previous ? groupsIn(previous) : 0
	// A time series has other buckets in each period; other groups recur in both.
	const series = query.groupBy.some(
		(key) => dataset.dimensions[key]?.kind === 'timeBucket'
	)
	return {
		total: series ? current + before : current,
		perPeriod: Math.max(current, before)
	}
}

function definitionOrder(
	dataset: AnyDataset,
	measures: ReadonlySet<string>
): string[] {
	return Object.keys(dataset.measures).filter((key) => measures.has(key))
}

/**
 * Combines sibling extra filter predicates into a WHERE guard. When every branch is a positive
 * `IN` on the exact same column (e.g. `status IN ('PAID')` OR `status IN ('REFUNDED')`),
 * collapses them into a single `status IN ('PAID', 'REFUNDED')` for clean index usage.
 */
function simplifyDisjunction(predicates: readonly ExprNode[]): ExprNode | null {
	if (predicates.length === 0) return null
	const unique = new Map<string, ExprNode>()
	for (const p of predicates) unique.set(canonicalJson(p), p)
	const items = [...unique.values()]
	if (items.length === 1) return items[0] ?? null

	const first = items[0]
	if (first?.kind === 'in' && !first.negated && first.item.kind === 'column') {
		const target = first.item
		if (
			items.every(
				(item) =>
					item.kind === 'in' &&
					!item.negated &&
					item.item.kind === 'column' &&
					item.item.table === target.table &&
					item.item.column === target.column
			)
		) {
			const mergedValues = new Map<string, ExprNode>()
			for (const item of items) {
				if (item.kind !== 'in') continue
				for (const val of item.values) mergedValues.set(canonicalJson(val), val)
			}
			return {
				kind: 'in',
				item: target,
				values: [...mergedValues.values()],
				negated: false
			}
		}
	}

	return { kind: 'logical', op: 'or', items }
}

/** Open (unbounded-cardinality) dimensions in `groupBy` for `period`. */
function openDimensionsOf(
	dataset: AnyDataset,
	groupBy: readonly string[],
	period: ResolvedPeriod | null,
	time?: string
): string[] {
	const open: string[] = []
	for (const dim of groupBy) {
		if (!Number.isFinite(maxPossibleGroups(dataset, [dim], period, time))) {
			open.push(dim)
		}
	}
	return open
}

/** True when any grouping expression for `dims` contains a correlated `EXISTS`. */
function groupDimsHaveExists(
	dataset: AnyDataset,
	dims: readonly string[],
	timezone: string
): boolean {
	return groupColumns(dataset, dims, timezone).select.some((item) =>
		hasExists(item.node)
	)
}

/**
 * Canonical predicate keys of non-`EXISTS` top-level `AND` conjuncts present in EVERY SQL
 * aggregate's `where` clause across an ungrouped request's measures.
 */
function commonMeasurePredicateKeys(req: BatchRequest): Set<string> {
	if (req.grouped || req.measures.length === 0) return new Set()
	if (
		req.dataset.currencyColumn &&
		moneyLeafMeasures(req.dataset, req.measures).length > 0
	) {
		return new Set()
	}
	let common: Set<string> | null = null
	let sawAggregate = false
	for (const m of req.measures) {
		walk(measureNode(req.dataset, m), (node) => {
			if (node.kind !== 'aggregate') return
			sawAggregate = true
			if (!node.where) {
				common = new Set()
				return
			}
			const mine = new Set<string>()
			for (const c of flattenAndConjuncts([node.where])) {
				if (hasExists(c)) continue
				mine.add(canonicalPredicateKey(c))
			}
			if (common === null) {
				common = mine
			} else {
				for (const k of [...common]) {
					if (!mine.has(k)) common.delete(k)
				}
			}
		})
	}
	return sawAggregate && common ? common : new Set()
}

/** What planning `req` again needs: its filters already hold their resolved keys. */
export function requestContext(req: BatchRequest): PlanContext {
	return {
		tenant: req.tenant,
		timezone: req.timezone,
		period: req.period,
		now: req.now,
		resolvedValues: new Map(),
		rowScope: req.rowScope
	}
}

/** The statement of `req` over `measures` alone, at `limit` rather than its own. */
export function plannedStatement(
	req: BatchRequest,
	measures: readonly string[],
	limit = req.query.limit,
	includeRollupHelpers = Boolean(req.rollupHelpers)
): SelectStatement {
	const context = requestContext(req)
	const query: NormalizedQuery = {
		...req.query,
		measures: [...measures],
		limit,
		totals: includeRollupHelpers || req.query.totals
	}
	return req.previous && req.period
		? planComparison(
				req.dataset,
				query,
				{ ...context, period: req.period },
				req.previous
			)
		: planQuery(req.dataset, query, context, req.grouped)
}

/** Splits `entry` into one request per list of measures, resolving it with their rows merged. */
function splitEntry(
	entry: PendingEntry,
	parts: readonly (readonly string[])[]
): PendingEntry[] {
	const req = entry.request
	// The halves listen for the abort themselves once they run.
	detach(entry)
	const results: (readonly Row[] | undefined)[] = parts.map(() => undefined)
	let failed = false
	return parts.map((measures, i) => ({
		request: {
			...req,
			measures,
			alone: () => plannedStatement(req, measures)
		},
		resolve: (rows) => {
			results[i] = rows
			if (failed || results.some((r) => r === undefined)) return
			entry.resolve([Object.assign({}, ...results.map((r) => r?.[0]))])
		},
		reject: (error) => {
			if (failed) return
			failed = true
			entry.reject(error)
		},
		aborted: entry.aborted
	}))
}

const BITMASK_PRESENCE_ALIAS = '__bm_pres'
const MAX_BITMASK_BUCKETS = 62
/** Tracks row arrays already ordered by `(bucketDim ASC, ...otherDims ASC NULLS LAST)`. */
const preSortedBucketRows = new WeakSet<readonly Row[]>()
/** Tracks exclusively-owned freshly allocated row arrays safe for in-place measure attachment. */
const ownedPivotRows = new WeakSet<readonly Row[]>()

function createBitmaskCollector() {
	const items: {
		bm: BucketDistinctBitmask
		gids: Set<number> | null
	}[] = []
	const byKey = new Map<string, number>()
	let distinctArg: ExprNode | undefined

	return {
		add(
			req: BatchRequest,
			slice: Slice,
			projection: Projection,
			gid?: number
		): void {
			const bb = req.bucketBitmask
			if (!bb) return
			if (!distinctArg) distinctArg = bb.distinctArg
			for (const spec of bb.specs) {
				const conds = [...slice.current, ...(spec.where ? [spec.where] : [])]
				const where = conds.length > 0 ? and(conds) : null
				const dedupKey = JSON.stringify([
					spec.unit,
					canonicalJson(spec.timeExpr),
					spec.timezone,
					spec.dateOnly,
					spec.firstBucket,
					spec.bucketCount,
					where ? canonicalJson(where) : null,
					Boolean(spec.presenceOnly)
				])
				let idx = byKey.get(dedupKey)
				if (idx === undefined) {
					const alias = `__bm_${items.length}`
					idx = items.length
					byKey.set(dedupKey, idx)
					items.push({
						bm: {
							alias,
							unit: spec.unit,
							timeExpr: spec.timeExpr,
							timezone: spec.timezone,
							...(spec.dateOnly && { dateOnly: true }),
							firstBucket: spec.firstBucket,
							bucketCount: spec.bucketCount,
							where,
							...(spec.presenceOnly && { presenceOnly: true })
						},
						gids: gid !== undefined ? new Set([gid]) : null
					})
				} else if (gid !== undefined) {
					items[idx]?.gids?.add(gid)
				}
				const item = items[idx]
				if (item) projection.set(spec.alias, item.bm.alias)
			}
		},
		finish(): {
			bucketBitmasks?: BucketDistinctBitmask[]
			bucketBitmaskDistinctArg?: ExprNode
		} {
			if (items.length === 0) return {}
			return {
				bucketBitmasks: items.map(({ bm, gids }) =>
					gids && gids.size > 0
						? { ...bm, onlyGids: [...gids].sort((a, b) => a - b) }
						: bm
				),
				...(distinctArg && { bucketBitmaskDistinctArg: distinctArg })
			}
		}
	}
}

function encodeFdValue(value: unknown): string {
	if (value === null || value === undefined) return '\u0000'
	return typeof value === 'number' ? `n:${value}` : `s:${String(value)}`
}

function makeFdKeyFn(fdDims: readonly string[]): (row: Row) => unknown {
	if (fdDims.length === 0) return () => ''
	const aliases = fdDims.map((dim) => columnAlias.groupKey(dim))
	if (aliases.length === 1) {
		const alias = aliases[0] as string
		return (row) => {
			const v = row[alias]
			return v === undefined ? null : v
		}
	}
	return (row) =>
		aliases.map((alias) => encodeFdValue(row[alias])).join('\u0001')
}

function parseBitmaskCounts(raw: unknown): number[] {
	if (raw === null || raw === undefined || raw === '') return []
	return String(raw).split(',').map(Number)
}

/**
 * Decomposes a broad-tenant time-bucketed `count(DISTINCT ...)` query (2..62 day/week/month
 * buckets, all other grouped dims functionally determined by the distinct key) into:
 * - Half A (optional): one-pass measures alone (parallelizable 1-pass scan, deferred leaf joins);
 * - Half B: pure-FD `bucketBitmask` half (`GROUP BY __dk` with inner 64-bit `bit_or`), which
 *   piggybacks onto sibling KPI/pivot/group distinct scans in `coalesceDistinctPool`.
 */
function tryDecomposeBucketBitmask(
	entry: PendingEntry
): { halfA: PendingEntry | null; halfB: PendingEntry } | null {
	const req = entry.request
	if (
		!req.grouped ||
		req.explicitGroupingSets ||
		req.previous !== null ||
		!req.period ||
		req.rollupHelpers ||
		hasManyToMany(req) ||
		!req.dialect.capabilities?.bucketDistinctBitmask ||
		!req.dialect.capabilities?.hashCountDistinct ||
		!req.dialect.capabilities?.groupingSets
	) {
		return null
	}
	const broad =
		req.tenant === allTenants ||
		(Array.isArray(req.tenant) && req.tenant.length > 5)
	if (!broad) return null
	if (!multiPassSignature(req).startsWith('distinct:')) return null
	const distinctArg = singleDistinctArgOf(req)
	if (!distinctArg) return null

	const onePassMeasures: string[] = []
	const distinctMeasures: { key: string; where: ExprNode | null }[] = []
	for (const m of req.measures) {
		if (isOnePass(req.dataset, m, req.dialect)) {
			onePassMeasures.push(m)
			continue
		}
		const node = measureNode(req.dataset, m)
		if (
			node.kind !== 'aggregate' ||
			(node.fn !== 'countDistinct' && node.fn !== 'approxCountDistinct') ||
			!node.arg ||
			node.maxKeys !== undefined ||
			(node.where && hasExists(node.where))
		) {
			return null
		}
		distinctMeasures.push({ key: m, where: node.where })
	}
	if (distinctMeasures.length === 0) return null
	if (
		req.dataset.currencyColumn &&
		moneyLeafMeasures(
			req.dataset,
			distinctMeasures.map((d) => d.key)
		).length > 0
	) {
		return null
	}

	const nonFdDims = nonFdGroupDimsOf(req, distinctArg)
	if (nonFdDims.length !== 1) return null
	const bucketDimKey = nonFdDims[0] as string
	const bucketDim = req.dataset.dimensions[bucketDimKey]
	if (
		bucketDim?.kind !== 'timeBucket' ||
		bucketDim.time !== req.query.time ||
		(bucketDim.unit !== 'day' &&
			bucketDim.unit !== 'week' &&
			bucketDim.unit !== 'month')
	) {
		return null
	}

	const fdDims = req.query.groupBy.filter((d) => d !== bucketDimKey)
	if (
		openDimensionsOf(req.dataset, fdDims, req.period, req.query.time).length >
			0 &&
		req.query.limit < 500
	) {
		return null
	}

	const unit = bucketDim.unit
	const field = timeFieldOf(req.dataset, bucketDim.time)
	const zone = fieldZone(field, req.timezone)
	const starts = bucketStarts(req.period.from, req.period.to, unit, zone)
	if (starts.length < 2 || starts.length > MAX_BITMASK_BUCKETS) return null

	const firstBucket = starts[0] as string
	const dateOnly = field.columnType === 'date'
	const measureSpecs: BucketBitmaskSpec[] = distinctMeasures.map(
		({ key, where }) => ({
			alias: columnAlias.measure(key),
			unit,
			timeExpr: field.column,
			timezone: zone,
			dateOnly,
			firstBucket,
			bucketCount: starts.length,
			where
		})
	)
	const specs: BucketBitmaskSpec[] =
		onePassMeasures.length > 0
			? measureSpecs
			: [
					...measureSpecs,
					{
						alias: BITMASK_PRESENCE_ALIAS,
						unit,
						timeExpr: field.column,
						timezone: zone,
						dateOnly,
						firstBucket,
						bucketCount: starts.length,
						where: null,
						presenceOnly: true
					}
				]

	const halfBReq: BatchRequest = {
		...req,
		query: {
			...req.query,
			groupBy: fdDims,
			measures: [],
			sort: null
		},
		grouped: fdDims.length > 0,
		measures: [],
		bucketBitmask: { distinctArg, specs },
		alone: () => {
			const groups = groupColumns(req.dataset, fdDims, req.timezone)
			const deferrableJoins = deferrableRelationTables(req.dataset)
			const where = [
				...baseWhere(
					req.dataset,
					req.tenant,
					req.period
						? {
								time: req.query.time,
								start: req.period.start,
								end: req.period.end,
								timezone: req.timezone
							}
						: null,
					req.rowScope
				),
				...req.filterNodes
			]
			return {
				from: req.dataset.from,
				virtualJoins: groups.virtualJoins,
				where,
				select: groups.select,
				groupBy: groups.select.map((_, i) => i),
				orderBy: [],
				limit: fdDims.length > 0 ? req.query.limit + 1 : null,
				now: req.now,
				...(deferrableJoins.length > 0 && { deferrableJoins }),
				bucketBitmaskDistinctArg: distinctArg,
				bucketBitmasks: specs.map((s) => ({
					alias: s.alias,
					unit: s.unit,
					timeExpr: s.timeExpr,
					timezone: s.timezone,
					...(s.dateOnly && { dateOnly: true }),
					firstBucket: s.firstBucket,
					bucketCount: s.bucketCount,
					where: s.where,
					...(s.presenceOnly && { presenceOnly: true })
				}))
			}
		}
	}

	let halfAReq: BatchRequest | null = null
	if (onePassMeasures.length > 0) {
		halfAReq = {
			...req,
			measures: onePassMeasures,
			skipSort: true,
			alone: () => {
				const stmt = plannedStatement(req, onePassMeasures)
				return { ...stmt, orderBy: [] }
			}
		}
		if (baseJoinSignature(halfAReq) !== baseJoinSignature(halfBReq)) {
			return null
		}
	}

	detach(entry)
	const bucketKeyAlias = columnAlias.groupKey(bucketDimKey)
	const fdKeyOf = makeFdKeyFn(fdDims)
	const fdGroupAliases = fdDims.flatMap((key) => [
		columnAlias.groupKey(key),
		columnAlias.groupLabel(key)
	])
	const bucketIndexByKey = new Map<string, number>()
	for (let i = 0; i < starts.length; i++) {
		bucketIndexByKey.set(starts[i] as string, i)
	}

	let failed = false
	const rejectOnce = (error: unknown) => {
		if (failed) return
		failed = true
		entry.reject(error)
	}

	if (!halfAReq) {
		const halfB: PendingEntry = {
			request: halfBReq,
			resolve: (halfBRows) => {
				if (failed) return
				if (fdDims.length > 0 && halfBRows.length > req.query.limit) {
					onDispatch(req.dispatch, () => runAlone(req, req.signal, true)).then(
						entry.resolve,
						rejectOnce
					)
					return
				}
				const out: Row[] = []
				for (const row of halfBRows) {
					const rawPres = row[BITMASK_PRESENCE_ALIAS]
					if (rawPres === null || rawPres === undefined) continue
					const presMask = BigInt(rawPres as string | number | bigint)
					if (presMask === 0n) continue
					const parsed = measureSpecs.map((s) =>
						parseBitmaskCounts(row[s.alias])
					)
					for (let k = 0; k < starts.length; k++) {
						if ((presMask & (1n << BigInt(k))) === 0n) continue
						const combined: Row = { [bucketKeyAlias]: starts[k] }
						for (const ga of fdGroupAliases) {
							if (ga in row) combined[ga] = row[ga]
						}
						for (let s = 0; s < measureSpecs.length; s++) {
							const spec = measureSpecs[s] as BucketBitmaskSpec
							combined[spec.alias] = parsed[s]?.[k] ?? 0
						}
						out.push(combined)
					}
				}
				entry.resolve(
					sortRawRows(req.dataset, req.query, out, req.dialect).slice(
						0,
						req.query.limit + 1
					)
				)
			},
			reject: rejectOnce,
			aborted: entry.aborted
		}
		return { halfA: null, halfB }
	}

	let halfARows: readonly Row[] | undefined
	let halfBRows: readonly Row[] | undefined

	const tryRecombine = () => {
		if (failed || halfARows === undefined || halfBRows === undefined) return
		if (
			halfARows.length > req.query.limit ||
			(fdDims.length > 0 && halfBRows.length > req.query.limit)
		) {
			onDispatch(req.dispatch, () => runAlone(req, req.signal, true)).then(
				entry.resolve,
				rejectOnce
			)
			return
		}
		const distinctByFd = new Map<unknown, number[][]>()
		for (let i = 0; i < halfBRows.length; i++) {
			const row = halfBRows[i] as Row
			const parsed = new Array<number[]>(measureSpecs.length)
			for (let s = 0; s < measureSpecs.length; s++) {
				const spec = measureSpecs[s] as BucketBitmaskSpec
				parsed[s] = parseBitmaskCounts(row[spec.alias])
			}
			distinctByFd.set(fdKeyOf(row), parsed)
		}
		const canMutate = ownedPivotRows.has(halfARows)
		const out: Row[] = canMutate
			? (halfARows as Row[])
			: new Array<Row>(halfARows.length)
		const mLen = measureSpecs.length
		let lastBucketVal: unknown
		let lastBucketIdx: number | undefined
		for (let i = 0; i < halfARows.length; i++) {
			const row = halfARows[i] as Row
			const target = canMutate ? row : { ...row }
			const bVal = row[bucketKeyAlias]
			let bIdx: number | undefined
			if (bVal === lastBucketVal) {
				bIdx = lastBucketIdx
			} else {
				lastBucketVal = bVal
				bIdx = bucketIndexByKey.get(String(bVal))
				lastBucketIdx = bIdx
			}
			const parsed =
				bIdx !== undefined ? distinctByFd.get(fdKeyOf(row)) : undefined
			for (let s = 0; s < mLen; s++) {
				const spec = measureSpecs[s] as BucketBitmaskSpec
				target[spec.alias] =
					bIdx !== undefined && parsed ? (parsed[s]?.[bIdx] ?? 0) : 0
			}
			if (!canMutate) out[i] = target
		}
		const sort = resolvedSort(req.dataset, req.query)
		if (
			preSortedBucketRows.has(halfARows) &&
			sort.by === bucketDimKey &&
			sort.direction === 'asc'
		) {
			entry.resolve(
				out.length > req.query.limit + 1
					? out.slice(0, req.query.limit + 1)
					: out
			)
			return
		}
		entry.resolve(
			sortRawRows(req.dataset, req.query, out, req.dialect).slice(
				0,
				req.query.limit + 1
			)
		)
	}

	const halfA: PendingEntry = {
		request: halfAReq,
		resolve: (rows) => {
			halfARows = rows
			tryRecombine()
		},
		reject: rejectOnce,
		aborted: entry.aborted
	}
	const halfB: PendingEntry = {
		request: halfBReq,
		resolve: (rows) => {
			halfBRows = rows
			tryRecombine()
		},
		reject: rejectOnce,
		aborted: entry.aborted
	}
	return { halfA, halfB }
}

/** Splits a single-scan grouped comparison row set into separate current and previous raw rows. */
export function splitGroupedComparisonRows(
	dataset: AnyDataset,
	query: NormalizedQuery,
	rawRows: readonly Row[],
	dialect: Dialect
): { currentRows: Row[]; previousRows: Row[] } {
	const groupAliases = query.groupBy.flatMap((key) => [
		columnAlias.groupKey(key),
		columnAlias.groupLabel(key)
	])
	const currentRows: Row[] = []
	const previousRows: Row[] = []
	for (const row of rawRows) {
		if ((dialect.decodeNumber(row[GROUPING_CURRENT_COUNT]) ?? 0) > 0) {
			currentRows.push(row)
		}
		if ((dialect.decodeNumber(row[GROUPING_PREVIOUS_COUNT]) ?? 0) > 0) {
			const previous = previousRow(row)
			for (const alias of groupAliases) {
				if (alias in row) previous[alias] = row[alias]
			}
			previousRows.push(previous)
		}
	}
	const top = (rows: Row[]) =>
		sortRawRows(dataset, query, rows, dialect).slice(0, query.limit + 1)
	return { currentRows: top(currentRows), previousRows: top(previousRows) }
}
