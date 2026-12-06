/**
 * The ClickHouse dialect: compiled statements, and the sprays fixture against a real
 * ClickHouse when ANALYTICS_TEST_CLICKHOUSE_URL is set (it creates and drops its own tables):
 *
 *   ANALYTICS_TEST_CLICKHOUSE_URL=http://user:password@localhost:8123 bun test
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
	type AnalyticsSource,
	type CompiledStatement,
	allRows,
	createAnalytics,
	defineDataset,
	defineRollup,
	dimension,
	eq,
	exists,
	hierarchySets,
	mapColumn,
	measure,
	mixedCurrency,
	type ResultPeriod,
	rowColumn,
	table,
	withRollups
} from './index.js'
import { clickhouseDialect, toQueryParams } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { orders } from './fixtures/orders.js'
import { sprays } from './fixtures/sprays.js'
import { queryBatch } from './handler.js'
import { memorySource } from './rows.js'
import { assertDatasetContract, assertRollupParity } from './testing.js'

const NOW = new Date('2026-10-07T10:00:00Z')

/** Days in a period, both ends included; null for all time. */
const daysIn = (period: ResultPeriod) =>
	'all' in period
		? null
		: (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000 + 1

function analyticsOn(source: AnalyticsSource, timezone = 'UTC') {
	return createAnalytics({
		datasets: [sprays],
		sources: { main: source },
		tenant: (ctx: { tenantId: string }) => ctx.tenantId,
		timezone: () => timezone,
		now: () => NOW,
		resolvers: {
			sprays: {
				spraysPerDay: ({ rows, totals, period }) => {
					const days = daysIn(period)
					const perDay = (value: number | null) =>
						value === null || days === null ? null : value / days
					return {
						rows: rows.map(({ values }) => perDay(values.sprays)),
						totals: perDay(totals.sprays)
					}
				}
			}
		}
	})
}

const render = (statements: CompiledStatement[]) =>
	statements
		.map(
			(statement) =>
				`${statement.text}\n-- values: ${JSON.stringify(statement.values)}`
		)
		.join('\n\n')

describe('clickhouse compiler', () => {
	const analytics = analyticsOn(
		{ dialect: clickhouseDialect(), execute: async () => [] },
		'Europe/Copenhagen'
	)
	const ctx = { tenantId: 'A' }

	test('measures over a period', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays', 'units', 'medianBattery', 'lowLiquidShare'],
						period: { last: { days: 30 } }
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('grouped by placement and week, filtered by unit and battery', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays', 'spraysPerUnit', 'averageBattery'],
						groupBy: ['week', 'placement'],
						filters: [
							{ dimension: 'unit', op: 'notIn', values: ['u9'] },
							{ dimension: 'battery', op: 'between', from: 10, to: 90 }
						],
						period: { preset: 'lastMonth' }
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('weekday and hour', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays'],
						groupBy: ['weekday', 'hour'],
						filters: [{ dimension: 'placement', op: 'in', values: ['OFFICE'] }]
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('parameters are typed for the ClickHouse client', async () => {
		const [statement] = await analytics.explain(
			{
				dataset: 'sprays',
				measures: ['reports'],
				period: { last: { days: 1 } }
			},
			ctx
		)
		if (!statement) throw new Error('No statement')

		expect(statement.text).toContain('{p1:String}')
		expect(statement.text).toContain("{p2:DateTime64(3, 'UTC')}")
		expect(toQueryParams(statement)).toEqual({
			p1: 'A',
			p2: '2026-10-06 22:00:00.000',
			p3: '2026-10-07 22:00:00.000'
		})
	})

	test('a dataset needing correlated subqueries fails at startup', () => {
		expect(() =>
			createAnalytics({
				datasets: [orders],
				sources: {
					main: { dialect: clickhouseDialect(), execute: async () => [] }
				},
				tenant: () => 'A'
			})
		).toThrow('ClickHouse cannot run the correlated EXISTS')
	})

	test('an exists inside a join condition is rejected too', () => {
		const order = table<{ id: string; customerId: string }>('orders')
		const customer = order.leftJoin(
			table<{ id: string; tier: string }>('customers'),
			(c) =>
				eq(c.col('id'), order.col('customerId')).and(
					exists(table<{ orderId: string }>('refunds'), (r) =>
						eq(r.col('orderId'), order.col('id'))
					)
				)
		)

		expect(() =>
			clickhouseDialect().compile({
				from: order.ref,
				virtualJoins: [],
				where: [],
				select: [{ alias: 'tier', node: customer.col('tier').node }],
				groupBy: [0],
				orderBy: [],
				limit: null,
				now: NOW
			})
		).toThrow('ClickHouse cannot run the correlated EXISTS that refunds needs')
	})

	test('supports FINAL tables, custom SETTINGS, approx measures and GROUP BY GROUPING SETS', async () => {
		type RawEvent = {
			unitId: string
			createdAt: Date
			latencyMs: number
		}
		type RawUnit = {
			unitId: string
			orgId: string
			zone: 'NORTH' | 'SOUTH'
		}
		const eventTable = table<RawEvent>('events', { final: true })
		const unitTable = eventTable.leftJoin(
			table<RawUnit>('units', { final: true }),
			(u) => eq(u.col('unitId'), eventTable.col('unitId'))
		)
		const telemetry = defineDataset({
			key: 'telemetry',
			label: 'Telemetry',
			description: 'Telemetry events',
			from: eventTable,
			tenantColumn: unitTable.col('orgId'),
			time: {
				created: { column: eventTable.col('createdAt'), label: 'Created' }
			},
			measures: {
				events: measure.count({ label: 'Events' }),
				approxUnits: measure.approxCountDistinct(eventTable.col('unitId'), {
					label: 'Approx Units'
				}),
				p95Approx: measure.approxPercentile(eventTable.col('latencyMs'), 0.95, {
					label: 'Approx P95'
				})
			},
			dimensions: {
				zone: dimension.enum(unitTable.col('zone'), {
					label: 'Zone',
					labels: { NORTH: 'North', SOUTH: 'South' }
				})
			}
		})

		const chAnalytics = createAnalytics({
			datasets: [telemetry],
			sources: {
				main: {
					dialect: clickhouseDialect({
						settings: { max_execution_time: 10, use_query_cache: true }
					}),
					execute: async () => []
				}
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})

		// Multi-widget ClickHouse dashboard (KPIs + approx distinct/percentile + grouped chart)
		// collapses into ONE ClickHouse GROUP BY GROUPING SETS scan with FINAL and custom SETTINGS!
		const planned = await chAnalytics.explainBatch(
			[
				{
					dataset: 'telemetry',
					measures: ['events', 'approxUnits', 'p95Approx']
				},
				{
					dataset: 'telemetry',
					measures: ['events', 'approxUnits'],
					groupBy: ['zone']
				}
			],
			ctx
		)

		expect(planned).toHaveLength(1)
		const sql = planned[0]?.text ?? ''
		expect(sql).toContain('FROM `events` AS `events` FINAL')
		expect(sql).toContain('INNER JOIN `units` AS `units` FINAL ON')
		expect(sql).toContain('uniq(`events`.`unitId`)')
		expect(sql).toContain('quantileOrNull(0.95)(`events`.`latencyMs`)')
		expect(sql).toContain('GROUP BY GROUPING SETS')
		expect(sql).toContain('force_grouping_standard_compatibility = 1')
		expect(sql).toContain('max_execution_time = 10')
		expect(sql).toContain('use_query_cache = 1')

		// Opting out of ClickHouse GROUPING SETS keeps grouped & ungrouped separate
		const optOut = createAnalytics({
			datasets: [telemetry],
			sources: {
				main: {
					dialect: clickhouseDialect({ groupingSets: false }),
					execute: async () => []
				}
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})
		const optOutPlan = await optOut.explainBatch(
			[
				{ dataset: 'telemetry', measures: ['events'] },
				{ dataset: 'telemetry', measures: ['events'], groupBy: ['zone'] }
			],
			ctx
		)
		expect(optOutPlan).toHaveLength(2)
		expect(optOutPlan[0]?.text).not.toContain('GROUPING SETS')

		// Postgres falls back cleanly to exact count(DISTINCT ...) / percentile_cont and ignores FINAL
		const pgAnalytics = createAnalytics({
			datasets: [telemetry],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})
		const [pgStmt] = await pgAnalytics.explain(
			{ dataset: 'telemetry', measures: ['approxUnits', 'p95Approx'] },
			ctx
		)
		expect(pgStmt?.text).toContain('count(DISTINCT "events"."unitId")')
		expect(pgStmt?.text).toContain('percentile_cont(0.95)')
		expect(pgStmt?.text).not.toContain('FINAL')

		// `memorySource` evaluates approxCountDistinct and approxPercentile accurately
		const mem = createAnalytics({
			datasets: [telemetry],
			sources: {
				main: memorySource({
					events: [
						{
							unitId: 'u1',
							createdAt: new Date('2026-10-05T10:00:00Z'),
							latencyMs: 10
						},
						{
							unitId: 'u1',
							createdAt: new Date('2026-10-05T11:00:00Z'),
							latencyMs: 20
						},
						{
							unitId: 'u2',
							createdAt: new Date('2026-10-05T12:00:00Z'),
							latencyMs: 100
						}
					],
					units: [
						{ unitId: 'u1', orgId: 'A', zone: 'NORTH' },
						{ unitId: 'u2', orgId: 'A', zone: 'SOUTH' }
					]
				})
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})
		const memResult = await mem.query(
			{ dataset: 'telemetry', measures: ['approxUnits', 'p95Approx'] },
			ctx
		)
		expect(memResult.totals.approxUnits).toBe(2)
		expect(memResult.totals.p95Approx).toBeCloseTo(92, 5)
	})
})

const url = process.env.ANALYTICS_TEST_CLICKHOUSE_URL

describe.skipIf(!url)('clickhouse integration', () => {
	const endpoint = new URL(url ?? 'http://localhost:8123')
	const authorization = `Basic ${btoa(`${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}`)}`
	endpoint.username = ''
	endpoint.password = ''

	const send = async (query: string, params: Record<string, unknown> = {}) => {
		const search = new URLSearchParams({ default_format: 'JSONEachRow' })
		for (const [key, value] of Object.entries(params)) {
			search.set(`param_${key}`, value === null ? '\\N' : String(value))
		}
		const response = await fetch(`${endpoint.origin}/?${search}`, {
			method: 'POST',
			headers: { authorization },
			body: query
		})
		const text = await response.text()
		if (!response.ok) throw new Error(text)

		return text
			.split('\n')
			.filter((line) => line.trim() !== '')
			.map((line) => JSON.parse(line) as Record<string, unknown>)
	}

	const source: AnalyticsSource = {
		dialect: clickhouseDialect(),
		execute: (statement) => send(statement.text, toQueryParams(statement))
	}
	const analytics = analyticsOn(source)
	const tenantA = { tenantId: 'A' }

	beforeAll(async () => {
		await send('DROP TABLE IF EXISTS statuses')
		await send('DROP TABLE IF EXISTS units')
		await send(
			'CREATE TABLE statuses (unitId String, createdAt DateTime, sprays UInt32, batteryLevel UInt8, liquidLow UInt8) ENGINE = MergeTree ORDER BY (unitId, createdAt)'
		)
		await send(
			'CREATE TABLE units (unitId String, organizationId Nullable(String), placementType Nullable(String), name String) ENGINE = MergeTree ORDER BY unitId'
		)
		await send(
			"INSERT INTO units VALUES ('u1', 'A', 'OFFICE', 'Front desk'), ('u2', 'A', NULL, 'Back room'), ('u3', 'B', 'TOILET', 'Toilet')"
		)
		// UTC. 11:30 on 1 October is 00:30 on 2 October in Auckland.
		await send(`INSERT INTO statuses VALUES
			('u1', '2026-10-01 11:30:00', 10, 80, 0),
			('u1', '2026-10-02 08:00:00', 5, 70, 1),
			('u2', '2026-10-03 23:30:00', 7, 50, 0),
			('u2', '2026-09-20 12:00:00', 3, 40, 1),
			('u3', '2026-10-02 08:00:00', 100, 90, 0),
			('u9', '2026-10-02 08:00:00', 1, 10, 0)`)
	})

	afterAll(async () => {
		await send('DROP TABLE IF EXISTS statuses')
		await send('DROP TABLE IF EXISTS units')
	})

	test('totals are the tenant’s rows only', async () => {
		const result = await analytics.query(
			{
				dataset: 'sprays',
				measures: ['sprays', 'units', 'medianBattery', 'lowLiquidShare']
			},
			tenantA
		)

		// Ratios are branded numbers; compare them as plain numbers.
		expect(result.totals as Record<string, unknown>).toEqual({
			sprays: 25,
			units: 2,
			medianBattery: 60,
			lowLiquidShare: 0.5
		})
	})

	test('a unit without a placement groups as empty, not as an empty string', async () => {
		const result = await analytics.query(
			{ dataset: 'sprays', measures: ['sprays'], groupBy: ['placement'] },
			tenantA
		)

		expect(result.rows).toEqual([
			{ placement: { key: 'OFFICE', label: 'Office' }, sprays: 15 },
			{ placement: { key: null, label: 'No placement' }, sprays: 10 }
		])
	})

	test('an empty group is null, not zero or NaN', async () => {
		const result = await analytics.query(
			{
				dataset: 'sprays',
				measures: ['sprays', 'averageBattery', 'reports'],
				period: { from: '2026-01-01', to: '2026-01-31' }
			},
			tenantA
		)

		expect(result.totals).toEqual({
			sprays: null,
			averageBattery: null,
			reports: 0
		})
	})

	test('day buckets follow the tenant timezone', async () => {
		const result = await analyticsOn(source, 'Pacific/Auckland').query(
			{
				dataset: 'sprays',
				measures: ['sprays'],
				groupBy: ['day'],
				period: { from: '2026-10-01', to: '2026-10-05' }
			},
			tenantA
		)

		expect(result.rows.map((row) => [row.day.key, row.sprays])).toEqual([
			['2026-10-02', 15],
			['2026-10-04', 7]
		])
	})

	test('a comparison counts what each period counts on its own', async () => {
		const period = { from: '2026-09-25', to: '2026-10-07' } as const
		const before = { from: '2026-09-12', to: '2026-09-24' } as const

		for (const measures of [
			['sprays', 'reports', 'units', 'averageBattery'],
			['medianBattery', 'lowLiquidShare', 'spraysPerUnit']
		] as const) {
			for (const groupBy of [[], ['placement']] as const) {
				const query = { dataset: 'sprays', measures, groupBy } as const
				const [compared, current, previous] = await Promise.all([
					analytics.query(
						{ ...query, period, compareToPrevious: true },
						tenantA
					),
					analytics.query({ ...query, period }, tenantA),
					analytics.query({ ...query, period: before }, tenantA)
				])

				expect(compared.rows).toEqual(current.rows)
				expect(compared.totals).toEqual(current.totals)
				expect(compared.previous.rows).toEqual(previous.rows)
				expect(compared.previous.totals).toEqual(previous.totals)
			}
		}
	})

	test('queries of a batch share a statement and count what they count alone', async () => {
		const texts: string[] = []
		const counting = analyticsOn({
			dialect: source.dialect,
			execute: (statement) => {
				texts.push(statement.text)
				return source.execute(statement)
			}
		})
		const compared = {
			dataset: 'sprays',
			period: { from: '2026-09-25', to: '2026-10-07' },
			compareToPrevious: true
		} as const
		const queries = {
			volume: { ...compared, measures: ['sprays', 'reports'] },
			battery: { ...compared, measures: ['averageBattery'] },
			low: { ...compared, measures: ['lowLiquidShare'] },
			perDay: { ...compared, measures: ['spraysPerDay'] },
			// A distinct count and a median: each query a statement of its own.
			units: { ...compared, measures: ['units', 'spraysPerUnit'] },
			median: { ...compared, measures: ['medianBattery'] },
			byPlacement: {
				...compared,
				measures: ['sprays'],
				groupBy: ['placement']
			}
		} as const

		const { results, errors } = await queryBatch(counting, queries, tenantA)

		expect(errors).toEqual({})
		// On ClickHouse, compared GROUPING SETS combines all ungrouped measures (including
		// distinct/median) AND bounded `byPlacement` into ONE single scan with JS totals rollup!
		expect(texts).toHaveLength(1)
		expect(results.volume).toEqual(
			await analytics.query(queries.volume, tenantA)
		)
		expect(results.battery).toEqual(
			await analytics.query(queries.battery, tenantA)
		)
		expect(results.low).toEqual(await analytics.query(queries.low, tenantA))
		expect(results.units).toEqual(await analytics.query(queries.units, tenantA))
		expect(results.median).toEqual(
			await analytics.query(queries.median, tenantA)
		)
		expect(results.perDay).toEqual(
			await analytics.query(queries.perDay, tenantA)
		)
		expect(results.byPlacement).toEqual(
			await analytics.query(queries.byPlacement, tenantA)
		)
	})

	test('a resolved measure divides by the days of each period', async () => {
		const result = await analytics.query(
			{
				dataset: 'sprays',
				measures: ['spraysPerDay'],
				period: { from: '2026-10-01', to: '2026-10-05' },
				compareToPrevious: true
			},
			tenantA
		)

		expect(result.totals).toEqual({ spraysPerDay: 22 / 5 })
		expect(result.previous?.totals).toEqual({ spraysPerDay: null })
	})

	test('the dataset contract holds', async () => {
		await assertDatasetContract({
			dataset: sprays,
			source,
			tenant: 'A',
			now: () => NOW
		})
	})

	test('bounded groupingSets, money currency safety, rows drill-down, and declarative rollups on ClickHouse', async () => {
		// 1. Bounded groupingSets with LIMIT n+1 BY `__gid` on ClickHouse
		const gsResult = await analytics.query(
			{
				dataset: 'sprays',
				measures: ['sprays', 'reports'],
				groupBy: ['placement', 'day'],
				groupingSets: hierarchySets(['placement', 'day']),
				limit: 2,
				period: { from: '2026-09-20', to: '2026-10-07' }
			},
			tenantA
		)
		expect(gsResult.groupingSets).toHaveLength(3)
		expect(gsResult.groupingSets[0].rows.length).toBeLessThanOrEqual(2)
		expect(gsResult.groupingSets[2].rows[0]?.sprays).toBe(
			gsResult.totals.sprays
		)

		// 2. Seed ClickHouse ledger + daily Date rollup + hourly DateTime rollup
		await send('DROP TABLE IF EXISTS ch_ledger')
		await send('DROP TABLE IF EXISTS ch_ledger_daily')
		await send('DROP TABLE IF EXISTS ch_ledger_hourly')
		await send(`CREATE TABLE ch_ledger (
			id String,
			tenantId String,
			status Nullable(String),
			currency Nullable(String),
			amountMinor Int64,
			note Nullable(String),
			createdAt DateTime
		) ENGINE = MergeTree ORDER BY (tenantId, createdAt, id)`)
		await send(`INSERT INTO ch_ledger VALUES
			('c1', 'T1', 'paid', 'EUR', 1000, 'alpha', '2026-01-05 10:15:00'),
			('c2', 'T1', 'paid', 'EUR', 2000, 'beta', '2026-01-05 10:45:00'),
			('c3', 'T1', 'refunded', 'EUR', 500, NULL, '2026-01-20 14:00:00'),
			('c4', 'T1', NULL, 'EUR', 800, 'gamma', '2026-02-10 09:00:00'),
			('c5', 'T_MIX', 'paid', 'EUR', 1000, 'm1', '2026-01-05 10:00:00'),
			('c6', 'T_MIX', 'paid', 'DKK', 2500, 'm2', '2026-01-06 10:00:00'),
			('c7', 'T_NULL', 'paid', NULL, 400, 'n1', '2026-01-05 10:00:00')`)
		await send(`CREATE TABLE ch_ledger_daily ENGINE = MergeTree ORDER BY (tenantId, bucketDate) AS
			SELECT
				tenantId,
				toDate(createdAt) AS bucketDate,
				status,
				currency,
				toInt64(count()) AS cnt,
				toInt64(sum(amountMinor)) AS amtSum
			FROM ch_ledger
			GROUP BY tenantId, bucketDate, status, currency`)
		await send(`CREATE TABLE ch_ledger_hourly ENGINE = MergeTree ORDER BY (tenantId, bucketHour) AS
			SELECT
				tenantId,
				toStartOfHour(createdAt) AS bucketHour,
				status,
				currency,
				toInt64(count()) AS cnt,
				toInt64(sum(amountMinor)) AS amtSum
			FROM ch_ledger
			GROUP BY tenantId, bucketHour, status, currency`)

		try {
			type ChLedger = {
				id: string
				tenantId: string
				status: 'paid' | 'refunded' | null
				currency: string | null
				amountMinor: number
				note: string | null
				createdAt: Date
			}
			type ChDaily = {
				tenantId: string
				bucketDate: string
				status: 'paid' | 'refunded' | null
				currency: string | null
				cnt: number
				amtSum: number
			}
			type ChHourly = {
				tenantId: string
				bucketHour: Date
				status: 'paid' | 'refunded' | null
				currency: string | null
				cnt: number
				amtSum: number
			}

			const l = table<ChLedger>('ch_ledger')
			const ld = table<ChDaily>('ch_ledger_daily')
			const lh = table<ChHourly>('ch_ledger_hourly')

			const baseCh = defineDataset({
				key: 'ch_ledger',
				label: 'CH Ledger',
				description: 'ClickHouse ledger.',
				from: l,
				tenantColumn: l.col('tenantId'),
				currencyColumn: l.col('currency'),
				time: { created: { column: l.col('createdAt'), label: 'Created' } },
				measures: {
					count: measure.count({ label: 'Count' }),
					gross: measure.sum(l.col('amountMinor'), {
						label: 'Gross',
						money: { unit: 'minor' }
					}),
					eurGross: measure.sum(l.col('amountMinor'), {
						label: 'EUR gross',
						where: eq(l.col('currency'), 'EUR'),
						money: { unit: 'minor' }
					}),
					avgAmt: measure.avg(l.col('amountMinor'), { label: 'Avg' })
				},
				dimensions: (d) => ({
					status: d.enum(l.col('status'), {
						label: 'Status',
						labels: { paid: 'Paid', refunded: 'Refunded' },
						empty: 'None'
					}),
					day: d.timeBucket('created', 'day'),
					hour: d.timeBucket('created', 'hour')
				}),
				rows: {
					key: l.col('id'),
					columns: {
						id: rowColumn(l.col('id'), { label: 'ID' }),
						status: rowColumn(l.col('status'), { label: 'Status' }),
						amountMinor: rowColumn(l.col('amountMinor'), {
							label: 'Amount',
							money: { unit: 'minor' }
						}),
						note: rowColumn(l.col('note'), { label: 'Note', searchable: true })
					},
					defaultSort: [{ by: 'id', direction: 'asc', nulls: 'last' }]
				}
			})

			const dailyRu = defineRollup(baseCh, {
				key: 'ch_daily',
				from: ld,
				tenantColumn: ld.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ld.col('bucketDate'),
					columnType: 'date',
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: { status: ld.col('status') },
				measures: {
					count: ld.col('cnt'),
					gross: ld.col('amtSum'),
					avgAmt: { sum: ld.col('amtSum'), count: ld.col('cnt') }
				},
				columns: [mapColumn(l.col('currency'), ld.col('currency'))]
			})

			const hourlyRu = defineRollup(baseCh, {
				key: 'ch_hourly',
				from: lh,
				tenantColumn: lh.col('tenantId'),
				time: {
					field: 'created',
					grain: 'hour',
					column: lh.col('bucketHour'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: { status: lh.col('status') },
				measures: {
					count: lh.col('cnt'),
					gross: lh.col('amtSum'),
					avgAmt: { sum: lh.col('amtSum'), count: lh.col('cnt') }
				},
				columns: [mapColumn(l.col('currency'), lh.col('currency'))]
			})

			const chDs = withRollups(baseCh, [hourlyRu, dailyRu])
			const chAnalytics = createAnalytics({
				datasets: [chDs],
				sources: { db: source },
				tenant: (c: { tenantId: string }) => c.tenantId,
				rowScope: () => allRows,
				timezone: () => 'UTC',
				now: () => new Date('2026-03-01T00:00:00Z')
			})

			// Money safety on real ClickHouse
			await expect(
				chAnalytics.query(
					{
						dataset: 'ch_ledger',
						measures: ['gross'],
						period: { from: '2026-01-01', to: '2026-01-31' }
					},
					{ tenantId: 'T_MIX' }
				)
			).rejects.toMatchObject({ code: 'mixed_currency' })

			await expect(
				chAnalytics.query(
					{
						dataset: 'ch_ledger',
						measures: ['gross'],
						period: { from: '2026-01-01', to: '2026-01-31' }
					},
					{ tenantId: 'T_NULL' }
				)
			).rejects.toMatchObject({ code: 'mixed_currency' })

			const eurOnly = await chAnalytics.query(
				{
					dataset: 'ch_ledger',
					measures: ['eurGross'],
					period: { from: '2026-01-01', to: '2026-01-31' }
				},
				{ tenantId: 'T_MIX' }
			)
			expect(Number(eurOnly.totals.eurGross)).toBe(1000)

			// Drill-down analytics.rows on real ClickHouse: NULLS FIRST, OFFSET, cell parity
			const nullsFirst = await chAnalytics.rows(
				{
					dataset: 'ch_ledger',
					period: { from: '2026-01-01', to: '2026-02-28' }
				},
				{ tenantId: 'T1' },
				{
					columns: ['id', 'note', 'amountMinor'],
					sort: [{ by: 'note', direction: 'asc', nulls: 'first' }],
					page: 1,
					pageSize: 2,
					includeTotal: true
				}
			)
			expect(nullsFirst.rows[0]?.id).toBe('c3')
			expect(nullsFirst.totalCount).toBe(4)
			expect(nullsFirst.hasMore).toBe(true)

			const page2 = await chAnalytics.rows(
				{
					dataset: 'ch_ledger',
					period: { from: '2026-01-01', to: '2026-02-28' }
				},
				{ tenantId: 'T1' },
				{
					columns: ['id', 'note', 'amountMinor'],
					sort: [{ by: 'note', direction: 'asc', nulls: 'first' }],
					page: 2,
					pageSize: 2
				}
			)
			expect(page2.rows).toHaveLength(2)
			expect(page2.hasMore).toBe(false)

			// Rollup parity on real ClickHouse (Date daily + DateTime hourly!)
			const parity = await assertRollupParity({
				dataset: chDs,
				source,
				tenant: 'T1',
				timezone: 'UTC',
				period: { from: '2026-01-01', to: '2026-02-28' },
				now: () => new Date('2026-03-01T00:00:00Z'),
				currency: mixedCurrency
			})
			expect(parity.ok).toBe(true)
		} finally {
			await send('DROP TABLE IF EXISTS ch_ledger')
			await send('DROP TABLE IF EXISTS ch_ledger_daily')
			await send('DROP TABLE IF EXISTS ch_ledger_hourly')
		}
	})
})
