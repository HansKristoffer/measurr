import { describe, expect, test } from 'bun:test'
import {
	bucketCount,
	bucketFilterBound,
	bucketKeyOf,
	bucketStarts,
	comparisonPeriod,
	dstOffsetSegments,
	hasWholeHourOffsets,
	localDate,
	localHour,
	resolvePeriod,
	startOfLocalDay,
	startOfLocalHour,
	timeBucketIntervals
} from './period.js'
import * as measurr from './index.js'

// A Wednesday, 10:00 UTC.
const NOW = new Date('2026-10-07T10:00:00Z')

describe('periods', () => {
	test('last N days ends today, inclusive', () => {
		const period = resolvePeriod({ last: { days: 30 } }, 'UTC', NOW)
		expect([period.from, period.to, period.days]).toEqual([
			'2026-09-08',
			'2026-10-07',
			30
		])
	})

	test('today depends on the timezone', () => {
		// 12:00 UTC is already 01:00 on the 8th in Auckland (UTC+13).
		const noon = new Date('2026-10-07T12:00:00Z')
		expect(
			resolvePeriod({ preset: 'today' }, 'Pacific/Auckland', noon).from
		).toBe('2026-10-08')
		expect(
			resolvePeriod({ preset: 'today' }, 'America/Los_Angeles', noon).from
		).toBe('2026-10-07')
	})

	test('presets', () => {
		const days = (preset: Parameters<typeof resolvePeriod>[0]) => {
			const period = resolvePeriod(preset, 'UTC', NOW)
			return [period.from, period.to]
		}
		expect(days({ preset: 'yesterday' })).toEqual(['2026-10-06', '2026-10-06'])
		expect(days({ preset: 'thisWeek' })).toEqual(['2026-10-05', '2026-10-07'])
		expect(days({ preset: 'lastWeek' })).toEqual(['2026-09-28', '2026-10-04'])
		expect(days({ preset: 'thisMonth' })).toEqual(['2026-10-01', '2026-10-07'])
		expect(days({ preset: 'lastMonth' })).toEqual(['2026-09-01', '2026-09-30'])
		expect(days({ preset: 'thisYear' })).toEqual(['2026-01-01', '2026-10-07'])
	})

	test('local midnight follows daylight saving time', () => {
		expect(
			startOfLocalDay('2026-07-01', 'Europe/Copenhagen').toISOString()
		).toBe('2026-06-30T22:00:00.000Z')
		expect(
			startOfLocalDay('2026-12-01', 'Europe/Copenhagen').toISOString()
		).toBe('2026-11-30T23:00:00.000Z')
		// The day DST ends is 25 hours long.
		const period = resolvePeriod(
			{ from: '2026-10-25', to: '2026-10-25' },
			'Europe/Copenhagen',
			NOW
		)
		expect(period.end.getTime() - period.start.getTime()).toBe(25 * 3_600_000)
	})

	test('a skipped midnight starts at the transition and a repeated one uses the first instant', () => {
		const day = '2026-09-06'
		const zone = 'America/Santiago'
		const period = resolvePeriod({ from: day, to: day }, zone, NOW)
		expect(period.start.toISOString()).toBe('2026-09-06T04:00:00.000Z')
		expect(period.end.getTime() - period.start.getTime()).toBe(23 * 3_600_000)
		expect(bucketStarts(day, day, 'hour', zone)[0]).toBe('2026-09-06T01:00')
		expect(bucketCount(day, day, 'hour', zone)).toBe(23)
		expect(startOfLocalDay('2021-10-29', 'Asia/Amman').toISOString()).toBe(
			'2021-10-28T21:00:00.000Z'
		)
	})

	test('a skipped date has empty bounds and no local hours', () => {
		const day = '2011-12-30'
		const zone = 'Pacific/Apia'
		const period = resolvePeriod({ from: day, to: day }, zone, NOW)
		expect(period.start).toEqual(period.end)
		expect(period.start.toISOString()).toBe('2011-12-30T10:00:00.000Z')
		expect(startOfLocalHour('2011-12-30T17:00', zone)).toEqual(period.end)
		expect(bucketStarts(day, day, 'hour', zone)).toEqual([])
		expect(bucketCount(day, day, 'hour', zone)).toBe(0)
	})

	test('the previous period has the same length and ends the day before', () => {
		const period = resolvePeriod(
			{ from: '2026-09-01', to: '2026-09-30' },
			'UTC',
			NOW
		)
		const previous = comparisonPeriod(period, 'previousPeriod')
		expect([previous.from, previous.to, previous.days]).toEqual([
			'2026-08-02',
			'2026-08-31',
			30
		])
	})

	test('periods longer than two years and reversed periods are rejected', () => {
		expect(() =>
			resolvePeriod({ from: '2023-01-01', to: '2026-01-01' }, 'UTC', NOW)
		).toThrow(/at most 731 days/)
		expect(() =>
			resolvePeriod({ from: '2026-02-01', to: '2026-01-01' }, 'UTC', NOW)
		).toThrow(/starts/)
	})

	test('measurr exports localDate, so app code turns instants into the days a period counts', () => {
		// 23:30 UTC on 31 October is already 1 November in Copenhagen.
		const instant = new Date('2026-10-31T23:30:00Z')
		expect(measurr.localDate(instant, 'Europe/Copenhagen')).toBe('2026-11-01')
		expect(measurr.localDate(instant, 'UTC')).toBe('2026-10-31')
	})

	test('localDate and localHour agree with Intl across every DST transition', () => {
		const zones = [
			'UTC',
			'Europe/Copenhagen',
			'Pacific/Auckland',
			'America/New_York',
			'Australia/Lord_Howe'
		]
		// Sample every 30 minutes around spring-forward, fall-back, and year boundaries.
		const windows = [
			Date.UTC(2026, 2, 28, 20), // Europe spring forward (Mar 29)
			Date.UTC(2026, 3, 4, 10), // Auckland / Lord Howe fall back (Apr 5)
			Date.UTC(2026, 8, 26, 10), // Auckland spring forward (Sep 27)
			Date.UTC(2026, 9, 24, 20), // Europe fall back (Oct 25)
			Date.UTC(2026, 10, 1, 2), // New York fall back (Nov 1)
			Date.UTC(2026, 11, 31, 10) // Year boundary
		]
		for (const tz of zones) {
			const fmt = new Intl.DateTimeFormat('en-US', {
				timeZone: tz,
				hourCycle: 'h23',
				year: 'numeric',
				month: '2-digit',
				day: '2-digit',
				hour: '2-digit'
			})
			for (const base of windows) {
				for (let step = 0; step < 36; step++) {
					const instant = new Date(base + step * 1_800_000)
					const map: Record<string, string> = {}
					for (const p of fmt.formatToParts(instant)) {
						if (p.type !== 'literal') map[p.type] = p.value
					}
					const expectedDate = `${map.year}-${map.month}-${map.day}`
					const expectedHour = Number(map.hour)
					expect<string>(localDate(instant, tz)).toBe(expectedDate)
					expect(localHour(instant, tz)).toBe(expectedHour)
				}
			}
		}
	})

	test('bucketStarts handles leap years, year boundaries and reversed ranges', () => {
		expect(bucketStarts('2024-02-28', '2024-03-02', 'day')).toEqual([
			'2024-02-28',
			'2024-02-29',
			'2024-03-01',
			'2024-03-02'
		])
		expect(bucketStarts('2025-11-15', '2026-02-10', 'month')).toEqual([
			'2025-11-01',
			'2025-12-01',
			'2026-01-01',
			'2026-02-01'
		])
		expect(bucketStarts('2026-05-10', '2026-05-01', 'day')).toEqual([])
		expect(bucketStarts('9999-12-31', '9999-12-31', 'day')).toEqual([
			'9999-12-31'
		])
		// A hand-built result's period may not be zero-padded; it has no buckets, and no hang.
		expect(bucketStarts('2026-1-5', '2026-2-1', 'month')).toEqual([])
	})

	test('quarter and year presets', () => {
		const days = (preset: Parameters<typeof resolvePeriod>[0], at = NOW) => {
			const period = resolvePeriod(preset, 'UTC', at)
			return [period.from, period.to]
		}
		// NOW is 2026-10-07 (Q4)
		expect(days({ preset: 'thisQuarter' })).toEqual([
			'2026-10-01',
			'2026-10-07'
		])
		expect(days({ preset: 'lastQuarter' })).toEqual([
			'2026-07-01',
			'2026-09-30'
		])
		expect(days({ preset: 'lastYear' })).toEqual(['2025-01-01', '2025-12-31'])

		// Q1 rolls lastQuarter back to Q4 of the previous year.
		const jan = new Date('2026-02-10T10:00:00Z')
		expect(days({ preset: 'thisQuarter' }, jan)).toEqual([
			'2026-01-01',
			'2026-02-10'
		])
		expect(days({ preset: 'lastQuarter' }, jan)).toEqual([
			'2025-10-01',
			'2025-12-31'
		])
	})

	test('previousYear shifts local dates back one year, clamping leap day', () => {
		const oct = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-07' },
			'Europe/Copenhagen',
			NOW
		)
		const prevYear = comparisonPeriod(oct, 'previousYear')
		expect([prevYear.from, prevYear.to, prevYear.days]).toEqual([
			'2025-10-01',
			'2025-10-07',
			7
		])

		const leap = resolvePeriod(
			{ from: '2024-02-28', to: '2024-02-29' },
			'UTC',
			new Date('2024-03-01T00:00:00Z')
		)
		const prevLeap = comparisonPeriod(leap, 'previousYear')
		expect([prevLeap.from, prevLeap.to]).toEqual(['2023-02-28', '2023-02-28'])

		// 731-day range spanning leap year does not fail when deriving previousYear (732 days)
		const twoYear = resolvePeriod(
			{ from: '2024-03-01', to: '2026-03-01' },
			'UTC',
			NOW
		)
		expect(twoYear.days).toBe(731)
		const twoYearPrev = comparisonPeriod(twoYear, 'previousYear')
		expect([twoYearPrev.from, twoYearPrev.to, twoYearPrev.days]).toEqual([
			'2023-03-01',
			'2025-03-01',
			732
		])
	})

	test('sameWeekdays and previousYearSameWeekdays align weekdays', () => {
		// 1-day Wednesday -> previous Wednesday (-7d)
		const oneDay = resolvePeriod(
			{ from: '2026-10-07', to: '2026-10-07' },
			'UTC',
			NOW
		)
		expect(comparisonPeriod(oneDay, 'sameWeekdays')).toMatchObject({
			from: '2026-09-30',
			to: '2026-09-30',
			days: 1
		})

		// 5-day Mon-Fri -> previous Mon-Fri (-7d, non-adjacent)
		const fiveDay = resolvePeriod(
			{ from: '2026-10-05', to: '2026-10-09' },
			'UTC',
			NOW
		)
		expect(comparisonPeriod(fiveDay, 'sameWeekdays')).toMatchObject({
			from: '2026-09-28',
			to: '2026-10-02',
			days: 5
		})

		// 7-day -> adjacent (-7d)
		const sevenDay = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-07' },
			'UTC',
			NOW
		)
		const sw7 = comparisonPeriod(sevenDay, 'sameWeekdays')
		expect([sw7.from, sw7.to]).toEqual(['2026-09-24', '2026-09-30'])
		expect(sw7.end.getTime()).toBe(sevenDay.start.getTime())

		// 30-day -> -35d (5 weeks)
		const thirty = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-30' },
			'UTC',
			NOW
		)
		expect(comparisonPeriod(thirty, 'sameWeekdays')).toMatchObject({
			from: '2026-08-27',
			to: '2026-09-25',
			days: 30
		})

		// previousYearSameWeekdays -> -364d (52 weeks)
		expect(
			comparisonPeriod(sevenDay, 'previousYearSameWeekdays')
		).toMatchObject({
			from: '2025-10-02',
			to: '2025-10-08',
			days: 7
		})
		expect(comparisonPeriod(sevenDay, 'previousYearSameWeekdays').from).toBe(
			'2025-10-02'
		)
	})

	test('bucketStarts covers hour, quarter and year buckets', () => {
		const hours = bucketStarts('2026-10-07', '2026-10-07', 'hour')
		expect(hours).toHaveLength(24)
		expect(hours[0]).toBe('2026-10-07T00:00')
		expect(hours[23]).toBe('2026-10-07T23:00')

		expect(bucketStarts('2025-11-15', '2026-05-02', 'quarter')).toEqual([
			'2025-10-01',
			'2026-01-01',
			'2026-04-01'
		])
		expect(bucketStarts('2024-06-01', '2026-02-01', 'year')).toEqual([
			'2024-01-01',
			'2025-01-01',
			'2026-01-01'
		])

		// DST-aware hourly bucketStarts & bucketCount
		const spring = bucketStarts(
			'2026-03-29',
			'2026-03-29',
			'hour',
			'Europe/Copenhagen'
		)
		expect(spring).toHaveLength(23)
		expect(spring).not.toContain('2026-03-29T02:00')
		expect(
			bucketCount('2026-03-29', '2026-03-29', 'hour', 'Europe/Copenhagen')
		).toBe(23)

		const fall = bucketStarts(
			'2026-10-25',
			'2026-10-25',
			'hour',
			'Europe/Copenhagen'
		)
		expect(fall).toHaveLength(24)
		expect(new Set(fall).size).toBe(24)
		expect(
			bucketCount('2026-10-25', '2026-10-25', 'hour', 'Europe/Copenhagen')
		).toBe(24)
		expect(
			bucketCount('2026-10-01', '2026-10-07', 'hour', 'Europe/Copenhagen')
		).toBe(7 * 24)

		// bucketCount counts what bucketStarts lists, and every listed key is its own bucket.
		const units = ['hour', 'day', 'week', 'month', 'quarter', 'year'] as const
		for (const [from, to] of [
			['2024-12-30', '2026-03-31'],
			['2026-03-28', '2026-03-30'],
			['2026-10-24', '2026-10-26'],
			['1999-02-28', '1999-03-01']
		] as const) {
			for (const timezone of ['UTC', 'Europe/Copenhagen']) {
				for (const unit of units) {
					const starts = bucketStarts(from, to, unit, timezone)
					expect(bucketCount(from, to, unit, timezone)).toBe(starts.length)
					const start = startOfLocalDay(from, timezone)
					expect(starts[0]).toBe(bucketKeyOf(start, unit, timezone))
				}
			}
		}
		expect(
			bucketKeyOf(
				new Date('2026-05-31T22:30:00Z'),
				'quarter',
				'Europe/Copenhagen'
			)
		).toBe('2026-04-01')
		expect(
			bucketKeyOf(new Date('2026-05-31T22:30:00Z'), 'hour', 'Europe/Copenhagen')
		).toBe('2026-06-01T00:00')

		// hasWholeHourOffsets
		const oct = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-07' },
			'UTC',
			NOW
		)
		expect(hasWholeHourOffsets('UTC', oct)).toBe(true)
		expect(hasWholeHourOffsets('Europe/Copenhagen', oct)).toBe(true)
		expect(hasWholeHourOffsets('Asia/Kolkata', oct)).toBe(false)
		expect(hasWholeHourOffsets('Pacific/Chatham', oct)).toBe(false)
	})

	test('local hour keys include partial hours and never repeat on multi-hour clock changes', () => {
		for (const [day, zone] of [
			['2026-10-04', 'Australia/Lord_Howe'], // jumps from 01:59 to 02:30
			['2018-03-11', 'Antarctica/Casey'] // 04:00 goes back to 01:00
		] as const) {
			expect(bucketStarts(day, day, 'hour', zone)).toEqual(
				bucketStarts(day, day, 'hour', 'UTC')
			)
			expect(bucketCount(day, day, 'hour', zone)).toBe(24)
		}
	})

	test('startOfLocalHour handles normal days, DST spring-forward and DST fall-back exactly', () => {
		const tz = 'Europe/Copenhagen'

		// Normal CEST day (UTC+2)
		expect(startOfLocalHour('2026-10-07T14:00', tz).toISOString()).toBe(
			'2026-10-07T12:00:00.000Z'
		)

		// Spring-forward: 2026-03-29 jumps 01:59:59 CET (00:59:59Z) -> 03:00:00 CEST (01:00:00Z)
		expect(startOfLocalHour('2026-03-29T01:00', tz).toISOString()).toBe(
			'2026-03-29T00:00:00.000Z'
		)
		// Skipped 02:00 resolves to the first valid instant after it (03:00 CEST = 01:00Z)
		expect(startOfLocalHour('2026-03-29T02:00', tz).toISOString()).toBe(
			'2026-03-29T01:00:00.000Z'
		)
		expect(startOfLocalHour('2026-03-29T03:00', tz).toISOString()).toBe(
			'2026-03-29T01:00:00.000Z'
		)

		// Fall-back: 2026-10-25 repeats 02:00 (00:00Z CEST and 01:00Z CET); 03:00 starts at 02:00Z
		expect(startOfLocalHour('2026-10-25T02:00', tz).toISOString()).toBe(
			'2026-10-25T00:00:00.000Z'
		)
		expect(startOfLocalHour('2026-10-25T03:00', tz).toISOString()).toBe(
			'2026-10-25T02:00:00.000Z'
		)
	})

	test('bucketFilterBound rewrites aligned and unaligned bucket bounds into half-open instants', () => {
		// Unaligned Wednesday 2026-10-07 falls inside week starting Monday 2026-10-05
		expect(
			bucketFilterBound('2026-10-07', 'week', '>=', 'UTC').at.toISOString()
		).toBe('2026-10-12T00:00:00.000Z')
		expect(
			bucketFilterBound('2026-10-07', 'week', '<', 'UTC').at.toISOString()
		).toBe('2026-10-12T00:00:00.000Z')
		// Aligned Monday 2026-10-05 includes its own week on >= and excludes it on <
		expect(
			bucketFilterBound('2026-10-05', 'week', '>=', 'UTC').at.toISOString()
		).toBe('2026-10-05T00:00:00.000Z')
		expect(
			bucketFilterBound('2026-10-05', 'week', '<', 'UTC').at.toISOString()
		).toBe('2026-10-05T00:00:00.000Z')
		expect(
			bucketFilterBound('2026-10-05', 'week', '<=', 'UTC').at.toISOString()
		).toBe('2026-10-12T00:00:00.000Z')

		// Quarter & year bounds
		expect(
			bucketFilterBound('2026-10-01', 'quarter', '<=', 'UTC').at.toISOString()
		).toBe('2027-01-01T00:00:00.000Z')
		expect(
			bucketFilterBound('2026-01-01', 'year', '>', 'UTC').at.toISOString()
		).toBe('2027-01-01T00:00:00.000Z')

		// Hourly fall-back bucket <= 02:00 covers both CEST and CET 02:00 hours (< 02:00Z)
		const fallBackEnd = bucketFilterBound(
			'2026-10-25T02:00',
			'hour',
			'<=',
			'Europe/Copenhagen'
		)
		expect(fallBackEnd.op).toBe('<')
		expect(fallBackEnd.at.toISOString()).toBe('2026-10-25T02:00:00.000Z')
	})

	test('timeBucketIntervals enumerates exact DST-aware boundaries and respects maxBuckets', () => {
		const tz = 'Europe/Copenhagen'
		// Spans Oct 2026 DST fall-back (Oct 25: UTC+2 -> UTC+1)
		const octNov = resolvePeriod(
			{ from: '2026-10-01', to: '2026-11-30' },
			tz,
			NOW
		)
		const months = timeBucketIntervals(octNov.start, octNov.end, 'month', tz)
		expect(months?.map((m) => [m.key, m.start.toISOString()])).toEqual([
			['2026-10-01', '2026-09-30T22:00:00.000Z'],
			['2026-11-01', '2026-10-31T23:00:00.000Z']
		])
		// Verify every split instant matches bucketKeyOf on both sides (-1ms and exact)
		for (let i = 1; i < (months?.length ?? 0); i++) {
			const prev = months?.[i - 1]
			const curr = months?.[i]
			if (!prev || !curr) continue
			expect(bucketKeyOf(new Date(curr.start.getTime() - 1), 'month', tz)).toBe(
				prev.key
			)
			expect(bucketKeyOf(curr.start, 'month', tz)).toBe(curr.key)
		}

		// Single-bucket span
		const single = timeBucketIntervals(
			startOfLocalDay('2026-10-05', tz),
			startOfLocalDay('2026-10-08', tz),
			'week',
			tz
		)
		expect(single?.map((b) => b.key)).toEqual(['2026-10-05'])

		// Exceeding maxBuckets or empty/inverted span returns null
		expect(
			timeBucketIntervals(octNov.start, octNov.end, 'week', tz, 3)
		).toBeNull()
		expect(
			timeBucketIntervals(octNov.end, octNov.start, 'month', tz)
		).toBeNull()
	})

	test('dstOffsetSegments finds exact DST transition instants and constant offsets', () => {
		// UTC and fixed-offset non-hour zone (Asia/Kolkata UTC+5:30 = 19800s)
		const week = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-07' },
			'UTC',
			NOW
		)
		expect(dstOffsetSegments(week.start, week.end, 'UTC')).toEqual([
			{ until: null, offsetSeconds: 0 }
		])
		expect(dstOffsetSegments(week.start, week.end, 'Asia/Kolkata')).toEqual([
			{ until: null, offsetSeconds: 19_800 }
		])

		// Copenhagen summer (single segment +7200s)
		const cphSummer = resolvePeriod(
			{ from: '2026-10-01', to: '2026-10-15' },
			'Europe/Copenhagen',
			NOW
		)
		expect(
			dstOffsetSegments(cphSummer.start, cphSummer.end, 'Europe/Copenhagen')
		).toEqual([{ until: null, offsetSeconds: 7_200 }])

		// Copenhagen fall-back (Oct 25 2026 01:00:00Z: +7200s -> +3600s)
		const cphFall = dstOffsetSegments(
			new Date('2026-10-20T00:00:00.000Z'),
			new Date('2026-10-30T00:00:00.000Z'),
			'Europe/Copenhagen'
		)
		expect(cphFall).toEqual([
			{ until: new Date('2026-10-25T01:00:00.000Z'), offsetSeconds: 7_200 },
			{ until: null, offsetSeconds: 3_600 }
		])

		// Transition exactly at exclusive `end` does NOT emit a spurious trailing segment
		expect(
			dstOffsetSegments(
				new Date('2026-10-20T00:00:00.000Z'),
				new Date('2026-10-25T01:00:00.000Z'),
				'Europe/Copenhagen'
			)
		).toEqual([{ until: null, offsetSeconds: 7_200 }])

		// Auckland spring-forward (Sep 27 2026: UTC+12 -> UTC+13)
		const aklSpring = dstOffsetSegments(
			new Date('2026-09-20T00:00:00.000Z'),
			new Date('2026-10-01T00:00:00.000Z'),
			'Pacific/Auckland'
		)
		expect(aklSpring).toEqual([
			{ until: new Date('2026-09-26T14:00:00.000Z'), offsetSeconds: 43_200 },
			{ until: null, offsetSeconds: 46_800 }
		])

		// Exceeding maxSegments returns null
		expect(
			dstOffsetSegments(
				new Date('2026-01-01T00:00:00.000Z'),
				new Date('2027-12-31T00:00:00.000Z'),
				'Europe/Copenhagen',
				2
			)
		).toBeNull()
	})
})
