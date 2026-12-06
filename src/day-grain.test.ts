import { describe, expect, test } from 'bun:test'
import { bigqueryDialect } from './dialects/bigquery.js'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { NOW } from './fixtures/orders.js'
import {
	type UsageDay,
	usageDaily,
	usageDates,
	usageTables
} from './fixtures/usage.js'
import {
	type CompiledStatement,
	createAnalytics,
	defineDataset,
	defineRollup,
	dimension,
	measure,
	table,
	withRollups
} from './index.js'
import { createMetricRegistry, metricDefiner } from './metrics.js'
import { memorySource } from './rows.js'
import { presentTimeseries } from './shapes.js'
import { assertDatasetContract, checkDatasetContract } from './testing.js'

const ZONES = [
	'UTC',
	'Europe/Copenhagen',
	'Pacific/Auckland',
	'Pacific/Honolulu'
] as const
const ctx = { tenantId: 'A' }

const analyticsIn = (timezone: string) =>
	createAnalytics({
		datasets: [usageDaily, usageDates],
		sources: { main: memorySource(usageTables) },
		tenant: (c: { tenantId: string }) => c.tenantId,
		timezone: () => timezone,
		now: () => NOW
	})

/** Tenant A's rows on the UTC dates `from` to `to`, from the seed. */
const rowsOfA = (from: string, to: string) =>
	usageTables.usage_daily.filter((row) => {
		const day = row.day.toISOString().slice(0, 10)
		return row.tenantId === 'A' && day >= from && day <= to
	})
const spraysOf = (rows: readonly UsageDay[]) =>
	rows.reduce((sum, row) => sum + row.sprays, 0)

describe('a day-grain time field', () => {
	for (const dataset of ['usageDaily', 'usageDates'] as const) {
		for (const timezone of ZONES) {
			test(`${dataset} reads each date's rows in ${timezone}`, async () => {
				const analytics = analyticsIn(timezone)
				const period = { from: '2026-09-10', to: '2026-09-16' } as const
				const expected = rowsOfA(period.from, period.to)

				const total = await analytics.query(
					{ dataset, measures: ['sprays', 'rows'], period },
					ctx
				)
				expect(total.totals).toEqual({
					sprays: spraysOf(expected),
					rows: expected.length
				})

				const byDay = await analytics.query(
					{
						dataset,
						measures: ['sprays'],
						groupBy: ['date'],
						period,
						sort: { by: 'date', direction: 'asc' }
					},
					ctx
				)
				expect(
					byDay.rows.map((row): unknown[] => [row.date.key, row.sprays])
				).toEqual(
					[10, 11, 12, 13, 14, 15, 16].map((date) => {
						const day = `2026-09-${date}`
						return [day, spraysOf(rowsOfA(day, day))]
					})
				)
			})
		}

		test(`${dataset}: weeks, weekdays and bucket filters follow the field's dates`, async () => {
			const results = await Promise.all(
				ZONES.map((timezone) =>
					analyticsIn(timezone)
						.query(
							{
								dataset,
								measures: ['sprays'],
								groupBy: ['week', 'weekday'],
								filters: [
									{
										dimension: 'date',
										op: 'between',
										from: '2026-09-07',
										to: '2026-09-20'
									}
								],
								period: { all: true },
								sort: { by: 'week', direction: 'asc' },
								limit: 50
							},
							ctx
						)
						.then((result) =>
							result.rows.map((row) => [
								row.week.key,
								row.weekday.key,
								row.sprays
							])
						)
				)
			)
			// 7 to 20 September 2026 are two ISO weeks starting on Monday the 7th and the 14th.
			expect(results[0]?.length).toBe(14)
			expect(results[0]?.[0]?.slice(0, 2)).toEqual(['2026-09-07', 1])
			for (const result of results) expect(result).toEqual(results[0] ?? [])
		})

		test(`${dataset}: a comparison reads the earlier dates`, async () => {
			const result = await analyticsIn('Pacific/Honolulu').query(
				{
					dataset,
					measures: ['sprays'],
					period: { from: '2026-09-15', to: '2026-09-21' },
					compareToPrevious: true
				},
				ctx
			)
			expect(result.totals.sprays).toBe(
				spraysOf(rowsOfA('2026-09-15', '2026-09-21'))
			)
			expect(result.previous.totals.sprays).toBe(
				spraysOf(rowsOfA('2026-09-08', '2026-09-14'))
			)
		})
	}

	test('a timestamp field without grain files west-of-UTC days a day early', async () => {
		// What `grain: 'day'` fixes: the same table read as plain instants.
		const usage = table<UsageDay>('usage_daily')
		const plain = defineDataset({
			key: 'plainUsage',
			label: 'Plain usage',
			description: 'The daily table without a grain.',
			from: usage,
			tenantColumn: usage.col('tenantId'),
			time: { day: { column: usage.col('day'), label: 'Day' } },
			measures: {
				sprays: measure.sum(usage.col('sprays'), { label: 'Sprays' })
			},
			dimensions: {}
		})
		const period = { from: '2026-09-10', to: '2026-09-10' } as const
		const honolulu = createAnalytics({
			datasets: [plain, usageDaily],
			sources: { main: memorySource(usageTables) },
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'Pacific/Honolulu',
			now: () => NOW
		})
		const [shifted, declared] = await Promise.all([
			honolulu.query(
				{ dataset: 'plainUsage', measures: ['sprays'], period },
				ctx
			),
			honolulu.query(
				{ dataset: 'usageDaily', measures: ['sprays'], period },
				ctx
			)
		])
		expect(shifted.totals.sprays).toBe(
			spraysOf(rowsOfA('2026-09-11', '2026-09-11'))
		)
		expect(declared.totals.sprays).toBe(
			spraysOf(rowsOfA('2026-09-10', '2026-09-10'))
		)
	})

	test('a result notes whose days it counts when the caller is elsewhere', async () => {
		const query = {
			dataset: 'usageDaily',
			measures: ['sprays'],
			period: { from: '2026-09-10', to: '2026-09-10' }
		} as const
		const [utc, honolulu] = await Promise.all([
			analyticsIn('UTC').query(query, ctx),
			analyticsIn('Pacific/Honolulu').query(query, ctx)
		])
		expect(utc.notes).toEqual([])
		expect(honolulu.notes).toEqual([
			'Day holds whole days in UTC: each day here is a UTC day, matched to Pacific/Honolulu by calendar date, so its edges are UTC midnights.'
		])
		expect(honolulu.period).toEqual({
			from: '2026-09-10',
			to: '2026-09-10',
			timezone: 'Pacific/Honolulu'
		})
	})

	test("drilling into a day cell lists that date's rows from any timezone", async () => {
		const pages = await Promise.all(
			['Pacific/Auckland', 'Pacific/Honolulu'].map((timezone) =>
				analyticsIn(timezone).rows(
					{
						dataset: 'usageDaily',
						period: { from: '2026-09-01', to: '2026-09-30' }
					},
					ctx,
					{ cell: { date: '2026-09-12' }, columns: ['id'] }
				)
			)
		)
		for (const page of pages) {
			expect(page.rows.map((row) => row.id)).toEqual([
				'u1:2026-09-12',
				'u2:2026-09-12'
			])
		}
	})

	test('hours of a day-grain field fail typecheck and are refused', () => {
		const usage = table<UsageDay>('usage_daily')
		const define = (
			dimensions: Parameters<typeof defineDataset>[0]['dimensions']
		) =>
			defineDataset({
				key: 'usage',
				label: 'Usage',
				description: 'Daily usage.',
				from: usage,
				tenantColumn: usage.col('tenantId'),
				time: {
					day: {
						column: usage.col('day'),
						label: 'Day',
						grain: 'day',
						timezone: 'UTC'
					}
				},
				measures: { rows: measure.count({ label: 'Rows' }) },
				dimensions: dimensions as never
			})
		expect(() =>
			defineDataset({
				key: 'usage',
				label: 'Usage',
				description: 'Daily usage.',
				from: usage,
				tenantColumn: usage.col('tenantId'),
				time: {
					day: {
						column: usage.col('day'),
						label: 'Day',
						grain: 'day',
						timezone: 'UTC'
					}
				},
				measures: { rows: measure.count({ label: 'Rows' }) },
				dimensions: (d) => ({
					// @ts-expect-error a day-grain field has no hours
					hour: d.timeBucket('day', 'hour')
				})
			})
		).toThrow(
			"dimension hour reads hours of day, which holds whole days (grain 'day')"
		)
		expect(() =>
			defineDataset({
				key: 'usage',
				label: 'Usage',
				description: 'Daily usage.',
				from: usage,
				tenantColumn: usage.col('tenantId'),
				time: {
					day: {
						column: usage.col('day'),
						label: 'Day',
						grain: 'day',
						timezone: 'UTC'
					}
				},
				measures: { rows: measure.count({ label: 'Rows' }) },
				dimensions: (d) => ({
					// @ts-expect-error a day-grain field has no hour of day
					hourOfDay: d.timePart('day', 'hour')
				})
			})
		).toThrow('reads hours of day')
		expect(() =>
			defineDataset({
				key: 'usage',
				label: 'Usage',
				description: 'Daily usage.',
				from: usage,
				tenantColumn: usage.col('tenantId'),
				time: {
					day: {
						column: usage.col('day'),
						label: 'Day',
						grain: 'day',
						timezone: 'UTC'
					}
				},
				measures: { rows: measure.count({ label: 'Rows' }) },
				// @ts-expect-error the record form is checked too
				dimensions: { hour: dimension.timeBucket('day', 'hour') }
			})
		).toThrow('reads hours of day')
		// Days, weeks and weekdays are fine.
		expect(() =>
			define((d: typeof dimension) => ({
				week: d.timeBucket('day', 'week'),
				weekday: d.timePart('day', 'isodow')
			}))
		).not.toThrow()
	})

	test('a day-grain field needs a known timezone', () => {
		const usage = table<UsageDay>('usage_daily')
		const base = {
			key: 'usage',
			label: 'Usage',
			description: 'Daily usage.',
			from: usage,
			tenantColumn: usage.col('tenantId'),
			measures: { rows: measure.count({ label: 'Rows' }) },
			dimensions: {}
		} as const
		expect(() =>
			defineDataset({
				...base,
				// @ts-expect-error grain 'day' needs the timezone its days are in
				time: { day: { column: usage.col('day'), label: 'Day', grain: 'day' } }
			})
		).toThrow('needs the IANA timezone its days belong to')
		expect(() =>
			defineDataset({
				...base,
				time: {
					day: {
						column: usage.col('day'),
						label: 'Day',
						grain: 'day',
						timezone: 'Mars/Olympus'
					}
				}
			})
		).toThrow('got Mars/Olympus')
	})

	test('the contract kit checks Auckland against Honolulu', async () => {
		const options = {
			source: memorySource(usageTables),
			tenant: 'A',
			now: () => NOW,
			period: { from: '2026-08-25', to: '2026-10-06' }
		} as const
		const report = await assertDatasetContract({
			...options,
			dataset: usageDaily
		})
		expect(report.checks.map((check) => check.name)).toContain(
			'days of day in Pacific/Auckland and Pacific/Honolulu'
		)
		await assertDatasetContract({ ...options, dataset: usageDates })

		// A field that claims day grain but buckets in the caller's timezone misfiles days; the
		// one-timezone check cannot see it, the cross-timezone one does.
		const { timezone: _, ...callerZoned } = usageDaily.time.day
		const broken = { ...usageDaily, time: { day: callerZoned } }
		const failed = await checkDatasetContract({ ...options, dataset: broken })
		const byName = new Map(failed.checks.map((check) => [check.name, check]))
		expect(byName.get('day buckets of day in Pacific/Auckland')?.ok).toBe(true)
		expect(
			byName.get('days of day in Pacific/Auckland and Pacific/Honolulu')
		).toMatchObject({
			ok: false,
			message: expect.stringContaining('counts')
		})
	})
})

describe('rollups over a day-grain field', () => {
	type WeeklyUsage = {
		tenantId: string
		week: Date
		sprays: number
		rows: number
	}
	const weekly = table<WeeklyUsage>('usage_weekly')
	const weeklyRollup = (timezone: string, grain: 'week' | 'hour' = 'week') =>
		defineRollup(usageDaily, {
			key: 'weekly',
			from: weekly,
			tenantColumn: weekly.col('tenantId'),
			time: { field: 'day', grain, column: weekly.col('week'), timezone },
			preScoped: true,
			dimensions: {},
			measures: { sprays: weekly.col('sprays'), rows: weekly.col('rows') }
		})

	test('refuses an hourly rollup or one bucketed in another timezone', () => {
		expect(() => weeklyRollup('UTC', 'hour')).toThrow(
			'grain "hour" is impossible'
		)
		expect(() => weeklyRollup('Europe/Copenhagen')).toThrow(
			'holds days in UTC, so the rollup must be bucketed in UTC too'
		)
	})

	test("serves a caller in any timezone from the field's own weeks", async () => {
		const weeks = new Map<string, WeeklyUsage>()
		for (const row of usageTables.usage_daily) {
			const day = row.day.getTime()
			const monday = new Date(
				day - ((row.day.getUTCDay() + 6) % 7) * 86_400_000
			)
			const key = `${row.tenantId}:${monday.toISOString()}`
			const entry = weeks.get(key) ?? {
				tenantId: row.tenantId,
				week: monday,
				sprays: 0,
				rows: 0
			}
			entry.sprays += row.sprays
			entry.rows += 1
			weeks.set(key, entry)
		}
		const dataset = withRollups(usageDaily, [weeklyRollup('UTC')])
		const tables = { ...usageTables, usage_weekly: [...weeks.values()] }
		const period = { from: '2026-09-07', to: '2026-09-27' } as const
		for (const timezone of ['Pacific/Honolulu', 'Pacific/Auckland']) {
			const analytics = createAnalytics({
				datasets: [dataset],
				sources: { main: memorySource(tables) },
				tenant: (c: { tenantId: string }) => c.tenantId,
				timezone: () => timezone,
				now: () => NOW
			})
			const [statement] = await analytics.explain(
				{
					dataset: 'usageDaily',
					measures: ['sprays', 'rows'],
					groupBy: ['week'],
					period
				},
				ctx
			)
			expect(statement?.text).toContain('usage_weekly')
			const result = await analytics.query(
				{
					dataset: 'usageDaily',
					measures: ['sprays', 'rows'],
					groupBy: ['week'],
					period,
					sort: { by: 'week', direction: 'asc' }
				},
				ctx
			)
			expect(
				result.rows.map((row): unknown[] => [row.week.key, row.sprays])
			).toEqual(
				['2026-09-07', '2026-09-14', '2026-09-21'].map((monday, index) => [
					monday,
					spraysOf(rowsOfA(monday, `2026-09-${String(13 + index * 7)}`))
				])
			)
		}
	})
})

describe('the registry over a day-grain field', () => {
	test('an hour granularity draws days and says so', async () => {
		const analytics = analyticsIn('Pacific/Honolulu')
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'dailySprays',
					kind: 'timeseries',
					description: 'Sprays per bucket',
					query: ({ bucket }) => ({
						dataset: 'usageDaily',
						measures: ['sprays'],
						groupBy: [bucket === 'day' ? 'date' : 'week']
					}),
					shape: (result, { bucket }) =>
						presentTimeseries(
							result as never,
							{
								bucket: bucket === 'day' ? 'date' : 'week',
								measure: 'sprays'
							} as never
						)
				})
			]
		})
		const result = await registry.one(
			'dailySprays',
			{
				from: new Date('2026-09-10T10:00:00Z'),
				to: new Date('2026-09-11T10:00:00Z'),
				granularity: 'hour'
			},
			ctx
		)
		expect(
			result.current.kind === 'timeseries' && result.current.granularity
		).toBe('day')
		expect(
			result.current.kind === 'timeseries' &&
				result.current.series[0]?.points.map((point) => point.bucket)
		).toEqual(['2026-09-10', '2026-09-11'])
	})
})

const render = (statements: CompiledStatement[]) =>
	statements
		.map(
			(statement) =>
				`${statement.text}\n-- values: ${JSON.stringify(statement.values)}`
		)
		.join('\n\n')

test('a DATE day-grain field bounds its partition column too', async () => {
	type Event = UsageDay & { ingested: string }
	const events = table<Event>('events')
	const dated = defineDataset({
		key: 'events',
		label: 'Events',
		description: 'Daily events.',
		from: events,
		tenantColumn: events.col('tenantId'),
		time: {
			day: {
				column: events.col('day'),
				label: 'Day',
				grain: 'day',
				timezone: 'UTC',
				columnType: 'date',
				partitionDate: events.col('ingested')
			}
		},
		measures: { rows: measure.count({ label: 'Rows' }) },
		dimensions: {}
	})
	const analytics = createAnalytics({
		datasets: [dated],
		sources: { main: { dialect: bigqueryDialect(), execute: async () => [] } },
		tenant: (c: { tenantId: string }) => c.tenantId,
		timezone: () => 'Pacific/Honolulu',
		now: () => NOW
	})
	const [statement] = await analytics.explain(
		{
			dataset: 'events',
			measures: ['rows'],
			period: { from: '2026-09-01', to: '2026-09-07' }
		},
		ctx
	)
	expect(statement?.text).toContain('`events`.`ingested` >= @p4')
	expect(statement?.values).toEqual([
		'A',
		'2026-09-01',
		'2026-09-08',
		'2026-08-31',
		'2026-09-09'
	])
})

describe('the statements each dialect compiles for a day-grain field', () => {
	const dialects = {
		postgres: postgresDialect({ timestamps: 'utc' }),
		clickhouse: clickhouseDialect(),
		bigquery: bigqueryDialect()
	}
	for (const [name, dialect] of Object.entries(dialects)) {
		const analytics = createAnalytics({
			datasets: [usageDaily, usageDates],
			sources: { main: { dialect, execute: async () => [] } },
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'Pacific/Honolulu',
			now: () => NOW
		})
		for (const dataset of ['usageDaily', 'usageDates'] as const) {
			test(`${name}: ${dataset} by week in Honolulu`, async () => {
				expect(
					render(
						await analytics.explain(
							{
								dataset,
								measures: ['sprays'],
								groupBy: ['week', 'weekday'],
								filters: [
									{ dimension: 'date', op: 'gte', value: '2026-09-07' }
								],
								period: { from: '2026-09-01', to: '2026-09-30' }
							},
							ctx
						)
					)
				).toMatchSnapshot()
			})
		}
	}
})
