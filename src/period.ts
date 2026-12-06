import type { TimeBucketUnit } from './expr.js'

/**
 * Periods are whole local days in the tenant's timezone. A period `{ from, to }` covers
 * `from` 00:00 up to (not including) the day after `to` 00:00, converted to instants, so the
 * database compares plain timestamps and can use its time index.
 */

/** A calendar date in `YYYY-MM-DD` format. */
export type IsoDate = `${number}-${number}-${number}`

/** A local hour bucket key in `YYYY-MM-DDTHH:00` format. */
export type IsoHour = `${number}-${number}-${number}T${number}:${number}`

/** Any time-bucket key: `IsoDate` for day/week/month/quarter/year, `IsoHour` for hour. */
export type TimeBucketKey = IsoDate | IsoHour

export const PERIOD_PRESETS = [
	'today',
	'yesterday',
	'thisWeek',
	'lastWeek',
	'thisMonth',
	'lastMonth',
	'thisQuarter',
	'lastQuarter',
	'thisYear',
	'lastYear'
] as const

export type PeriodPreset = (typeof PERIOD_PRESETS)[number]

export const COMPARISON_MODES = [
	'previousPeriod',
	'sameWeekdays',
	'previousYear',
	'previousYearSameWeekdays'
] as const

/** How a query compares against an earlier period. */
export type ComparisonMode = (typeof COMPARISON_MODES)[number]

/** A range of days: what `resolvePeriod` turns into instants. */
export type PeriodRange =
	| { last: { days: number } }
	| { from: IsoDate; to: IsoDate }
	| { preset: PeriodPreset }

/** A range of days, or `{ all: true }` for no time filter. */
export type PeriodInput = PeriodRange | { all: true }

export type ResolvedPeriod = {
	/** First local day, `YYYY-MM-DD`. */
	from: IsoDate
	/** Last local day, inclusive. */
	to: IsoDate
	timezone: string
	/** Inclusive start instant. */
	start: Date
	/** Exclusive end instant. */
	end: Date
	days: number
}

export const MAX_PERIOD_DAYS = 731
export const DEFAULT_PERIOD = {
	last: { days: 30 }
} as const satisfies PeriodInput

const DAY_MS = 86_400_000
/** Six-hour UTC window for caching constant timezone offsets (null when a DST transition falls inside). */
const OFFSET_WINDOW_MS = 21_600_000
const MAX_OFFSET_WINDOWS = 2048

const TWO_DIGITS = Array.from({ length: 100 }, (_, n) =>
	n < 10 ? `0${n}` : String(n)
)

const formatterCache = new Map<string, Intl.DateTimeFormat>()
const offsetWindowCache = new Map<string, Map<number, number | null>>()
const validTimezoneCache = new Set<string>(['UTC'])
const localDayStartCache = new Map<string, Map<string, number>>()
const dstLocalDateCache = new Map<string, Map<number, IsoDate>>()
const MAX_LOCAL_DAY_CACHE = 4096

function formatter(timezone: string): Intl.DateTimeFormat {
	let cached = formatterCache.get(timezone)
	if (!cached) {
		cached = new Intl.DateTimeFormat('en-US', {
			timeZone: timezone,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		})
		formatterCache.set(timezone, cached)
	}

	return cached
}

/** True for an IANA name the runtime knows. Names are also inlined in SQL, so be strict. */
export function isValidTimezone(timezone: string): boolean {
	if (validTimezoneCache.has(timezone)) return true
	if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(timezone)) return false

	try {
		formatter(timezone)
		validTimezoneCache.add(timezone)
		return true
	} catch {
		return false
	}
}

export function localParts(instant: Date, timezone: string) {
	let year = 0
	let month = 1
	let day = 1
	let hour = 0
	let minute = 0
	let second = 0
	for (const part of formatter(timezone).formatToParts(instant)) {
		switch (part.type) {
			case 'year':
				year = Number(part.value)
				break
			case 'month':
				month = Number(part.value)
				break
			case 'day':
				day = Number(part.value)
				break
			case 'hour':
				hour = Number(part.value)
				break
			case 'minute':
				minute = Number(part.value)
				break
			case 'second':
				second = Number(part.value)
				break
		}
	}

	return { year, month, day, hour, minute, second }
}

/** Milliseconds the timezone is ahead of UTC at `instant`. */
function offsetAt(instant: Date, timezone: string): number {
	const p = localParts(instant, timezone)
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)

	return asUtc - (instant.getTime() - instant.getUTCMilliseconds())
}

/**
 * Constant UTC offset for the 6-hour window holding `ms`, or `null` when a DST change occurs
 * inside the window (in which case callers fall back to `Intl.DateTimeFormat`).
 */
function cachedWindowOffset(ms: number, timezone: string): number | null {
	let byWindow = offsetWindowCache.get(timezone)
	if (!byWindow) {
		byWindow = new Map()
		offsetWindowCache.set(timezone, byWindow)
	}
	const window = Math.floor(ms / OFFSET_WINDOW_MS)
	const existing = byWindow.get(window)
	if (existing !== undefined) return existing

	const startMs = window * OFFSET_WINDOW_MS
	const startOffset = offsetAt(new Date(startMs), timezone)
	const endOffset = offsetAt(new Date(startMs + OFFSET_WINDOW_MS), timezone)
	const stable = startOffset === endOffset ? startOffset : null
	if (byWindow.size >= MAX_OFFSET_WINDOWS) byWindow.clear()
	byWindow.set(window, stable)
	return stable
}

/** The local calendar date of `instant` in `timezone`, as `YYYY-MM-DD`. */
export function localDate(instant: Date, timezone: string): IsoDate {
	const ms = instant.getTime()
	if (timezone === 'UTC') return formatDate(ms)

	const offset = cachedWindowOffset(ms, timezone)
	if (offset !== null) return formatDate(ms + offset)

	// DST transition window: cache by exact minute so repeated calls on transition days
	// (e.g. a 60-day comparison spanning DST fallback) skip `Intl.DateTimeFormat`.
	const minute = Math.floor(ms / 60_000)
	let byMin = dstLocalDateCache.get(timezone)
	const cached = byMin?.get(minute)
	if (cached !== undefined) return cached

	const p = localParts(instant, timezone)
	const date = formatYmd(p.year, p.month, p.day)
	if (!byMin) {
		byMin = new Map()
		dstLocalDateCache.set(timezone, byMin)
	}
	if (byMin.size >= MAX_LOCAL_DAY_CACHE) byMin.clear()
	byMin.set(minute, date)
	return date
}

/** The hour of the day (0-23) of `instant` in `timezone`. */
export function localHour(instant: Date, timezone: string): number {
	if (timezone === 'UTC') return instant.getUTCHours()

	const ms = instant.getTime()
	const offset = cachedWindowOffset(ms, timezone)
	if (offset !== null) return new Date(ms + offset).getUTCHours()

	return localParts(instant, timezone).hour
}

/** The instant local midnight starts on `date` in `timezone` (handles DST changes). */
export function startOfLocalDay(date: string, timezone: string): Date {
	if (timezone === 'UTC') return new Date(parseDate(date))
	let byDate = localDayStartCache.get(timezone)
	if (!byDate) {
		byDate = new Map()
		localDayStartCache.set(timezone, byDate)
	}
	const cached = byDate.get(date)
	if (cached !== undefined) return new Date(cached)

	const wallClock = parseDate(date)
	const firstGuess = wallClock - offsetAt(new Date(wallClock), timezone)
	const corrected = wallClock - offsetAt(new Date(firstGuess), timezone)
	if (byDate.size >= MAX_LOCAL_DAY_CACHE) byDate.clear()
	byDate.set(date, corrected)

	return new Date(corrected)
}

function parseDate(date: string): number {
	// Fast zero-allocation path for standard YYYY-MM-DD strings.
	if (
		date.length === 10 &&
		date.charCodeAt(4) === 45 &&
		date.charCodeAt(7) === 45
	) {
		const year =
			(date.charCodeAt(0) - 48) * 1000 +
			(date.charCodeAt(1) - 48) * 100 +
			(date.charCodeAt(2) - 48) * 10 +
			(date.charCodeAt(3) - 48)
		const month = (date.charCodeAt(5) - 48) * 10 + (date.charCodeAt(6) - 48)
		const day = (date.charCodeAt(8) - 48) * 10 + (date.charCodeAt(9) - 48)
		return Date.UTC(year, month - 1, day)
	}

	const [year, month, day] = date.split('-').map(Number)
	return Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1)
}

function formatYmd(year: number, month: number, day: number): IsoDate {
	const y =
		year >= 1000 && year <= 9999 ? String(year) : String(year).padStart(4, '0')
	return `${y}-${TWO_DIGITS[month] ?? String(month).padStart(2, '0')}-${TWO_DIGITS[day] ?? String(day).padStart(2, '0')}` as IsoDate
}

function formatDate(utcMs: number): IsoDate {
	const date = new Date(utcMs)
	return formatYmd(
		date.getUTCFullYear(),
		date.getUTCMonth() + 1,
		date.getUTCDate()
	)
}

export function addDays(date: string, days: number): IsoDate {
	return formatDate(parseDate(date) + days * DAY_MS)
}

function daysBetween(from: string, to: string): number {
	return Math.round((parseDate(to) - parseDate(from)) / DAY_MS)
}

/** 1 = Monday ... 7 = Sunday. */
export function isoWeekday(date: string): number {
	const day = new Date(parseDate(date)).getUTCDay()

	return day === 0 ? 7 : day
}

export class PeriodError extends Error {
	override readonly name = 'PeriodError'
}

/** Resolves a period input to local days and instants in `timezone`. */
export function resolvePeriod(
	input: PeriodRange,
	timezone: string,
	now: Date,
	maxPeriodDays: number = MAX_PERIOD_DAYS
): ResolvedPeriod {
	const today = localDate(now, timezone)
	const [from, to] = periodDays(input, today)

	if (daysBetween(from, to) < 0) {
		throw new PeriodError(`The period starts (${from}) after it ends (${to}).`)
	}

	return periodFromDays(from, to, timezone, maxPeriodDays)
}

function periodDays(input: PeriodRange, today: IsoDate): [IsoDate, IsoDate] {
	if ('last' in input) return [addDays(today, -(input.last.days - 1)), today]
	if ('from' in input) return [input.from, input.to]

	const thisOne = (unit: TimeBucketUnit): [IsoDate, IsoDate] => [
		floorBucketKey(today, unit) as IsoDate,
		today
	]
	const lastOne = (unit: TimeBucketUnit): [IsoDate, IsoDate] => {
		const end = addDays(floorBucketKey(today, unit), -1)
		return [floorBucketKey(end, unit) as IsoDate, end]
	}
	switch (input.preset) {
		case 'today':
			return thisOne('day')
		case 'yesterday':
			return lastOne('day')
		case 'thisWeek':
			return thisOne('week')
		case 'lastWeek':
			return lastOne('week')
		case 'thisMonth':
			return thisOne('month')
		case 'lastMonth':
			return lastOne('month')
		case 'thisQuarter':
			return thisOne('quarter')
		case 'lastQuarter':
			return lastOne('quarter')
		case 'thisYear':
			return thisOne('year')
		case 'lastYear':
			return lastOne('year')
	}
}

function shiftYears(date: string, years: number): IsoDate {
	const year = Number(date.slice(0, 4)) + years
	const month = Number(date.slice(5, 7))
	const day = Number(date.slice(8, 10))
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
	return formatYmd(year, month, Math.min(day, lastDay))
}

function periodFromDaysUnchecked(
	from: IsoDate,
	to: IsoDate,
	timezone: string
): ResolvedPeriod {
	const days = daysBetween(from, to) + 1
	return {
		from,
		to,
		timezone,
		start: startOfLocalDay(from, timezone),
		end: startOfLocalDay(addDays(to, 1), timezone),
		days
	}
}

function periodFromDays(
	from: IsoDate,
	to: IsoDate,
	timezone: string,
	maxPeriodDays: number = MAX_PERIOD_DAYS
): ResolvedPeriod {
	const days = daysBetween(from, to) + 1
	if (days > maxPeriodDays) {
		throw new PeriodError(
			`A period may cover at most ${maxPeriodDays} days; ${from} to ${to} is ${days} days.`
		)
	}

	return periodFromDaysUnchecked(from, to, timezone)
}

/**
 * The local days in `timezone` that a request's `from` and `to` instants cover, as the
 * `{ from, to }` period `analytics.query` takes, so an app's own engine counts the days the
 * metric registry does: `from` alone counts up to today (`now`'s day), neither gives null (no
 * period), and `to` without `from` is refused with a `PeriodError`.
 */
export function periodFromInstants(
	range: { from?: Date | null | undefined; to?: Date | null | undefined },
	timezone: string,
	now: Date = new Date()
): { from: IsoDate; to: IsoDate } | null {
	const { from, to } = range
	if (!from) {
		if (to) throw new PeriodError('A range with an end needs a start (from)')
		return null
	}
	return { from: localDate(from, timezone), to: localDate(to ?? now, timezone) }
}

/** `period`'s days in `timezone`: the same calendar dates, starting and ending at its midnights. */
export function periodIn(
	period: ResolvedPeriod,
	timezone: string
): ResolvedPeriod {
	return period.timezone === timezone
		? period
		: periodFromDaysUnchecked(period.from, period.to, timezone)
}

/**
 * The earlier period a query compares with:
 * - `previousPeriod`: the same length, ending the day before `period` starts;
 * - `sameWeekdays`: the closest non-overlapping earlier period on the same weekdays, shifted
 *   back `ceil(days / 7) * 7` days (1d Tue -> previous Tue, 5d Mon-Fri -> previous Mon-Fri,
 *   7d/14d/28d -> the adjacent previous period, 30d -> 5 weeks earlier);
 * - `previousYear`: the same calendar dates a year earlier (Feb 29 clamps to Feb 28);
 * - `previousYearSameWeekdays`: the same weekdays 52 weeks (364 days) earlier.
 */
export function comparisonPeriod(
	period: ResolvedPeriod,
	mode: ComparisonMode
): ResolvedPeriod {
	const shifted = (shift: (date: IsoDate) => IsoDate) =>
		periodFromDaysUnchecked(
			shift(period.from),
			shift(period.to),
			period.timezone
		)
	switch (mode) {
		case 'previousPeriod':
			return shifted((date) => addDays(date, -period.days))
		case 'sameWeekdays': {
			const days = Math.ceil(period.days / 7) * 7
			return shifted((date) => addDays(date, -days))
		}
		case 'previousYear':
			return shifted((date) => shiftYears(date, -1))
		case 'previousYearSameWeekdays':
			return shifted((date) => addDays(date, -364))
	}
}

/**
 * The start key of every `unit` bucket that overlaps the days `from` to `to` (inclusive), as
 * the time-bucket dimensions key them: `YYYY-MM-DDTHH:00` for hours, or `YYYY-MM-DD` for the
 * day, ISO week's Monday, month's first day, quarter's first day or year's first day.
 *
 * When `unit === 'hour'` and an IANA `timezone` is supplied, emits the exact local hours that
 * exist in that timezone (skipping non-existent spring-forward hours and deduplicating
 * repeated fall-back hours, matching SQL `date_trunc('hour', ...)`).
 */
export function bucketStarts(
	from: string,
	to: string,
	unit: 'hour',
	timezone?: string
): IsoHour[]
export function bucketStarts(
	from: string,
	to: string,
	unit: Exclude<TimeBucketUnit, 'hour'>,
	timezone?: string
): IsoDate[]
export function bucketStarts(
	from: string,
	to: string,
	unit: TimeBucketUnit,
	timezone?: string
): TimeBucketKey[]
export function bucketStarts(
	from: string,
	to: string,
	unit: TimeBucketUnit,
	timezone?: string
): TimeBucketKey[] {
	// The loop below steps string keys, so it needs canonical `YYYY-MM-DD` bounds to end.
	if (from > to || addDays(from, 0) !== from || addDays(to, 0) !== to) {
		return []
	}
	if (unit === 'hour' && timezone && timezone !== 'UTC') {
		return [...localHours(from, to, timezone)]
	}

	const hourly = unit === 'hour'
	const last = hourly ? `${to}T23:00` : to
	const starts: TimeBucketKey[] = []
	for (
		let key = hourly ? `${from}T00:00` : floorBucketKey(from, unit);
		key <= last;
		key = nextBucketKey(key, unit)
	) {
		starts.push(key as TimeBucketKey)
	}
	return starts
}

/**
 * Exact count of `unit` buckets overlapping `from..to` without allocating an array.
 * For `'hour'` in a non-UTC timezone, uses O(1) offset-window checks on normal days and
 * only steps hours on actual DST transition days.
 */
export function bucketCount(
	from: string,
	to: string,
	unit: TimeBucketUnit,
	timezone?: string
): number {
	if (from > to) return 0
	const year = (date: string) => Number(date.slice(0, 4))
	const month = (date: string) => Number(date.slice(5, 7))
	switch (unit) {
		case 'day':
			return daysBetween(from, to) + 1
		case 'week':
			return Math.floor(daysBetween(floorBucketKey(from, 'week'), to) / 7) + 1
		case 'month':
			return (year(to) - year(from)) * 12 + (month(to) - month(from)) + 1
		case 'quarter': {
			const quarter = (date: string) => Math.floor((month(date) - 1) / 3)
			return (year(to) - year(from)) * 4 + (quarter(to) - quarter(from)) + 1
		}
		case 'year':
			return year(to) - year(from) + 1
	}

	const days = daysBetween(from, to) + 1
	if (!timezone || timezone === 'UTC') return days * 24
	const startMs = startOfLocalDay(from, timezone).getTime()
	const endMs = startOfLocalDay(addDays(to, 1), timezone).getTime()
	// Check 6-hour offset windows covering [startMs, endMs): if every window has a constant
	// offset equal to the first window's offset, zero DST transitions occur in the range.
	const firstWindow = Math.floor(startMs / OFFSET_WINDOW_MS)
	const lastWindow = Math.floor((endMs - 1) / OFFSET_WINDOW_MS)
	const baseOffset = cachedWindowOffset(startMs, timezone)
	let hasTransition = baseOffset === null
	for (let w = firstWindow + 1; !hasTransition && w <= lastWindow; w++) {
		hasTransition =
			cachedWindowOffset(w * OFFSET_WINDOW_MS, timezone) !== baseOffset
	}
	if (!hasTransition) return days * 24
	let count = 0
	for (const _ of localHours(from, to, timezone)) count++
	return count
}

/**
 * The local hours of days `from` to `to` in `timezone` that exist there: each instant's hour
 * once, so a spring-forward hour is skipped and a fall-back hour appears once.
 */
function* localHours(
	from: string,
	to: string,
	timezone: string
): Generator<IsoHour> {
	const startMs = startOfLocalDay(from, timezone).getTime()
	const endMs = startOfLocalDay(addDays(to, 1), timezone).getTime()
	let prev: IsoHour | null = null
	for (let ms = startMs; ms < endMs; ms += 3_600_000) {
		const key = localHourKey(new Date(ms), timezone)
		if (key !== prev) yield key
		prev = key
	}
}

/**
 * True iff `timezone` has whole-hour UTC offsets (zero sub-hour minutes/seconds) throughout
 * `period`. Rejects half-hour / 45-minute zones such as `Asia/Kolkata` (+05:30) or
 * `Pacific/Chatham` (+12:45) so UTC hourly rollups never misalign local boundaries.
 */
export function hasWholeHourOffsets(
	timezone: string,
	period: ResolvedPeriod
): boolean {
	if (timezone === 'UTC') return true
	const isWholeHour = (ms: number) =>
		offsetAt(new Date(ms), timezone) % 3_600_000 === 0
	const startMs = period.start.getTime()
	const endMs = period.end.getTime()
	if (!isWholeHour(startMs) || !isWholeHour(endMs - 1)) return false
	const firstWindow = Math.floor(startMs / OFFSET_WINDOW_MS)
	const lastWindow = Math.floor((endMs - 1) / OFFSET_WINDOW_MS)
	for (let w = firstWindow; w <= lastWindow; w++) {
		const winMs = w * OFFSET_WINDOW_MS
		const off = cachedWindowOffset(winMs, timezone)
		if (off !== null) {
			if (off % 3_600_000 !== 0) return false
		} else {
			// Transition inside this 6h window: check every hour boundary in the window.
			for (
				let t = Math.max(startMs, winMs);
				t < Math.min(endMs, winMs + OFFSET_WINDOW_MS);
				t += 3_600_000
			) {
				if (!isWholeHour(t)) return false
			}
		}
	}
	return true
}

function localHourKey(instant: Date, timezone: string): IsoHour {
	const day = localDate(instant, timezone)
	const hour = localHour(instant, timezone)
	return `${day}T${TWO_DIGITS[hour]}:00` as IsoHour
}

/**
 * Earliest UTC instant whose local hour bucket in `timezone` is `>= isoHour`.
 * Exact across DST fall-back (returns the first of the two identical local hours)
 * and spring-forward (returns the first valid instant after the skipped hour).
 */
export function startOfLocalHour(isoHour: IsoHour, timezone: string): Date {
	const day = isoHour.slice(0, 10) as IsoDate
	const hour = Number(isoHour.slice(11, 13))
	const dayStartMs = startOfLocalDay(day, timezone).getTime()
	if (timezone === 'UTC') return new Date(dayStartMs + hour * 3_600_000)

	const guessMs = dayStartMs + hour * 3_600_000
	if (
		localHourKey(new Date(guessMs), timezone) === isoHour &&
		localHourKey(new Date(guessMs - 1), timezone) < isoHour
	) {
		return new Date(guessMs)
	}

	// DST transition day: binary search to the exact millisecond in [guess - 3h, guess + 3h].
	let lo = guessMs - 3 * 3_600_000
	let hi = guessMs + 3 * 3_600_000
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2)
		if (localHourKey(new Date(mid), timezone) >= isoHour) hi = mid
		else lo = mid + 1
	}
	return new Date(lo)
}

/** The key of the `unit` bucket `instant` falls in, in `timezone`: its local hour or the start day of its local day, week, month, quarter or year. */
export function bucketKeyOf(
	instant: Date,
	unit: TimeBucketUnit,
	timezone: string
): TimeBucketKey {
	return unit === 'hour'
		? localHourKey(instant, timezone)
		: (floorBucketKey(localDate(instant, timezone), unit) as IsoDate)
}

function floorBucketKey(value: string, unit: TimeBucketUnit): string {
	if (unit === 'hour') return value
	const day = value.slice(0, 10) as IsoDate
	switch (unit) {
		case 'day':
			return day
		case 'week':
			return addDays(day, -(isoWeekday(day) - 1))
		case 'month':
			return `${day.slice(0, 8)}01`
		case 'quarter': {
			const month = Number(day.slice(5, 7))
			const startMonth = Math.floor((month - 1) / 3) * 3 + 1
			return formatYmd(Number(day.slice(0, 4)), startMonth, 1)
		}
		case 'year':
			return `${day.slice(0, 4)}-01-01`
	}
}

function nextBucketKey(bucketKey: string, unit: TimeBucketUnit): string {
	if (unit === 'hour') {
		const day = bucketKey.slice(0, 10) as IsoDate
		const hour = Number(bucketKey.slice(11, 13))
		if (hour < 23) return `${day}T${TWO_DIGITS[hour + 1]}:00`
		return `${addDays(day, 1)}T00:00`
	}
	const day = bucketKey as IsoDate
	switch (unit) {
		case 'day':
			return addDays(day, 1)
		case 'week':
			return addDays(day, 7)
		case 'month':
		case 'quarter': {
			const months =
				Number(day.slice(0, 4)) * 12 +
				Number(day.slice(5, 7)) -
				1 +
				(unit === 'month' ? 1 : 3)
			return formatYmd(Math.floor(months / 12), (months % 12) + 1, 1)
		}
		case 'year':
			return formatYmd(Number(day.slice(0, 4)) + 1, 1, 1)
	}
}

/**
 * The days of the `unit` bucket starting at `key` that fall within days `from` to `to`: whole
 * days for a day or longer bucket (a week starting before `from` counts only its days from
 * `from` on), and 1/24 for an hour.
 */
export function bucketDaysWithin(
	key: string,
	unit: TimeBucketUnit,
	from: string,
	to: string
): number {
	if (unit === 'hour') return 1 / 24
	const last = addDays(nextBucketKey(key, unit), -1)
	const start = key > from ? key : from
	const end = last < to ? last : to
	return Math.max(0, daysBetween(start, end) + 1)
}

function bucketStartInstant(
	bucketKey: string,
	unit: TimeBucketUnit,
	timezone: string
): Date {
	return unit === 'hour'
		? startOfLocalHour(bucketKey as IsoHour, timezone)
		: startOfLocalDay(bucketKey as IsoDate, timezone)
}

/**
 * Rewrites `timeBucket(unit, col, timezone) <op> value` into an exact half-open timestamp
 * bound (`col >= at` or `col < at`), keeping timestamp indexes SARGable.
 */
export function bucketFilterBound(
	value: string,
	unit: TimeBucketUnit,
	op: '>=' | '>' | '<=' | '<',
	timezone: string
): { op: '>=' | '<'; at: Date } {
	const floored = floorBucketKey(value, unit)
	if (op === '>=') {
		const first = floored === value ? floored : nextBucketKey(floored, unit)
		return { op: '>=', at: bucketStartInstant(first, unit, timezone) }
	}
	if (op === '>') {
		const first = nextBucketKey(floored, unit)
		return { op: '>=', at: bucketStartInstant(first, unit, timezone) }
	}
	if (op === '<=') {
		const end = nextBucketKey(floored, unit)
		return { op: '<', at: bucketStartInstant(end, unit, timezone) }
	}
	const end = floored === value ? floored : nextBucketKey(floored, unit)
	return { op: '<', at: bucketStartInstant(end, unit, timezone) }
}

const bucketIntervalCache = new Map<
	string,
	readonly { readonly key: IsoDate; readonly start: Date }[] | null
>()
const dstSegmentCache = new Map<
	string,
	| readonly { readonly until: Date | null; readonly offsetSeconds: number }[]
	| null
>()
const MAX_INTERVAL_CACHE = 1024

/**
 * Enumerates the local calendar buckets covering `[start, end)` in `timezone` when the bucket
 * count is at most `maxBuckets` (otherwise `null`). Used to compile coarse buckets (`week`,
 * `month`, `quarter`, `year`) as pure UTC timestamp comparisons without per-row timezone math.
 */
export function timeBucketIntervals(
	start: Date,
	end: Date,
	unit: 'week' | 'month' | 'quarter' | 'year',
	timezone: string,
	maxBuckets = 24
): readonly { readonly key: IsoDate; readonly start: Date }[] | null {
	const startMs = start.getTime()
	const endMs = end.getTime()
	if (endMs <= startMs) return null
	const cacheKey = `${timezone}|${unit}|${startMs}|${endMs}|${maxBuckets}`
	const cached = bucketIntervalCache.get(cacheKey)
	if (cached !== undefined) return cached

	const out: { readonly key: IsoDate; readonly start: Date }[] = []
	let key = bucketKeyOf(start, unit, timezone) as IsoDate
	let curStart = startOfLocalDay(key, timezone)
	while (curStart.getTime() < endMs) {
		if (out.length >= maxBuckets) {
			if (bucketIntervalCache.size >= MAX_INTERVAL_CACHE) {
				bucketIntervalCache.clear()
			}
			bucketIntervalCache.set(cacheKey, null)
			return null
		}
		out.push({ key, start: curStart })
		key = nextBucketKey(key, unit) as IsoDate
		curStart = startOfLocalDay(key, timezone)
	}
	const result = out.length > 0 ? out : null
	if (bucketIntervalCache.size >= MAX_INTERVAL_CACHE) {
		bucketIntervalCache.clear()
	}
	bucketIntervalCache.set(cacheKey, result)
	return result
}

/**
 * Splits `[start, end)` into contiguous constant-UTC-offset segments for `timezone` (exact to the
 * millisecond across DST transitions). Returns `null` if more than `maxSegments` transitions occur.
 */
export function dstOffsetSegments(
	start: Date,
	end: Date,
	timezone: string,
	maxSegments = 6
):
	| readonly { readonly until: Date | null; readonly offsetSeconds: number }[]
	| null {
	const startMs = start.getTime()
	const endMs = end.getTime()
	if (endMs <= startMs) return null
	if (timezone === 'UTC') return [{ until: null, offsetSeconds: 0 }]

	const cacheKey = `${timezone}|${startMs}|${endMs}|${maxSegments}`
	const cached = dstSegmentCache.get(cacheKey)
	if (cached !== undefined) return cached

	const STEP_MS = 6 * 3_600_000
	const segments: { until: Date | null; offsetSeconds: number }[] = []
	let curMs = startMs
	let curOffset = offsetAt(new Date(curMs), timezone)
	if (curOffset % 1000 !== 0) return null

	while (curMs < endMs) {
		const nextMs = Math.min(curMs + STEP_MS, endMs)
		const nextOffset = offsetAt(new Date(nextMs), timezone)
		if (nextOffset !== curOffset) {
			if (nextOffset % 1000 !== 0) return null
			// Binary search [curMs, nextMs] for exact transition millisecond.
			let lo = curMs
			let hi = nextMs
			while (lo < hi) {
				const mid = Math.floor((lo + hi) / 2)
				if (offsetAt(new Date(mid), timezone) === curOffset) lo = mid + 1
				else hi = mid
			}
			if (lo < endMs) {
				segments.push({ until: new Date(lo), offsetSeconds: curOffset / 1000 })
				if (segments.length >= maxSegments) {
					if (dstSegmentCache.size >= MAX_INTERVAL_CACHE) {
						dstSegmentCache.clear()
					}
					dstSegmentCache.set(cacheKey, null)
					return null
				}
				curOffset = offsetAt(new Date(lo), timezone)
				if (curOffset % 1000 !== 0) return null
				curMs = lo
				continue
			}
		}
		curMs = nextMs
	}
	segments.push({ until: null, offsetSeconds: curOffset / 1000 })

	if (dstSegmentCache.size >= MAX_INTERVAL_CACHE) dstSegmentCache.clear()
	dstSegmentCache.set(cacheKey, segments)
	return segments
}
