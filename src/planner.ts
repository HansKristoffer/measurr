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
	type Dialect,
	GROUPING_MASK_ALIAS,
	type SelectStatement,
	collectJoins
} from './compile.js'
import type { AnyDataset } from './dataset.js'
import { type ExprNode, hasExists } from './expr.js'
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
	groupColumns,
	groupingSets,
	isOnePass,
	maxPossibleGroups,
	measureColumns,
	measureNode,
	moneyLeafMeasures,
	planComparison,
	planQuery,
	previousRow,
	sortRawRows,
	timeBound,
	timeFieldOf,
	withComment
} from './plan.js'
import { MAX_GROUPING_SET_COLUMNS } from './query.js'
import { type Shared, pushTo, share } from './share.js'

type Row = Record<string, unknown>

export type BatchRequest = {
	dataset: AnyDataset
	dialect: Dialect
	execute: (
		statement: SelectStatement,
		signal: AbortSignal | undefined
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

type Span = { startMs: number; endMs: number }

/** Output alias -> the shared statement's column holding it, for one query. */
type Projection = Map<string, string>

const MAX_GROUPING_SET_ROWS = 1000

/** Stable identifier for the join tables a request's statement pulls in. */
function requestJoinSignature(req: BatchRequest): string {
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
	return collectJoins(nodes, req.dataset.from, groups.virtualJoins, where)
		.map(
			(join) =>
				`${join.type}:${join.table.schema ?? ''}.${join.table.name}:${join.table.alias ?? ''}`
		)
		.sort()
		.join('|')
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
	slice: Slice
): Projection {
	const projection: Projection = new Map()
	const add = (where: ExprNode | null, previous: boolean) => {
		for (const read of [
			columns.measures(measures, where, previous, slice.whole),
			columns.currencies(measures, where, previous, slice.whole)
		]) {
			for (const [alias, column] of read) projection.set(alias, column)
		}
	}
	add(slice.current.length > 0 ? and(slice.current) : null, false)
	if (slice.previous) add(and(slice.previous), true)
	return projection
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
	signal: AbortSignal | undefined
): Promise<readonly Row[]> {
	return req.execute(
		withComment(req.alone(), req.commentTags, req.dataset.key, [req.metric]),
		signal
	)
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
				// Retry solo so one failing measure never fails sibling queries in the batch.
				runAlone(entry.request, entry.request.signal).then(
					entry.resolve,
					entry.reject
				)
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
			pushTo(this.pendingCacheGets, fn, { key, entry, resolve })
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
		// alone, and alone it runs side by side with the rest.
		const coalesceable: PendingEntry[] = []
		const mixed: {
			entry: PendingEntry
			onePass: string[]
			multiPass: string[]
		}[] = []
		for (const entry of entries) {
			const { dataset, dialect, measures, grouped } = entry.request
			const onePass = measures.filter((m) => isOnePass(dataset, m, dialect))
			if (onePass.length === measures.length) {
				coalesceable.push(entry)
			} else if (!grouped && onePass.length > 0) {
				const multiPass = measures.filter((m) => !onePass.includes(m))
				mixed.push({ entry, onePass, multiPass })
			} else {
				runSolo(entry)
			}
		}
		// The one-pass half of a mixed ungrouped query can join a one-pass sibling's statement
		// (and give a grouping-sets scan its second set); without a sibling, splitting only adds
		// a statement.
		const canShare = coalesceable.length > 0
		for (const { entry, onePass, multiPass } of mixed) {
			if (!canShare) {
				runSolo(entry)
				continue
			}
			const [onePassEntry, multiPassEntry] = splitEntry(entry, [
				onePass,
				multiPass
			])
			if (onePassEntry) coalesceable.push(onePassEntry)
			if (multiPassEntry) runSolo(multiPassEntry)
		}
		if (coalesceable.length < 2) {
			for (const entry of coalesceable) runSolo(entry)
			return
		}

		// Grouped queries over the same groups, sort, filters and period share a statement.
		const groupedBuckets = new Map<string, PendingEntry[]>()
		const ungroupedEntries: PendingEntry[] = []
		for (const entry of coalesceable) {
			const req = entry.request
			if (!req.grouped) {
				ungroupedEntries.push(entry)
				continue
			}
			const key = JSON.stringify([
				req.period && [req.period.start.getTime(), req.period.end.getTime()],
				req.previous?.start.getTime() ?? null,
				req.query.groupBy,
				req.query.sort && [req.query.sort.by, req.query.sort.direction],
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

		const remainingUngrouped = ungroupedEntries.filter(
			(entry) => !usedUngrouped.has(entry)
		)
		if (remainingUngrouped.length > 0) {
			this.coalesceUngrouped(remainingUngrouped)
		}
	}

	/**
	 * Runs exact-match grouped callers as one statement with every caller's measures at
	 * `max(limit) + 1`, slicing per caller so different limits still share it.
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
		for (const { request } of entries) {
			maxLimit = Math.max(maxLimit, request.query.limit)
			for (const m of request.measures) measures.add(m)
		}
		const statement = withComment(
			plannedStatement(
				first,
				definitionOrder(first.dataset, measures),
				maxLimit
			),
			entries.some((e) => e.request.commentTags),
			first.dataset.key,
			entries.map((e) => e.request.metric)
		)
		runShared(
			entries,
			(signal) => first.execute(statement, signal),
			(entry, rows) =>
				entry.request.previous
					? rows
					: rows.slice(0, entry.request.query.limit + 1)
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
			entries: PendingEntry[]
			lead: BatchRequest
			maxGroups: number
		}
		const setKey = (c: Candidate) => c.lead.query.groupBy.join(',')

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

		for (const candidates of byScan.values()) {
			if (new Set(candidates.map(setKey)).size < 2) continue
			const lead = candidates[0]?.lead
			if (!lead) continue

			// Take candidates while the grouping columns and bounded rows fit.
			const groupDims: string[] = []
			let columnCount = 0
			let rowCount = 0
			const picked: Candidate[] = []
			for (const candidate of candidates) {
				const added = candidate.lead.query.groupBy.filter(
					(d) => !groupDims.includes(d)
				)
				const addedColumns = groupColumns(lead.dataset, added, lead.timezone)
					.select.length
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
			}
			if (new Set(picked.map(setKey)).size < 2) continue

			// Also absorb ungrouped KPIs whose rows this scan already reads, as slices of `()`.
			const span = spanOf(lead)
			const shared = new Set(lead.filterKeys)
			const joinSig = requestJoinSignature(lead)
			const absorbed: {
				entry: PendingEntry
				slice: Slice
			}[] = []
			for (const entry of ungroupedEntries) {
				if (usedUngrouped.has(entry)) continue
				if (picked.some((c) => c.entries.includes(entry))) continue
				const req = entry.request
				if (!lead.previous && req.previous) continue
				const reqSpan = spanOf(req)
				if (reqSpan.startMs < span.startMs || reqSpan.endMs > span.endMs) {
					continue
				}
				if (requestJoinSignature(req) !== joinSig) continue
				if (![...shared].every((key) => req.filterKeys.includes(key))) continue
				const extra = extraFilters(req, shared)
				if (extra.some(hasExists)) continue
				const slice = sliceOf(req, extra, span)
				if (slice.current.length > 0 || slice.previous) {
					absorbed.push({ entry, slice })
				}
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
			if (lead.previous && lead.period) {
				addComparisonColumns(
					columns,
					ordered,
					timeFieldOf(lead.dataset, lead.query.time),
					lead.period.start,
					lead.timezone,
					picked.some((c) => c.lead.grouped)
				)
			} else {
				columns.measures(ordered, null)
				columns.currencies(ordered, null)
			}

			const projections = new Map<PendingEntry, Projection>()
			const emptyGid = absorbed.length > 0 ? sets.register([]) : -1
			for (const { entry, slice } of absorbed) {
				usedUngrouped.add(entry)
				gidOf.set(entry, emptyGid)
				projections.set(entry, addSlice(columns, entry.request.measures, slice))
			}
			if (columns.select.length === groups.select.length) {
				columns.select.push(ROW_COUNT)
			}

			const allEntries = [
				...picked.flatMap((c) => c.entries),
				...absorbed.map((s) => s.entry)
			]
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
					const gid = gidOf.get(entry)
					const matched = rows.filter(
						(row) => lead.dialect.decodeNumber(row[GROUPING_MASK_ALIAS]) === gid
					)
					const req = entry.request
					if (!req.grouped) {
						const row = matched[0] ?? {}
						const projection = projections.get(entry)
						return [projection ? project(row, projection) : row]
					}
					// Compared grouped entries are split + sorted by `splitGroupedComparisonRows`.
					if (req.previous) return matched
					return sortRawRows(
						req.dataset,
						req.query,
						matched,
						req.dialect
					).slice(0, req.query.limit + 1)
				}
			)
		}
	}

	/**
	 * Coalesces ungrouped one-pass requests by span containment and filter pushing
	 * (`FILTER (WHERE ...)` / `-If`), never widening the scanned row set.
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

		for (const cluster of clusters) {
			if (cluster.entries.length === 1) {
				runSolo(cluster.entries[0] as PendingEntry)
			} else {
				this.runUngroupedCluster(cluster)
			}
		}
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
			(signal) => anchor.execute(statement, signal),
			(entry, rows) => [
				project(rows[0] ?? {}, projections[entries.indexOf(entry)] ?? new Map())
			]
		)
	}
}

type UngroupedCluster = {
	span: Span
	joinSig: string
	commonKeys: ReadonlySet<string>
	entries: PendingEntry[]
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
	limit = req.query.limit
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
		limit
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
