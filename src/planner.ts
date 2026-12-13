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
	COMPARISON_PART_ALIAS,
	type Dialect,
	GROUPING_MASK_ALIAS,
	type SelectStatement,
	collectJoins
} from './compile.js'
import type { AnyDataset } from './dataset.js'
import { canonicalTableRef, type ExprNode, hasExists, walk } from './expr.js'
import type { ResolvedPeriod } from './period.js'
import {
	GROUPING_CURRENT_COUNT,
	GROUPING_PREVIOUS_COUNT,
	type NormalizedQuery,
	type PlanContext,
	ROW_COUNT,
	type Tenant,
	addComparisonColumns,
	and,
	baseWhere,
	canonicalJson,
	columnAlias,
	currencyCarrierMap,
	deferrableRelationTables,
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
	metric?: string | undefined
	commentTags?: boolean | undefined
	signal: AbortSignal | undefined
	/** Active query span context, when tracing is enabled. */
	spanContext?: OtelSpanContextLike | undefined
	/** Per-query identity token for counting distinct queries in a coalesced statement. */
	queryId?: object | undefined
	/** Context dispatcher captured in the owning query's span (for solo runs and solo retries). */
	dispatch?: ContextDispatcher | undefined
	/** Builds the standalone statement (used when uncoalesced or on shared failure retry). */
	alone: () => SelectStatement
}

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
const PIVOT_ALIAS = '__pivot'

const joinListCache = new WeakMap<
	BatchRequest,
	readonly { readonly key: string; readonly type: 'left' | 'inner' }[]
>()
const joinSignatureCache = new WeakMap<BatchRequest, string>()

function requestJoinList(
	req: BatchRequest
): readonly { readonly key: string; readonly type: 'left' | 'inner' }[] {
	const cached = joinListCache.get(req)
	if (cached !== undefined) return cached
	const groups = groupColumns(req.dataset, req.query.groupBy, req.timezone)
	const nodes: ExprNode[] = [
		...req.filterNodes,
		...groups.select.map((item) => item.node),
		...req.measures.map((m) => measureNode(req.dataset, m))
	]
	if (req.rowScope) nodes.push(req.rowScope)
	if (req.dataset.scope) nodes.push(req.dataset.scope)
	if (req.dataset.tenantColumn) nodes.push(req.dataset.tenantColumn)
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
	let distinctKey: string | null = null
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

/** Runs `statement` for a group of callers with shared abort & isolated retry on error. */
function runShared(
	entries: readonly PendingEntry[],
	executeShared: (
		signal: AbortSignal,
		trace: StatementTraceMeta | undefined
	) => Promise<readonly Row[]>,
	demux: (entry: PendingEntry, rows: readonly Row[]) => readonly Row[],
	dispatchOrigin: ContextDispatcher | null = null,
	strategy?: StatementStrategy
): void {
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
					entry.resolve(demux(entry, rows))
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

	constructor(tracing?: AnalyticsTracing | null) {
		this.tracing = tracing ?? null
		this.dispatchOrigin = this.tracing ? createContextDispatcher() : null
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
			if (--this.preCache === 0) this.flushCacheGets()
		}
		const done = () => {
			reachedCache()
			if (arrived) return
			arrived = true
			if (--this.preparing === 0) this.flush()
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

			if (this.preparing === 0 && !this.flushScheduled) {
				this.flushScheduled = true
				queueMicrotask(() => {
					this.flushScheduled = false
					if (this.preparing === 0) this.flush()
				})
			}
		})
	}

	private flush(): void {
		if (this.pending.length === 0) return
		const batch = this.pending
		this.pending = []

		const live = batch.filter((entry) => !entry.aborted)
		if (live.length === 0) return

		// Partition by dataset, tenant, timezone, rowScope and time field.
		const partitions = new Map<string, PendingEntry[]>()
		for (const entry of live) {
			const req = entry.request
			const key = JSON.stringify([
				req.dataset.key,
				req.rollupKey ?? null,
				req.tenantKey,
				req.timezone,
				req.rowScopeKey,
				req.currencyKey,
				req.query.time
			])
			pushTo(partitions, key, entry)
		}

		for (const entries of partitions.values()) {
			this.planPartition(entries)
		}
	}

	private planPartition(entries: PendingEntry[]): void {
		// A measure that is not one pass for the dialect costs as much in a shared statement as
		// alone, and alone it runs side by side with the rest — but identical or shared-distinct
		// multi-pass requests still deduplicate/coalesce in `multiPassPool`.
		const coalesceable: PendingEntry[] = []
		const comparisonUnionEntries: PendingEntry[] = []
		const multiPassPool: PendingEntry[] = []
		const mixed: {
			entry: PendingEntry
			onePass: string[]
			multiPass: string[]
		}[] = []
		for (const entry of entries) {
			const { dataset, dialect, measures, grouped, comparisonUnion } =
				entry.request
			if (comparisonUnion) {
				comparisonUnionEntries.push(entry)
				continue
			}
			const onePass = measures.filter((m) => isOnePass(dataset, m, dialect))
			if (onePass.length === measures.length) {
				coalesceable.push(entry)
			} else if (!grouped && onePass.length > 0) {
				const multiPass = measures.filter((m) => !onePass.includes(m))
				mixed.push({ entry, onePass, multiPass })
			} else {
				multiPassPool.push(entry)
			}
		}
		// The one-pass half of a mixed ungrouped query can join a one-pass sibling's statement
		// (and give a grouping-sets or comparison-union scan its totals); without a sibling,
		// splitting only adds a statement.
		const canShare =
			coalesceable.length > 0 || comparisonUnionEntries.length > 0
		for (const { entry, onePass, multiPass } of mixed) {
			if (!canShare) {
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
			for (const entry of coalesceable) runSolo(entry)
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

		for (const slot of groupedSlots) {
			if (usedGroupedSlots.has(slot)) continue
			this.runGroupedSlot(slot)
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
	 * Deduplicates identical multi-pass statements and coalesces multi-pass statements sharing the
	 * same `count(DISTINCT expr)` key, window, groups, filters and join footprint into one scan.
	 */
	private coalesceMultiPass(entries: PendingEntry[]): void {
		if (entries.length === 1) {
			runSolo(entries[0] as PendingEntry)
			return
		}
		const buckets = new Map<string, PendingEntry[]>()
		for (const entry of entries) {
			const req = entry.request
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
	 * Runs exact-match grouped callers as one statement with every caller's measures at
	 * `max(limit) + 1`, slicing (and sorting when bounded callers have distinct sorts) per caller.
	 */
	private runGroupedSlot(entries: PendingEntry[]): void {
		const first = entries[0]?.request
		if (!first) return
		if (entries.length === 1) {
			runSolo(entries[0] as PendingEntry)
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
				if (!sameSort) {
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
			'grouped'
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
				requestJoinSignature(lead)
			].join('\u0001')
			pushTo(byScan, key, candidate)
		}

		for (const slot of groupedSlots) {
			const lead = slot[0]?.request
			if (!lead || hasManyToMany(lead)) continue
			const { total, perPeriod } = groupBounds(lead)
			if (
				total > MAX_GROUPING_SET_ROWS ||
				slot.some((e) => perPeriod > e.request.query.limit)
			) {
				continue
			}
			addCandidate({ entries: slot, lead, maxGroups: total })
		}
		for (const entry of ungroupedEntries) {
			addCandidate({ entries: [entry], lead: entry.request, maxGroups: 1 })
		}

		// Widest spans and fewest filters first so unfiltered anchors absorb filtered/sub-period
		// grouped slots (e.g. `order.byStatus` absorbing `revenueTrend` + `byChannel` + `byWeekday`).
		const width = (span: Span) => span.endMs - span.startMs
		const orderedScans = [...byScan.values()].sort((a, b) => {
			const la = a[0]?.lead
			const lb = b[0]?.lead
			if (!la || !lb) return 0
			return (
				width(spanOf(lb)) - width(spanOf(la)) ||
				la.filterKeys.length - lb.filterKeys.length
			)
		})

		for (const rawCandidates of orderedScans) {
			const candidates = rawCandidates.filter((c) =>
				c.lead.grouped
					? !usedGroupedSlots.has(c.entries)
					: !c.entries.some((e) => usedUngrouped.has(e))
			)
			// Require at least one grouped candidate; pure ungrouped scans use `coalesceUngrouped`.
			const anchor = candidates.find((c) => c.lead.grouped)?.lead
			if (!anchor) continue

			// Take exact-scan candidates while the grouping columns and bounded rows fit.
			const groupDims: string[] = []
			let columnCount = 0
			let rowCount = 0
			const picked: Candidate[] = []
			const pickedEntries = new Set<PendingEntry>()
			const pickedSlots = new Set<PendingEntry[]>()
			for (const candidate of candidates) {
				const added = candidate.lead.query.groupBy.filter(
					(d) => !groupDims.includes(d)
				)
				const addedColumns = groupColumns(
					anchor.dataset,
					added,
					anchor.timezone
				).select.length
				if (
					columnCount + addedColumns > MAX_GROUPING_SET_COLUMNS ||
					rowCount + candidate.maxGroups > MAX_GROUPING_SET_ROWS
				) {
					continue
				}
				groupDims.push(...added)
				columnCount += addedColumns
				rowCount += candidate.maxGroups
				picked.push(candidate)
				if (candidate.lead.grouped) pickedSlots.add(candidate.entries)
				for (const e of candidate.entries) pickedEntries.add(e)
			}
			if (!picked.some((c) => c.lead.grouped)) continue

			const lead = anchor
			const span = spanOf(lead)
			const shared = new Set(lead.filterKeys)
			const joinSig = requestJoinSignature(lead)

			const MAX_PARALLEL_GS_PRODUCT = 4096
			const productFor = (dims: readonly string[]) =>
				dims.length === 0
					? 1
					: groupBounds({
							...lead,
							query: { ...lead.query, groupBy: [...dims] }
						}).total

			// Absorb filtered bounded grouped slots over the exact same time span (differing only
			// in extra filters, e.g. `order.byStatus` absorbing `revenueTrend` + `byChannel`).
			const absorbedGrouped: {
				slot: PendingEntry[]
				lead: BatchRequest
				slice: Slice
			}[] = []
			for (const slot of groupedSlots) {
				if (usedGroupedSlots.has(slot) || pickedSlots.has(slot)) continue
				const req = slot[0]?.request
				if (!req || hasManyToMany(req)) continue
				const reqSpan = spanOf(req)
				if (reqSpan.startMs !== span.startMs || reqSpan.endMs !== span.endMs) {
					continue
				}
				if (requestJoinSignature(req) !== joinSig) continue
				if (![...shared].every((key) => req.filterKeys.includes(key))) continue
				const extra = extraFilters(req, shared)
				if (extra.some(hasExists)) continue
				const ownBounds = groupBounds(req)
				if (slot.some((e) => ownBounds.perPeriod > e.request.query.limit)) {
					continue
				}
				const overAnchor = groupBounds({
					...req,
					period: lead.period,
					previous: lead.previous
				})
				const added = req.query.groupBy.filter((d) => !groupDims.includes(d))
				const addedColumns = groupColumns(lead.dataset, added, lead.timezone)
					.select.length
				if (
					columnCount + addedColumns > MAX_GROUPING_SET_COLUMNS ||
					rowCount + overAnchor.total > MAX_GROUPING_SET_ROWS
				) {
					continue
				}
				const slice = sliceOf(req, extra, span)
				groupDims.push(...added)
				columnCount += addedColumns
				rowCount += overAnchor.total
				absorbedGrouped.push({ slot, lead: req, slice })
			}

			// Also absorb ungrouped KPIs whose rows this scan already reads, as slices of `()`.
			const absorbedUngrouped: {
				entry: PendingEntry
				slice: Slice
			}[] = []
			for (const entry of ungroupedEntries) {
				if (usedUngrouped.has(entry) || pickedEntries.has(entry)) continue
				const req = entry.request
				const reqSpan = spanOf(req)
				if (reqSpan.startMs < span.startMs || reqSpan.endMs > span.endMs) {
					continue
				}
				if (requestJoinSignature(req) !== joinSig) continue
				if (![...shared].every((key) => req.filterKeys.includes(key))) continue
				const extra = extraFilters(req, shared)
				if (extra.some(hasExists)) continue
				const slice = sliceOf(req, extra, span)
				absorbedUngrouped.push({ entry, slice })
			}

			// Need at least 2 slots/entries sharing this scan; otherwise let `runGroupedSlot` run it
			// cleanly without GROUPING SETS overhead.
			if (
				picked.length + absorbedGrouped.length + absorbedUngrouped.length <
				2
			) {
				continue
			}

			const groups = groupColumns(lead.dataset, groupDims, lead.timezone)
			const sets = groupingSets(groups)
			const columns = measureColumns(lead.dataset, [...groups.select])
			const gidOf = new Map<PendingEntry, number>()
			const measures = new Set<string>()
			for (const candidate of picked) {
				const gid = sets.register(candidate.lead.query.groupBy)
				for (const entry of candidate.entries) {
					gidOf.set(entry, gid)
					for (const m of entry.request.measures) measures.add(m)
				}
				if (candidate.lead.grouped) {
					usedGroupedSlots.add(candidate.entries)
				} else {
					for (const entry of candidate.entries) usedUngrouped.add(entry)
				}
			}
			const ordered = definitionOrder(lead.dataset, measures)
			const pickedNeedsHelpers = picked.some((c) =>
				c.entries.some((e) => e.request.rollupHelpers)
			)
			if (lead.previous && lead.period) {
				addComparisonColumns(
					columns,
					ordered,
					timeFieldOf(lead.dataset, lead.query.time),
					lead.period.start,
					lead.timezone,
					picked.some((c) => c.lead.grouped),
					pickedNeedsHelpers
				)
			} else {
				columns.measures(ordered, null)
				columns.currencies(ordered, null)
				if (pickedNeedsHelpers) columns.rollupHelpers(ordered, null)
			}

			const projections = new Map<PendingEntry, Projection>()
			const sliceCounts = new Map<
				PendingEntry,
				{ current: string | null; previous: string | null }
			>()
			for (const { slot, lead: req, slice } of absorbedGrouped) {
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
			for (const { entry, slice } of absorbedUngrouped) {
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
			const deferrableJoins = deferrableRelationTables(lead.dataset)
			const parallelGroupingSets =
				sets.sets.length >= 2 &&
				productFor(groupDims) <= MAX_PARALLEL_GS_PRODUCT
			const statement = withComment(
				{
					from: lead.dataset.from,
					virtualJoins: [],
					where: [
						...baseWhere(
							lead.dataset,
							lead.tenant,
							lead.period && {
								time: lead.query.time,
								start: (lead.previous ?? lead.period).start,
								end: lead.period.end,
								timezone: lead.timezone
							},
							lead.rowScope
						),
						...lead.filterNodes
					],
					select: columns.select,
					groupBy: [],
					groupingSets: sets.sets,
					orderBy: [],
					limit: null,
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

	private runUngroupedCluster({
		span,
		commonKeys,
		entries
	}: UngroupedCluster): void {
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
				now: anchor.now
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
			'ungrouped'
		)
	}
}

type UngroupedCluster = {
	span: Span
	joinSig: string
	commonKeys: ReadonlySet<string>
	entries: PendingEntry[]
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

/** The statement of `req` over `measures` alone, at `limit` rather than its own. */
function plannedStatement(
	req: BatchRequest,
	measures: readonly string[],
	limit = req.query.limit,
	includeRollupHelpers = Boolean(req.rollupHelpers)
): SelectStatement {
	const context: PlanContext = {
		tenant: req.tenant,
		timezone: req.timezone,
		period: req.period,
		now: req.now,
		resolvedValues: new Map(),
		rowScope: req.rowScope
	}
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
