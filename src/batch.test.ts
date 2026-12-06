import { describe, expect, test } from 'bun:test'
import type { Row } from './analytics.js'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { type Order, type RegionId, orders } from './fixtures/orders.js'
import { sprays } from './fixtures/sprays.js'
import { queryBatch } from './handler.js'
import {
	type Analytics,
	type AnalyticsCache,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	measure,
	table
} from './index.js'
import {
	createMetricRegistry,
	type MetricCache,
	metricDefiner
} from './metrics.js'
import { memorySource } from './rows.js'
import { presentDistribution, presentKpi } from './shapes.js'

type Ctx = { tenantId: string }
const ctx: Ctx = { tenantId: 't1' }

const VALUES: Record<string, number> = {
	orders: 4,
	customers: 3,
	revenue: 100,
	averageAmount: 25
}

/** The measures a statement selects, as a database would answer them: half for `p_`. */
function answer(text: string): Row {
	const row: Row = {}
	for (const [, prefix, key] of text.matchAll(/AS "([mp]|s\d+)_(\w+)"/g)) {
		const value = VALUES[key ?? ''] ?? 0
		row[`${prefix}_${key}`] = prefix === 'p' ? value / 2 : value
	}
	return row
}

function setup(
	options: {
		/** Fails every statement that selects this measure. */
		refuses?: string
		cache?: Map<string, unknown>
		/** Waits before the cache answers the query that runs for `metric`. */
		cacheGet?: (metric: string | undefined) => Promise<void>
		execute?: (text: string, signal: AbortSignal | undefined) => Promise<void>
	} = {}
) {
	const statements: string[] = []
	const { cache } = options
	const stored: AnalyticsCache<Ctx> | undefined = cache && {
		get: async (key, { metric }) => {
			await options.cacheGet?.(metric)
			return cache.get(key)
		},
		set: (key, result) => cache.set(key, result)
	}
	const analytics = createAnalytics({
		datasets: [orders],
		sources: {
			main: {
				dialect: postgresDialect(),
				execute: async ({ text }, execution) => {
					statements.push(text)
					await options.execute?.(text, execution?.signal)
					if (options.refuses && text.includes(`_${options.refuses}"`))
						throw new Error('division by zero')
					if (text.includes('AS "label"'))
						return [{ key: 'north', label: 'North' }]
					if (text.includes('GROUPING SETS')) {
						const vals = answer(text)
						return [
							{ __gid: 1, g_status: null, ...vals },
							{ __gid: 0, g_status: 'PAID', ...vals }
						]
					}
					return text.includes('"g_status"')
						? [{ g_status: 'PAID', ...answer(text) }]
						: [answer(text)]
				}
			}
		},
		tenant: (ctx: Ctx) => ctx.tenantId,
		now: () => new Date('2026-10-07T10:00:00Z'),
		...(stored && { cache: stored })
	})
	return { analytics, statements }
}

/** The measure columns a statement selects. */
const selected = (text: string) =>
	[...text.matchAll(/AS "([mp]_\w+)"/g)].map(([, alias]) => alias)

describe('queries of a batch that count the same rows', () => {
	test('are read in one statement, each with its own measures', async () => {
		const { analytics, statements } = setup()

		const { results } = await queryBatch(
			analytics,
			{
				orders: { dataset: 'orders', measures: ['orders'] },
				money: { dataset: 'orders', measures: ['revenue', 'orders'] },
				average: { dataset: 'orders', measures: ['averageAmount'] }
			},
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(selected(statements[0] ?? '')).toEqual([
			'm_orders',
			'm_revenue',
			'm_averageAmount'
		])
		expect(results.orders?.totals).toEqual({ orders: 4 })
		expect(results.orders?.rows).toEqual([{ orders: 4 }])
		expect(results.money?.totals).toEqual({ revenue: 100, orders: 4 })
		expect(results.average?.totals).toEqual({ averageAmount: 25 })
	})

	test('share the statement that compares with the previous period', async () => {
		const { analytics, statements } = setup()
		const compared = {
			period: { last: { days: 7 } },
			compareToPrevious: true
		} as const

		const { results } = await queryBatch(
			analytics,
			{
				orders: { dataset: 'orders', measures: ['orders'], ...compared },
				revenue: { dataset: 'orders', measures: ['revenue'], ...compared }
			},
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(results.orders?.totals).toEqual({ orders: 4 })
		expect(results.orders?.previous.totals).toEqual({ orders: 2 })
		expect(results.revenue?.previous.totals).toEqual({ revenue: 50 })
	})

	test('include the totals of a grouped query (and coalesce via GROUPING SETS on Postgres)', async () => {
		const { analytics, statements } = setup()

		const { results } = await queryBatch(
			analytics,
			{
				revenue: { dataset: 'orders', measures: ['revenue'] },
				byStatus: {
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['status']
				}
			},
			ctx
		)

		// Ungrouped KPI + bounded grouped chart collapse into 1 GROUPING SETS scan (with JS totals rollup).
		expect(statements).toHaveLength(1)
		expect(statements[0]).toContain('GROUP BY GROUPING SETS')
		expect(results.byStatus?.totals).toEqual({ orders: 4 })
		expect(results.byStatus?.rows[0]?.orders).toBe(4)
		expect(results.revenue?.totals).toEqual({ revenue: 100 })
	})

	test('are the same rows whatever order the filters come in', async () => {
		const { analytics, statements } = setup()
		const paid = { dimension: 'status', op: 'in', values: ['PAID'] } as const
		const rated = { dimension: 'rating', op: 'isNotEmpty' } as const

		await queryBatch(
			analytics,
			{
				a: { dataset: 'orders', measures: ['orders'], filters: [paid, rated] },
				b: { dataset: 'orders', measures: ['revenue'], filters: [rated, paid] }
			},
			ctx
		)

		expect(statements).toHaveLength(1)
	})
})

describe('measures that are more than one pass over the rows', () => {
	test('keep multi-pass measures on their own while splitting one-pass measures into the shared scan', async () => {
		const { analytics, statements } = setup()

		const { results } = await queryBatch(
			analytics,
			{
				orders: { dataset: 'orders', measures: ['orders'] },
				revenue: { dataset: 'orders', measures: ['revenue'] },
				// A distinct count, a median, and a mixed query (`refunded` + one-pass `orders`).
				customers: { dataset: 'orders', measures: ['customers'] },
				median: { dataset: 'orders', measures: ['medianAmount'] },
				refunded: { dataset: 'orders', measures: ['refunded', 'orders'] }
			},
			ctx
		)

		// `orders` from `refunded` rides on the shared scan; `m_refunded` runs solo!
		expect(statements.map(selected).sort()).toEqual([
			['m_customers'],
			['m_medianAmount'],
			['m_orders', 'm_revenue'],
			['m_refunded']
		])
		expect(results.customers?.totals).toEqual({ customers: 3 })
		expect(results.revenue?.totals).toEqual({ revenue: 100 })
		expect(results.refunded?.totals).toEqual({ refunded: 0, orders: 4 })
	})

	test('keep a mixed query whole when no one-pass query can share its one-pass half', async () => {
		const { analytics, statements } = setup()

		await queryBatch(
			analytics,
			{
				refunded: { dataset: 'orders', measures: ['refunded', 'orders'] },
				paid: {
					dataset: 'orders',
					measures: ['customers', 'revenue'],
					filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
				}
			},
			ctx
		)

		expect(statements.map(selected).sort()).toEqual([
			['m_customers', 'm_revenue'],
			['m_refunded', 'm_orders']
		])
	})

	test('a mixed year-over-year query runs one statement per period', async () => {
		const { analytics, statements } = setup()

		const { results } = await queryBatch(
			analytics,
			{
				refunded: {
					dataset: 'orders',
					measures: ['refunded', 'orders'],
					compare: 'previousYear'
				}
			},
			ctx
		)

		expect(statements.map(selected)).toEqual([
			['m_refunded', 'm_orders'],
			['m_refunded', 'm_orders']
		])
		expect(results.refunded?.totals).toEqual({ refunded: 0, orders: 4 })
	})
})

describe('queries of a batch that count different slices', () => {
	test('coalesce contained periods and filtered KPIs into one scan while separating different time columns', async () => {
		const { analytics, statements } = setup()

		await queryBatch(
			analytics,
			{
				all: { dataset: 'orders', measures: ['orders'] },
				paid: {
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
				},
				week: {
					dataset: 'orders',
					measures: ['orders'],
					period: { last: { days: 7 } }
				},
				shipped: { dataset: 'orders', measures: ['orders'], time: 'shipped' },
				compared: {
					dataset: 'orders',
					measures: ['orders'],
					compareToPrevious: true
				}
			},
			ctx
		)

		// `compared` scans [prev30, end), containing `all`, `paid` and `week` with zero extra rows scanned;
		// only `shipped` uses a different time column (`shippedAt`). 5 queries -> 2 statements!
		expect(statements).toHaveLength(2)
	})

	test('never share across tenants', async () => {
		const { analytics, statements } = setup()
		const batch = analytics.batch()
		const query = { dataset: 'orders', measures: ['orders'] } as const

		await Promise.all([
			analytics.query(query, { tenantId: 't1' }, { batch }),
			analytics.query(query, { tenantId: 't2' }, { batch })
		])

		expect(statements).toHaveLength(2)
	})
})

describe('a batch of your own', () => {
	const orderCount = { dataset: 'orders', measures: ['orders'] } as const
	const revenue = { dataset: 'orders', measures: ['revenue'] } as const

	test('shares statements between the queries given it', async () => {
		const { analytics, statements } = setup()
		const batch = analytics.batch()

		const [first, second] = await Promise.all([
			analytics.query(orderCount, ctx, { batch }),
			analytics.query(revenue, ctx, { batch })
		])

		expect(statements).toHaveLength(1)
		expect(first.totals).toEqual({ orders: 4 })
		expect(second.totals).toEqual({ revenue: 100 })
	})

	test('waits for every query, and selects in definition order whichever came first', async () => {
		const { analytics, statements } = setup({
			cache: new Map(),
			cacheGet: (metric) => Bun.sleep(metric === 'slow' ? 5 : 0)
		})
		const batch = analytics.batch()

		await Promise.all([
			analytics.query(orderCount, ctx, { batch, metric: 'slow' }),
			analytics.query({ dataset: 'orders', measures: ['averageAmount'] }, ctx, {
				batch
			}),
			analytics.query(revenue, ctx, { batch })
		])

		expect(statements.map(selected)).toEqual([
			['m_orders', 'm_revenue', 'm_averageAmount']
		])
	})

	test('queries without one run on their own', async () => {
		const { analytics, statements } = setup()

		await Promise.all([
			analytics.query(orderCount, ctx),
			analytics.query(revenue, ctx)
		])

		expect(statements).toHaveLength(2)
	})

	test('a query that comes later still runs', async () => {
		const { analytics, statements } = setup()
		const batch = analytics.batch()

		await analytics.query(orderCount, ctx, { batch })
		const late = await analytics.query(revenue, ctx, { batch })

		expect(statements).toHaveLength(2)
		expect(late.totals).toEqual({ revenue: 100 })
	})

	test('is refused by another analytics instance', async () => {
		const { analytics } = setup()
		const batch = setup().analytics.batch()

		await expect(analytics.query(orderCount, ctx, { batch })).rejects.toThrow(
			'another analytics instance'
		)
	})
})

describe('a shared statement that fails', () => {
	test('is run again for each query, so only the measure refused fails', async () => {
		const { analytics, statements } = setup({ refuses: 'averageAmount' })

		const { results, errors } = await queryBatch(
			analytics,
			{
				orders: { dataset: 'orders', measures: ['orders'] },
				revenue: { dataset: 'orders', measures: ['revenue'] },
				average: { dataset: 'orders', measures: ['averageAmount'] }
			},
			ctx
		)

		// The shared statement, then one for each query.
		expect(statements).toHaveLength(4)
		expect(results.orders?.totals).toEqual({ orders: 4 })
		expect(results.revenue?.totals).toEqual({ revenue: 100 })
		expect(errors).toEqual({
			average: { code: 'internal', message: 'The query failed' }
		})
	})

	test('is not run again for a query that asked for all of it', async () => {
		const { analytics, statements } = setup({ refuses: 'averageAmount' })

		const { errors } = await queryBatch(
			analytics,
			{ average: { dataset: 'orders', measures: ['averageAmount'] } },
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(errors.average?.code).toBe('internal')
	})
})

describe('cancelling a query of a batch', () => {
	test('leaves the statement running for the others', async () => {
		let release = () => {}
		const signals: (AbortSignal | undefined)[] = []
		const { analytics } = setup({
			execute: (_text, signal) => {
				signals.push(signal)
				return new Promise((resolve) => {
					release = resolve
				})
			}
		})
		const batch = analytics.batch()
		const controller = new AbortController()

		const gone = analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			ctx,
			{ batch, signal: controller.signal }
		)
		const kept = analytics.query(
			{ dataset: 'orders', measures: ['revenue'] },
			ctx,
			{ batch }
		)
		await Bun.sleep(1)
		controller.abort(new Error('closed'))

		await expect(gone).rejects.toThrow('closed')
		expect(signals.map((signal) => signal?.aborted)).toEqual([false])
		release()
		expect((await kept).totals).toEqual({ revenue: 100 })
	})

	test('stops the statement when every query has gone', async () => {
		const signals: (AbortSignal | undefined)[] = []
		const { analytics } = setup({
			execute: (_text, signal) => {
				signals.push(signal)
				return new Promise(() => {})
			}
		})
		const batch = analytics.batch()
		const controller = new AbortController()
		const options = { batch, signal: controller.signal }

		const both = Promise.allSettled([
			analytics.query(
				{ dataset: 'orders', measures: ['orders'] },
				ctx,
				options
			),
			analytics.query(
				{ dataset: 'orders', measures: ['revenue'] },
				ctx,
				options
			)
		])
		await Bun.sleep(1)
		controller.abort(new Error('closed'))

		expect((await both).map((outcome) => outcome.status)).toEqual([
			'rejected',
			'rejected'
		])
		expect(signals.map((signal) => signal?.aborted)).toEqual([true])
	})
})

describe('a batch with label lookups, a cache and resolved measures', () => {
	test('a query that looks up labels does not hold up the others', async () => {
		const order: string[] = []
		const { analytics } = setup({
			execute: async (text) => {
				const lookup = text.includes('AS "label"')
				order.push(lookup ? 'lookup starts' : 'statement starts')
				if (lookup) await Bun.sleep(5)
				if (lookup) order.push('lookup ends')
			}
		})

		const { results } = await queryBatch(
			analytics,
			{
				north: {
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
				},
				orders: { dataset: 'orders', measures: ['orders'] },
				revenue: { dataset: 'orders', measures: ['revenue'] }
			},
			ctx
		)

		expect(order).toEqual([
			'lookup starts',
			'statement starts',
			'lookup ends',
			'statement starts'
		])
		expect(results.north?.totals).toEqual({ orders: 4 })
		expect(results.revenue?.totals).toEqual({ revenue: 100 })
	})

	test('a cached query adds nothing, and each query is stored on its own', async () => {
		const cache = new Map<string, unknown>()
		const { analytics, statements } = setup({ cache })
		const orderCount = { dataset: 'orders', measures: ['orders'] } as const
		await analytics.query(orderCount, ctx)

		const { results } = await queryBatch(
			analytics,
			{
				orders: orderCount,
				revenue: { dataset: 'orders', measures: ['revenue'] },
				average: { dataset: 'orders', measures: ['averageAmount'] }
			},
			ctx
		)

		expect(statements).toHaveLength(2)
		expect(selected(statements[1] ?? '')).toEqual([
			'm_revenue',
			'm_averageAmount'
		])
		expect(results.orders?.totals).toEqual({ orders: 4 })
		expect(cache.size).toBe(3)
	})

	test('a resolved measure gets the measures it uses from the shared statement', async () => {
		const order = table<Order>('orders')
		const sales = defineDataset({
			key: 'sales',
			label: 'Sales',
			description: 'One row per order.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: {
				orders: measure.count({ label: 'Orders' }),
				revenue: measure.sum(order.col('amount'), { label: 'Revenue' }),
				perOrder: measure.resolved({
					label: 'Revenue per order',
					result: 'number',
					uses: ['revenue', 'orders']
				})
			},
			dimensions: {}
		})
		const statements: string[] = []
		const analytics = createAnalytics({
			datasets: [sales],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						statements.push(text)
						return [answer(text)]
					}
				}
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			resolvers: {
				sales: {
					perOrder: ({ rows, totals }) => {
						const perOrder = (values: typeof totals) =>
							values.revenue === null ? null : values.revenue / values.orders
						return {
							rows: rows.map(({ values }) => perOrder(values)),
							totals: perOrder(totals)
						}
					}
				}
			}
		})
		const batch = analytics.batch()

		const [perOrder, count] = await Promise.all([
			analytics.query({ dataset: 'sales', measures: ['perOrder'] }, ctx, {
				batch
			}),
			analytics.query({ dataset: 'sales', measures: ['orders'] }, ctx, {
				batch
			})
		])

		expect(statements).toHaveLength(1)
		expect(perOrder.totals).toEqual({ perOrder: 25 })
		expect(count.totals).toEqual({ orders: 4 })
	})
})

describe('the metric registry', () => {
	const defineMetric = metricDefiner<
		Analytics<readonly [typeof orders], Ctx>,
		{ staffOnly?: boolean }
	>()
	const kpi = <const Key extends string>(
		key: Key,
		measure: 'orders' | 'revenue' | 'averageAmount',
		staffOnly = false
	) =>
		defineMetric({
			key,
			kind: 'kpi',
			description: key,
			staffOnly,
			query: () => ({ dataset: 'orders', measures: [measure] }),
			shape: (result) => presentKpi(result, measure)
		})

	test('reads the numbers of a dashboard in one statement', async () => {
		const { analytics, statements } = setup()
		const asked: string[] = []
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				kpi('orders.count', 'orders'),
				kpi('orders.revenue', 'revenue'),
				kpi('orders.average', 'averageAmount'),
				kpi('orders.secret', 'revenue', true)
			] as const,
			canRun: async (metric) => {
				asked.push(metric.key)
				await Bun.sleep(1)
				return !metric.staffOnly
			}
		})

		const { results, errors } = await registry.collect(
			{
				metrics: registry.keys.map((key) => ({ key })),
				period: { last: { days: 7 } },
				compareToPrevious: true
			},
			ctx
		)

		expect(asked).toHaveLength(4)
		expect(statements).toHaveLength(1)
		expect(selected(statements[0] ?? '')).toEqual([
			'm_orders',
			'p_orders',
			'm_revenue',
			'p_revenue',
			'm_averageAmount',
			'p_averageAmount'
		])
		expect(results['orders.count']?.current.value).toBe(4)
		expect(results['orders.revenue']?.previous?.value).toBe(50)
		expect(results['orders.average']?.current.value).toBe(25)
		expect(errors['orders.secret']?.code).toBe('forbidden')
	})
})

describe('grouped query coalescing and YoY batching', () => {
	test('grouped one-pass queries with the same groupBy, resolved sort and limit share one statement', async () => {
		const statements: string[] = []
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						statements.push(text)
						return [
							{ g_day: '2026-10-01', m_orders: 2, m_revenue: 50 },
							{ g_day: '2026-10-02', m_orders: 3, m_revenue: 90 }
						]
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => new Date('2026-10-07T10:00:00Z')
		})

		const { results } = await queryBatch(
			analytics,
			{
				ordersByDay: {
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['day'],
					totals: false
				},
				revenueByDay: {
					dataset: 'orders',
					measures: ['revenue'],
					groupBy: ['day'],
					totals: false
				}
			},
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(selected(statements[0] ?? '')).toEqual(['m_orders', 'm_revenue'])
		expect(results.ordersByDay?.rows.map((r) => r.orders)).toEqual([2, 3])
		expect(results.revenueByDay?.rows.map((r) => r.revenue)).toEqual([50, 90])
	})

	test('grouped queries with different default sorts stay separate while same sort with different limits coalesce', async () => {
		const { analytics, statements } = setup()

		await queryBatch(
			analytics,
			{
				byStatusOrders: {
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['status'],
					totals: false
				},
				byStatusRevenue: {
					dataset: 'orders',
					measures: ['revenue'],
					groupBy: ['status'],
					totals: false
				},
				byDayShort: {
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['day'],
					limit: 5,
					totals: false
				},
				byDayLong: {
					dataset: 'orders',
					measures: ['revenue'],
					groupBy: ['day'],
					limit: 10,
					totals: false
				}
			},
			ctx
		)

		// Default sort for status differs (orders vs revenue -> 2 statements), while `byDayShort`
		// (limit 5) and `byDayLong` (limit 10) share 1 statement at `LIMIT 11` and slice per caller!
		expect(statements).toHaveLength(3)
		const dayStmt = statements.find((s) => s.includes('"g_day"'))
		expect(dayStmt).toContain('LIMIT 11')
	})

	test('compare previousYear shares its current-period statement with a non-compared KPI', async () => {
		const { analytics, statements } = setup()

		const { results } = await queryBatch(
			analytics,
			{
				yoyOrders: {
					dataset: 'orders',
					measures: ['orders'],
					period: { from: '2026-10-01', to: '2026-10-07' },
					compare: 'previousYear'
				},
				currentRevenue: {
					dataset: 'orders',
					measures: ['revenue'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				}
			},
			ctx
		)

		// 1 shared current-period statement (orders + revenue) + 1 previous-year statement (orders).
		expect(statements).toHaveLength(2)
		expect(results.yoyOrders?.totals).toEqual({ orders: 4 })
		expect(results.yoyOrders?.previous.period).toEqual({
			from: '2025-10-01',
			to: '2025-10-07',
			timezone: 'UTC'
		})
		expect(results.currentRevenue?.totals).toEqual({ revenue: 100 })
	})
})

describe('SQL engine and multi-query planner optimizations (real data parity)', () => {
	const NOW = new Date('2026-10-07T10:00:00Z')
	const realData = {
		regions: [
			{ id: 'eu' as RegionId, tenantId: 't1', name: 'Europe' },
			{ id: 'us' as RegionId, tenantId: 't1', name: 'United States' }
		],
		tags: [{ id: 'vip', tenantId: 't1', name: 'VIP' }],
		order_tags: [{ orderId: 'o1', tagId: 'vip' }],
		refunds: [
			{ id: 'rf1', orderId: 'o3', createdAt: new Date('2026-10-06T09:00:00Z') }
		],
		orders: [
			{
				id: 'o1',
				tenantId: 't1',
				customerId: 'c1',
				status: 'PAID' as const,
				amount: 1200,
				cost: 400,
				rating: 5,
				regionId: 'eu' as RegionId,
				isTest: false,
				createdAt: new Date('2026-10-06T12:00:00Z'),
				shippedAt: new Date('2026-10-06T15:00:00Z')
			},
			{
				id: 'o2',
				tenantId: 't1',
				customerId: 'c2',
				status: 'OPEN' as const,
				amount: 300,
				cost: 100,
				rating: 4,
				regionId: 'us' as RegionId,
				isTest: false,
				createdAt: new Date('2026-10-05T14:00:00Z'),
				shippedAt: null
			},
			{
				id: 'o3',
				tenantId: 't1',
				customerId: 'c1',
				status: 'REFUNDED' as const,
				amount: 500,
				cost: 200,
				rating: 2,
				regionId: 'eu' as RegionId,
				isTest: false,
				createdAt: new Date('2026-10-02T10:00:00Z'),
				shippedAt: new Date('2026-10-03T10:00:00Z')
			},
			{
				id: 'o4',
				tenantId: 't1',
				customerId: 'c3',
				status: 'PAID' as const,
				amount: 80,
				cost: 20,
				rating: null,
				regionId: null,
				isTest: false,
				createdAt: new Date('2026-09-20T09:00:00Z'),
				shippedAt: new Date('2026-09-21T09:00:00Z')
			},
			// Previous 30-day window (2026-08-09..2026-09-07)
			{
				id: 'o5',
				tenantId: 't1',
				customerId: 'c2',
				status: 'PAID' as const,
				amount: 600,
				cost: 250,
				rating: 5,
				regionId: 'us' as RegionId,
				isTest: false,
				createdAt: new Date('2026-09-01T11:00:00Z'),
				shippedAt: new Date('2026-09-02T11:00:00Z')
			},
			{
				id: 'o6',
				tenantId: 't1',
				customerId: 'c4',
				status: 'REFUNDED' as const,
				amount: 150,
				cost: 50,
				rating: 1,
				regionId: 'eu' as RegionId,
				isTest: false,
				createdAt: new Date('2026-08-25T16:00:00Z'),
				shippedAt: null
			}
		]
	}

	function countingMemoryAnalytics() {
		const executed: string[] = []
		const base = memorySource(realData)
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: base.dialect,
					execute: async (stmt, opts) => {
						executed.push(stmt.text)
						return base.execute(stmt, opts)
					}
				}
			},
			tenant: (c: { tenantId: string | readonly string[] }) => c.tenantId,
			now: () => NOW
		})
		return { analytics, executed }
	}

	test('full dashboard of KPIs (different filters + sub-period) + 3 different grouped charts collapses into ONE GROUPING SETS scan with exact parity', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		const dashboard = {
			totalKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue', 'averageAmount']
			},
			paidKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
			},
			refundedKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['REFUNDED'] }]
			},
			last7DaysKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				period: { last: { days: 7 } }
			},
			byStatus: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status']
			},
			bySize: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['size']
			},
			byDay: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['day'],
				limit: 50
			}
		} as const

		const { results, errors } = await queryBatch(analytics, dashboard, ctx)
		expect(errors).toEqual({})

		// 7 widgets (which previously fired 10 separate SQL statements!) ran in ONE single SQL scan!
		expect(executed).toHaveLength(1)
		expect(executed[0]).toContain('GROUP BY GROUPING SETS')

		// Every single widget's result matches running it solo to the exact row and total!
		for (const [key, q] of Object.entries(dashboard)) {
			const expected = await solo.query(q as never, ctx)
			expect(results[key as keyof typeof dashboard], key).toEqual(expected)
		}
	})

	test('sibling filtered KPIs (no unfiltered query) coalesce with simplified WHERE IN guard and exact parity', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		const queries = {
			paid: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
			},
			refunded: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['REFUNDED'] }]
			}
		} as const

		const { results, errors } = await queryBatch(analytics, queries, ctx)
		expect(errors).toEqual({})
		expect(executed).toHaveLength(1)
		// WHERE combines both IN lists into one index-friendly IN ('PAID', 'REFUNDED') guard!
		expect(executed[0]).toContain('"orders"."status" IN ($')
		expect(results.paid).toEqual(await solo.query(queries.paid, ctx))
		expect(results.refunded).toEqual(await solo.query(queries.refunded, ctx))
	})

	test('compared + uncompared KPIs and single-scan bounded grouped comparison produce exact parity', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		const queries = {
			comparedKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue', 'refundRate'],
				compareToPrevious: true
			},
			plainKpi: {
				dataset: 'orders',
				measures: ['orders', 'averageAmount']
			},
			paidComparedKpi: {
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				compareToPrevious: true
			},
			comparedByStatus: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				compareToPrevious: true
			}
		} as const

		const { results, errors } = await queryBatch(analytics, queries, ctx)
		expect(errors).toEqual({})
		// 1 compared GROUPING SETS scan (all ungrouped compared/plain/filtered KPIs + compared `byStatus`)
		// + 1 isolated `refunded` exists scan = 2 statements (originally 6)!
		expect(executed).toHaveLength(2)
		expect(executed.some((sql) => sql.includes('GROUP BY GROUPING SETS'))).toBe(
			true
		)

		for (const [key, q] of Object.entries(queries)) {
			const expected = await solo.query(q as never, ctx)
			expect(results[key as keyof typeof queries], key).toEqual(expected)
		}
	})

	test('deduplicates open-dimension label lookups across batch AND coalesces the subsequent queries with FK join pruning', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		const queries = {
			euOrders: {
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			euRevenue: {
				dataset: 'orders',
				measures: ['revenue'],
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			euAvg: {
				dataset: 'orders',
				measures: ['averageAmount'],
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			}
		} as const

		const { results, errors } = await queryBatch(analytics, queries, ctx)
		expect(errors).toEqual({})

		// 1 deduplicated lookup + 1 coalesced main statement (instead of 3 lookups + 3 main = 6)!
		expect(executed).toHaveLength(2)
		const mainSql = executed.find((sql) => !sql.includes('AS "label"'))
		// FK join pruning: `region IN ['eu']` rewrote to `"orders"."regionId" IN ($...)`, dropping `JOIN regions`!
		expect(mainSql).not.toContain('JOIN "regions"')
		expect(mainSql).toContain('"orders"."regionId" IN')

		for (const [key, q] of Object.entries(queries)) {
			const expected = await solo.query(q as never, ctx)
			expect(results[key as keyof typeof queries], key).toEqual(expected)
		}
	})

	test('short-circuits unsatisfiable queries with zero DB statements (empty tenant, inverted range, disjoint period/bucket, contradictory filters)', async () => {
		const { analytics, executed } = countingMemoryAnalytics()

		// 1. Empty tenant list
		const emptyTenant = await analytics.query(
			{ dataset: 'orders', measures: ['orders', 'revenue'] },
			{ tenantId: [] }
		)
		expect(emptyTenant.totals).toEqual({ orders: 0, revenue: null })

		// 2. Inverted numeric between
		const inverted = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'rating', op: 'between', from: 5, to: 1 }]
			},
			ctx
		)
		expect(inverted.totals).toEqual({ orders: 0, revenue: null })

		// 3. Disjoint period vs timeBucket filter
		const disjoint = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				filters: [{ dimension: 'day', op: 'gte', value: '2026-10-15' }]
			},
			ctx
		)
		expect(disjoint.rows).toEqual([])
		expect(disjoint.totals).toEqual({ orders: 0 })

		// 4. Contradictory IN filters
		const contradictory = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [
					{ dimension: 'status', op: 'in', values: ['PAID'] },
					{ dimension: 'status', op: 'in', values: ['OPEN'] }
				]
			},
			ctx
		)
		expect(contradictory.totals).toEqual({ orders: 0 })

		// ZERO database queries executed for all 4!
		expect(executed).toHaveLength(0)
	})

	test('SARGable timeBucket filters compile to raw timestamp bounds intersected with period', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: Ctx) => c.tenantId,
			timezone: () => 'Europe/Copenhagen',
			now: () => NOW
		})

		const [stmt] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				filters: [
					{
						dimension: 'day',
						op: 'between',
						from: '2026-10-03',
						to: '2026-10-10'
					}
				]
			},
			ctx
		)

		// No non-SARGable to_char(date_trunc(...)) in WHERE!
		expect(stmt?.text).not.toContain('date_trunc')
		// Intersected range: max(Oct 1, Oct 3) = Oct 3 .. min(Oct 8, Oct 11) = Oct 8 in Copenhagen (UTC+2)
		expect(stmt?.values).toContain('2026-10-02T22:00:00.000Z')
		expect(stmt?.values).toContain('2026-10-07T22:00:00.000Z')
	})

	test('dialect-aware coalescing merges countDistinct and median on ClickHouse into one scan', async () => {
		const texts: string[] = []
		const analytics = createAnalytics({
			datasets: [sprays],
			sources: {
				main: {
					dialect: clickhouseDialect(),
					execute: async ({ text }) => {
						texts.push(text)
						return [
							{
								m_sprays: 100,
								m_reports: 10,
								m_units: 5,
								m_medianBattery: 80
							}
						]
					}
				}
			},
			resolvers: {
				sprays: {
					spraysPerDay: ({ rows, totals }) => ({
						rows: rows.map((row) => row.values.sprays),
						totals: totals.sprays
					})
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})

		const { results } = await queryBatch(
			analytics,
			{
				sprays: { dataset: 'sprays', measures: ['sprays', 'reports'] },
				units: { dataset: 'sprays', measures: ['units', 'spraysPerUnit'] },
				median: { dataset: 'sprays', measures: ['medianBattery'] }
			},
			ctx
		)

		// ClickHouse coalesces countDistinct (`uniqExact`) and median (`quantileExactInclusive`)
		// right into the single scan — 3 queries -> 1 statement!
		expect(texts).toHaveLength(1)
		expect(Number(results.units?.totals.spraysPerUnit)).toBe(20)
		expect(results.median?.totals.medianBattery).toBe(80)
	})

	test('rolls up exact weighted ratio totals in JS even when bounded grouped query sorts by that ratio', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const soloUngrouped = countingMemoryAnalytics().analytics

		const grouped = await analytics.query(
			{
				dataset: 'orders',
				measures: ['refundRate'],
				groupBy: ['status']
			},
			ctx
		)
		const ungrouped = await soloUngrouped.query(
			{
				dataset: 'orders',
				measures: ['refundRate']
			},
			ctx
		)

		// Single grouped query (no separate totals statement!) AND weighted totals match ungrouped!
		expect(executed).toHaveLength(1)
		expect(grouped.totals.refundRate).toBe(ungrouped.totals.refundRate)
		expect(grouped.totals.refundRate).not.toBeNull()
	})

	test('compared GROUPING SETS + single-scan compared timeBucket (including straddling weeks) achieve exact parity', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		// Full 6-widget compared dashboard (KPIs + filtered compared KPI + plain KPI + 3 grouped charts incl. daily series)
		const comparedDashboard = {
			totalKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue', 'averageAmount'],
				compareToPrevious: true
			},
			paidCompared: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				compareToPrevious: true
			},
			plainKpi: {
				dataset: 'orders',
				measures: ['orders', 'revenue']
			},
			byStatus: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				compareToPrevious: true
			},
			bySize: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['size'],
				compareToPrevious: true
			},
			byDay: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['day'],
				limit: 50,
				compareToPrevious: true
			}
		} as const

		const { results, errors } = await queryBatch(
			analytics,
			comparedDashboard,
			ctx
		)
		expect(errors).toEqual({})
		// ALL 6 compared widgets (including daily time series!) collapse into ONE single GROUPING SETS scan!
		expect(executed).toHaveLength(1)
		expect(executed[0]).toContain('GROUP BY GROUPING SETS')

		for (const [key, q] of Object.entries(comparedDashboard)) {
			const expected = await solo.query(q as never, ctx)
			expect(results[key as keyof typeof comparedDashboard], key).toEqual(
				expected
			)
		}

		// Straddling-week compared time-series: period starts on Wednesday 2026-09-30 so ISO week
		// 2026-09-28 contains BOTH previous-period and current-period rows. Still 1 scan with exact split!
		const straddle = countingMemoryAnalytics()
		const straddleQuery = {
			dataset: 'orders',
			measures: ['orders', 'revenue'],
			groupBy: ['week'],
			period: { from: '2026-09-30', to: '2026-10-06' },
			compareToPrevious: true
		} as const
		const straddleResult = await straddle.analytics.query(straddleQuery, ctx)
		expect(straddle.executed).toHaveLength(1)
		const soloCurr = await solo.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['week'],
				period: { from: '2026-09-30', to: '2026-10-06' }
			},
			ctx
		)
		const soloPrev = await solo.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['week'],
				period: { from: '2026-09-23', to: '2026-09-29' }
			},
			ctx
		)
		expect(straddleResult.rows).toEqual(soloCurr.rows)
		expect(straddleResult.totals).toEqual(soloCurr.totals)
		expect(straddleResult.previous.rows).toEqual(soloPrev.rows)
		expect(straddleResult.previous.totals).toEqual(soloPrev.totals)
	})

	test('coalesces different limits on same groupBy and sort with exact truncation parity', async () => {
		const { analytics, executed } = countingMemoryAnalytics()
		const solo = countingMemoryAnalytics().analytics

		const queries = {
			top2: {
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day'],
				limit: 2,
				totals: false
			},
			top10: {
				dataset: 'orders',
				measures: ['revenue'],
				groupBy: ['day'],
				limit: 10,
				totals: false
			}
		} as const

		const { results, errors } = await queryBatch(analytics, queries, ctx)
		expect(errors).toEqual({})
		expect(executed).toHaveLength(1)
		expect(executed[0]).toContain('LIMIT 11')
		expect(results.top2?.rows).toHaveLength(2)
		expect(results.top2?.truncated).toBe(true)
		expect(results.top10?.truncated).toBe(false)
		expect(results.top2).toEqual(await solo.query(queries.top2, ctx))
		expect(results.top10).toEqual(await solo.query(queries.top10, ctx))
	})

	test('multi-source dashboard (Postgres + ClickHouse) coalesces per source, shares batch into resolve, emits comment tags, and supports metrics.explain', async () => {
		const pgDataset = {
			...orders,
			source: 'postgres' as const
		}
		const chDataset = {
			...sprays,
			source: 'clickhouse' as const
		}
		const pgExecuted: string[] = []
		const chExecuted: string[] = []

		const analytics = createAnalytics({
			datasets: [pgDataset, chDataset],
			sources: {
				postgres: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						pgExecuted.push(stmt.text)
						return [
							{ __gid: 1, m_orders: 10, m_revenue: 500 },
							{ __gid: 0, g_status: 'PAID', m_orders: 8, m_revenue: 420 },
							{ __gid: 0, g_status: 'OPEN', m_orders: 2, m_revenue: 80 }
						]
					}
				},
				clickhouse: {
					dialect: clickhouseDialect(),
					execute: async (stmt) => {
						chExecuted.push(stmt.text)
						return [
							{ __gid: 1, m_sprays: 100, m_units: 5 },
							{ __gid: 0, g_placement: 'OFFICE', m_sprays: 70, m_units: 3 },
							{ __gid: 0, g_placement: 'TOILET', m_sprays: 30, m_units: 2 }
						]
					}
				}
			},
			resolvers: {
				sprays: {
					spraysPerDay: ({ rows, totals }) => ({
						rows: rows.map((r) => r.values.sprays),
						totals: totals.sprays
					})
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			commentTags: true,
			now: () => NOW
		})

		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'pg.revenue',
					kind: 'kpi',
					description: 'Revenue',
					query: () => ({ dataset: 'orders', measures: ['revenue'] }),
					shape: (r) => presentKpi(r, 'revenue')
				}),
				defineMetric({
					key: 'pg.byStatus',
					kind: 'distribution',
					description: 'By status',
					query: () => ({
						dataset: 'orders',
						measures: ['orders'],
						groupBy: ['status']
					}),
					shape: (r) =>
						presentDistribution(r, { by: 'status', measure: 'orders' })
				}),
				defineMetric({
					key: 'ch.sprays',
					kind: 'kpi',
					description: 'Sprays',
					query: () => ({ dataset: 'sprays', measures: ['sprays', 'units'] }),
					shape: (r) => presentKpi(r, 'sprays')
				}),
				defineMetric({
					key: 'ch.byPlacement',
					kind: 'distribution',
					description: 'By placement',
					query: () => ({
						dataset: 'sprays',
						measures: ['sprays'],
						groupBy: ['placement']
					}),
					shape: (r) =>
						presentDistribution(r, {
							by: 'placement',
							measure: 'sprays'
						})
				}),
				// Cross-source resolve metric using `batch` to coalesce directly into BOTH scans!
				defineMetric({
					key: 'cross.revenuePerSpray',
					kind: 'kpi',
					description: 'Revenue per spray',
					resolve: async ({ batch, signal, ctx: c, period }) => {
						const p = period
							? { from: period.from, to: period.to }
							: ({ all: true } as const)
						const [o, s] = await Promise.all([
							analytics.query(
								{ dataset: 'orders', measures: ['revenue'], period: p },
								c,
								{ batch, signal }
							),
							analytics.query(
								{ dataset: 'sprays', measures: ['sprays'], period: p },
								c,
								{ batch, signal }
							)
						])
						const rev = o.totals.revenue ?? 0
						const sp = s.totals.sprays ?? 0
						return {
							kind: 'kpi',
							value: sp > 0 ? rev / sp : 0
						}
					}
				})
			] as const
		})

		const req = {
			metrics: [
				{ key: 'pg.revenue' },
				{ key: 'pg.byStatus' },
				{ key: 'ch.sprays' },
				{ key: 'ch.byPlacement' },
				{ key: 'cross.revenuePerSpray' }
			],
			period: { last: { days: 30 } }
		} as const

		// 1. metrics.explain inspects the coalesced multi-source SQL plan with ZERO DB execution!
		const explained = await registry.explain(req, ctx)
		expect(pgExecuted).toHaveLength(0)
		expect(chExecuted).toHaveLength(0)
		expect(explained).toHaveLength(2)
		const pgExplain = explained.find((s) => s.source === 'postgres')
		const chExplain = explained.find((s) => s.source === 'clickhouse')
		expect(pgExplain?.dataset).toBe('orders')
		expect(pgExplain?.text).toContain('GROUP BY GROUPING SETS')
		expect(pgExplain?.text).toContain(
			'/* measurr: dataset=orders metrics=pg.byStatus,pg.revenue */'
		)
		expect(chExplain?.dataset).toBe('sprays')
		expect(chExplain?.text).toContain('GROUP BY GROUPING SETS')
		expect(chExplain?.text).toContain(
			'/* measurr: dataset=sprays metrics=ch.byPlacement,ch.sprays */'
		)

		// 2. Live execution: ALL 5 metrics (including cross-source resolve!) run in 1 PG + 1 CH scan!
		const { results, errors } = await registry.collect(req, ctx)
		expect(errors).toEqual({})
		expect(pgExecuted).toHaveLength(1)
		expect(chExecuted).toHaveLength(1)
		expect(results['pg.revenue']?.current.value).toBe(500)
		expect(results['ch.sprays']?.current.value).toBe(100)
		expect(results['cross.revenuePerSpray']?.current.value).toBe(5)
	})

	test('memoizes prepare hooks per batch and ctx without leaking across contexts', async () => {
		let tzCalls = 0
		let authCalls = 0
		let scopeCalls = 0
		let fieldCalls = 0
		const orderTable = table<Order>('orders')
		const scopedOrders = defineDataset({
			key: 'scoped',
			label: 'Scoped',
			description: 'Scoped',
			from: orderTable,
			tenantColumn: orderTable.col('tenantId'),
			time: {
				created: { column: orderTable.col('createdAt'), label: 'Created' }
			},
			measures: {
				orders: measure.count({ label: 'Orders', access: 'sales' }),
				revenue: measure.sum(orderTable.col('amount'), { label: 'Revenue' })
			},
			dimensions: {
				status: dimension.enum(orderTable.col('status'), {
					label: 'Status',
					labels: { OPEN: 'Open', PAID: 'Paid', REFUNDED: 'Refunded' }
				})
			}
		})

		const analytics = createAnalytics({
			datasets: [scopedOrders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: Ctx) => c.tenantId,
			timezone: async () => {
				tzCalls++
				return 'UTC'
			},
			authorize: async () => {
				authCalls++
				return true
			},
			rowScope: async () => {
				scopeCalls++
				return eq(orderTable.col('isTest'), false)
			},
			authorizeField: async () => {
				fieldCalls++
				return true
			},
			now: () => NOW
		})

		// 4 queries for the SAME ctx in one batch -> each hook runs ONCE!
		await queryBatch(
			analytics,
			{
				a: { dataset: 'scoped', measures: ['orders'] },
				b: { dataset: 'scoped', measures: ['orders', 'revenue'] },
				c: { dataset: 'scoped', measures: ['orders'], groupBy: ['status'] },
				d: { dataset: 'scoped', measures: ['revenue'], groupBy: ['status'] }
			},
			ctx
		)
		expect(tzCalls).toBe(1)
		expect(authCalls).toBe(1)
		expect(scopeCalls).toBe(1)
		expect(fieldCalls).toBe(1)

		// Two DIFFERENT ctx objects sharing one batch must NOT share memoized hooks
		const batch = analytics.batch()
		await Promise.all([
			analytics.query(
				{ dataset: 'scoped', measures: ['orders'] },
				{ tenantId: 'a' },
				{ batch }
			),
			analytics.query(
				{ dataset: 'scoped', measures: ['orders'] },
				{ tenantId: 'b' },
				{ batch }
			)
		])
		expect(tzCalls).toBe(3)
		expect(authCalls).toBe(3)
		expect(scopeCalls).toBe(3)
		expect(fieldCalls).toBe(3)
	})

	test('deduplicates concurrent identical in-flight queries even without a cache', async () => {
		let executions = 0
		const makeAnalytics = (deduplicateInFlight?: boolean) =>
			createAnalytics({
				datasets: [orders],
				sources: {
					main: {
						dialect: postgresDialect(),
						execute: async () => {
							executions++
							await Bun.sleep(10)
							return [{ m_orders: 42 }]
						}
					}
				},
				tenant: (c: Ctx) => c.tenantId,
				deduplicateInFlight,
				now: () => NOW
			})

		const deduped = makeAnalytics()
		const q = { dataset: 'orders', measures: ['orders'] } as const
		const results = await Promise.all([
			deduped.query(q, ctx),
			deduped.query(q, ctx),
			deduped.query(q, ctx),
			deduped.query(q, ctx)
		])
		expect(executions).toBe(1)
		expect(results.every((r) => r.totals.orders === 42)).toBe(true)

		executions = 0
		const unDeduped = makeAnalytics(false)
		await Promise.all([
			unDeduped.query(q, ctx),
			unDeduped.query(q, ctx),
			unDeduped.query(q, ctx)
		])
		expect(executions).toBe(3)
	})

	test('coalesces batch cache reads into one getMany (MGET) and reports historical vs live hints for both AnalyticsCache and MetricCache', async () => {
		const store = new Map<string, unknown>()
		let getCalls = 0
		let getManyCalls = 0
		let lastGetManySize = 0
		const setEntries: {
			historical: boolean | undefined
			from: string | undefined
		}[] = []

		const cache: AnalyticsCache<Ctx> = {
			get(key) {
				getCalls++
				return store.get(key)
			},
			getMany(keys) {
				getManyCalls++
				lastGetManySize = keys.length
				return keys.map((k) => store.get(k))
			},
			set(key, value, entry) {
				store.set(key, value)
				setEntries.push({
					historical: entry.historical,
					from:
						entry.period && 'from' in entry.period
							? entry.period.from
							: undefined
				})
			}
		}

		let dbCalls = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => {
						dbCalls++
						return [{ m_orders: 10, m_revenue: 200, m_averageAmount: 20 }]
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			cache,
			now: () => NOW
		})

		// First batch: 3 widgets (1 historical past month + 2 live) -> 1 MGET of size 3!
		const batchQueries = {
			past: {
				dataset: 'orders',
				measures: ['orders'],
				period: { preset: 'lastMonth' }
			},
			live1: {
				dataset: 'orders',
				measures: ['revenue'],
				period: { last: { days: 7 } }
			},
			live2: {
				dataset: 'orders',
				measures: ['averageAmount'],
				period: { last: { days: 7 } }
			}
		} as const
		await queryBatch(analytics, batchQueries, ctx)
		expect(getCalls).toBe(0)
		expect(getManyCalls).toBe(1)
		expect(lastGetManySize).toBe(3)
		expect(setEntries.filter((e) => e.historical === true)).toHaveLength(1)
		expect(setEntries.filter((e) => e.historical === false)).toHaveLength(2)

		// Second batch: all 3 served from 1 single MGET with ZERO DB calls!
		const dbBefore = dbCalls
		await queryBatch(analytics, batchQueries, ctx)
		expect(getManyCalls).toBe(2)
		expect(dbCalls).toBe(dbBefore)

		// MetricCache getMany + historical for resolve metrics
		const resolveStore = new Map<string, unknown>()
		let metricGetManyCalls = 0
		let metricLastBatchSize = 0
		const metricHistorical: (boolean | undefined)[] = []
		const metricCache: MetricCache<Ctx> = {
			get: (k) => resolveStore.get(k),
			getMany: (keys) => {
				metricGetManyCalls++
				metricLastBatchSize = keys.length
				return keys.map((k) => resolveStore.get(k))
			},
			set: (k, v, e) => {
				resolveStore.set(k, v)
				metricHistorical.push(e.historical)
			}
		}
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			cache: metricCache,
			metrics: [
				defineMetric({
					key: 'r1',
					kind: 'kpi',
					description: 'R1',
					resolve: async () => ({ kind: 'kpi', value: 1 })
				}),
				defineMetric({
					key: 'r2',
					kind: 'kpi',
					description: 'R2',
					resolve: async () => ({ kind: 'kpi', value: 2 })
				})
			] as const
		})
		await registry.collect(
			{
				metrics: [{ key: 'r1' }, { key: 'r2' }],
				period: { preset: 'lastMonth' }
			},
			ctx
		)
		expect(metricGetManyCalls).toBe(1)
		expect(metricLastBatchSize).toBe(2)
		expect(metricHistorical).toEqual([true, true])
	})

	test('caches open-dimension lookups across requests with lookupCacheTtlMs while isolating tenants', async () => {
		let currentTime = NOW.getTime()
		let lookupCalls = 0
		let mainCalls = 0
		const base = memorySource({
			...realData,
			orders: [
				...realData.orders,
				{
					id: 'o-other',
					tenantId: 'other-tenant',
					customerId: 'c-other',
					status: 'PAID' as const,
					amount: 100,
					cost: 20,
					rating: 5,
					regionId: 'eu' as RegionId,
					isTest: false,
					createdAt: new Date('2026-10-05T10:00:00Z'),
					shippedAt: new Date('2026-10-06T10:00:00Z')
				}
			]
		})
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: base.dialect,
					execute: async (stmt, opts) => {
						if (stmt.text.includes('AS "label"')) lookupCalls++
						else mainCalls++
						return base.execute(stmt, opts)
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			lookupCacheTtlMs: 60_000,
			now: () => new Date(currentTime)
		})

		// 1. First query runs lookup + main
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 7 } },
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			ctx
		)
		expect(lookupCalls).toBe(1)
		expect(mainCalls).toBe(1)

		// 2. Changing date range keeps same region filter -> lookup served from TTL cache (0 lookup queries)!
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['revenue'],
				period: { last: { days: 30 } },
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			ctx
		)
		expect(lookupCalls).toBe(1)
		expect(mainCalls).toBe(2)

		// 3. Different tenant never shares lookup cache
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 7 } },
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			{ tenantId: 'other-tenant' }
		)
		expect(lookupCalls).toBe(2)

		// 4. Advancing clock past TTL refreshes lookup cleanly
		currentTime += 65_000
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 14 } },
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			ctx
		)
		expect(lookupCalls).toBe(3)
	})
})
