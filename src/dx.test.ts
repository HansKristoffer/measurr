import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import { type Order, type Refund, orders } from './fixtures/orders.js'
import {
	and,
	between,
	coalesce,
	contains,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	exists,
	gte,
	inList,
	lower,
	measure,
	not,
	notExists,
	notInList,
	or,
	queryDefiner,
	table
} from './index.js'
import { createMetricRegistry, metricDefiner } from './metrics.js'
import { memorySource, rowSource } from './rows.js'
import {
	presentDistribution,
	presentKpi,
	presentLeaderboard
} from './shapes.js'
import { didYouMean, didYouMeanSuffix } from './suggest.js'

const NOW = new Date('2026-10-07T10:00:00Z')
const ctx = { tenantId: 't1' }
const order = table<Order>('orders')

describe('didYouMean', () => {
	test('names the closest key, ignoring case', () => {
		expect(didYouMean('reveneu', ['orders', 'revenue', 'customers'])).toBe(
			'revenue'
		)
		expect(didYouMean('ORDERS', ['orders', 'revenue'])).toBe('orders')
		expect(didYouMean('cust', ['orders', 'customers'])).toBe('customers')
	})

	test('names nothing when no key is close', () => {
		expect(didYouMean('zzz', ['orders', 'revenue'])).toBeNull()
		expect(didYouMean('', ['orders'])).toBeNull()
		expect(didYouMeanSuffix('zzz', ['orders'])).toBe('')
		expect(didYouMeanSuffix('order', ['orders'])).toBe(
			'. Did you mean "orders"?'
		)
	})
})

describe('fluent expressions', () => {
	test('build the same trees as the standalone builders', () => {
		const status = order.col('status')
		const amount = order.col('amount')
		expect(status.eq('PAID').node).toEqual(eq(status, 'PAID').node)
		expect(amount.gte(10).node).toEqual(gte(amount, 10).node)
		expect(amount.between(1, 10).node).toEqual(between(amount, 1, 10).node)
		expect(status.in(['OPEN', 'PAID']).node).toEqual(
			inList(status, ['OPEN', 'PAID']).node
		)
		expect(status.notIn(['OPEN']).node).toEqual(
			notInList(status, ['OPEN']).node
		)
		expect(order.col('rating').coalesce(0).node).toEqual(
			coalesce(order.col('rating'), 0).node
		)
		expect(order.col('customerId').lower().node).toEqual(
			lower(order.col('customerId')).node
		)
		expect(order.col('customerId').contains('acme').node).toEqual(
			contains(order.col('customerId'), 'acme').node
		)

		const paid = status.eq('PAID')
		const big = amount.gt(100)
		expect(paid.and(big).node).toEqual(and(paid, big).node)
		expect(paid.or(big).node).toEqual(or(paid, big).node)
		expect(paid.not().node).toEqual(not(paid).node)
	})

	test('exists takes a callback, and notExists negates it', () => {
		const refunds = table<Refund>('refunds')
		const viaCallback = exists(refunds, (r) =>
			r.col('orderId').eq(order.col('id'))
		)
		const viaExpr = exists(refunds, eq(refunds.col('orderId'), order.col('id')))
		expect(viaCallback.node).toEqual(viaExpr.node)

		const none = notExists(refunds, (r) => r.col('orderId').eq(order.col('id')))
		expect(none.node).toMatchObject({ kind: 'exists', negated: true })
	})

	test('compile to SQL', async () => {
		const refund = table<Refund>('refunds')
		const scoped = defineDataset({
			key: 'scoped',
			label: 'Scoped',
			description: 'Orders kept by a fluent scope.',
			from: order,
			tenantColumn: order.col('tenantId'),
			scope: order
				.col('amount')
				.between(1, 1000)
				.and(order.col('status').notIn(['OPEN']))
				.and(notExists(refund, (r) => r.col('orderId').eq(order.col('id')))),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {}
		})
		const analytics = createAnalytics({
			datasets: [scoped],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: typeof ctx) => c.tenantId,
			now: () => NOW
		})
		const [statement] = await analytics.explain(
			{ dataset: 'scoped', measures: ['orders'] },
			ctx
		)
		expect(statement?.text).toContain('>=')
		expect(statement?.text).toContain('NOT IN')
		expect(statement?.text).toContain('NOT EXISTS')
	})
})

describe('timeless datasets', () => {
	const region = table<{
		id: string
		tenantId: string
		tier: 'GOLD' | 'SILVER'
	}>('regions')
	const regions = defineDataset({
		key: 'regions',
		label: 'Regions',
		description: 'One row per region, as it is now.',
		from: region,
		tenantColumn: region.col('tenantId'),
		time: null,
		measures: { regions: measure.count({ label: 'Regions' }) },
		dimensions: {
			tier: dimension.enum(region.col('tier'), {
				label: 'Tier',
				labels: { GOLD: 'Gold', SILVER: 'Silver' }
			})
		}
	})

	test('count every row, with no time field and an all-time period', async () => {
		expect(regions.time).toEqual({})
		expect(regions.defaultPeriod).toEqual({ all: true })

		const analytics = createAnalytics({
			datasets: [regions],
			sources: {
				main: memorySource({
					regions: [
						{ id: 'r1', tenantId: 't1', tier: 'GOLD' },
						{ id: 'r2', tenantId: 't1', tier: 'SILVER' },
						{ id: 'r3', tenantId: 't1', tier: 'GOLD' },
						{ id: 'r4', tenantId: 't2', tier: 'GOLD' }
					]
				})
			},
			tenant: (c: typeof ctx) => c.tenantId,
			now: () => NOW
		})
		const result = await analytics.query(
			{ dataset: 'regions', measures: ['regions'], groupBy: ['tier'] },
			ctx
		)
		expect(result.period).toMatchObject({ all: true })
		expect(result.totals.regions).toBe(3)
		expect(
			result.rows.map((row) => [row.tier.key, row.regions]).sort()
		).toEqual([
			['GOLD', 2],
			['SILVER', 1]
		])
	})

	test('compile without a time filter, alone or batched', async () => {
		const analytics = createAnalytics({
			datasets: [regions],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: typeof ctx) => c.tenantId,
			now: () => NOW
		})
		const [statement] = await analytics.explain(
			{ dataset: 'regions', measures: ['regions'], groupBy: ['tier'] },
			ctx
		)
		expect(statement?.text).not.toContain('created')
		expect(statement?.values).toEqual(['t1'])

		const statements = await analytics.explainBatch(
			[
				{ dataset: 'regions', measures: ['regions'] },
				{ dataset: 'regions', measures: ['regions'], groupBy: ['tier'] }
			],
			ctx
		)
		expect(statements.length).toBeGreaterThan(0)

		await expect(
			analytics.query(
				{
					dataset: 'regions',
					measures: ['regions'],
					// @ts-expect-error a timeless dataset only counts all time
					period: { last: { days: 7 } }
				},
				ctx
			)
		).rejects.toThrow('Invalid analytics query')
	})

	test('refuse a default period that is not all time', () => {
		expect(() =>
			defineDataset({
				key: 'bad',
				label: 'Bad',
				description: 'A timeless dataset with a range.',
				from: region,
				tenantColumn: region.col('tenantId'),
				// @ts-expect-error a timeless dataset only counts all time
				time: null,
				defaultPeriod: { last: { days: 7 } },
				measures: { regions: measure.count({ label: 'Regions' }) },
				dimensions: {}
			})
		).toThrow('can only use defaultPeriod { all: true }')
	})
})

describe('reusable queries and requests', () => {
	const analytics = createAnalytics({
		datasets: [orders],
		sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
		tenant: (c: typeof ctx) => c.tenantId,
		now: () => NOW
	})

	test('defineQuery and queryDefiner return the query as given', () => {
		const query = { dataset: 'orders', measures: ['orders'] } as const
		expect(analytics.defineQuery(query)).toBe(query)
		expect(queryDefiner<typeof analytics>()(query)).toBe(query)
	})

	test('registry.defineRequest returns the request as given', () => {
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'orders.count',
					kind: 'kpi',
					description: 'Orders',
					query: () => ({ dataset: 'orders', measures: ['orders'] }),
					shape: (result) => presentKpi(result)
				})
			]
		})
		const request = { metrics: [{ key: 'orders.count' }] } as const
		expect(registry.defineRequest(request)).toBe(request)
	})
})

describe('presenters without a measure', () => {
	const period = { all: true, timezone: 'UTC' } as const
	const oneMeasure = {
		period,
		truncated: false,
		notes: [],
		totals: { orders: 5 },
		rows: [
			{ region: { key: 'north', label: 'North' }, orders: 3 },
			{ region: { key: 'south', label: 'South' }, orders: 2 }
		]
	}

	test('use the result’s only measure and dimension', () => {
		expect(presentKpi(oneMeasure)).toEqual({ kind: 'kpi', value: 5 })
		expect(presentKpi(oneMeasure, { label: 'Orders' })).toEqual({
			kind: 'kpi',
			value: 5,
			label: 'Orders'
		})
		expect(presentLeaderboard(oneMeasure, {}).items).toEqual([
			{ rank: 1, id: 'north', label: 'North', value: 3 },
			{ rank: 2, id: 'south', label: 'South', value: 2 }
		])
		expect(
			presentDistribution(oneMeasure, {}).segments.map((s) => s.key)
		).toEqual(['north', 'south'])
	})

	test('throw when the result has several measures', () => {
		const twoMeasures = {
			...oneMeasure,
			totals: { orders: 5, revenue: 100 }
		}
		// @ts-expect-error name the measure: the result has two
		expect(() => presentKpi(twoMeasures)).toThrow(
			'Name the measure to present: the result has orders, revenue'
		)
		expect(presentKpi(twoMeasures, 'revenue').value).toBe(100)
	})
})

describe('did you mean, in errors', () => {
	test('an unknown dataset names the closest one', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: typeof ctx) => c.tenantId,
			now: () => NOW
		})
		await expect(
			// @ts-expect-error not a dataset
			analytics.query({ dataset: 'order', measures: ['orders'] }, ctx)
		).rejects.toThrow('Did you mean "orders"?')
	})

	test('an unknown resource of a row source names the closest one', async () => {
		const ordersOnly = defineDataset({
			key: 'ordersOnly',
			label: 'Orders',
			description: 'Orders without joins.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {}
		})
		const source = rowSource({
			resources: { orderList: () => [] as Order[] },
			tables: {
				// @ts-expect-error not a resource
				orders: ({ resource }) => resource('orderLst')
			}
		})
		const analytics = createAnalytics({
			datasets: [ordersOnly],
			sources: { main: source },
			tenant: (c: typeof ctx) => c.tenantId,
			now: () => NOW
		})
		await expect(
			analytics.query({ dataset: 'ordersOnly', measures: ['orders'] }, ctx)
		).rejects.toThrow(
			'The row source has no resource orderLst. Did you mean "orderList"?'
		)
	})

	test('an unknown time field names the closest one', () => {
		expect(() =>
			defineDataset({
				key: 'typo',
				label: 'Typo',
				description: 'A default time with a typo.',
				from: order,
				tenantColumn: order.col('tenantId'),
				time: {
					created: { column: order.col('createdAt'), label: 'Created' }
				},
				// @ts-expect-error not a time field
				defaultTime: 'creatd',
				measures: { orders: measure.count({ label: 'Orders' }) },
				dimensions: {}
			})
		).toThrow('Did you mean "created"?')
	})
})
