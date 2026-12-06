/**
 * The ClickHouse dialect's compiled statements. engines.integration.test.ts runs it against a
 * real ClickHouse.
 */
import { describe, expect, test } from 'bun:test'
import {
	type AnalyticsSource,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	exists,
	measure,
	table
} from './index.js'
import { clickhouseDialect, toQueryParams } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { orders } from './fixtures/orders.js'
import { sprays } from './fixtures/sprays.js'
import { memorySource } from './rows.js'

const NOW = new Date('2026-10-07T10:00:00Z')

function analyticsOn(source: AnalyticsSource, timezone = 'UTC') {
	return createAnalytics({
		datasets: [sprays],
		sources: { main: source },
		tenant: (ctx: { tenantId: string }) => ctx.tenantId,
		timezone: () => timezone,
		now: () => NOW,
		resolvers: {
			sprays: {
				spraysPerDay: ({ rows, totals }) => ({
					rows: rows.map(({ values }) => values.sprays),
					totals: totals.sprays
				})
			}
		}
	})
}

describe('clickhouse compiler', () => {
	const analytics = analyticsOn(
		{ dialect: clickhouseDialect(), execute: async () => [] },
		'Europe/Copenhagen'
	)
	const ctx = { tenantId: 'A' }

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
