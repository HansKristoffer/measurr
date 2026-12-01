/**
 * Multi-query batch planner: coalesces statements submitted together in one tick so a dashboard
 * of many KPIs and charts runs in far fewer database scans.
 *
 * Optimizations performed at batch flush time:
 * 1. Open-dimension lookup deduplication across queries in the same batch.
 * 2. Mixed one-pass / multi-pass measure splitting on dialects where distinct/quantile aggregates
 *    do not share a scan cheaply (Postgres), while keeping single queries unsplit.
 * 3. Exact grouped coalescing (same groupBy, resolved sort, limit, filters, period).
 * 4. Multi-widget `GROUP BY GROUPING SETS` scan sharing on dialects that support it (Postgres,
 *    `rows`), combining ungrouped KPIs and bounded-cardinality grouped charts into one scan.
 * 5. Filter-pushed (`FILTER (WHERE ...)` / `-If`) and period-contained ungrouped coalescing,
 *    merging unfiltered, narrowed-filter, sibling-filter and adjacent-comparison KPIs into one
 *    scan without widening the scanned row set.
 */
import {
	type Dialect,
	GROUPING_MASK_ALIAS,
	type JoinClause,
	type SelectItem,
	type SelectStatement,
	collectJoins
} from './compile.js'
import type { AnyDataset } from './dataset.js'
import { type ExprNode, type TableRef, someNode } from './expr.js'
import { type ResolvedPeriod, addDays, localDate } from './period.js'
import {
	GROUPING_CURRENT_COUNT,
	GROUPING_PREVIOUS_COUNT,
	type NormalizedFilter,
	type NormalizedQuery,
	type PlanContext,
	ROW_COUNT,
	type Tenant,
	baseWhere,
	columnAlias,
	currencySelectItems,
	dimensionNodes,
	groupingSetBitmask,
	intersectTimeBounds,
	isOnePass,
	measureNode,
	moneyLeafMeasures,
	onlyWhere,
	planGroupedComparison,
	planQuery,
	sortRawRows,
	withComment
} from './plan.js'
import { type Shared, share } from './share.js'

type Row = Record<string, unknown>

export type BatchRequest = {
	dataset: AnyDataset
	dialect: Dialect
	execute: (
		statement: SelectStatement,
		signal: AbortSignal | undefined
	) => Promise<readonly Row[]>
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
	filters: readonly NormalizedFilter[]
	filterKeys: readonly string[]
	filterNodes: readonly ExprNode[]
	period: ResolvedPeriod | null
	/** Non-null only for adjacent comparison requests (`previous.end === period.start`). */
	previous: ResolvedPeriod | null
	grouped: boolean
	groupBy: readonly string[]
	sort: { by: string; direction: 'asc' | 'desc' } | null
	limit: number
	maxGroups: number
	/** True when `groupBy` cardinality is bounded within `limit` for every period in this statement. */
	isBounded: boolean
	hasManyToMany: boolean
	/** Leaf SQL measures required by this statement. */
	measures: readonly string[]
	metric?: string | undefined
	commentTags?: boolean | undefined
	signal: AbortSignal | undefined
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

const MAX_GROUPING_SET_COLS = 16
const MAX_GROUPING_SET_ROWS = 1000

const andNodes = (items: readonly ExprNode[]): ExprNode =>
	items.length === 1 && items[0]
		? items[0]
		: { kind: 'logical', op: 'and', items: [...items] }

const timeBoundParam = (
	field: { readonly columnType?: 'timestamp' | 'date' | undefined },
	date: Date,
	timezone: string
): ExprNode => ({
	kind: 'param',
	value: field.columnType === 'date' ? localDate(date, timezone) : date
})

/** Deterministic JSON string with sorted object keys (cycle-safe for TableRef). */
function canonicalJson(value: unknown): string {
	if (value === null) return 'null'
	const t = typeof value
	if (t === 'string' || t === 'number' || t === 'boolean') {
		return JSON.stringify(value)
	}
	if (t !== 'object') return 'undefined'
	if (value instanceof Date) return JSON.stringify(value.toISOString())
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
	const record = value as Record<string, unknown>
	// Break cycles in joined TableRef (`table.join.on` references `table`).
	if ('name' in record && 'alias' in record && 'join' in record) {
		const ref = value as TableRef
		return `{"alias":${JSON.stringify(ref.alias ?? null)},"name":${JSON.stringify(ref.name)},"schema":${JSON.stringify(ref.schema ?? null)}}`
	}
	const keys = Object.keys(record).sort()
	const parts: string[] = []
	for (const key of keys) {
		const val = record[key]
		if (val === undefined) continue
		parts.push(`${JSON.stringify(key)}:${canonicalJson(val)}`)
	}
	return `{${parts.join(',')}}`
}

/** Stable identifier for the join tables a set of expressions pulls in. */
function joinSignature(
	dataset: AnyDataset,
	nodes: readonly ExprNode[],
	virtualJoins: readonly JoinClause[],
	where: readonly ExprNode[]
): string {
	const joins = collectJoins(nodes, dataset.from, virtualJoins, where)
	if (joins.length === 0) return ''
	return joins
		.map(
			(join) =>
				`${join.type}:${join.table.schema ?? ''}.${join.table.name}:${join.table.alias ?? ''}`
		)
		.sort()
		.join('|')
}

function requestJoinSignature(req: BatchRequest): string {
	const nodes: ExprNode[] = [...req.filterNodes]
	if (req.rowScope) nodes.push(req.rowScope)
	if (req.dataset.scope) nodes.push(req.dataset.scope)
	if (req.dataset.tenantColumn) nodes.push(req.dataset.tenantColumn)
	const virtualJoins: JoinClause[] = []
	for (const key of req.groupBy) {
		const dim = dimensionNodes(req.dataset, key, req.timezone)
		nodes.push(dim.key)
		if (dim.label) nodes.push(dim.label)
		if (dim.virtualJoin) virtualJoins.push(dim.virtualJoin)
	}
	for (const m of req.measures) {
		nodes.push(measureNode(req.dataset, m))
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
	return joinSignature(req.dataset, nodes, virtualJoins, where)
}

function spanOf(req: BatchRequest): { startMs: number; endMs: number } {
	if (!req.period) {
		return {
			startMs: Number.NEGATIVE_INFINITY,
			endMs: Number.POSITIVE_INFINITY
		}
	}
	const startMs = req.previous
		? req.previous.start.getTime()
		: req.period.start.getTime()
	return { startMs, endMs: req.period.end.getTime() }
}

function sortedFilterKey(filterKeys: readonly string[]): string {
	return [...filterKeys].sort().join('\u0000')
}

function hasExistsNode(nodes: readonly ExprNode[]): boolean {
	return nodes.some((node) => someNode(node, (n) => n.kind === 'exists'))
}

/** Runs `statement` for a group of callers with shared abort & isolated retry on error. */
function runShared(
	entries: readonly PendingEntry[],
	executeShared: (signal: AbortSignal) => Promise<readonly Row[]>,
	demux: (entry: PendingEntry, rows: readonly Row[]) => readonly Row[]
): void {
	const active = entries.filter((entry) => !entry.aborted)
	if (active.length === 0) return

	// Clean up queue-phase abort listeners and attach execution-phase ones.
	const controller = new AbortController()
	let remaining = active.length
	const cleanups: (() => void)[] = []

	for (const entry of active) {
		const { signal } = entry.request
		if (entry.onAbort && signal) {
			signal.removeEventListener('abort', entry.onAbort)
			entry.onAbort = undefined
		}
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

	const canRetryAlone = active.length > 1
	executeShared(controller.signal).then(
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
				const req = entry.request
				// Retry solo so one failing measure never fails sibling queries in the batch.
				req
					.execute(
						withComment(req.alone(), req.commentTags, req.dataset.key, [
							req.metric
						]),
						req.signal
					)
					.then(entry.resolve, entry.reject)
			}
		}
	)
}

function runSolo(entry: PendingEntry): void {
	const req = entry.request
	runShared(
		[entry],
		(signal) =>
			req.execute(
				withComment(req.alone(), req.commentTags, req.dataset.key, [
					req.metric
				]),
				signal
			),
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
	private readonly memos = new WeakMap<object, Map<string, Promise<unknown>>>()
	private readonly pendingCacheGets = new Map<
		CacheGetMany<never>,
		PendingCacheGet[]
	>()
	private cacheFlushScheduled = false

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
		slot?: BatchSlot
	): Promise<unknown> {
		return new Promise<unknown>((resolve) => {
			const fn = getMany as unknown as CacheGetMany<never>
			let queue = this.pendingCacheGets.get(fn)
			if (!queue) {
				queue = []
				this.pendingCacheGets.set(fn, queue)
			}
			queue.push({ key, entry, resolve })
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
		for (const [fn, items] of groups) {
			const keys = items.map((item) => item.key)
			const entries = items.map((item) => item.entry)
			Promise.resolve()
				.then(() => (fn as unknown as CacheGetMany<unknown>)(keys, entries))
				.then(
					(values) => {
						for (let i = 0; i < items.length; i++) {
							items[i]?.resolve(Array.isArray(values) ? values[i] : null)
						}
					},
					() => {
						for (const item of items) item.resolve(null)
					}
				)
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
		signal: AbortSignal | undefined
	): Promise<readonly Row[]> {
		const cached = this.lookupCache.get(key)
		if (cached) {
			signal?.throwIfAborted()
			return Promise.resolve(cached)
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
			const key = canonicalJson({
				dataset: req.dataset.key,
				rollup: req.rollupKey ?? null,
				tenant: req.tenantKey,
				timezone: req.timezone,
				rowScope: req.rowScopeKey,
				currency: req.currencyKey,
				time: req.query.time
			})
			let list = partitions.get(key)
			if (!list) {
				list = []
				partitions.set(key, list)
			}
			list.push(entry)
		}

		for (const entries of partitions.values()) {
			this.planPartition(entries)
		}
	}

	private planPartition(rawEntries: PendingEntry[]): void {
		if (rawEntries.length === 1) {
			const only = rawEntries[0]
			if (only) runSolo(only)
			return
		}

		// Step 1: Separate coalesceable (one-pass for this dialect) vs multi-pass entries,
		// splitting mixed ungrouped requests on Postgres when another one-pass request can share.
		const coalesceable: PendingEntry[] = []
		const multiPassOnly: PendingEntry[] = []
		const mixedCandidates: {
			entry: PendingEntry
			onePass: string[]
			multiPass: string[]
		}[] = []

		for (const entry of rawEntries) {
			const req = entry.request
			if (req.query.groupingSets !== null) {
				runSolo(entry)
				continue
			}
			const onePass: string[] = []
			const multiPass: string[] = []
			for (const m of req.measures) {
				if (isOnePass(req.dataset, m, req.dialect)) onePass.push(m)
				else multiPass.push(m)
			}
			if (multiPass.length === 0) {
				coalesceable.push(entry)
			} else if (!req.grouped && onePass.length > 0) {
				mixedCandidates.push({ entry, onePass, multiPass })
			} else {
				multiPassOnly.push(entry)
			}
		}

		// Only split a mixed ungrouped query when there is already a coalesceable one-pass sibling
		// (or >= 2 mixed candidates that can share their one-pass portion together).
		const canShareOnePass =
			coalesceable.length > 0 || mixedCandidates.length > 1
		for (const { entry, onePass, multiPass } of mixedCandidates) {
			if (!canShareOnePass) {
				multiPassOnly.push(entry)
				continue
			}
			const req = entry.request
			if (entry.onAbort && req.signal) {
				req.signal.removeEventListener('abort', entry.onAbort)
				entry.onAbort = undefined
			}
			let onePassRows: readonly Row[] | null = null
			let multiPassRows: readonly Row[] | null = null
			let failed = false
			const finish = () => {
				if (failed || !onePassRows || !multiPassRows) return
				const merged: Row = {
					...(onePassRows[0] ?? {}),
					...(multiPassRows[0] ?? {})
				}
				entry.resolve([merged])
			}
			const onError = (err: unknown) => {
				if (failed) return
				failed = true
				entry.reject(err)
			}
			const resolvedQueryBase: NormalizedQuery = {
				...req.query,
				filters: [...req.filters]
			}
			const onePassReq: BatchRequest = {
				...req,
				measures: onePass,
				alone: () =>
					req.previous && req.period
						? {
								...req.alone(),
								select: buildComparisonSelect(req, onePass)
							}
						: planQuery(
								req.dataset,
								{ ...resolvedQueryBase, measures: onePass },
								{
									tenant: req.tenant,
									timezone: req.timezone,
									period: req.period,
									now: req.now,
									resolvedValues: new Map(),
									rowScope: req.rowScope
								},
								false
							)
			}
			const multiPassReq: BatchRequest = {
				...req,
				measures: multiPass,
				alone: () =>
					req.previous && req.period
						? {
								...req.alone(),
								select: buildComparisonSelect(req, multiPass)
							}
						: planQuery(
								req.dataset,
								{ ...resolvedQueryBase, measures: multiPass },
								{
									tenant: req.tenant,
									timezone: req.timezone,
									period: req.period,
									now: req.now,
									resolvedValues: new Map(),
									rowScope: req.rowScope
								},
								false
							)
			}
			// Keep original abort listener forwarding cleanly onto both halves.
			const onePassEntry: PendingEntry = {
				request: onePassReq,
				resolve: (rows) => {
					onePassRows = rows
					finish()
				},
				reject: onError,
				aborted: entry.aborted
			}
			const multiPassEntry: PendingEntry = {
				request: multiPassReq,
				resolve: (rows) => {
					multiPassRows = rows
					finish()
				},
				reject: onError,
				aborted: entry.aborted
			}
			coalesceable.push(onePassEntry)
			multiPassOnly.push(multiPassEntry)
		}

		for (const entry of multiPassOnly) runSolo(entry)
		if (coalesceable.length === 0) return
		if (coalesceable.length === 1) {
			const only = coalesceable[0]
			if (only) runSolo(only)
			return
		}

		// Step 2: Merge exact-match grouped entries into GroupedSlots.
		const groupedBuckets = new Map<string, PendingEntry[]>()
		const ungroupedEntries: PendingEntry[] = []

		for (const entry of coalesceable) {
			const req = entry.request
			if (!req.grouped) {
				ungroupedEntries.push(entry)
				continue
			}
			const key = canonicalJson({
				period: req.period && [
					req.period.start.getTime(),
					req.period.end.getTime()
				],
				previous: req.previous?.start.getTime() ?? null,
				groupBy: req.groupBy,
				sort: req.sort,
				filters: sortedFilterKey(req.filterKeys)
			})
			let bucket = groupedBuckets.get(key)
			if (!bucket) {
				bucket = []
				groupedBuckets.set(key, bucket)
			}
			bucket.push(entry)
		}

		const groupedSlots = [...groupedBuckets.values()]
		const usedUngrouped = new Set<PendingEntry>()
		const usedGroupedSlots = new Set<PendingEntry[]>()

		// Step 3: Multi-widget GROUPING SETS scan sharing (Postgres, ClickHouse & rows).
		const sample = coalesceable[0]?.request
		if (sample?.dialect.capabilities?.groupingSets && groupedSlots.length > 0) {
			this.coalesceGroupingSets(
				groupedSlots,
				ungroupedEntries,
				usedGroupedSlots,
				usedUngrouped
			)
		}

		// Step 4: Execute remaining grouped slots (each merges exact-match callers' measures and
		// runs at `max(limit) + 1`, slicing per caller so different limits still coalesce).
		for (const slot of groupedSlots) {
			if (usedGroupedSlots.has(slot)) continue
			this.runGroupedSlot(slot)
		}

		// Step 5: Filter-pushed & period-contained ungrouped coalescing.
		const remainingUngrouped = ungroupedEntries.filter(
			(entry) => !usedUngrouped.has(entry)
		)
		if (remainingUngrouped.length > 0) {
			this.coalesceUngrouped(remainingUngrouped)
		}
	}

	private runGroupedSlot(entries: PendingEntry[]): void {
		if (entries.length === 1) {
			const only = entries[0]
			if (only) runSolo(only)
			return
		}
		const first = entries[0]?.request
		if (!first) return
		const allMeasures = new Set<string>()
		let maxLimit = first.limit
		for (const entry of entries) {
			if (entry.request.limit > maxLimit) maxLimit = entry.request.limit
			for (const m of entry.request.measures) allMeasures.add(m)
		}
		const orderedMeasures = Object.keys(first.dataset.measures).filter((key) =>
			allMeasures.has(key)
		)
		const statement = withComment(
			buildGroupedStatement(first, orderedMeasures, maxLimit),
			entries.some((e) => e.request.commentTags),
			first.dataset.key,
			entries.map((e) => e.request.metric)
		)
		runShared(
			entries,
			(signal) => first.execute(statement, signal),
			(entry, rows) =>
				entry.request.previous ? rows : rows.slice(0, entry.request.limit + 1)
		)
	}

	/**
	 * Combines compatible bounded grouped slots + ungrouped KPIs (uncompared OR compared over the
	 * same period window, base filters and join footprint, no many-to-many) into a single
	 * `GROUP BY GROUPING SETS (...)` scan, absorbing filtered/sub-period KPIs into the `()` set.
	 */
	private coalesceGroupingSets(
		groupedSlots: PendingEntry[][],
		ungroupedEntries: PendingEntry[],
		usedGroupedSlots: Set<PendingEntry[]>,
		usedUngrouped: Set<PendingEntry>
	): void {
		type Candidate = {
			kind: 'grouped' | 'ungrouped'
			entries: PendingEntry[]
			lead: BatchRequest
			joinSig: string
			filterKey: string
			periodKey: string
		}

		const periodKeyOf = (req: BatchRequest): string => {
			if (req.previous && req.period) {
				return `cmp:${req.previous.start.getTime()}:${req.period.start.getTime()}:${req.period.end.getTime()}`
			}
			return req.period
				? `std:${req.period.start.getTime()}:${req.period.end.getTime()}`
				: 'all'
		}

		const byScan = new Map<string, Candidate[]>()
		const addCandidate = (candidate: Candidate) => {
			const key = `${candidate.periodKey}\u0001${candidate.filterKey}\u0001${candidate.joinSig}`
			let list = byScan.get(key)
			if (!list) {
				list = []
				byScan.set(key, list)
			}
			list.push(candidate)
		}

		for (const slot of groupedSlots) {
			const lead = slot[0]?.request
			if (!lead) continue
			// Bounded cardinality only, no many-to-many.
			if (
				lead.hasManyToMany ||
				lead.maxGroups > MAX_GROUPING_SET_ROWS ||
				!slot.every((e) => e.request.isBounded)
			) {
				continue
			}
			addCandidate({
				kind: 'grouped',
				entries: slot,
				lead,
				joinSig: requestJoinSignature(lead),
				filterKey: sortedFilterKey(lead.filterKeys),
				periodKey: periodKeyOf(lead)
			})
		}

		for (const entry of ungroupedEntries) {
			const lead = entry.request
			addCandidate({
				kind: 'ungrouped',
				entries: [entry],
				lead,
				joinSig: requestJoinSignature(lead),
				filterKey: sortedFilterKey(lead.filterKeys),
				periodKey: periodKeyOf(lead)
			})
		}

		for (const candidates of byScan.values()) {
			// Count distinct grouping sets in this scan bucket.
			const distinctSets = new Set<string>()
			for (const c of candidates) {
				distinctSets.add(c.kind === 'ungrouped' ? '' : c.lead.groupBy.join(','))
			}
			if (distinctSets.size < 2) continue

			// Verify column count and total bounded rows fit within caps.
			const lead = candidates[0]?.lead
			if (!lead) continue
			const groupDims: string[] = []
			const seenDim = new Set<string>()
			let totalBoundedRows = 0
			const picked: Candidate[] = []

			for (const candidate of candidates) {
				const addedDims = candidate.lead.groupBy.filter((d) => !seenDim.has(d))
				let extraCols = 0
				for (const d of addedDims) {
					const nodes = dimensionNodes(lead.dataset, d, lead.timezone)
					extraCols += nodes.label ? 2 : 1
				}
				const currentCols = countGroupCols(
					lead.dataset,
					groupDims,
					lead.timezone
				)
				if (currentCols + extraCols > MAX_GROUPING_SET_COLS) continue
				if (
					totalBoundedRows + candidate.lead.maxGroups >
					MAX_GROUPING_SET_ROWS
				) {
					continue
				}
				for (const d of addedDims) {
					seenDim.add(d)
					groupDims.push(d)
				}
				totalBoundedRows += candidate.lead.maxGroups
				picked.push(candidate)
			}

			// Re-verify >= 2 distinct grouping sets survived caps.
			const pickedSets = new Set<string>()
			for (const c of picked) {
				pickedSets.add(c.kind === 'ungrouped' ? '' : c.lead.groupBy.join(','))
			}
			if (pickedSets.size < 2) continue

			const isCompared = Boolean(lead.previous && lead.period)
			const timeField = lead.dataset.time[lead.query.time]
			if (isCompared && !timeField) continue

			// Also absorb any filtered/sub-period (or uncompared-inside-compared) ungrouped KPIs
			// whose scan is contained in this scan without widening it!
			const leadSpan = spanOf(lead)
			const leadFilterSet = new Set(lead.filterKeys)
			const leadJoinSig = requestJoinSignature(lead)
			const absorbedSlices: {
				entry: PendingEntry
				currWhere: ExprNode | null
				prevWhere: ExprNode | null
			}[] = []
			for (const entry of ungroupedEntries) {
				if (usedUngrouped.has(entry)) continue
				if (picked.some((c) => c.entries.includes(entry))) continue
				const req = entry.request
				if (!isCompared && req.previous !== null) continue
				const reqSpan = spanOf(req)
				if (
					reqSpan.startMs < leadSpan.startMs ||
					reqSpan.endMs > leadSpan.endMs
				) {
					continue
				}
				if (requestJoinSignature(req) !== leadJoinSig) continue
				// Must carry all of lead's filters (so zero scan widening).
				const reqFilterSet = new Set(req.filterKeys)
				let superset = true
				for (const fk of leadFilterSet) {
					if (!reqFilterSet.has(fk)) {
						superset = false
						break
					}
				}
				if (!superset) continue
				const extraNodes: ExprNode[] = []
				for (let i = 0; i < req.filterKeys.length; i++) {
					const fk = req.filterKeys[i]
					const fn = req.filterNodes[i]
					if (fk !== undefined && fn && !leadFilterSet.has(fk)) {
						extraNodes.push(fn)
					}
				}
				if (hasExistsNode(extraNodes)) continue
				const reqTime = req.dataset.time[req.query.time]
				if (req.previous && req.period && reqTime) {
					const currNodes: ExprNode[] = [
						...extraNodes,
						{
							kind: 'compare',
							op: '>=',
							left: reqTime.column,
							right: timeBoundParam(reqTime, req.period.start, req.timezone)
						}
					]
					if (req.period.end.getTime() < leadSpan.endMs) {
						currNodes.push({
							kind: 'compare',
							op: '<',
							left: reqTime.column,
							right: timeBoundParam(reqTime, req.period.end, req.timezone)
						})
					}
					const prevNodes: ExprNode[] = [
						...extraNodes,
						{
							kind: 'compare',
							op: '<',
							left: reqTime.column,
							right: timeBoundParam(reqTime, req.period.start, req.timezone)
						}
					]
					if (req.previous.start.getTime() > leadSpan.startMs) {
						prevNodes.push({
							kind: 'compare',
							op: '>=',
							left: reqTime.column,
							right: timeBoundParam(reqTime, req.previous.start, req.timezone)
						})
					}
					absorbedSlices.push({
						entry,
						currWhere: andNodes(currNodes),
						prevWhere: andNodes(prevNodes)
					})
				} else {
					const currNodes: ExprNode[] = [...extraNodes]
					if (req.period && reqTime) {
						if (reqSpan.startMs > leadSpan.startMs) {
							currNodes.push({
								kind: 'compare',
								op: '>=',
								left: reqTime.column,
								right: timeBoundParam(reqTime, req.period.start, req.timezone)
							})
						}
						if (reqSpan.endMs < leadSpan.endMs) {
							currNodes.push({
								kind: 'compare',
								op: '<',
								left: reqTime.column,
								right: timeBoundParam(reqTime, req.period.end, req.timezone)
							})
						}
					}
					if (currNodes.length > 0) {
						absorbedSlices.push({
							entry,
							currWhere: andNodes(currNodes),
							prevWhere: null
						})
					}
				}
			}

			// Build unified GROUPING SETS SelectStatement.
			const select: SelectItem[] = []
			const dimToSelectIndexes = new Map<string, number[]>()
			for (const dimKey of groupDims) {
				const nodes = dimensionNodes(lead.dataset, dimKey, lead.timezone)
				const indexes = [select.length]
				select.push({ alias: columnAlias.groupKey(dimKey), node: nodes.key })
				if (nodes.label) {
					indexes.push(select.length)
					select.push({
						alias: columnAlias.groupLabel(dimKey),
						node: nodes.label
					})
				}
				dimToSelectIndexes.set(dimKey, indexes)
			}
			const totalGroupCols = select.length

			const groupingSets: number[][] = []
			const setKeyToGid = new Map<string, number>()
			const registerSet = (dims: readonly string[]): number => {
				const key = dims.join(',')
				const existing = setKeyToGid.get(key)
				if (existing !== undefined) return existing
				const indexes: number[] = []
				for (const d of dims) {
					const idxs = dimToSelectIndexes.get(d)
					if (idxs) indexes.push(...idxs)
				}
				const gid = groupingSetBitmask(totalGroupCols, indexes)
				groupingSets.push(indexes)
				setKeyToGid.set(key, gid)
				return gid
			}

			const entryToGid = new Map<PendingEntry, number>()
			const entrySliceAliases = new Map<
				PendingEntry,
				{
					curr: Map<string, string>
					prev: Map<string, string>
					extra: Map<string, string>
				}
			>()
			const baseMeasures = new Set<string>()
			let hasGroupedCandidate = false

			for (const candidate of picked) {
				const gid = registerSet(
					candidate.kind === 'ungrouped' ? [] : candidate.lead.groupBy
				)
				for (const entry of candidate.entries) {
					entryToGid.set(entry, gid)
					for (const m of entry.request.measures) baseMeasures.add(m)
				}
				if (candidate.kind === 'grouped') {
					hasGroupedCandidate = true
					usedGroupedSlots.add(candidate.entries)
				} else {
					for (const entry of candidate.entries) usedUngrouped.add(entry)
				}
			}

			// Ensure `()` grouping set exists if any filtered/sub-period KPI was absorbed.
			const emptyGid = absorbedSlices.length > 0 ? registerSet([]) : -1

			const orderedBaseMeasures = Object.keys(lead.dataset.measures).filter(
				(key) => baseMeasures.has(key)
			)
			const dedupedSlices = new Map<string, string>()
			const registerRawSlice = (
				dedupePrefix: string,
				node: ExprNode,
				preferredAlias: string | null
			): string => {
				const dedupe = `${dedupePrefix}\u0000${canonicalJson(node)}`
				const existing = dedupedSlices.get(dedupe)
				if (existing) return existing
				const alias =
					preferredAlias &&
					!select.some((item) => item.alias === preferredAlias)
						? preferredAlias
						: `s${sliceCounter++}_${dedupePrefix}`
				dedupedSlices.set(dedupe, alias)
				select.push({ alias, node })
				return alias
			}
			const registerSlice = (
				m: string,
				sliceWhere: ExprNode,
				preferredAlias: string | null
			): string =>
				registerRawSlice(
					m,
					onlyWhere(measureNode(lead.dataset, m), sliceWhere),
					preferredAlias
				)
			let sliceCounter = 0

			if (isCompared && lead.period && timeField) {
				const currBound: ExprNode = {
					kind: 'compare',
					op: '>=',
					left: timeField.column,
					right: timeBoundParam(timeField, lead.period.start, lead.timezone)
				}
				const prevBound: ExprNode = {
					kind: 'compare',
					op: '<',
					left: timeField.column,
					right: timeBoundParam(timeField, lead.period.start, lead.timezone)
				}
				if (hasGroupedCandidate) {
					select.push(
						{
							alias: GROUPING_CURRENT_COUNT,
							node: {
								kind: 'aggregate',
								fn: 'count',
								arg: null,
								where: currBound
							}
						},
						{
							alias: GROUPING_PREVIOUS_COUNT,
							node: {
								kind: 'aggregate',
								fn: 'count',
								arg: null,
								where: prevBound
							}
						}
					)
				}
				for (const key of orderedBaseMeasures) {
					registerSlice(key, currBound, columnAlias.measure(key))
					registerSlice(key, prevBound, columnAlias.previousMeasure(key))
				}
				for (const item of currencySelectItems(
					lead.dataset,
					orderedBaseMeasures,
					{ extraWhere: currBound }
				)) {
					registerRawSlice(item.alias, item.node, item.alias)
				}
				for (const item of currencySelectItems(
					lead.dataset,
					orderedBaseMeasures,
					{ extraWhere: prevBound, previous: true }
				)) {
					registerRawSlice(item.alias, item.node, item.alias)
				}
			} else {
				for (const key of orderedBaseMeasures) {
					select.push({
						alias: columnAlias.measure(key),
						node: measureNode(lead.dataset, key)
					})
				}
				select.push(...currencySelectItems(lead.dataset, orderedBaseMeasures))
			}

			for (const { entry, currWhere, prevWhere } of absorbedSlices) {
				usedUngrouped.add(entry)
				entryToGid.set(entry, emptyGid)
				const currMap = new Map<string, string>()
				const prevMap = new Map<string, string>()
				const extraMap = new Map<string, string>()
				for (const m of entry.request.measures) {
					if (currWhere) {
						currMap.set(m, registerSlice(m, currWhere, null))
					}
					if (prevWhere) {
						prevMap.set(m, registerSlice(m, prevWhere, null))
					}
				}
				if (currWhere) {
					for (const item of currencySelectItems(
						lead.dataset,
						entry.request.measures,
						{ extraWhere: currWhere }
					)) {
						extraMap.set(
							item.alias,
							registerRawSlice(item.alias, item.node, null)
						)
					}
				}
				if (prevWhere) {
					for (const item of currencySelectItems(
						lead.dataset,
						entry.request.measures,
						{ extraWhere: prevWhere, previous: true }
					)) {
						extraMap.set(
							item.alias,
							registerRawSlice(item.alias, item.node, null)
						)
					}
				}
				entrySliceAliases.set(entry, {
					curr: currMap,
					prev: prevMap,
					extra: extraMap
				})
			}

			if (select.length === totalGroupCols) select.push(ROW_COUNT)

			const allEntries: PendingEntry[] = [
				...picked.flatMap((c) => c.entries),
				...absorbedSlices.map((s) => s.entry)
			]

			const statement = withComment(
				{
					from: lead.dataset.from,
					virtualJoins: [],
					where: intersectTimeBounds([
						...baseWhere(
							lead.dataset,
							lead.tenant,
							lead.period && {
								time: lead.query.time,
								start: lead.previous ? lead.previous.start : lead.period.start,
								end: lead.period.end,
								from: lead.previous ? lead.previous.from : lead.period.from,
								to: lead.period.to
							},
							lead.rowScope
						),
						...lead.filterNodes
					]),
					select,
					groupBy: [],
					groupingSets,
					orderBy: [],
					limit: null,
					now: lead.now
				},
				allEntries.some((e) => e.request.commentTags),
				lead.dataset.key,
				allEntries.map((e) => e.request.metric)
			)

			runShared(
				allEntries,
				(signal) => lead.execute(statement, signal),
				(entry, rows) => {
					const expectedGid = entryToGid.get(entry) ?? 0
					const matched = rows.filter(
						(row) =>
							lead.dialect.decodeNumber(row[GROUPING_MASK_ALIAS]) ===
							expectedGid
					)
					const sliceMap = entrySliceAliases.get(entry)
					if (!entry.request.grouped) {
						const sourceRow = matched[0] ?? {}
						if (!sliceMap) return [sourceRow]
						const projected: Row = {}
						for (const [m, alias] of sliceMap.curr) {
							projected[columnAlias.measure(m)] = sourceRow[alias]
						}
						for (const [m, alias] of sliceMap.prev) {
							projected[columnAlias.previousMeasure(m)] = sourceRow[alias]
						}
						for (const [targetAlias, srcAlias] of sliceMap.extra) {
							projected[targetAlias] = sourceRow[srcAlias]
						}
						return [projected]
					}
					// Compared grouped entries are split + sorted by `splitGroupedComparisonRows`.
					if (entry.request.previous) return matched
					const sorted = sortRawRows(
						entry.request.dataset,
						entry.request.query,
						matched,
						entry.request.dialect
					)
					return sorted.slice(0, entry.request.limit + 1)
				}
			)
		}
	}

	/**
	 * Coalesces ungrouped one-pass requests by span containment and filter pushing
	 * (`FILTER (WHERE ...)` / `-If`), never widening the scanned row set.
	 */
	private coalesceUngrouped(entries: PendingEntry[]): void {
		type Info = {
			entry: PendingEntry
			span: { startMs: number; endMs: number }
			spanWidth: number
			joinSig: string
			filterSet: ReadonlySet<string>
			filterByKey: ReadonlyMap<string, ExprNode>
		}

		const infos: Info[] = entries.map((entry) => {
			const req = entry.request
			const span = spanOf(req)
			const filterByKey = new Map<string, ExprNode>()
			for (let i = 0; i < req.filterKeys.length; i++) {
				const k = req.filterKeys[i]
				const n = req.filterNodes[i]
				if (k !== undefined && n) filterByKey.set(k, n)
			}
			return {
				entry,
				span,
				spanWidth: span.endMs - span.startMs,
				joinSig: requestJoinSignature(req),
				filterSet: new Set(req.filterKeys),
				filterByKey
			}
		})

		// Widest spans first, then fewest filters first so unfiltered queries anchor clusters.
		infos.sort(
			(a, b) => b.spanWidth - a.spanWidth || a.filterSet.size - b.filterSet.size
		)

		type Cluster = {
			span: { startMs: number; endMs: number }
			joinSig: string
			commonKeys: Set<string>
			items: Info[]
		}
		const clusters: Cluster[] = []

		for (const info of infos) {
			let placed = false
			for (const cluster of clusters) {
				if (cluster.joinSig !== info.joinSig) continue
				if (
					info.span.startMs < cluster.span.startMs ||
					info.span.endMs > cluster.span.endMs
				) {
					continue
				}
				const sameSpan =
					info.span.startMs === cluster.span.startMs &&
					info.span.endMs === cluster.span.endMs

				// Compute new filter intersection.
				const nextCommon = new Set<string>()
				for (const key of cluster.commonKeys) {
					if (info.filterSet.has(key)) nextCommon.add(key)
				}

				// If spans differ, only absorb when info carries all of cluster's common filters
				// (so we never widen the wider time scan to unfiltered rows).
				if (!sameSpan && nextCommon.size < cluster.commonKeys.size) continue

				// Verify no non-common filter introduces an `exists` subquery into FILTER (WHERE ...).
				let hasExtraExists = false
				for (const member of [...cluster.items, info]) {
					for (const [key, node] of member.filterByKey) {
						if (
							!nextCommon.has(key) &&
							someNode(node, (n) => n.kind === 'exists')
						) {
							hasExtraExists = true
							break
						}
					}
					if (hasExtraExists) break
				}
				if (hasExtraExists) continue

				cluster.commonKeys = nextCommon
				cluster.items.push(info)
				placed = true
				break
			}
			if (!placed) {
				clusters.push({
					span: info.span,
					joinSig: info.joinSig,
					commonKeys: new Set(info.filterSet),
					items: [info]
				})
			}
		}

		for (const cluster of clusters) {
			if (cluster.items.length === 1) {
				const only = cluster.items[0]?.entry
				if (only) runSolo(only)
				continue
			}
			this.runUngroupedCluster(cluster)
		}
	}

	private runUngroupedCluster(cluster: {
		span: { startMs: number; endMs: number }
		commonKeys: Set<string>
		items: {
			entry: PendingEntry
			span: { startMs: number; endMs: number }
			filterSet: ReadonlySet<string>
			filterByKey: ReadonlyMap<string, ExprNode>
		}[]
	}): void {
		const anchor = cluster.items[0]?.entry.request
		if (!anchor) return
		const { dataset, tenant, rowScope, query, now } = anchor
		const timeField = dataset.time[query.time]
		const clusterPeriod =
			Number.isFinite(cluster.span.startMs) &&
			Number.isFinite(cluster.span.endMs)
				? {
						time: query.time,
						start: new Date(cluster.span.startMs),
						end: new Date(cluster.span.endMs),
						from: localDate(new Date(cluster.span.startMs), anchor.timezone),
						to: addDays(
							localDate(new Date(cluster.span.endMs), anchor.timezone),
							-1
						)
					}
				: null

		const where: ExprNode[] = baseWhere(
			dataset,
			tenant,
			clusterPeriod,
			rowScope
		)

		// Common filters shared by every request in the cluster go directly into WHERE.
		const sortedCommonKeys = [...cluster.commonKeys].sort()
		for (const key of sortedCommonKeys) {
			const node = cluster.items[0]?.filterByKey.get(key)
			if (node) where.push(node)
		}

		// If EVERY request has extra filters beyond commonKeys, add a disjunctive OR(...) guard
		// to WHERE so the database still skips rows that match none of the requests!
		const extraPredicates: ExprNode[] = []
		let anyUnfilteredBeyondCommon = false
		for (const item of cluster.items) {
			const extras: ExprNode[] = []
			for (const [key, node] of item.filterByKey) {
				if (!cluster.commonKeys.has(key)) extras.push(node)
			}
			if (extras.length === 0) {
				anyUnfilteredBeyondCommon = true
				break
			}
			extraPredicates.push(andNodes(extras))
		}
		if (!anyUnfilteredBeyondCommon && extraPredicates.length > 0) {
			const simplified = simplifyDisjunction(extraPredicates)
			if (simplified) where.push(simplified)
		}

		// Build deduplicated SELECT items in dataset definition order for unsliced primary measures,
		// plus scoped aliases (`s0_<key>`) for filtered / sub-period slices.
		const select: SelectItem[] = []
		const dedupe = new Map<string, string>()
		let sliceCounter = 0

		const registerRawColumn = (
			dedupePrefix: string,
			node: ExprNode,
			preferredAlias: string | null
		): string => {
			const dedupeKey = `${dedupePrefix}\u0000${canonicalJson(node)}`
			const existing = dedupe.get(dedupeKey)
			if (existing) return existing
			const alias =
				preferredAlias && !select.some((item) => item.alias === preferredAlias)
					? preferredAlias
					: `s${sliceCounter++}_${dedupePrefix}`
			dedupe.set(dedupeKey, alias)
			select.push({ alias, node })
			return alias
		}

		const registerColumn = (
			measureKey: string,
			sliceNodes: readonly ExprNode[],
			preferredAlias: string | null
		): string => {
			const sliceCond = sliceNodes.length > 0 ? andNodes(sliceNodes) : null
			const baseNode = measureNode(dataset, measureKey)
			return registerRawColumn(
				measureKey,
				sliceCond ? onlyWhere(baseNode, sliceCond) : baseNode,
				preferredAlias
			)
		}

		// Check whether all items share identical unsliced scope (classic fast path: definition order!).
		const allExactSame = cluster.items.every(
			(item) =>
				item.span.startMs === cluster.span.startMs &&
				item.span.endMs === cluster.span.endMs &&
				item.filterSet.size === cluster.commonKeys.size &&
				Boolean(item.entry.request.previous) === Boolean(anchor.previous) &&
				item.entry.request.period?.start.getTime() ===
					anchor.period?.start.getTime()
		)

		const entryMappings = new Map<
			PendingEntry,
			{
				curr: Map<string, string>
				prev: Map<string, string>
				extra: Map<string, string>
			}
		>()

		if (allExactSame) {
			const allMeasures = new Set<string>()
			for (const item of cluster.items) {
				for (const m of item.entry.request.measures) allMeasures.add(m)
			}
			const ordered = Object.keys(dataset.measures).filter((k) =>
				allMeasures.has(k)
			)
			for (const m of ordered) {
				if (anchor.previous && anchor.period && timeField) {
					registerColumn(
						m,
						[
							{
								kind: 'compare',
								op: '>=',
								left: timeField.column,
								right: timeBoundParam(
									timeField,
									anchor.period.start,
									anchor.timezone
								)
							}
						],
						columnAlias.measure(m)
					)
					registerColumn(
						m,
						[
							{
								kind: 'compare',
								op: '<',
								left: timeField.column,
								right: timeBoundParam(
									timeField,
									anchor.period.start,
									anchor.timezone
								)
							}
						],
						columnAlias.previousMeasure(m)
					)
				} else {
					registerColumn(m, [], columnAlias.measure(m))
				}
			}
			if (anchor.previous && anchor.period && timeField) {
				const currBound: ExprNode = {
					kind: 'compare',
					op: '>=',
					left: timeField.column,
					right: timeBoundParam(timeField, anchor.period.start, anchor.timezone)
				}
				const prevBound: ExprNode = {
					kind: 'compare',
					op: '<',
					left: timeField.column,
					right: timeBoundParam(timeField, anchor.period.start, anchor.timezone)
				}
				for (const item of currencySelectItems(dataset, ordered, {
					extraWhere: currBound
				})) {
					registerRawColumn(item.alias, item.node, item.alias)
				}
				for (const item of currencySelectItems(dataset, ordered, {
					extraWhere: prevBound,
					previous: true
				})) {
					registerRawColumn(item.alias, item.node, item.alias)
				}
			} else {
				for (const item of currencySelectItems(dataset, ordered)) {
					registerRawColumn(item.alias, item.node, item.alias)
				}
			}
		} else {
			for (const item of cluster.items) {
				const req = item.entry.request
				const extraFilters: ExprNode[] = []
				for (const [key, node] of item.filterByKey) {
					if (!cluster.commonKeys.has(key)) extraFilters.push(node)
				}
				const currMap = new Map<string, string>()
				const prevMap = new Map<string, string>()
				const extraMap = new Map<string, string>()

				const orderedReqMeasures = Object.keys(dataset.measures).filter((k) =>
					req.measures.includes(k)
				)
				if (req.previous && req.period && timeField) {
					const currSlice: ExprNode[] = [
						...extraFilters,
						{
							kind: 'compare',
							op: '>=',
							left: timeField.column,
							right: timeBoundParam(timeField, req.period.start, req.timezone)
						}
					]
					if (req.period.end.getTime() < cluster.span.endMs) {
						currSlice.push({
							kind: 'compare',
							op: '<',
							left: timeField.column,
							right: timeBoundParam(timeField, req.period.end, req.timezone)
						})
					}
					const prevSlice: ExprNode[] = [
						...extraFilters,
						{
							kind: 'compare',
							op: '<',
							left: timeField.column,
							right: timeBoundParam(timeField, req.period.start, req.timezone)
						}
					]
					if (req.previous.start.getTime() > cluster.span.startMs) {
						prevSlice.push({
							kind: 'compare',
							op: '>=',
							left: timeField.column,
							right: timeBoundParam(timeField, req.previous.start, req.timezone)
						})
					}
					for (const m of orderedReqMeasures) {
						currMap.set(
							m,
							registerColumn(
								m,
								currSlice,
								extraFilters.length === 0 ? columnAlias.measure(m) : null
							)
						)
						prevMap.set(
							m,
							registerColumn(
								m,
								prevSlice,
								extraFilters.length === 0
									? columnAlias.previousMeasure(m)
									: null
							)
						)
					}
					for (const curItem of currencySelectItems(
						dataset,
						orderedReqMeasures,
						{ extraWhere: andNodes(currSlice) }
					)) {
						extraMap.set(
							curItem.alias,
							registerRawColumn(
								curItem.alias,
								curItem.node,
								extraFilters.length === 0 ? curItem.alias : null
							)
						)
					}
					for (const curItem of currencySelectItems(
						dataset,
						orderedReqMeasures,
						{ extraWhere: andNodes(prevSlice), previous: true }
					)) {
						extraMap.set(
							curItem.alias,
							registerRawColumn(
								curItem.alias,
								curItem.node,
								extraFilters.length === 0 ? curItem.alias : null
							)
						)
					}
				} else {
					const currSlice: ExprNode[] = [...extraFilters]
					if (req.period && timeField) {
						if (req.period.start.getTime() > cluster.span.startMs) {
							currSlice.push({
								kind: 'compare',
								op: '>=',
								left: timeField.column,
								right: timeBoundParam(timeField, req.period.start, req.timezone)
							})
						}
						if (req.period.end.getTime() < cluster.span.endMs) {
							currSlice.push({
								kind: 'compare',
								op: '<',
								left: timeField.column,
								right: timeBoundParam(timeField, req.period.end, req.timezone)
							})
						}
					}
					for (const m of orderedReqMeasures) {
						currMap.set(
							m,
							registerColumn(
								m,
								currSlice,
								currSlice.length === 0 ? columnAlias.measure(m) : null
							)
						)
					}
					for (const curItem of currencySelectItems(
						dataset,
						orderedReqMeasures,
						{
							extraWhere: currSlice.length > 0 ? andNodes(currSlice) : null
						}
					)) {
						extraMap.set(
							curItem.alias,
							registerRawColumn(
								curItem.alias,
								curItem.node,
								currSlice.length === 0 ? curItem.alias : null
							)
						)
					}
				}
				entryMappings.set(item.entry, {
					curr: currMap,
					prev: prevMap,
					extra: extraMap
				})
			}
		}

		if (select.length === 0) select.push(ROW_COUNT)

		const clusterEntries = cluster.items.map((item) => item.entry)
		const statement = withComment(
			{
				from: dataset.from,
				virtualJoins: [],
				where: intersectTimeBounds(where),
				select,
				groupBy: [],
				orderBy: [],
				limit: null,
				now
			},
			clusterEntries.some((e) => e.request.commentTags),
			dataset.key,
			clusterEntries.map((e) => e.request.metric)
		)

		runShared(
			clusterEntries,
			(signal) => anchor.execute(statement, signal),
			(entry, rows) => {
				if (allExactSame) return rows
				const mapping = entryMappings.get(entry)
				if (!mapping) return rows
				const raw = rows[0] ?? {}
				const projected: Row = {}
				for (const [m, alias] of mapping.curr) {
					projected[columnAlias.measure(m)] = raw[alias]
				}
				for (const [m, alias] of mapping.prev) {
					projected[columnAlias.previousMeasure(m)] = raw[alias]
				}
				for (const [targetAlias, srcAlias] of mapping.extra) {
					projected[targetAlias] = raw[srcAlias]
				}
				return [projected]
			}
		)
	}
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

function countGroupCols(
	dataset: AnyDataset,
	dims: readonly string[],
	timezone: string
): number {
	let count = 0
	for (const d of dims) {
		const nodes = dimensionNodes(dataset, d, timezone)
		count += nodes.label ? 2 : 1
	}
	return count
}

function buildComparisonSelect(
	req: BatchRequest,
	measures: readonly string[]
): SelectItem[] {
	const field = req.dataset.time[req.query.time]
	if (!field || !req.period) return [ROW_COUNT]
	const boundary = (op: '>=' | '<'): ExprNode => ({
		kind: 'compare',
		op,
		left: field.column,
		right: timeBoundParam(field, req.period?.start as Date, req.timezone)
	})
	const select: SelectItem[] = []
	for (const key of measures) {
		const node = measureNode(req.dataset, key)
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
		...currencySelectItems(req.dataset, measures, {
			extraWhere: boundary('>=')
		}),
		...currencySelectItems(req.dataset, measures, {
			extraWhere: boundary('<'),
			previous: true
		})
	)
	return select.length > 0 ? select : [ROW_COUNT]
}

function buildGroupedStatement(
	req: BatchRequest,
	measures: readonly string[],
	limitOverride?: number
): SelectStatement {
	const context: PlanContext = {
		tenant: req.tenant,
		timezone: req.timezone,
		period: req.period,
		now: req.now,
		resolvedValues: new Map<string, readonly (string | number)[]>(),
		rowScope: req.rowScope
	}
	// Preserve resolved values in filters since req.filters already holds resolved keys.
	const query: NormalizedQuery = {
		...req.query,
		filters: [...req.filters],
		measures: [...measures],
		sort: req.sort,
		...(limitOverride !== undefined && { limit: limitOverride })
	}
	if (req.previous && req.period) {
		return planGroupedComparison(
			req.dataset,
			query,
			{ ...context, period: req.period },
			req.previous
		)
	}
	return planQuery(req.dataset, query, context, true)
}

/** Splits a single-scan grouped comparison row set into separate current and previous raw rows. */
export function splitGroupedComparisonRows(
	dataset: AnyDataset,
	query: NormalizedQuery,
	rawRows: readonly Row[],
	dialect: Dialect
): { currentRows: Row[]; previousRows: Row[] } {
	const currentRows: Row[] = []
	const previousRows: Row[] = []
	const groupAliases = new Set<string>()
	for (const key of query.groupBy) {
		groupAliases.add(columnAlias.groupKey(key))
		groupAliases.add(columnAlias.groupLabel(key))
	}

	const curMinPrefix = columnAlias.currencyMin('')
	const curMaxPrefix = columnAlias.currencyMax('')
	const prevCurMinPrefix = columnAlias.prevCurrencyMin('')
	const prevCurMaxPrefix = columnAlias.prevCurrencyMax('')

	for (const row of rawRows) {
		const currCount = dialect.decodeNumber(row[GROUPING_CURRENT_COUNT]) ?? 0
		const prevCount = dialect.decodeNumber(row[GROUPING_PREVIOUS_COUNT]) ?? 0
		if (currCount > 0) {
			const curr: Row = {}
			for (const [k, v] of Object.entries(row)) {
				if (
					groupAliases.has(k) ||
					k.startsWith('m_') ||
					k.startsWith(curMinPrefix) ||
					k.startsWith(curMaxPrefix)
				) {
					curr[k] = v
				}
			}
			currentRows.push(curr)
		}
		if (prevCount > 0) {
			const prev: Row = {}
			for (const [k, v] of Object.entries(row)) {
				if (groupAliases.has(k)) prev[k] = v
				else if (k.startsWith('p_')) {
					prev[columnAlias.measure(k.slice(2))] = v
				} else if (k.startsWith(prevCurMinPrefix)) {
					prev[columnAlias.currencyMin(k.slice(prevCurMinPrefix.length))] = v
				} else if (k.startsWith(prevCurMaxPrefix)) {
					prev[columnAlias.currencyMax(k.slice(prevCurMaxPrefix.length))] = v
				}
			}
			previousRows.push(prev)
		}
	}

	return {
		currentRows: sortRawRows(dataset, query, currentRows, dialect).slice(
			0,
			query.limit + 1
		),
		previousRows: sortRawRows(dataset, query, previousRows, dialect).slice(
			0,
			query.limit + 1
		)
	}
}
