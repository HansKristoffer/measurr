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

export type PeriodPreset =
	| 'today'
	| 'yesterday'
	| 'thisWeek'
	| 'lastWeek'
	| 'thisMonth'
	| 'lastMonth'
	| 'thisQuarter'
	| 'lastQuarter'
	| 'thisYear'
	| 'lastYear'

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
	if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(timezone)) return false
	if (timezone === 'UTC') return true

	try {
		formatter(timezone)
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

	const p = localParts(instant, timezone)
	return formatYmd(p.year, p.month, p.day)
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
	const wallClock = parseDate(date)
	if (timezone === 'UTC') return new Date(wallClock)

	const firstGuess = wallClock - offsetAt(new Date(wallClock), timezone)
	const corrected = wallClock - offsetAt(new Date(firstGuess), timezone)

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

	const monthStart = `${today.slice(0, 8)}01` as IsoDate
	const weekStart = addDays(today, -(isoWeekday(today) - 1))

	switch (input.preset) {
		case 'today':
			return [today, today]
		case 'yesterday':
			return [addDays(today, -1), addDays(today, -1)]
		case 'thisWeek':
			return [weekStart, today]
		case 'lastWeek':
			return [addDays(weekStart, -7), addDays(weekStart, -1)]
		case 'thisMonth':
			return [monthStart, today]
		case 'lastMonth': {
			const lastMonthEnd = addDays(monthStart, -1)
			return [`${lastMonthEnd.slice(0, 8)}01` as IsoDate, lastMonthEnd]
		}
		case 'thisQuarter': {
			const year = Number(today.slice(0, 4))
			const month = Number(today.slice(5, 7))
			const quarterStart = Math.floor((month - 1) / 3) * 3 + 1
			return [formatYmd(year, quarterStart, 1), today]
		}
		case 'lastQuarter': {
			const year = Number(today.slice(0, 4))
			const month = Number(today.slice(5, 7))
			const quarterStart = Math.floor((month - 1) / 3) * 3 + 1
			const lastQuarterEnd = addDays(formatYmd(year, quarterStart, 1), -1)
			const prevMonth = quarterStart === 1 ? 10 : quarterStart - 3
			const prevYear = quarterStart === 1 ? year - 1 : year
			return [formatYmd(prevYear, prevMonth, 1), lastQuarterEnd]
		}
		case 'thisYear':
			return [`${today.slice(0, 4)}-01-01` as IsoDate, today]
		case 'lastYear': {
			const prevYear = Number(today.slice(0, 4)) - 1
			return [formatYmd(prevYear, 1, 1), formatYmd(prevYear, 12, 31)]
		}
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

/** The period of equal length that ends the day before `period` starts. */
export function previousPeriod(period: ResolvedPeriod): ResolvedPeriod {
	const to = addDays(period.from, -1)
	const from = addDays(to, -(period.days - 1))

	return periodFromDaysUnchecked(from, to, period.timezone)
}

/**
 * The closest non-overlapping earlier period aligned to the same weekdays: shifts back by
 * `ceil(days / 7) * 7` days (e.g. 1d Tue -> prev Tue, 5d Mon-Fri -> prev Mon-Fri,
 * 7d/14d/28d -> adjacent previous period, 30d -> 5 weeks earlier).
 */
export function sameWeekdaysPeriod(period: ResolvedPeriod): ResolvedPeriod {
	const shift = Math.ceil(period.days / 7) * 7
	return periodFromDaysUnchecked(
		addDays(period.from, -shift),
		addDays(period.to, -shift),
		period.timezone
	)
}

/** The same calendar dates one year earlier (clamping Feb 29 to Feb 28 in non-leap years). */
export function previousYearPeriod(period: ResolvedPeriod): ResolvedPeriod {
	return periodFromDaysUnchecked(
		shiftYears(period.from, -1),
		shiftYears(period.to, -1),
		period.timezone
	)
}

/** The same weekdays 52 weeks (364 days) earlier. */
export function previousYearSameWeekdaysPeriod(
	period: ResolvedPeriod
): ResolvedPeriod {
	return periodFromDaysUnchecked(
		addDays(period.from, -364),
		addDays(period.to, -364),
		period.timezone
	)
}

/** Resolves the comparison period for any `ComparisonMode`. */
export function comparisonPeriod(
	period: ResolvedPeriod,
	mode:
		| 'previousPeriod'
		| 'sameWeekdays'
		| 'previousYear'
		| 'previousYearSameWeekdays'
): ResolvedPeriod {
	switch (mode) {
		case 'previousPeriod':
			return previousPeriod(period)
		case 'sameWeekdays':
			return sameWeekdaysPeriod(period)
		case 'previousYear':
			return previousYearPeriod(period)
		case 'previousYearSameWeekdays':
			return previousYearSameWeekdaysPeriod(period)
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
	unit: 'day' | 'week' | 'month' | 'quarter' | 'year',
	timezone?: string
): IsoDate[]
export function bucketStarts(
	from: string,
	to: string,
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year',
	timezone?: string
): TimeBucketKey[]
export function bucketStarts(
	from: string,
	to: string,
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year',
	timezone?: string
): TimeBucketKey[] {
	if (from > to) return []

	if (unit === 'hour') {
		if (timezone && timezone !== 'UTC') {
			const startMs = startOfLocalDay(from, timezone).getTime()
			const endMs = startOfLocalDay(addDays(to, 1), timezone).getTime()
			const starts: IsoHour[] = []
			let prev: IsoHour | null = null
			for (let ms = startMs; ms < endMs; ms += 3_600_000) {
				const key = localHourKey(new Date(ms), timezone)
				if (key !== prev) {
					starts.push(key)
					prev = key
				}
			}
			return starts
		}
		const endMs = parseDate(to)
		const starts: IsoHour[] = []
		for (let ms = parseDate(from); ms <= endMs; ms += DAY_MS) {
			const day = formatDate(ms)
			for (let hour = 0; hour < 24; hour++) {
				starts.push(`${day}T${TWO_DIGITS[hour]}:00` as IsoHour)
			}
		}
		return starts
	}

	if (unit === 'month' || unit === 'quarter') {
		const step = unit === 'quarter' ? 3 : 1
		let year = Number(from.slice(0, 4))
		const startMonth = Number(from.slice(5, 7))
		let month =
			unit === 'quarter' ? Math.floor((startMonth - 1) / 3) * 3 + 1 : startMonth
		const endYear = Number(to.slice(0, 4))
		const endMonth = Number(to.slice(5, 7))
		const starts: IsoDate[] = []
		while (year < endYear || (year === endYear && month <= endMonth)) {
			starts.push(formatYmd(year, month, 1))
			month += step
			if (month > 12) {
				month -= 12
				year++
			}
		}
		return starts
	}

	if (unit === 'year') {
		const startYear = Number(from.slice(0, 4))
		const endYear = Number(to.slice(0, 4))
		const starts: IsoDate[] = []
		for (let year = startYear; year <= endYear; year++) {
			starts.push(formatYmd(year, 1, 1))
		}
		return starts
	}

	const endMs = parseDate(to)
	let ms = parseDate(from)
	if (unit === 'week') {
		const weekday = new Date(ms).getUTCDay()
		const iso = weekday === 0 ? 7 : weekday
		ms -= (iso - 1) * DAY_MS
	}
	const step = unit === 'day' ? DAY_MS : 7 * DAY_MS
	const starts: IsoDate[] = []
	for (; ms <= endMs; ms += step) {
		starts.push(formatDate(ms))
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
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year',
	timezone?: string
): number {
	if (from > to) return 0
	if (unit === 'day') return daysBetween(from, to) + 1
	if (unit === 'week') {
		const startMs = parseDate(from)
		const weekday = new Date(startMs).getUTCDay()
		const iso = weekday === 0 ? 7 : weekday
		const weekStartMs = startMs - (iso - 1) * DAY_MS
		const endMs = parseDate(to)
		return Math.floor((endMs - weekStartMs) / (7 * DAY_MS)) + 1
	}
	if (unit === 'month') {
		const startYear = Number(from.slice(0, 4))
		const startMonth = Number(from.slice(5, 7))
		const endYear = Number(to.slice(0, 4))
		const endMonth = Number(to.slice(5, 7))
		return (endYear - startYear) * 12 + (endMonth - startMonth) + 1
	}
	if (unit === 'quarter') {
		const startYear = Number(from.slice(0, 4))
		const startQ = Math.floor((Number(from.slice(5, 7)) - 1) / 3)
		const endYear = Number(to.slice(0, 4))
		const endQ = Math.floor((Number(to.slice(5, 7)) - 1) / 3)
		return (endYear - startYear) * 4 + (endQ - startQ) + 1
	}
	if (unit === 'year') {
		return Number(to.slice(0, 4)) - Number(from.slice(0, 4)) + 1
	}
	// unit === 'hour'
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
	if (!hasTransition) {
		for (let w = firstWindow + 1; w <= lastWindow; w++) {
			const off = cachedWindowOffset(w * OFFSET_WINDOW_MS, timezone)
			if (off === null || off !== baseOffset) {
				hasTransition = true
				break
			}
		}
	}
	if (!hasTransition) return days * 24
	let count = 0
	let prev: IsoHour | null = null
	for (let ms = startMs; ms < endMs; ms += 3_600_000) {
		const key = localHourKey(new Date(ms), timezone)
		if (key !== prev) {
			count++
			prev = key
		}
	}
	return count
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

export function localHourKey(instant: Date, timezone: string): IsoHour {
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

export function floorBucketKey(
	value: string,
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'
): string {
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

function nextBucketKey(
	bucketKey: string,
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'
): string {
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
		case 'month': {
			let year = Number(day.slice(0, 4))
			let month = Number(day.slice(5, 7)) + 1
			if (month > 12) {
				month = 1
				year++
			}
			return formatYmd(year, month, 1)
		}
		case 'quarter': {
			let year = Number(day.slice(0, 4))
			let month = Number(day.slice(5, 7)) + 3
			if (month > 12) {
				month -= 12
				year++
			}
			return formatYmd(year, month, 1)
		}
		case 'year':
			return formatYmd(Number(day.slice(0, 4)) + 1, 1, 1)
	}
}

function bucketStartInstant(
	bucketKey: string,
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year',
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
	unit: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year',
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
