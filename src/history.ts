/**
 * Reuses what a dataset counted over days that are over (`historyTtlMs`). Asked again, a
 * statement whose period runs into today is read in two parts: the finished days, which are kept
 * in memory, and today, which is read every time. The parts are merged to the rows the whole
 * statement would have returned; one that cannot be merged exactly runs whole.
 */
import { type Dialect, GROUPING_MASK_ALIAS } from './compile.js'
import {
	type AnyDataset,
	type AnyMeasure,
	finestTimeBucket
} from './dataset.js'
import { type ExprNode, someNode } from './expr.js'
import {
	type IsoDate,
	type ResolvedPeriod,
	addDays,
	floorBucketKey,
	localDate,
	periodFromDaysUnchecked
} from './period.js'
import {
	columnAlias,
	fieldZone,
	planGroupingSets,
	rollupHelperItems,
	sortRawRows,
	sqlMeasures,
	timeFieldOf
} from './plan.js'
import {
	type BatchRequest,
	plannedStatement,
	requestContext,
	requestNodes
} from './planner.js'
import { setEntry } from './records.js'
import { type Shared, share } from './share.js'

type Row = Record<string, unknown>
type Submit = (request: BatchRequest) => Promise<readonly Row[]>

/** Groups of a statement, and distinct keys of a group, up to which parts are merged. */
const MAX_GROUPS = 10_000
/** Values kept in memory over all statements. The least recently used go first. */
const MAX_VALUES = 500_000
/** Statements remembered as asked before. */
const MAX_ASKED = 2_000

/** How the parts of one measure become the whole's value. */
type MeasureState =
	| { kind: 'add' | 'min' | 'max' | 'keys'; column: string }
	/** `avg` and `share`: two additive columns, divided last. */
	| { kind: 'divide'; sum: string; count: string }

type PartDataset = {
	/** The dataset with an average as its sum and count, and a distinct count as its keys. */
	dataset: AnyDataset
	states: ReadonlyMap<string, MeasureState>
}

const partDatasets = new WeakMap<AnyDataset, PartDataset>()

function partDatasetOf(dataset: AnyDataset): PartDataset {
	const cached = partDatasets.get(dataset)
	if (cached) return cached
	const measures: Record<string, AnyMeasure> = {}
	const states = new Map<string, MeasureState>()
	const column = (base: AnyMeasure, key: string, node: ExprNode) => {
		setEntry(measures, key, { ...base, kind: 'aggregate', node } as AnyMeasure)
		return key
	}
	const helper = (name: string): string =>
		Object.hasOwn(dataset.measures, name) ? helper(`${name}_`) : name
	for (const [key, entry] of Object.entries<AnyMeasure>(dataset.measures)) {
		if (entry.kind !== 'aggregate' && entry.kind !== 'share') continue
		// Currencies are checked over the rows of a whole statement.
		if (entry.result === 'money' && dataset.currencyColumn) continue
		const [sum, count] = rollupHelperItems(dataset, [key])
		if (sum && count) {
			states.set(key, {
				kind: 'divide',
				sum: column(entry, helper(`${key}_sum`), sum.node),
				count: column(entry, helper(`${key}_count`), count.node)
			})
			continue
		}
		if (entry.kind !== 'aggregate') continue
		const { node } = entry
		if (node.fn === 'count' || node.fn === 'sum') {
			states.set(key, { kind: 'add', column: column(entry, key, node) })
		} else if (node.fn === 'min' || node.fn === 'max') {
			states.set(key, { kind: node.fn, column: column(entry, key, node) })
		} else if (node.fn === 'countDistinct') {
			const keys: ExprNode = { ...node, maxKeys: MAX_GROUPS }
			states.set(key, { kind: 'keys', column: column(entry, key, keys) })
		}
	}
	const part = { dataset: { ...dataset, measures }, states }
	partDatasets.set(dataset, part)
	return part
}

/** The states of every measure `req` reads, or null when one cannot be merged exactly. */
function statesOf(req: BatchRequest): Map<string, MeasureState> | null {
	const { states } = partDatasetOf(req.dataset)
	const needed = new Map<string, MeasureState>()
	for (const key of sqlMeasures(req.dataset, req.measures)) {
		const state = states.get(key)
		if (!state) return null
		if (state.kind === 'keys' && !req.dialect.capabilities?.distinctKeys)
			return null
		needed.set(key, state)
	}
	return needed
}

/** `req` over some of its days, as it is. */
function over(req: BatchRequest, period: ResolvedPeriod): BatchRequest {
	const part: BatchRequest = {
		...req,
		period,
		alone: () => plannedStatement(part, part.measures)
	}
	return part
}

/** `req` over some of its days, with every group and measures that can be merged. */
function mergeableOver(
	req: BatchRequest,
	part: 'history' | 'today',
	period: ResolvedPeriod,
	states: ReadonlyMap<string, MeasureState>
): BatchRequest {
	const { dataset } = partDatasetOf(req.dataset)
	const measures = [...states.values()].flatMap((state) =>
		state.kind === 'divide' ? [state.sum, state.count] : [state.column]
	)
	const [firstGroup] = req.query.groupBy
	const sets = req.explicitGroupingSets
	const request: BatchRequest = {
		...req,
		dataset,
		part,
		period,
		measures,
		rollupHelpers: undefined,
		query: {
			...req.query,
			measures,
			sort:
				req.grouped && !sets && firstGroup !== undefined
					? { by: firstGroup, direction: 'asc' }
					: null,
			limit: MAX_GROUPS,
			totals: false
		},
		alone: () =>
			sets
				? planGroupingSets(
						dataset,
						request.query,
						requestContext(request),
						sets.totalsGid !== null
					).statement
				: plannedStatement(request, measures)
	}
	return request
}

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/

function decimalText(value: unknown): string {
	return typeof value === 'object' &&
		value !== null &&
		'toFixed' in value &&
		typeof value.toFixed === 'function'
		? String(value.toFixed())
		: String(value)
}

/** `a + b`, exact for the decimals and 64-bit integers a driver returns as text or objects. */
function add(a: unknown, b: unknown, dialect: Dialect): unknown {
	if (a === null || a === undefined) return b ?? null
	if (b === null || b === undefined) return a
	if (typeof a === 'number' && typeof b === 'number') return a + b
	const [x, y] = [decimalText(a), decimalText(b)]
	if (!DECIMAL_RE.test(x) || !DECIMAL_RE.test(y)) {
		return (dialect.decodeNumber(a) ?? 0) + (dialect.decodeNumber(b) ?? 0)
	}
	const digits = (text: string) => text.split('.')[1]?.length ?? 0
	const scale = Math.max(digits(x), digits(y))
	const scaled = (text: string) =>
		BigInt(text.replace('.', '') + '0'.repeat(scale - digits(text)))
	const total = scaled(x) + scaled(y)
	if (scale === 0) return String(total)
	const text = String(total < 0n ? -total : total).padStart(scale + 1, '0')
	return `${total < 0n ? '-' : ''}${text.slice(0, -scale)}.${text.slice(-scale)}`
}

/** The groups of `history` and `today` as one, or null when only the whole statement can tell. */
function mergeGroups(
	req: BatchRequest,
	states: ReadonlyMap<string, MeasureState>,
	history: readonly Row[],
	today: readonly Row[]
): Row[] | null {
	if (history.length > MAX_GROUPS || today.length > MAX_GROUPS) return null
	const { dialect } = req
	const dims = req.grouped ? req.query.groupBy : []
	const keyAliases = dims.map(columnAlias.groupKey)
	if (req.explicitGroupingSets) keyAliases.push(GROUPING_MASK_ALIAS)
	const labelAliases = dims.map(columnAlias.groupLabel)
	const groupOf = (row: Row) => {
		let group = ''
		for (const alias of keyAliases) {
			const key = row[alias]
			group += key === null ? '-' : `${String(key).length}:${key}`
		}
		return group
	}
	const groups = new Map<string, [Row | undefined, Row | undefined]>()
	for (const [index, rows] of [history, today].entries()) {
		for (const row of rows) {
			const group = groupOf(row)
			const pair = groups.get(group) ?? [undefined, undefined]
			// Two groups with one key differ in their label, which may also change between the parts.
			if (pair[index]) return null
			pair[index] = row
			groups.set(group, pair)
		}
	}

	const merged: Row[] = []
	for (const [before, now] of groups.values()) {
		const row: Row = {}
		const named = now ?? before
		for (const alias of keyAliases) row[alias] = named?.[alias]
		// A label renamed since the history was read shows as it is now.
		for (const alias of labelAliases) {
			if (named && alias in named) row[alias] = named[alias]
		}
		const sum = (key: string) => {
			const alias = columnAlias.measure(key)
			return add(before?.[alias], now?.[alias], dialect)
		}
		for (const [key, state] of states) {
			const alias = columnAlias.measure(key)
			if (state.kind === 'add') {
				row[alias] = sum(state.column)
			} else if (state.kind === 'divide') {
				const total = sum(state.sum)
				const count = sum(state.count)
				const by = dialect.decodeNumber(count) ?? 0
				row[alias] = by > 0 ? (dialect.decodeNumber(total) ?? 0) / by : null
				if (req.rollupHelpers) {
					row[columnAlias.rollupSum(key)] = total
					row[columnAlias.rollupCount(key)] = count
				}
			} else if (state.kind === 'keys') {
				const old = before ? (before[alias] as Keys) : NO_KEYS
				const live = now ? keysIn(now[alias]) : NO_KEYS
				if (!old || !live) return null
				let count = old.size
				for (const item of live) if (!old.has(item)) count++
				row[alias] = count
			} else {
				const a = dialect.decodeNumber(before?.[alias])
				const b = dialect.decodeNumber(now?.[alias])
				const pick = state.kind === 'min' ? Math.min : Math.max
				row[alias] = a === null || b === null ? (a ?? b) : pick(a, b)
			}
		}
		merged.push(row)
	}
	return merged
}

/** The distinct keys of a group, or null for more than `MAX_GROUPS` of them. */
type Keys = ReadonlySet<unknown> | null
const NO_KEYS: Keys = new Set()
const keysIn = (value: unknown): Keys =>
	typeof value === 'string' ? new Set(JSON.parse(value)) : null

/** `rows` with their keys read, once for all the queries they are kept for. */
function readKeys(
	rows: readonly Row[],
	states: ReadonlyMap<string, MeasureState>
): readonly Row[] {
	const aliases = [...states]
		.filter(([, state]) => state.kind === 'keys')
		.map(([key]) => columnAlias.measure(key))
	if (aliases.length === 0) return rows
	return rows.map((row) => {
		const read: Row = { ...row }
		for (const alias of aliases) read[alias] = keysIn(row[alias])
		return read
	})
}

/** What decides the rows of `req`. */
function keyOf(req: BatchRequest): string {
	const { query, period } = req
	return JSON.stringify([
		req.dataset.key,
		req.tenantKey,
		req.timezone,
		req.rowScopeKey,
		req.currencyKey,
		query.time,
		period?.from,
		period?.to,
		req.grouped ? query.groupBy : [],
		req.explicitGroupingSets?.sets ?? null,
		req.explicitGroupingSets?.totalsGid ?? null,
		req.measures,
		req.filterKeys,
		req.grouped && !req.explicitGroupingSets
			? [query.sort?.by, query.sort?.direction, query.limit]
			: null,
		Boolean(req.rollupHelpers),
		req.part ?? null
	])
}

/** Whether the groups of a statement that returned `rows`, and their distinct keys, are few enough. */
function fits(
	req: BatchRequest,
	states: ReadonlyMap<string, MeasureState>,
	rows: readonly Row[]
): boolean {
	const keyCounts = [...states]
		.filter(([, state]) => state.kind === 'keys')
		.map(([key]) => columnAlias.measure(key))
	// Cut at its limit, it does not show how many keys the other groups have.
	const cut = req.grouped && rows.length > req.query.limit
	if (rows.length > MAX_GROUPS || (cut && keyCounts.length > 0)) return false
	return rows.every((row) =>
		keyCounts.every(
			(alias) => (req.dialect.decodeNumber(row[alias]) ?? 0) <= MAX_GROUPS
		)
	)
}

type Kept = { at: number; rows: readonly Row[]; values: number }

export class History {
	private readonly kept = new Map<string, Kept>()
	private readonly running = new Map<string, Shared<readonly Row[]>>()
	/** The statements asked before, and whether what they count can be merged. */
	private readonly asked = new Map<string, boolean>()
	private values = 0

	/**
	 * The rows of `req`, reading only what is not in memory yet through `submit`. `refresh`
	 * reads the finished days again too.
	 */
	run(
		req: BatchRequest,
		ttlMs: number,
		submit: Submit,
		refresh: boolean
	): Promise<readonly Row[]> {
		const { period, dataset, query } = req
		if (!period || readsClock(req)) return submit(req)
		const zone = fieldZone(timeFieldOf(dataset, query.time), req.timezone)
		const today = localDate(req.now, zone)
		if (period.from >= today) return submit(req)
		const keep = (part: BatchRequest, read: Submit = submit) =>
			this.keep(part, ttlMs, read, refresh)
		if (period.to < today) return keep(req)

		const key = keyOf(req)
		const states = statesOf(req)
		const mergeable = this.asked.get(key)
		if (mergeable === undefined) {
			// The first time it runs whole, which costs no more than without history and tells
			// how much there is to merge.
			return submit(req).then((rows) => {
				this.remember(key, states !== null && fits(req, states, rows))
				return rows
			})
		}

		const days = (from: IsoDate, to: IsoDate) =>
			periodFromDaysUnchecked(from, to, zone)
		// Groups of time buckets before `open` are complete; today can add to the others.
		const bucket = req.explicitGroupingSets
			? null
			: finestTimeBucket(dataset, query.time, req.grouped ? query.groupBy : [])
		const bucketStart = bucket
			? (floorBucketKey(today, bucket.unit) as IsoDate)
			: period.from
		const open = bucketStart > period.from ? bucketStart : period.from
		const closed =
			open > period.from
				? keep(over(req, days(period.from, addDays(open, -1))))
				: null
		const finish = (rows: readonly Row[]) =>
			req.grouped && !req.explicitGroupingSets
				? sortRawRows(dataset, query, [...rows], req.dialect).slice(
						0,
						query.limit + 1
					)
				: rows

		if (!mergeable || !states) {
			if (!closed) return submit(req)
			const live = submit(over(req, days(open, period.to)))
			return Promise.all([closed, live]).then(([before, now]) =>
				finish([...before, ...now])
			)
		}

		const history =
			open < today
				? keep(
						mergeableOver(
							req,
							'history',
							days(open, addDays(today, -1)),
							states
						),
						(part) => submit(part).then((rows) => readKeys(rows, states))
					)
				: []
		return Promise.all([
			closed ?? [],
			history,
			submit(mergeableOver(req, 'today', days(today, period.to), states))
		]).then(([complete, before, live]) => {
			const merged = mergeGroups(req, states, before, live)
			if (merged) return finish([...complete, ...merged])
			this.remember(key, false)
			return submit(req)
		})
	}

	private keep(
		req: BatchRequest,
		ttlMs: number,
		submit: Submit,
		refresh: boolean
	): Promise<readonly Row[]> {
		const key = keyOf(req)
		const load = (signal: AbortSignal | undefined) =>
			submit({ ...req, signal }).then((rows) => {
				this.write(key, req.now, rows)
				return rows
			})
		if (refresh) return load(req.signal)
		const rows = this.read(key, req.now, ttlMs)
		return rows
			? Promise.resolve(rows)
			: share(this.running, key, load, req.signal)
	}

	private read(
		key: string,
		now: Date,
		ttlMs: number
	): readonly Row[] | undefined {
		const entry = this.kept.get(key)
		if (!entry) return undefined
		this.kept.delete(key)
		const age = now.getTime() - entry.at
		if (age < 0 || age >= ttlMs) {
			this.values -= entry.values
			return undefined
		}
		// Back in as the most recently used.
		this.kept.set(key, entry)
		return entry.rows
	}

	private write(key: string, now: Date, rows: readonly Row[]): void {
		let values = 1
		for (const row of rows) {
			for (const value of Object.values(row)) {
				values += value instanceof Set ? value.size : 1
			}
		}
		this.values += values - (this.kept.get(key)?.values ?? 0)
		this.kept.delete(key)
		this.kept.set(key, { at: now.getTime(), rows, values })
		for (const [oldest, entry] of this.kept) {
			if (this.values <= MAX_VALUES) break
			this.kept.delete(oldest)
			this.values -= entry.values
		}
	}

	private remember(key: string, mergeable: boolean): void {
		this.asked.delete(key)
		this.asked.set(key, mergeable)
		if (this.asked.size <= MAX_ASKED) return
		for (const oldest of this.asked.keys()) {
			this.asked.delete(oldest)
			break
		}
	}
}

/** Whether `req` compares with the current time (`minutesAgo`), so its history does not stand still. */
function readsClock(req: BatchRequest): boolean {
	return requestNodes(req).some((node) =>
		someNode(node, ({ kind }) => kind === 'minutesAgo')
	)
}
