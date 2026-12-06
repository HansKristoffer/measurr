/**
 * The row source: statements evaluated in JavaScript over rows a function loads. Its answers
 * are checked against Postgres for the same rows when ANALYTICS_TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import type { CompiledStatement } from './compile.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type Maintenance,
	type Order,
	type OrderTag,
	type Refund,
	type Region,
	type RegionId,
	type Tag,
	maintenance,
	orders,
	sales
} from './fixtures/orders.js'
import { queryBatch } from './handler.js'
import {
	type AnalyticsSource,
	allRows,
	allTenants,
	contains,
	createAnalytics,
	defineDataset,
	dimension,
	duration,
	endsWith,
	eq,
	exists,
	hierarchySets,
	ilike,
	measure,
	startsWith,
	table
} from './index.js'
import { createMetricRegistry, metricDefiner } from './metrics.js'
import {
	type ActionCacheLike,
	type ApiResponseLike,
	type RowRequest,
	type SafeResultLike,
	collectPages,
	memorySource,
	rowSource,
	unwrap
} from './rows.js'
import { presentKpi, presentLeaderboard } from './shapes.js'
import { assertDatasetContract } from './testing.js'

const NOW = new Date('2026-10-07T10:00:00Z')
const DAY_MS = 86_400_000

type Tables = {
	orders: Omit<Order, 'metadata'>[]
	regions: Region[]
	tags: Tag[]
	order_tags: OrderTag[]
	refunds: Refund[]
	maintenance: Maintenance[]
}

/** A few hundred orders of two tenants over 100 days, the same on every run. */
function seed(): Tables {
	let state = 7
	const random = () => {
		state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296
		return state / 4_294_967_296
	}
	const below = (max: number) => Math.floor(random() * max)
	const pick = <T>(items: readonly T[]) => items[below(items.length)] as T

	const regions: Region[] = [
		{ id: 'north' as RegionId, tenantId: 'A', name: 'North' },
		{ id: 'south' as RegionId, tenantId: 'A', name: 'South' },
		{ id: 'west' as RegionId, tenantId: 'A', name: 'West' },
		{ id: 'east' as RegionId, tenantId: 'B', name: 'East' }
	]
	const tags: Tag[] = [
		{ id: 'complaint', tenantId: 'A', name: 'Complaint' },
		{ id: 'billing', tenantId: 'A', name: 'Billing' },
		{ id: 'vip', tenantId: 'A', name: 'Vip' },
		{ id: 'other', tenantId: 'B', name: 'Complaint' }
	]
	const tables: Tables = {
		orders: [],
		regions,
		tags,
		order_tags: [],
		refunds: [],
		maintenance: [
			{
				id: 'm1',
				kind: 'REPAIR',
				technician: 'Kim',
				cost: 300,
				createdAt: new Date('2026-10-01T09:00:00Z')
			},
			{
				id: 'm2',
				kind: 'REPAIR',
				technician: null,
				cost: 100,
				createdAt: new Date('2026-10-02T09:00:00Z')
			},
			{
				id: 'm3',
				kind: 'SERVICE',
				technician: 'Kim',
				cost: 50,
				createdAt: new Date('2026-09-15T09:00:00Z')
			}
		]
	}

	for (let n = 0; n < 320; n++) {
		const tenantId = n % 5 === 0 ? 'B' : 'A'
		const amount = below(200) * 10
		const createdAt = new Date(NOW.getTime() - below(100 * 86_400) * 1000)
		const id = `o${n}`
		tables.orders.push({
			id,
			tenantId,
			customerId: `c${below(40)}`,
			status: pick(['OPEN', 'PAID', 'PAID', 'REFUNDED']),
			amount,
			cost: amount / 2,
			rating: random() < 0.25 ? null : 1 + below(5),
			regionId:
				random() < 0.2
					? null
					: pick(regions.filter((region) => region.tenantId === tenantId)).id,
			isTest: random() < 0.05,
			createdAt,
			shippedAt:
				random() < 0.3
					? null
					: new Date(createdAt.getTime() + below(3 * 86_400) * 1000)
		})
		for (const tag of tags) {
			if (tag.tenantId === tenantId && random() < 0.3)
				tables.order_tags.push({ orderId: id, tagId: tag.id })
		}
		if (random() < 0.15) {
			tables.refunds.push({ id: `r${n}`, orderId: id, createdAt: NOW })
		}
	}
	return tables
}

const tables = seed()
const analyticsOn = (source: AnalyticsSource, timezone = 'UTC') =>
	createAnalytics({
		datasets: [orders],
		sources: { main: source },
		tenant: (ctx: { tenantId: string | readonly string[] }) => ctx.tenantId,
		timezone: () => timezone,
		now: () => NOW
	})
const tenantA = { tenantId: 'A' }

/** The seeded orders a query for tenant A counts, in JavaScript. */
const ordersOfA = (from: Date, to = new Date(NOW.getTime() + DAY_MS)) =>
	tables.orders.filter(
		(order) =>
			order.tenantId === 'A' &&
			!order.isTest &&
			order.createdAt >= from &&
			order.createdAt < to
	)

describe('a source over rows in memory', () => {
	const analytics = analyticsOn(memorySource(tables))
	const october = { from: '2026-10-01', to: '2026-10-07' } as const
	const inOctober = ordersOfA(new Date('2026-10-01T00:00:00Z'))

	test('rows are checked against the row types it is given', () => {
		const typeOnly = () => {
			memorySource<{ orders: Order; regions: Region }>({
				orders: [{ id: 'o1', tenantId: 'A', amount: 120, createdAt: NOW }],
				regions: []
			})
			memorySource<{ orders: Order }>({
				// @ts-expect-error misspelt column
				orders: [{ id: 'o1', tenantID: 'A' }]
			})
			memorySource<{ orders: Order }>({
				// @ts-expect-error an amount is a number
				orders: [{ id: 'o1', amount: '120' }]
			})
			// Without row types, rows are as an API returns them.
			memorySource({ orders: [{ id: 'o1', amount: '120' }] })
		}
		void typeOnly
	})

	test('counts, sums and medians what the rows hold', async () => {
		const { totals } = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue', 'customers', 'medianAmount'],
				period: october
			},
			tenantA
		)
		const amounts = inOctober.map((order) => order.amount).sort((a, b) => a - b)
		const middle = (amounts.length - 1) / 2

		expect(inOctober.length).toBeGreaterThan(10)
		expect(totals).toEqual({
			orders: inOctober.length,
			revenue: amounts.reduce((sum, amount) => sum + amount, 0),
			customers: new Set(inOctober.map((order) => order.customerId)).size,
			medianAmount:
				((amounts[Math.floor(middle)] ?? 0) +
					(amounts[Math.ceil(middle)] ?? 0)) /
				2
		})
	})

	test('joins, subqueries and many-to-many links', async () => {
		const refunded = new Set(tables.refunds.map((refund) => refund.orderId))
		const tagged = new Set(
			tables.order_tags
				.filter((link) => link.tagId === 'complaint')
				.map((link) => link.orderId)
		)

		const byRegion = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'refunded'],
				groupBy: ['region'],
				filters: [{ dimension: 'tag', op: 'in', values: ['Complaint'] }],
				period: october
			},
			tenantA
		)

		const complaints = inOctober.filter((order) => tagged.has(order.id))
		const north = complaints.filter((order) => order.regionId === 'north')
		expect(byRegion.totals).toEqual({
			orders: complaints.length,
			refunded: complaints.filter((order) => refunded.has(order.id)).length
		})
		expect(byRegion.rows.find((row) => row.region.key === 'north')).toEqual({
			region: { key: 'north' as RegionId, label: 'North' },
			orders: north.length,
			refunded: north.filter((order) => refunded.has(order.id)).length
		})
		expect(byRegion.rows.some((row) => row.region.label === 'No region')).toBe(
			complaints.some((order) => order.regionId === null)
		)
	})

	test('buckets by the day of the timezone', async () => {
		const result = await analyticsOn(
			memorySource(tables),
			'Pacific/Auckland'
		).query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day'],
				period: { from: '2026-10-02', to: '2026-10-02' }
			},
			tenantA
		)
		// 2 October in Auckland runs from 11:00 UTC on the 1st to 11:00 UTC on the 2nd.
		const thatDay = ordersOfA(
			new Date('2026-10-01T11:00:00Z'),
			new Date('2026-10-02T11:00:00Z')
		)

		expect(result.rows).toEqual([
			{
				day: { key: '2026-10-02', label: '2026-10-02' },
				orders: thatDay.length
			}
		])
	})

	test('an unknown label lists the values that exist', async () => {
		await expect(
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['Nowhere'] }]
				},
				tenantA
			)
		).rejects.toMatchObject({
			code: 'unknown_value',
			details: {
				valid: [
					{ key: 'north', label: 'North' },
					{ key: 'south', label: 'South' },
					{ key: 'west', label: 'West' }
				]
			}
		})
	})

	test('explain shows the statement as SQL', async () => {
		const [statement] = await analytics.explain(
			{ dataset: 'orders', measures: ['orders'] },
			tenantA
		)

		expect(statement?.text).toStartWith('SELECT count(*) AS "m_orders"')
	})

	test('mixed-type comparisons, multi-clause joins and date distinct counts stay SQL-exact', async () => {
		type Item = {
			id: string
			tenantId: string
			code: string
			score: number | null
			createdAt: Date
		}
		type Note = { id: string; itemId: string; active: boolean }
		const item = table<Item>('items')
		const note = table<Note>('notes')
		const activeNote = item.leftJoin(note, (n) =>
			eq(n.col('itemId'), item.col('id'))
		)
		const items = defineDataset({
			key: 'items',
			label: 'Items',
			description: 'Edge-case evaluation.',
			from: item,
			tenantColumn: item.col('tenantId'),
			time: { created: { column: item.col('createdAt'), label: 'Created' } },
			measures: {
				count: measure.count({ label: 'Count' }),
				distinctDates: measure.countDistinct(item.col('createdAt'), {
					label: 'Distinct dates'
				}),
				withActiveNote: measure.countWhere(
					exists(note, eq(note.col('itemId'), item.col('id'))),
					{ label: 'With note' }
				)
			},
			dimensions: {
				code: dimension.enum(item.col('code'), {
					label: 'Code',
					labels: { '1': 'One', '2': 'Two' }
				}),
				noteId: dimension.relation({
					label: 'Note',
					key: activeNote.col('id'),
					name: activeNote.col('id')
				})
			}
		})
		const t1 = new Date('2026-10-02T00:00:00Z')
		const t2 = new Date('2026-10-02T00:00:00Z') // distinct Date instance, equal instant
		const t3 = new Date('2026-10-03T00:00:00Z')
		const mixed = createAnalytics({
			datasets: [items],
			sources: {
				main: rowSource({
					load: ({ table: name }) =>
						name === 'items'
							? [
									// Numeric `code: 1` from an API should match string `'1'` in IN.
									{ id: '1', tenantId: 'A', code: 1, score: 10, createdAt: t1 },
									{
										id: '2',
										tenantId: 'A',
										code: '2',
										score: Number.NaN,
										createdAt: t3
									},
									{
										id: '3',
										tenantId: 'A',
										code: '1',
										score: 20,
										createdAt: t2
									},
									// Infinity equals itself, as in Postgres.
									{
										id: Number.POSITIVE_INFINITY,
										tenantId: 'A',
										code: '1',
										score: null,
										createdAt: t1
									}
								]
							: [
									// Numeric `itemId: 1` matching string `id: '1'` across join/exists.
									{ id: 'n1', itemId: 1, active: true },
									{ id: 'n2', itemId: '3', active: false },
									{ id: 'n3', itemId: Number.POSITIVE_INFINITY, active: true }
								]
				})
			},
			tenant: () => 'A',
			now: () => NOW
		})

		const result = await mixed.query(
			{
				dataset: 'items',
				measures: ['count', 'distinctDates', 'withActiveNote'],
				groupBy: ['noteId'],
				filters: [{ dimension: 'code', op: 'in', values: ['1'] }],
				period: { all: true }
			},
			{}
		)
		expect(result.totals).toEqual({
			count: 3,
			distinctDates: 1,
			withActiveNote: 3
		})
		expect(result.rows.map((r) => [r.noteId.key, r.count]).sort()).toEqual([
			['n1', 1],
			['n2', 1],
			['n3', 1]
		])
	})

	test('each grouping set keeps its own top rows', async () => {
		const from = new Date('2026-09-01T00:00:00Z')
		const revenueBy = (key: (order: Omit<Order, 'metadata'>) => string) => {
			const sums = new Map<string, number>()
			for (const order of ordersOfA(from)) {
				sums.set(key(order), (sums.get(key(order)) ?? 0) + order.amount)
			}
			return [...sums.values()].sort((a, b) => b - a)
		}
		const result = await analyticsOn(memorySource(tables)).query(
			{
				dataset: 'orders',
				measures: ['revenue'],
				groupBy: ['status', 'region'],
				groupingSets: hierarchySets(['status', 'region']),
				period: { from: '2026-09-01', to: '2026-10-07' },
				limit: 2
			},
			tenantA
		)
		const [byBoth, byStatus] = result.groupingSets
		expect(byStatus?.rows.map((row) => row.revenue)).toEqual(
			revenueBy((order) => order.status).slice(0, 2)
		)
		expect(byBoth?.rows.map((row) => row.revenue)).toEqual(
			revenueBy((order) => `${order.status}:${order.regionId}`).slice(0, 2)
		)
	})

	test('the dataset contract holds without a database', async () => {
		const source = memorySource(tables)

		await assertDatasetContract({
			dataset: orders,
			source,
			tenant: 'A',
			now: () => NOW
		})
		await assertDatasetContract({
			dataset: sales,
			source,
			tenant: 'A',
			now: () => NOW
		})
		await assertDatasetContract({
			dataset: maintenance,
			source,
			tenant: allTenants,
			now: () => NOW
		})
	})
})

describe('a source over an API', () => {
	function recording() {
		const requests: RowRequest[] = []
		const source = rowSource({
			load: async (request) => {
				requests.push(request)
				// As an API would: it applies the equality filters and ignores the rest.
				return (tables[request.table as keyof Tables] as object[]).filter(
					(row) =>
						request.filters.every(
							(filter) =>
								filter.op !== '=' ||
								(row as Record<string, unknown>)[filter.column] === filter.value
						)
				) as Record<string, unknown>[]
			}
		})
		return { requests, analytics: analyticsOn(source) }
	}

	test('the tenant, the scope, the period and plain filters reach the loader', async () => {
		const { analytics, requests } = recording()

		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)

		expect(requests).toEqual([
			{
				table: 'orders',
				columns: ['tenantId', 'isTest', 'createdAt', 'status'],
				filters: [
					{ column: 'tenantId', op: '=', value: 'A' },
					{ column: 'isTest', op: '=', value: false },
					{
						column: 'createdAt',
						op: '>=',
						value: new Date('2026-10-01T00:00:00Z')
					},
					{
						column: 'createdAt',
						op: '<',
						value: new Date('2026-10-08T00:00:00Z')
					},
					{ column: 'status', op: 'in', values: ['PAID'] }
				],
				filter: expect.any(Object),
				tenant: 'A',
				client: undefined,
				resource: expect.any(Function),
				signal: expect.any(AbortSignal)
			}
		])
	})

	test('a joined table is asked only for the rows the others refer to', async () => {
		const { analytics, requests } = recording()

		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['refunded'],
				groupBy: ['region'],
				period: { from: '2026-10-06', to: '2026-10-07' },
				totals: false
			},
			tenantA
		)

		const [fromOrders, fromRegions, fromRefunds] = requests
		const loaded = tables.orders.filter(
			(order) => order.tenantId === 'A' && !order.isTest
		)
		expect(requests.map((request) => request.table)).toEqual([
			'orders',
			'regions',
			'refunds'
		])
		expect(fromOrders?.columns).toContain('regionId')
		expect(fromRegions?.filters).toEqual([
			{
				column: 'id',
				op: 'in',
				values: [
					...new Set(
						loaded.flatMap((order) => (order.regionId ? [order.regionId] : []))
					)
				]
			}
		])
		expect(fromRefunds?.filters).toEqual([
			{ column: 'orderId', op: 'in', values: loaded.map((order) => order.id) }
		])
		expect(result.rows.length).toBeGreaterThan(0)
	})

	test('a query for its rows and its totals loads the table once', async () => {
		const { analytics, requests } = recording()

		await analytics.query(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['status'] },
			tenantA
		)

		expect(requests.map((request) => request.table)).toEqual(['orders'])
	})

	test('the queries of a batch that count the same rows load them once', async () => {
		const { analytics, requests } = recording()

		const { results } = await queryBatch(
			analytics,
			{
				orders: { dataset: 'orders', measures: ['orders'] },
				revenue: { dataset: 'orders', measures: ['revenue'] },
				paid: { dataset: 'orders', measures: ['paidShare'] }
			},
			tenantA
		)

		expect(requests.map((request) => request.table)).toEqual(['orders'])
		expect(results.orders?.totals.orders).toBe(
			ordersOfA(new Date('2026-09-08T00:00:00Z')).length
		)
	})

	test('an empty tenant list asks the API for nothing', async () => {
		const { analytics, requests } = recording()

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders', 'revenue'] },
			{ tenantId: [] }
		)

		expect(requests).toEqual([])
		expect(result.totals).toEqual({ orders: 0, revenue: null })
	})

	test('a loader that ignores the tenant cannot widen a query', async () => {
		const leaky = analyticsOn(rowSource({ load: () => tables.orders }))

		const { totals } = await leaky.query(
			{ dataset: 'orders', measures: ['orders'], period: { all: true } },
			tenantA
		)

		expect(totals.orders).toBe(
			tables.orders.filter((order) => order.tenantId === 'A' && !order.isTest)
				.length
		)
	})

	test('values as an API returns them: text for numbers, dates and booleans', async () => {
		type Deal = {
			id: string
			portalId: string
			amount: number
			closed: boolean
			stage: 'won' | 'lost'
			closedAt: Date
		}
		const deal = table<Deal>('deals')
		const deals = defineDataset({
			key: 'deals',
			label: 'Deals',
			description: 'One row per deal.',
			from: deal,
			tenantColumn: deal.col('portalId'),
			scope: eq(deal.col('closed'), true),
			time: { closed: { column: deal.col('closedAt'), label: 'Closed' } },
			measures: {
				deals: measure.count({ label: 'Deals' }),
				value: measure.sum(deal.col('amount'), { label: 'Value' }),
				winRate: measure.share({
					label: 'Win rate',
					numerator: eq(deal.col('stage'), 'won')
				})
			},
			dimensions: {
				stage: dimension.enum(deal.col('stage'), {
					label: 'Stage',
					labels: { won: 'Won', lost: 'Lost' }
				}),
				month: dimension.timeBucket('closed', 'month')
			}
		})
		const analytics = createAnalytics({
			datasets: [deals],
			sources: {
				crm: rowSource({
					load: ({ filters }) => {
						const portal = filters.find(
							(filter) => filter.column === 'portalId'
						)
						const portalId = portal?.op === '=' ? portal.value : null
						return [
							{
								id: '1',
								portalId,
								amount: '1200.50',
								closed: 'true',
								stage: 'won',
								closedAt: '2026-09-30T22:30:00Z'
							},
							{
								id: '2',
								portalId,
								amount: '300',
								closed: 'true',
								stage: 'lost',
								closedAt: '1790899200000'
							},
							{
								id: '3',
								portalId,
								amount: '99',
								closed: 'false',
								stage: 'won',
								closedAt: '2026-10-03 08:00:00'
							}
						]
					}
				})
			},
			tenant: () => 'portal-1',
			timezone: () => 'Europe/Copenhagen',
			now: () => NOW
		})

		const result = await analytics.query(
			{
				dataset: 'deals',
				measures: ['deals', 'value', 'winRate'],
				groupBy: ['month'],
				period: { last: { days: 30 } }
			},
			{}
		)

		expect(result.totals as Record<string, unknown>).toEqual({
			deals: 2,
			value: 1500.5,
			winRate: 0.5
		})
		// 22:30 UTC on 30 September is already 1 October in Copenhagen.
		expect(result.rows.map((row) => [row.month.key, row.deals])).toEqual([
			['2026-10-01', 2]
		])
	})

	test('what the source cannot run fails when the app starts', () => {
		const order = table<Order>('orders')
		const refund = table<Refund>('refunds')
		const refundedRegion = order.leftJoin(table<Region>('regions'), (region) =>
			exists(refund, eq(refund.col('orderId'), region.col('id')))
		)
		const broken = defineDataset({
			key: 'broken',
			label: 'Broken',
			description: 'Joins on a subquery.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {
				region: dimension.relation({
					label: 'Region',
					key: refundedRegion.col('id'),
					name: refundedRegion.col('name')
				})
			}
		})

		expect(() =>
			createAnalytics({
				datasets: [broken],
				sources: { main: memorySource({}) },
				tenant: () => 'A'
			})
		).toThrow('cannot run exists() inside the join condition of regions')
	})

	test('evaluates duration, min/max/percentile, formula, boolean, text matching, extended buckets, open filters, YoY, rowScope and listValues', async () => {
		type Deal = {
			id: string
			tenantId: string
			ownerId: string
			name: string
			amount: number
			cost: number
			closed: boolean
			regionId: string | null
			createdAt: Date
			closedAt: Date | null
		}
		type Area = { id: string; tenantId: string; name: string }

		const deal = table<Deal>('deals')
		const area = deal.leftJoin(table<Area>('areas'), (a) =>
			eq(a.col('id'), deal.col('regionId'))
		)
		const deals = defineDataset({
			key: 'deals',
			label: 'Deals',
			description: 'Sales deals.',
			from: deal,
			tenantColumn: deal.col('tenantId'),
			time: { created: { column: deal.col('createdAt'), label: 'Created' } },
			measures: {
				count: measure.count({ label: 'Count' }),
				revenue: measure.sum(deal.col('amount'), { label: 'Revenue' }),
				cost: measure.sum(deal.col('cost'), { label: 'Cost' }),
				minAmount: measure.min(deal.col('amount'), { label: 'Min' }),
				maxAmount: measure.max(deal.col('amount'), { label: 'Max' }),
				p75Amount: measure.percentile(deal.col('amount'), 0.75, {
					label: 'P75'
				}),
				avgCloseHours: measure.avg(
					duration(deal.col('closedAt'), deal.col('createdAt'), 'hours'),
					{ label: 'Avg close hours' }
				),
				enterprise: measure.countWhere(contains(deal.col('name'), 'ENT'), {
					label: 'Enterprise'
				}),
				startsAcme: measure.countWhere(startsWith(deal.col('name'), 'acme'), {
					label: 'Acme'
				}),
				endsPro: measure.countWhere(endsWith(deal.col('name'), 'pro'), {
					label: 'Pro'
				}),
				matchesPattern: measure.countWhere(
					ilike(deal.col('name'), 'acme%pro'),
					{
						label: 'Pattern'
					}
				)
			},
			derivedMeasures: ({ formula }) => ({
				profit: formula((m) => m('revenue').sub(m('cost')), {
					label: 'Profit'
				}),
				margin: formula((m) => m('revenue').sub(m('cost')).div(m('revenue')), {
					label: 'Margin',
					result: 'ratio'
				}),
				takeHome: formula((m) => m(1).sub(m('cost').div(m('revenue'))), {
					label: 'Net share',
					result: 'ratio'
				})
			}),
			dimensions: (dim) => ({
				closed: dim.boolean(deal.col('closed'), {
					label: 'Closed',
					labels: { true: 'Closed', false: 'Open' }
				}),
				amount: dim.number(deal.col('amount'), { label: 'Amount' }),
				area: dim.relation({
					label: 'Area',
					key: area.col('id'),
					name: area.col('name'),
					lookup: { tenantColumn: area.col('tenantId') }
				}),
				hour: dim.timeBucket('created', 'hour'),
				quarter: dim.timeBucket('created', 'quarter'),
				year: dim.timeBucket('created', 'year')
			})
		})

		const source = memorySource({
			areas: [
				{ id: 'eu', tenantId: 'A', name: 'Europe' },
				{ id: 'us', tenantId: 'A', name: 'United States' },
				{ id: 'ap', tenantId: 'A', name: 'Asia Pacific' }
			],
			deals: [
				{
					id: 'd1',
					tenantId: 'A',
					ownerId: 'u1',
					name: 'Acme Ent Pro',
					amount: 100,
					cost: 40,
					closed: true,
					regionId: 'eu',
					createdAt: new Date('2026-10-05T08:15:00Z'),
					closedAt: new Date('2026-10-05T10:15:00Z') // 2h
				},
				{
					id: 'd2',
					tenantId: 'A',
					ownerId: 'u1',
					name: 'Beta Ent',
					amount: 200,
					cost: 50,
					closed: false,
					regionId: 'us',
					createdAt: new Date('2026-10-05T08:45:00Z'),
					closedAt: new Date('2026-10-05T14:45:00Z') // 6h
				},
				{
					id: 'd3',
					tenantId: 'A',
					ownerId: 'u2',
					name: 'Gamma Pro',
					amount: 400,
					cost: 100,
					closed: true,
					regionId: 'ap',
					createdAt: new Date('2026-10-06T12:00:00Z'),
					closedAt: null
				},
				// Same calendar window one year earlier for YoY comparison
				{
					id: 'd0',
					tenantId: 'A',
					ownerId: 'u1',
					name: 'Acme Legacy',
					amount: 50,
					cost: 20,
					closed: true,
					regionId: 'eu',
					createdAt: new Date('2025-10-05T09:00:00Z'),
					closedAt: new Date('2025-10-05T10:00:00Z')
				}
			]
		})

		type UserCtx = { tenantId: string; ownerId?: string }
		const analytics = createAnalytics({
			datasets: [deals],
			sources: { main: source },
			tenant: (c: UserCtx) => c.tenantId,
			rowScope: (_ds, c) =>
				c.ownerId ? eq(deal.col('ownerId'), c.ownerId) : allRows,
			now: () => NOW
		})

		// 1. Aggregates, duration, percentile, text matching, formula & YoY
		const full = await analytics.query(
			{
				dataset: 'deals',
				measures: ['minAmount', 'maxAmount', 'p75Amount', 'avgCloseHours'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYear'
			},
			{ tenantId: 'A' }
		)
		expect(full.totals).toEqual({
			minAmount: 100,
			maxAmount: 400,
			p75Amount: 300,
			avgCloseHours: 4
		})
		expect(full.previous.period).toEqual({
			from: '2025-10-01',
			to: '2025-10-07',
			timezone: 'UTC'
		})
		expect(full.previous.totals.minAmount).toBe(50)

		const formulas = await analytics.query(
			{
				dataset: 'deals',
				measures: ['profit', 'margin', 'takeHome', 'enterprise'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ tenantId: 'A' }
		)
		expect(formulas.totals.profit).toBe(510)
		expect(formulas.totals.margin).toBeCloseTo(510 / 700, 8)
		expect(formulas.totals.takeHome).toBeCloseTo(510 / 700, 8)
		expect(formulas.totals.enterprise).toBe(2)

		const textMatches = await analytics.query(
			{
				dataset: 'deals',
				measures: ['startsAcme', 'endsPro', 'matchesPattern'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ tenantId: 'A' }
		)
		expect(textMatches.totals).toEqual({
			startsAcme: 1,
			endsPro: 2,
			matchesPattern: 1
		})

		// 2. Boolean dimension + open-ended numeric filter + hourly time bucket
		const byHour = await analytics.query(
			{
				dataset: 'deals',
				measures: ['count'],
				groupBy: ['hour', 'closed'],
				filters: [{ dimension: 'amount', op: 'gte', value: 150 }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ tenantId: 'A' }
		)
		expect(
			byHour.rows.map((r) => [
				r.hour.key,
				r.closed.key,
				r.closed.label,
				r.count
			])
		).toEqual([
			['2026-10-05T08:00', 'false', 'Open', 1],
			['2026-10-06T12:00', 'true', 'Closed', 1]
		])

		// 3. One-sided between on time bucket & quarter/year buckets
		const byQuarter = await analytics.query(
			{
				dataset: 'deals',
				measures: ['count'],
				groupBy: ['quarter', 'year'],
				filters: [{ dimension: 'quarter', op: 'between', from: '2026-01-01' }],
				period: { all: true }
			},
			{ tenantId: 'A' }
		)
		expect(
			byQuarter.rows.map((r) => [r.quarter.key, r.year.key, r.count])
		).toEqual([['2026-10-01', '2026-01-01', 3]])

		// 4. rowScope restricts both query rows AND listValues (even on lookup-backed relation!)
		const scoped = await analytics.query(
			{
				dataset: 'deals',
				measures: ['count', 'revenue'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ tenantId: 'A', ownerId: 'u1' }
		)
		expect(scoped.totals).toEqual({ count: 2, revenue: 300 })

		expect(
			await analytics.listValues('deals', 'closed', { tenantId: 'A' })
		).toEqual([
			{ key: 'true', label: 'Closed' },
			{ key: 'false', label: 'Open' }
		])
		expect(
			await analytics.listValues(
				'deals',
				'closed',
				{ tenantId: 'A' },
				{ search: 'op' }
			)
		).toEqual([{ key: 'false', label: 'Open' }])
		expect(
			await analytics.listValues(
				'deals',
				'area',
				{ tenantId: 'A' },
				{ search: 'states' }
			)
		).toEqual([{ key: 'us', label: 'United States' }])
		// u1 only has deals in Europe and United States, NOT Asia Pacific!
		expect(
			await analytics.listValues('deals', 'area', {
				tenantId: 'A',
				ownerId: 'u1'
			})
		).toEqual([
			{ key: 'eu', label: 'Europe' },
			{ key: 'us', label: 'United States' }
		])
	})
})

const url = process.env.ANALYTICS_TEST_DATABASE_URL

describe.skipIf(!url)('the row source against Postgres', () => {
	// One connection, so the search path set on it holds for every statement.
	const sql = new SQL(url ?? '', { max: 1 })
	const postgres: AnalyticsSource = {
		dialect: postgresDialect({ timestamps: 'utc' }),
		execute: ({ text, values }) =>
			sql.unsafe(text, [...values]) as Promise<Record<string, unknown>[]>
	}
	const stamp = (date: Date | null) =>
		date ? date.toISOString().replace('T', ' ').replace('Z', '') : null

	beforeAll(async () => {
		await sql.unsafe(`
			DROP SCHEMA IF EXISTS measurr_rows CASCADE;
			CREATE SCHEMA measurr_rows;
			SET search_path TO measurr_rows;
			CREATE TABLE regions ("id" text PRIMARY KEY, "tenantId" text NOT NULL, "name" text NOT NULL);
			CREATE TABLE tags ("id" text PRIMARY KEY, "tenantId" text NOT NULL, "name" text NOT NULL);
			CREATE TABLE orders ("id" text PRIMARY KEY, "tenantId" text NOT NULL, "customerId" text NOT NULL, "status" text NOT NULL, "amount" integer NOT NULL, "cost" integer NOT NULL, "rating" integer, "regionId" text, "isTest" boolean NOT NULL, "createdAt" timestamp(3) NOT NULL, "shippedAt" timestamp(3));
			CREATE TABLE order_tags ("orderId" text, "tagId" text);
			CREATE TABLE refunds ("id" text PRIMARY KEY, "orderId" text, "createdAt" timestamp(3) NOT NULL);
		`)
		const insert = async (name: string, rows: readonly object[]) => {
			for (const row of rows) {
				const values = Object.values(row).map((value) =>
					value instanceof Date ? stamp(value) : value
				)
				const columns = Object.keys(row).map((column) => `"${column}"`)
				const places = values.map((_, index) => `$${index + 1}`)
				await sql.unsafe(
					`INSERT INTO ${name} (${columns.join(', ')}) VALUES (${places.join(', ')})`,
					values
				)
			}
		}
		await insert('regions', tables.regions)
		await insert('tags', tables.tags)
		await insert('orders', tables.orders)
		await insert('order_tags', tables.order_tags)
		await insert('refunds', tables.refunds)
	})

	afterAll(async () => {
		await sql.unsafe('DROP SCHEMA IF EXISTS measurr_rows CASCADE')
		await sql.close()
	})

	/** Numbers to ten significant digits: an average is a decimal there and a float here. */
	const rounded = (value: unknown): unknown => {
		if (typeof value === 'number') return Number(value.toPrecision(10))
		if (Array.isArray(value)) return value.map(rounded)
		if (typeof value !== 'object' || value === null) return value
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [key, rounded(inner)])
		)
	}
	const answer = (source: AnalyticsSource, timezone: string, query: object) =>
		analyticsOn(source, timezone)
			.query(query as never, tenantA)
			.then(rounded, (error: { code?: string; details?: unknown }) => ({
				failed: error.code ?? String(error),
				details: error.details
			}))
	const same = async (query: object, timezone = 'UTC') => {
		const [fromRows, fromPostgres] = await Promise.all([
			answer(memorySource(tables), timezone, query),
			answer(postgres, timezone, query)
		])
		expect(fromRows, JSON.stringify(query)).toEqual(fromPostgres)
		// Two refusals are equal too: only the unknown label may be one.
		const refused = typeof fromRows === 'object' && 'failed' in (fromRows ?? {})
		expect(refused, JSON.stringify(query)).toBe(
			JSON.stringify(query).includes('Nowhere')
		)
		return fromRows as { rows: unknown[] }
	}

	const MEASURES = [
		['orders', 'customers', 'revenue', 'averageAmount'],
		['medianAmount', 'averageRating', 'refunded', 'paidShare'],
		['refundRate', 'orders']
	]
	const GROUPINGS = [
		[],
		['status'],
		['region'],
		['tag'],
		['size'],
		['rating'],
		['day'],
		['week'],
		['month'],
		['weekday'],
		['hour'],
		['status', 'region'],
		['week', 'size'],
		['weekday', 'hour'],
		['tag', 'status'],
		['month', 'region']
	]
	const FILTERS = [
		{ dimension: 'status', op: 'in', values: ['PAID'] },
		{ dimension: 'status', op: 'notIn', values: ['OPEN', 'REFUNDED'] },
		{ dimension: 'region', op: 'isEmpty' },
		{ dimension: 'region', op: 'isNotEmpty' },
		{ dimension: 'region', op: 'in', values: ['North', 'south'] },
		{ dimension: 'region', op: 'notIn', values: ['north'] },
		{ dimension: 'region', op: 'in', values: ['Nowhere'] },
		{ dimension: 'tag', op: 'in', values: ['Complaint'] },
		{ dimension: 'tag', op: 'notIn', values: ['billing', 'Vip'] },
		{ dimension: 'tag', op: 'isEmpty' },
		{ dimension: 'tag', op: 'isNotEmpty' },
		{ dimension: 'size', op: 'in', values: ['large'] },
		{ dimension: 'size', op: 'notIn', values: ['small'] },
		{ dimension: 'rating', op: 'between', from: 2, to: 4 },
		{ dimension: 'rating', op: 'isEmpty' },
		{ dimension: 'day', op: 'between', from: '2026-09-10', to: '2026-09-25' },
		{ dimension: 'week', op: 'between', from: '2026-09-07', to: '2026-09-21' },
		{ dimension: 'weekday', op: 'between', from: 6, to: 7 },
		{ dimension: 'hour', op: 'between', from: 8, to: 17 }
	]

	for (const timezone of ['UTC', 'Pacific/Auckland', 'America/New_York']) {
		test(`every measure by every grouping, in ${timezone}`, async () => {
			let rows = 0
			for (const measures of MEASURES) {
				for (const groupBy of GROUPINGS) {
					const result = await same(
						{
							dataset: 'orders',
							measures,
							groupBy,
							period: { last: { days: 60 } },
							compareToPrevious: true,
							limit: 100
						},
						timezone
					)
					rows += result.rows.length
				}
			}
			expect(rows).toBeGreaterThan(500)
		})
	}

	test('every kind of filter', async () => {
		for (const filter of FILTERS) {
			for (const groupBy of [[], ['status'], ['tag']]) {
				await same(
					{
						dataset: 'orders',
						measures: ['orders', 'revenue', 'paidShare', 'medianAmount'],
						groupBy,
						filters: [filter, { dimension: 'hour', op: 'isNotEmpty' }],
						period: { last: { days: 90 } }
					},
					'Pacific/Auckland'
				)
			}
		}
	})

	test('periods, time fields, sorting and limits', async () => {
		const byWeek = {
			dataset: 'orders',
			measures: ['orders', 'revenue'],
			groupBy: ['week']
		}
		const queries = [
			{ ...byWeek, period: { all: true } },
			{ ...byWeek, period: { preset: 'thisMonth' }, compareToPrevious: true },
			{
				...byWeek,
				period: { from: '2026-08-01', to: '2026-09-15' },
				time: 'shipped'
			},
			{ ...byWeek, sort: { by: 'revenue', direction: 'asc' }, limit: 3 },
			{ ...byWeek, sort: { by: 'week', direction: 'desc' }, limit: 5 },
			{ ...byWeek, totals: false, compareToPrevious: true },
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region', 'tag'],
				limit: 4
			},
			{
				dataset: 'orders',
				measures: ['averageRating'],
				groupBy: ['rating'],
				sort: { by: 'rating', direction: 'desc' }
			},
			{
				dataset: 'orders',
				measures: ['customers'],
				groupBy: ['hour'],
				sort: { by: 'customers' },
				limit: 7
			}
		]

		for (const query of queries) await same(query, 'America/New_York')
	})
})

describe('typed rowSource tables and numeric open filters', () => {
	test('dispatches per-table loaders and supports numeric open-dimension filter values', async () => {
		type NumRegion = { id: number; name: string }
		type NumOrder = {
			id: string
			tenantId: string
			regionId: number | null
			amount: number
			createdAt: Date
		}
		const numOrder = table<NumOrder>('orders')
		const numRegion = numOrder.leftJoin(table<NumRegion>('regions'), (r) =>
			eq(r.col('id'), numOrder.col('regionId'))
		)
		const numOrders = defineDataset({
			key: 'numOrders',
			label: 'Numeric orders',
			description: 'Orders with numeric region keys.',
			from: numOrder,
			tenantColumn: numOrder.col('tenantId'),
			time: {
				created: { column: numOrder.col('createdAt'), label: 'Created' }
			},
			measures: {
				orders: measure.count({ label: 'Orders' }),
				revenue: measure.sum(numOrder.col('amount'), { label: 'Revenue' })
			},
			dimensions: {
				region: dimension.relation({
					label: 'Region',
					key: numRegion.col('id'),
					name: numRegion.col('name'),
					empty: 'None'
				})
			}
		})

		const source = rowSource<{ orders: NumOrder; regions: NumRegion }>({
			tables: {
				orders: () => [
					{
						id: 'o1',
						tenantId: 'A',
						regionId: 10,
						amount: 100,
						createdAt: new Date('2026-10-05T12:00:00Z')
					},
					{
						id: 'o2',
						tenantId: 'A',
						regionId: 20,
						amount: 250,
						createdAt: new Date('2026-10-06T12:00:00Z')
					}
				],
				regions: () => [
					{ id: 10, name: 'North' },
					{ id: 20, name: 'South' }
				]
			}
		})

		const analytics = createAnalytics({
			datasets: [numOrders],
			sources: { main: source },
			tenant: () => 'A',
			now: () => NOW
		})

		const byId = await analytics.query(
			{
				dataset: 'numOrders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'region', op: 'in', values: [10] }]
			},
			{}
		)
		expect(byId.totals).toEqual({ orders: 1, revenue: 100 })

		const byLabel = await analytics.query(
			{
				dataset: 'numOrders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'region', op: 'in', values: ['South'] }]
			},
			{}
		)
		expect(byLabel.totals).toEqual({ orders: 1, revenue: 250 })

		// Missing table fails clearly at runtime when loaded.
		const incomplete = rowSource<{ orders: NumOrder }>({
			tables: {
				orders: () => [
					{
						id: 'o1',
						tenantId: 'A',
						regionId: 10,
						amount: 100,
						createdAt: new Date('2026-10-05T12:00:00Z')
					}
				]
			}
		})
		const broken = createAnalytics({
			datasets: [numOrders],
			sources: { main: incomplete },
			tenant: () => 'A',
			now: () => NOW
		})
		await expect(
			broken.query(
				{ dataset: 'numOrders', measures: ['orders'], groupBy: ['region'] },
				{}
			)
		).rejects.toThrow('The row source has no table regions')
	})
})

/** Structural replica of `hanzio/api-wrapper` (`ApiWrapperResponse`, `Result`, `ActionCache`, `paginate`). */
type HanzioResponse<T> = ApiResponseLike<T> & {
	readonly headers: Record<string, string>
	readonly requestBodySizeMb: number
	readonly responseSizeMb: number
	readonly responseTimeMs: number
	readonly retryCount: number
}

type HanzioActionCache = ActionCacheLike & {
	<T>(
		key: string,
		fn: () => Promise<T> | T,
		options?: { ttlMs?: number }
	): Promise<T>
	clear(): void
	size(): number
}

class FakeHanzioApiError extends Error {
	constructor(
		message: string,
		readonly statusCode: number,
		readonly endpoint: string
	) {
		super(message)
		this.name = 'HttpResponseError'
	}
}

function hanzioResponse<T>(
	data: T,
	headers: Record<string, string> = {}
): HanzioResponse<T> {
	return {
		data,
		headers,
		httpStatus: 200,
		requestBodySizeMb: 0.001,
		responseSizeMb: 0.01,
		responseTimeMs: 4,
		retryCount: 0
	}
}

function createFakeActionCache(
	defaultTtlMs = 60_000,
	clock: () => number = Date.now
): HanzioActionCache {
	const store = new Map<string, { value: unknown; expiresAt: number }>()
	const fn = async <T>(
		key: string,
		loader: () => Promise<T> | T,
		options?: { ttlMs?: number }
	): Promise<T> => {
		const hit = fn.get<T>(key)
		if (hit !== undefined) return hit
		const value = await loader()
		fn.set(key, value, options)
		return value
	}
	fn.get = <T>(key: string): T | undefined => {
		const entry = store.get(key)
		if (!entry) return undefined
		if (entry.expiresAt <= clock()) {
			store.delete(key)
			return undefined
		}
		return entry.value as T
	}
	fn.set = <T>(key: string, value: T, options?: { ttlMs?: number }) => {
		const ttl = options?.ttlMs ?? defaultTtlMs
		store.set(key, { value, expiresAt: clock() + ttl })
	}
	fn.invalidate = (key: string) => {
		store.delete(key)
	}
	fn.clear = () => {
		store.clear()
	}
	fn.size = () => store.size
	return fn
}

async function* fakePaginate<TPage, TCursor>(
	fetchPage: (cursor: TCursor | undefined) => Promise<TPage>,
	getNext: (page: TPage) => TCursor | null | undefined,
	options?: {
		maxPages?: number | undefined
		signal?: AbortSignal | undefined
	}
): AsyncGenerator<TPage, void, undefined> {
	const maxPages = options?.maxPages ?? 100
	let cursor: TCursor | undefined
	for (let i = 0; i < maxPages; i++) {
		options?.signal?.throwIfAborted()
		const page = await fetchPage(cursor)
		yield page
		const next = getNext(page)
		if (next === null || next === undefined) return
		cursor = next
	}
}

describe('multi-endpoint API rowSource and hanzio/api-wrapper interop', () => {
	type ApiUser = {
		id: string
		tenantId: string
		name: string
		team: 'enterprise' | 'growth'
		planId: string
		createdAt: Date
	}
	type ApiPlan = {
		id: string
		tier: 'pro' | 'starter'
	}
	type ApiDeal = {
		id: string
		tenantId: string
		ownerId: string
		amount: number
		stage: 'won' | 'open'
		createdAt: Date
	}
	type EnrichedDeal = ApiDeal & {
		ownerTeam: 'enterprise' | 'growth' | null
		planTier: 'pro' | 'starter' | null
	}
	type ApiTicket = {
		id: string
		tenantId: string
		assigneeId: string
		priority: 'high' | 'low'
		createdAt: Date
	}
	type EnrichedTicket = ApiTicket & {
		assigneeTeam: 'enterprise' | 'growth' | null
	}

	const dealsTable = table<EnrichedDeal>('deals')
	const ticketsTable = table<EnrichedTicket>('tickets')
	const usersTable = table<ApiUser>('users')

	const dealsDataset = defineDataset({
		key: 'deals',
		label: 'Deals',
		description: 'CRM deals combined with users and plans.',
		from: dealsTable,
		tenantColumn: dealsTable.col('tenantId'),
		time: {
			created: { column: dealsTable.col('createdAt'), label: 'Created' }
		},
		measures: {
			deals: measure.count({ label: 'Deals' }),
			pipeline: measure.sum(dealsTable.col('amount'), { label: 'Pipeline' })
		},
		dimensions: {
			stage: dimension.enum(dealsTable.col('stage'), {
				label: 'Stage',
				labels: { won: 'Won', open: 'Open' }
			}),
			ownerTeam: dimension.enum(dealsTable.col('ownerTeam'), {
				label: 'Owner team',
				labels: { enterprise: 'Enterprise', growth: 'Growth' },
				empty: 'Unassigned'
			}),
			planTier: dimension.enum(dealsTable.col('planTier'), {
				label: 'Plan tier',
				labels: { pro: 'Pro', starter: 'Starter' },
				empty: 'None'
			})
		}
	})

	const ticketsDataset = defineDataset({
		key: 'tickets',
		label: 'Tickets',
		description: 'Support tickets combined with users.',
		from: ticketsTable,
		tenantColumn: ticketsTable.col('tenantId'),
		time: {
			created: { column: ticketsTable.col('createdAt'), label: 'Created' }
		},
		measures: {
			tickets: measure.count({ label: 'Tickets' }),
			highPriority: measure.count({
				label: 'High priority',
				where: eq(ticketsTable.col('priority'), 'high')
			})
		},
		dimensions: {
			assigneeTeam: dimension.enum(ticketsTable.col('assigneeTeam'), {
				label: 'Assignee team',
				labels: { enterprise: 'Enterprise', growth: 'Growth' },
				empty: 'Unassigned'
			})
		}
	})

	const usersDataset = defineDataset({
		key: 'users',
		label: 'Users',
		description: 'CRM users.',
		from: usersTable,
		tenantColumn: usersTable.col('tenantId'),
		time: {
			created: { column: usersTable.col('createdAt'), label: 'Created' }
		},
		measures: {
			users: measure.count({ label: 'Users' })
		},
		dimensions: {
			team: dimension.enum(usersTable.col('team'), {
				label: 'Team',
				labels: { enterprise: 'Enterprise', growth: 'Growth' }
			})
		}
	})

	const fixtureUsers: ApiUser[] = [
		{
			id: 'u1',
			tenantId: 'A',
			name: 'Alice',
			team: 'enterprise',
			planId: 'p1',
			createdAt: new Date('2026-10-01T00:00:00Z')
		},
		{
			id: 'u2',
			tenantId: 'A',
			name: 'Bob',
			team: 'growth',
			planId: 'p2',
			createdAt: new Date('2026-10-02T00:00:00Z')
		},
		{
			id: 'u3',
			tenantId: 'B',
			name: 'Cara',
			team: 'enterprise',
			planId: 'p1',
			createdAt: new Date('2026-10-03T00:00:00Z')
		}
	]
	const fixturePlans: ApiPlan[] = [
		{ id: 'p1', tier: 'pro' },
		{ id: 'p2', tier: 'starter' }
	]
	const fixtureDeals: ApiDeal[] = [
		{
			id: 'd1',
			tenantId: 'A',
			ownerId: 'u1',
			amount: 1000,
			stage: 'won',
			createdAt: new Date('2026-10-04T12:00:00Z')
		},
		{
			id: 'd2',
			tenantId: 'A',
			ownerId: 'u2',
			amount: 400,
			stage: 'open',
			createdAt: new Date('2026-10-05T12:00:00Z')
		},
		{
			id: 'd3',
			tenantId: 'A',
			ownerId: 'u1',
			amount: 600,
			stage: 'won',
			createdAt: new Date('2026-09-20T12:00:00Z')
		},
		{
			id: 'd4',
			tenantId: 'B',
			ownerId: 'u3',
			amount: 900,
			stage: 'won',
			createdAt: new Date('2026-10-05T12:00:00Z')
		}
	]
	const fixtureTickets: ApiTicket[] = [
		{
			id: 't1',
			tenantId: 'A',
			assigneeId: 'u1',
			priority: 'high',
			createdAt: new Date('2026-10-04T09:00:00Z')
		},
		{
			id: 't2',
			tenantId: 'A',
			assigneeId: 'u2',
			priority: 'low',
			createdAt: new Date('2026-10-06T09:00:00Z')
		},
		{
			id: 't3',
			tenantId: 'B',
			assigneeId: 'u3',
			priority: 'high',
			createdAt: new Date('2026-10-06T09:00:00Z')
		}
	]

	test('shares resources across tables, datasets, derived resources and dashboard widgets without duplicate endpoint hits', async () => {
		const calls: string[] = []
		const clientCreations: string[] = []

		const createFakeClient = (tenantId: string) => {
			clientCreations.push(tenantId)
			return {
				listUsers: async (_opts?: { signal?: AbortSignal | undefined }) => {
					calls.push(`users:${tenantId}`)
					return hanzioResponse(
						fixtureUsers.filter((u) => u.tenantId === tenantId)
					)
				},
				listPlans: async (_opts?: { signal?: AbortSignal | undefined }) => {
					calls.push('plans:global')
					return hanzioResponse(fixturePlans)
				},
				listDeals: async (opts?: {
					reqQuery?: {
						cursor?: number | undefined
						from?: string | undefined
						to?: string | undefined
					}
					signal?: AbortSignal | undefined
				}) => {
					const cursor = opts?.reqQuery?.cursor ?? 0
					calls.push(`deals:${tenantId}:p${cursor}`)
					const matching = fixtureDeals.filter((d) => {
						if (d.tenantId !== tenantId) return false
						if (
							opts?.reqQuery?.from &&
							d.createdAt < new Date(opts.reqQuery.from)
						) {
							return false
						}
						if (
							opts?.reqQuery?.to &&
							d.createdAt >= new Date(opts.reqQuery.to)
						) {
							return false
						}
						return true
					})
					const pageSize = 2
					const items = matching.slice(cursor, cursor + pageSize)
					const nextCursor =
						cursor + pageSize < matching.length ? cursor + pageSize : null
					return hanzioResponse({ items, nextCursor })
				},
				safe: {
					listTickets: async (_opts?: {
						signal?: AbortSignal | undefined
					}): Promise<SafeResultLike<HanzioResponse<ApiTicket[]>>> => {
						calls.push(`tickets:${tenantId}`)
						return {
							ok: true,
							data: hanzioResponse(
								fixtureTickets.filter((t) => t.tenantId === tenantId)
							)
						}
					}
				}
			}
		}

		const crm = rowSource({
			schema: {
				deals: dealsTable,
				tickets: ticketsTable,
				users: usersTable
			},
			client: ({ tenant }) => createFakeClient(String(tenant)),
			resources: {
				// Auto-unwraps HanzioResponse<ApiUser[]> directly!
				users: ({ client, signal }) => client.listUsers({ signal }),
				// Derived resource depending on `users`
				userById: async ({ resource }) => {
					const users = await resource<ApiUser[]>('users')
					return new Map(users.map((u) => [u.id, u]))
				},
				// Global reference data cached across tenants
				plans: {
					scope: 'global',
					ttlMs: 60_000,
					load: ({ client, signal }) => client.listPlans({ signal })
				}
			},
			tables: {
				users: {
					key: 'all',
					load: ({ resource }) => resource('users')
				},
				deals: {
					rangeColumn: 'createdAt',
					load: async ({ client, filter, resource, signal }) => {
						const range = filter.range('createdAt')
						const [rawDeals, userById, plans] = await Promise.all([
							collectPages(
								fakePaginate(
									(cursor: number | undefined) =>
										client.listDeals({
											reqQuery: {
												cursor,
												from: range?.from?.toISOString(),
												to: range?.to?.toISOString()
											},
											signal
										}),
									(res) => res.data.nextCursor,
									{ signal }
								),
								(res) => res.data.items,
								{ signal }
							),
							resource('userById'),
							resource('plans')
						])
						const planById = new Map(plans.map((p) => [p.id, p]))
						return rawDeals.map((d) => {
							const user = userById.get(d.ownerId)
							return {
								...d,
								ownerTeam: user?.team ?? null,
								planTier: user
									? (planById.get(user.planId)?.tier ?? null)
									: null
							}
						})
					}
				},
				tickets: {
					key: 'all',
					load: async ({ client, resource, signal }) => {
						const [rawTickets, userById] = await Promise.all([
							unwrap(client.safe.listTickets({ signal })),
							resource('userById')
						])
						return rawTickets.map((t) => ({
							...t,
							assigneeTeam: userById.get(t.assigneeId)?.team ?? null
						}))
					}
				}
			}
		})

		const analytics = createAnalytics({
			datasets: [dealsDataset, ticketsDataset, usersDataset],
			sources: { main: crm },
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		// Run a 5-widget dashboard across ALL 3 datasets in one batch (without TTL on users/deals/tickets!).
		const period = { from: '2026-10-01', to: '2026-10-07' } as const
		const { results } = await queryBatch(
			analytics,
			{
				dealsKpi: {
					dataset: 'deals',
					measures: ['deals', 'pipeline'],
					period
				},
				dealsByTeam: {
					dataset: 'deals',
					measures: ['pipeline'],
					groupBy: ['ownerTeam', 'planTier'],
					period: { from: '2026-09-15', to: '2026-10-07' }
				},
				ticketsByTeam: {
					dataset: 'tickets',
					measures: ['tickets', 'highPriority'],
					groupBy: ['assigneeTeam'],
					period
				},
				activeUsers: {
					dataset: 'users',
					measures: ['users'],
					period
				},
				usersByTeam: {
					dataset: 'users',
					measures: ['users'],
					groupBy: ['team'],
					period
				}
			},
			{ tenantId: 'A' }
		)

		// Per-tenant client was created once; `GET /users` was hit ONCE across all 5 widgets!
		expect(clientCreations).toEqual(['A'])
		expect(calls.filter((c) => c === 'users:A')).toHaveLength(1)
		expect(calls.filter((c) => c === 'plans:global')).toHaveLength(1)
		expect(calls.filter((c) => c === 'tickets:A')).toHaveLength(1)
		// Both deals widgets coalesced into ONE paginated range [Sep 15, Oct 8) (3 deals = 2 pages)!
		expect(calls.filter((c) => c.startsWith('deals:A:'))).toEqual([
			'deals:A:p0',
			'deals:A:p2'
		])

		expect(results.dealsKpi?.totals).toEqual({ deals: 2, pipeline: 1400 })
		expect(results.dealsByTeam?.totals).toEqual({ pipeline: 2000 })
		expect(results.dealsByTeam?.rows).toEqual([
			{
				ownerTeam: { key: 'enterprise', label: 'Enterprise' },
				planTier: { key: 'pro', label: 'Pro' },
				pipeline: 1600
			},
			{
				ownerTeam: { key: 'growth', label: 'Growth' },
				planTier: { key: 'starter', label: 'Starter' },
				pipeline: 400
			}
		])
		expect(results.ticketsByTeam?.totals).toEqual({
			tickets: 2,
			highPriority: 1
		})
		expect(results.activeUsers?.totals).toEqual({ users: 2 })
		expect(results.usersByTeam?.rows).toHaveLength(2)

		// Also verify createMetricRegistry shares the batch across metrics on different datasets!
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'deals.pipeline',
					kind: 'kpi',
					description: 'Pipeline',
					query: () => ({ dataset: 'deals', measures: ['pipeline'] }),
					shape: (r) => presentKpi(r, 'pipeline')
				}),
				defineMetric({
					key: 'tickets.byTeam',
					kind: 'leaderboard',
					description: 'Tickets by team',
					query: () => ({
						dataset: 'tickets',
						measures: ['tickets'],
						groupBy: ['assigneeTeam']
					}),
					shape: (r) =>
						presentLeaderboard(r, { by: 'assigneeTeam', measure: 'tickets' })
				}),
				defineMetric({
					key: 'users.total',
					kind: 'kpi',
					description: 'Total users',
					query: () => ({ dataset: 'users', measures: ['users'] }),
					shape: (r) => presentKpi(r, 'users')
				})
			]
		})

		calls.length = 0
		const outputs = new Map<string, unknown>()
		for await (const chunk of registry.run(
			{
				period,
				metrics: [
					{ key: 'deals.pipeline' },
					{ key: 'tickets.byTeam' },
					{ key: 'users.total' }
				]
			},
			{ tenantId: 'B' }
		)) {
			if (chunk.result) outputs.set(chunk.key, chunk.result.current)
		}
		expect(
			(outputs.get('deals.pipeline') as { value: number } | undefined)?.value
		).toBe(900)
		expect(
			(outputs.get('users.total') as { value: number } | undefined)?.value
		).toBe(1)
		// Tenant B hit users:B once, tickets:B once, deals:B once, and REUSED global plans (0 calls)!
		expect(calls.filter((c) => c === 'users:B')).toHaveLength(1)
		expect(calls.filter((c) => c === 'plans:global')).toHaveLength(0)
	})

	test('propagates tenant to root, joined and EXISTS tables and isolates per-tenant clients and caches', async () => {
		const seen: Array<{
			table: string
			tenant: unknown
			clientTenant: unknown
		}> = []
		const clientCalls: unknown[] = []

		const source = rowSource({
			client: ({ tenant }) => {
				clientCalls.push(tenant)
				return { tenant }
			},
			ttlMs: 60_000,
			tables: {
				orders: ({ tenant, client }) => {
					seen.push({ table: 'orders', tenant, clientTenant: client.tenant })
					return tables.orders.filter((o) => o.tenantId === tenant)
				},
				regions: ({ tenant, client }) => {
					seen.push({ table: 'regions', tenant, clientTenant: client.tenant })
					return tables.regions.filter((r) => r.tenantId === tenant)
				},
				refunds: ({ tenant, client }) => {
					seen.push({ table: 'refunds', tenant, clientTenant: client.tenant })
					const tenantOrderIds = new Set(
						tables.orders.filter((o) => o.tenantId === tenant).map((o) => o.id)
					)
					return tables.refunds.filter((r) => tenantOrderIds.has(r.orderId))
				}
			}
		})

		const analytics = analyticsOn(source)
		const q = {
			dataset: 'orders' as const,
			measures: ['orders', 'refunded'] as const,
			groupBy: ['region'] as const,
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}

		const resA = await analytics.query(q, { tenantId: 'A' })
		expect(clientCalls).toEqual(['A'])
		expect(seen).toEqual([
			{ table: 'orders', tenant: 'A', clientTenant: 'A' },
			{ table: 'regions', tenant: 'A', clientTenant: 'A' },
			{ table: 'refunds', tenant: 'A', clientTenant: 'A' }
		])

		// Second call for tenant A hits TTL cache (0 loader calls).
		seen.length = 0
		const resA2 = await analytics.query(q, { tenantId: 'A' })
		expect(seen).toEqual([])
		expect(resA2.totals).toEqual(resA.totals)

		// Tenant B runs independently with tenant B's client and isolated rows.
		const resB = await analytics.query(q, { tenantId: 'B' })
		expect(clientCalls).toEqual(['A', 'B'])
		expect(
			seen.every((entry) => entry.tenant === 'B' && entry.clientTenant === 'B')
		).toBe(true)
		expect(resB.rows.some((r) => r.region.key === 'east')).toBe(true)
		expect(resB.rows.some((r) => r.region.key === 'north')).toBe(false)
	})

	test('interoperates with hanzio/api-wrapper ActionCache, safe results, unwrap, collectPages and transitive invalidation', async () => {
		let nowMs = 1_000_000
		const apiCache = createFakeActionCache(30_000, () => nowMs)
		// Unrelated app entry stored in the same api.cache must never be touched by measurr!
		apiCache.set('app:profile', { ok: true })

		let usersHits = 0
		let dealsHits = 0
		let shouldFail = false

		const api = {
			cache: apiCache,
			listUsers: async () => {
				usersHits++
				return hanzioResponse(fixtureUsers)
			},
			safe: {
				listDeals: async (): Promise<
					SafeResultLike<HanzioResponse<ApiDeal[]>, FakeHanzioApiError>
				> => {
					dealsHits++
					if (shouldFail) {
						return {
							ok: false,
							error: new FakeHanzioApiError('Upstream 503', 503, 'listDeals')
						}
					}
					return { ok: true, data: hanzioResponse(fixtureDeals) }
				}
			}
		}

		const source = rowSource({
			client: api,
			cache: api.cache,
			resources: {
				users: ({ client }) => client.listUsers(),
				userMap: async ({ resource }) => {
					const list = await resource<ApiUser[]>('users')
					return new Map(list.map((u) => [u.id, u]))
				}
			},
			tables: {
				deals: {
					key: 'all',
					load: async ({ client, resource }) => {
						const [deals, map] = await Promise.all([
							unwrap(client.safe.listDeals()),
							resource('userMap')
						])
						return deals.map((d) => ({
							...d,
							ownerTeam: map.get(d.ownerId)?.team ?? null,
							planTier: null
						}))
					}
				},
				users: {
					key: 'all',
					load: ({ resource }) => resource('users')
				}
			}
		})

		const analytics = createAnalytics({
			datasets: [dealsDataset, usersDataset],
			sources: { main: source },
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		const qDeals = {
			dataset: 'deals' as const,
			measures: ['deals', 'pipeline'] as const,
			period: { all: true } as const
		}

		// First load populates api.cache (callable ActionCache must NOT be invoked as a factory!).
		const first = await analytics.query(qDeals, { tenantId: 'A' })
		expect(first.totals).toEqual({ deals: 3, pipeline: 2000 })
		expect(usersHits).toBe(1)
		expect(dealsHits).toBe(1)

		// Second call hits api.cache -> 0 endpoint calls.
		await analytics.query(qDeals, { tenantId: 'A' })
		expect(usersHits).toBe(1)
		expect(dealsHits).toBe(1)

		// Also populate tenant B.
		await analytics.query(qDeals, { tenantId: 'B' })
		expect(usersHits).toBe(2)
		expect(dealsHits).toBe(2)

		// Transitive invalidation on `{ resource: 'users', tenant: 'A' }` evicts users, userMap AND deals for tenant A,
		// while keeping tenant B AND unrelated `app:profile` cached!
		source.invalidate({ resource: 'users', tenant: 'A' })
		expect(apiCache.get<{ ok: boolean }>('app:profile')).toEqual({ ok: true })

		// Tenant B is still cached!
		await analytics.query(qDeals, { tenantId: 'B' })
		expect(usersHits).toBe(2)
		expect(dealsHits).toBe(2)

		// Tenant A reloads both users and deals because deals depended transitively on users via userMap!
		await analytics.query(qDeals, { tenantId: 'A' })
		expect(usersHits).toBe(3)
		expect(dealsHits).toBe(3)

		// `bypassCache: true` refreshes once within a batch and writes fresh data back.
		await analytics.query(qDeals, { tenantId: 'A' }, { bypassCache: true })
		expect(usersHits).toBe(4)
		expect(dealsHits).toBe(4)
		await analytics.query(qDeals, { tenantId: 'A' })
		expect(usersHits).toBe(4)
		expect(dealsHits).toBe(4)

		// Failed `api.safe.*` result propagates exact ApiError subclass and is NOT cached!
		source.clear()
		expect(apiCache.get<{ ok: boolean }>('app:profile')).toEqual({ ok: true })
		shouldFail = true
		let caught: unknown
		try {
			await analytics.query(qDeals, { tenantId: 'A' })
		} catch (err) {
			caught = err
		}
		expect(caught).toBeInstanceOf(FakeHanzioApiError)
		expect((caught as FakeHanzioApiError).statusCode).toBe(503)

		// Next retry succeeds cleanly.
		shouldFail = false
		const recovered = await analytics.query(qDeals, { tenantId: 'A' })
		expect(recovered.totals).toEqual({ deals: 3, pipeline: 2000 })

		// External cache TTL expiry triggers refresh cleanly.
		nowMs += 31_000
		const hitsBeforeExpiry = dealsHits
		await analytics.query(qDeals, { tenantId: 'A' })
		expect(dealsHits).toBe(hitsBeforeExpiry + 1)

		// Direct unit checks for `unwrap` and `collectPages`.
		expect(
			await unwrap(
				Promise.resolve(hanzioResponse({ items: [1, 2] })),
				(d) => d.items
			)
		).toEqual([1, 2])
		expect(
			await unwrap({
				ok: true,
				data: hanzioResponse(['x', 'y'])
			} as SafeResultLike<HanzioResponse<string[]>>)
		).toEqual(['x', 'y'])
		expect(
			await collectPages(
				fakePaginate(
					async (p) => hanzioResponse(p === undefined ? [1, 2] : [3]),
					(res) => (res.data[0] === 1 ? 'next' : null)
				)
			)
		).toEqual([1, 2, 3])
		await expect(
			collectPages(
				[
					[1, 2],
					[3, 4]
				],
				{ maxRows: 3 }
			)
		).rejects.toThrow('collectPages exceeded maxRows (3)')

		const ac = new AbortController()
		ac.abort(new Error('stopped'))
		await expect(collectPages([[1, 2]], { signal: ac.signal })).rejects.toThrow(
			'stopped'
		)
	})

	test('rangeColumn coalesces overlapping/adjacent batch periods, reuses supersets, and keeps disjoint YoY tight', async () => {
		let nowMs = 1_000_000
		const fetchedRanges: Array<{
			from?: string | undefined
			to?: string | undefined
			status?: readonly unknown[] | undefined
		}> = []

		const source = rowSource({
			schema: { orders: table<Order>('orders') },
			ttlMs: 60_000,
			now: () => nowMs,
			tables: {
				orders: {
					rangeColumn: 'createdAt',
					key: 'all',
					load: ({ filter }) => {
						const range = filter.range('createdAt')
						fetchedRanges.push({
							from: range?.from?.toISOString(),
							to: range?.to?.toISOString(),
							status: filter.in('status')
						})
						return tables.orders.filter((o) => {
							if (range?.from && o.createdAt < range.from) return false
							if (range?.to && o.createdAt >= range.to) return false
							return true
						})
					}
				}
			}
		})

		const analytics = analyticsOn(source)

		// Put the NARROW 7-day PAID widget FIRST and the WIDE 30-day compareToPrevious (60-day) widget SECOND!
		// Microtask coalescing merges them into ONE 60-day call, and intersects non-range filters so `status` is not pushed!
		const { results } = await queryBatch(
			analytics,
			{
				narrow7dPaid: {
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				wide30dCompared: {
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					period: { from: '2026-09-08', to: '2026-10-07' },
					compareToPrevious: true
				}
			},
			tenantA
		)

		expect(fetchedRanges).toHaveLength(1)
		expect(fetchedRanges[0]).toEqual({
			from: '2026-08-09T00:00:00.000Z',
			to: '2026-10-08T00:00:00.000Z',
			status: undefined
		})

		// Verify exact numerical parity against memorySource!
		const baseline = analyticsOn(memorySource(tables))
		const expectedNarrow = await baseline.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)
		const expectedWide = await baseline.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				period: { from: '2026-09-08', to: '2026-10-07' },
				compareToPrevious: true
			},
			tenantA
		)
		expect(results.narrow7dPaid?.totals).toEqual(expectedNarrow.totals)
		expect(results.wide30dCompared?.totals).toEqual(expectedWide.totals)
		expect(results.wide30dCompared?.previous?.totals).toEqual(
			expectedWide.previous?.totals
		)

		// Subsequent 14-day query within TTL is answered from the cached 60-day superset -> 0 API calls!
		const mid14d = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				period: { from: '2026-09-20', to: '2026-10-03' }
			},
			tenantA
		)
		expect(fetchedRanges).toHaveLength(1)
		const expected14d = await baseline.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				period: { from: '2026-09-20', to: '2026-10-03' }
			},
			tenantA
		)
		expect(mid14d.totals).toEqual(expected14d.totals)

		// Disjoint YoY comparison (2026 vs 2025) MUST stay 2 tight 7-day calls, NOT merge a whole year!
		source.clear()
		fetchedRanges.length = 0
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYear'
			},
			tenantA
		)
		expect(fetchedRanges).toHaveLength(2)
		expect(fetchedRanges.map((r) => [r.from, r.to]).sort()).toEqual([
			['2025-10-01T00:00:00.000Z', '2025-10-08T00:00:00.000Z'],
			['2026-10-01T00:00:00.000Z', '2026-10-08T00:00:00.000Z']
		])

		// Expiry re-fetches cleanly.
		nowMs += 61_000
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)
		expect(fetchedRanges).toHaveLength(3)
	})

	test('table key: all, custom key, parameterized resources and unfiltered superset reuse', async () => {
		let usersCalls = 0
		const dealsByStageCalls: string[] = []
		let customCalls = 0
		let plainRegionsCalls = 0

		const source = rowSource({
			ttlMs: 60_000,
			resources: {
				dealsByStage: (_ctx, stage: 'won' | 'open') => {
					dealsByStageCalls.push(stage)
					return hanzioResponse(fixtureDeals.filter((d) => d.stage === stage))
				}
			},
			tables: {
				orders: {
					key: ({ filter }) => filter.eq('status') ?? 'any',
					load: () => {
						customCalls++
						return tables.orders
					}
				},
				regions: () => {
					plainRegionsCalls++
					return tables.regions
				},
				users: {
					key: 'all',
					load: async ({ resource }) => {
						usersCalls++
						// Exercise parameterized resource deduplication too.
						const [won1, won2, open] = await Promise.all([
							resource('dealsByStage', 'won'),
							resource('dealsByStage', 'won'),
							resource('dealsByStage', 'open')
						])
						expect(won1.length).toBe(won2.length)
						expect(open.length).toBe(1)
						return fixtureUsers
					}
				}
			}
		})

		const analytics = createAnalytics({
			datasets: [orders, usersDataset],
			sources: { main: source },
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		// `users` with `key: 'all'` is called once even across different filters/periods.
		await analytics.query(
			{
				dataset: 'users',
				measures: ['users'],
				filters: [{ dimension: 'team', op: 'in', values: ['enterprise'] }]
			},
			tenantA
		)
		await analytics.query(
			{
				dataset: 'users',
				measures: ['users'],
				filters: [{ dimension: 'team', op: 'in', values: ['growth'] }]
			},
			tenantA
		)
		expect(usersCalls).toBe(1)
		expect(dealsByStageCalls).toEqual(['won', 'open'])

		// Custom `key` deduplicates different periods with the same `status`, separates different statuses.
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['revenue'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
				period: { from: '2026-09-01', to: '2026-10-07' }
			},
			tenantA
		)
		expect(customCalls).toBe(1)
		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['OPEN'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)
		expect(customCalls).toBe(2)

		// Automatic unfiltered -> filtered reuse on plain table loader (`regions`).
		// Querying `regions` with `period: { all: true }` and no tenant sends `filters: []`,
		// so a subsequent join asking for `id IN [...]` reuses the cached unfiltered rows!
		const regionOnly = table<Region & { updatedAt: Date }>('regions')
		const regionsDs = defineDataset({
			key: 'regions',
			label: 'Regions',
			description: 'Regions',
			from: regionOnly,
			tenantColumn: null,
			time: {
				updated: { column: regionOnly.col('updatedAt'), label: 'Updated' }
			},
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {}
		})
		const allAnalytics = createAnalytics({
			datasets: [orders, regionsDs],
			sources: { main: source },
			tenant: () => allTenants,
			now: () => NOW
		})
		await allAnalytics.query(
			{ dataset: 'regions', measures: ['count'], period: { all: true } },
			{}
		)
		expect(plainRegionsCalls).toBe(1)
		await allAnalytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(plainRegionsCalls).toBe(1)
	})

	test('loads independent sibling LEFT JOINs in parallel waves and chained joins in order', async () => {
		type Item = {
			id: string
			tenantId: string
			userId: string
			regionId: string
			amount: number
			createdAt: Date
		}
		type User = { id: string; teamId: string; name: string }
		type Team = { id: string; label: string }
		type Reg = { id: string; name: string }

		const item = table<Item>('items')
		const user = item.leftJoin(table<User>('users'), (u) =>
			eq(u.col('id'), item.col('userId'))
		)
		const team = user.leftJoin(table<Team>('teams'), (t) =>
			eq(t.col('id'), user.col('teamId'))
		)
		const reg = item.leftJoin(table<Reg>('regions'), (r) =>
			eq(r.col('id'), item.col('regionId'))
		)

		const itemsDs = defineDataset({
			key: 'items',
			label: 'Items',
			description: 'Items with sibling and chained joins.',
			from: item,
			tenantColumn: item.col('tenantId'),
			time: { created: { column: item.col('createdAt'), label: 'Created' } },
			measures: { total: measure.sum(item.col('amount'), { label: 'Total' }) },
			dimensions: {
				team: dimension.relation({
					label: 'Team',
					key: team.col('id'),
					name: team.col('label'),
					empty: 'None'
				}),
				region: dimension.relation({
					label: 'Region',
					key: reg.col('id'),
					name: reg.col('name'),
					empty: 'None'
				})
			}
		})

		let activeJoins = 0
		let maxConcurrentJoins = 0
		let releaseBarrier: (() => void) | undefined
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve
		})
		let arrived = 0
		const waveLog: string[] = []

		const source = rowSource({
			tables: {
				items: () => [
					{
						id: 'i1',
						tenantId: 'A',
						userId: 'u1',
						regionId: 'r1',
						amount: 50,
						createdAt: new Date('2026-10-05T00:00:00Z')
					}
				],
				users: async () => {
					waveLog.push('users:start')
					activeJoins++
					maxConcurrentJoins = Math.max(maxConcurrentJoins, activeJoins)
					if (++arrived === 2) releaseBarrier?.()
					await barrier
					activeJoins--
					return [{ id: 'u1', teamId: 'tm1', name: 'Alice' }]
				},
				regions: async () => {
					waveLog.push('regions:start')
					activeJoins++
					maxConcurrentJoins = Math.max(maxConcurrentJoins, activeJoins)
					if (++arrived === 2) releaseBarrier?.()
					await barrier
					activeJoins--
					return [{ id: 'r1', name: 'Nordics' }]
				},
				teams: async ({ filter }) => {
					waveLog.push('teams:start')
					expect(filter.in('id')).toEqual(['tm1'])
					return [{ id: 'tm1', label: 'Core' }]
				}
			}
		})

		const analytics = createAnalytics({
			datasets: [itemsDs],
			sources: { main: source },
			tenant: () => 'A',
			now: () => NOW
		})

		const result = await analytics.query(
			{
				dataset: 'items',
				measures: ['total'],
				groupBy: ['team', 'region']
			},
			{}
		)

		// Both `users` and `regions` started before either finished (deadlock-free barrier proves concurrency!).
		expect(maxConcurrentJoins).toBe(2)
		expect(waveLog.slice(0, 2).sort()).toEqual(['regions:start', 'users:start'])
		expect(waveLog[2]).toBe('teams:start')
		expect(result.rows).toEqual([
			{
				team: { key: 'tm1', label: 'Core' },
				region: { key: 'r1', label: 'Nordics' },
				total: 50
			}
		])
	})

	test('detects circular resources, unknown resources, preserves abort safety and exposes typed filter helpers', async () => {
		// 1. Circular resource detection
		const cyclic = rowSource({
			resources: {
				a: ({ resource }) => resource('b'),
				b: ({ resource }) => resource('a')
			},
			tables: {
				users: ({ resource }) => resource('a') as Promise<ApiUser[]>
			}
		})
		const cyclicAnalytics = createAnalytics({
			datasets: [usersDataset],
			sources: { main: cyclic },
			tenant: () => 'A',
			now: () => NOW
		})
		await expect(
			cyclicAnalytics.query({ dataset: 'users', measures: ['users'] }, {})
		).rejects.toThrow('Circular rowSource resource dependency: a -> b -> a')

		// 2. Unknown resource
		const missing = rowSource({
			resources: {},
			tables: {
				users: ({ resource }) =>
					(resource as unknown as (k: string) => Promise<ApiUser[]>)('nope')
			}
		})
		const missingAnalytics = createAnalytics({
			datasets: [usersDataset],
			sources: { main: missing },
			tenant: () => 'A',
			now: () => NOW
		})
		await expect(
			missingAnalytics.query({ dataset: 'users', measures: ['users'] }, {})
		).rejects.toThrow('The row source has no resource nope')

		// 3. Shared resource abort safety: aborting 1 of 2 callers keeps fetch alive; aborting both cancels signal.
		let underlyingSignal: AbortSignal | undefined
		let resolveUsers: ((rows: ApiUser[]) => void) | undefined
		let onFetchStart: (() => void) | undefined
		const nextFetchStarted = () =>
			new Promise<void>((resolve) => {
				onFetchStart = resolve
			})
		let fetchCount = 0
		const sharedAbortSource = rowSource({
			resources: {
				users: ({ signal }) => {
					fetchCount++
					underlyingSignal = signal
					onFetchStart?.()
					return new Promise<ApiUser[]>((resolve, reject) => {
						resolveUsers = resolve
						signal?.addEventListener('abort', () => reject(signal.reason), {
							once: true
						})
					})
				}
			},
			tables: {
				users: ({ resource }) => resource('users')
			}
		})
		const abortAnalytics = createAnalytics({
			datasets: [usersDataset],
			sources: { main: sharedAbortSource },
			tenant: () => 'A',
			now: () => NOW
		})

		const c1 = new AbortController()
		const c2 = new AbortController()
		const started1 = nextFetchStarted()
		const p1 = abortAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{},
			{ signal: c1.signal }
		)
		const p2 = abortAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{},
			{ signal: c2.signal }
		)
		await started1
		// Let p2 also attach to the in-flight resource share before aborting c1.
		await new Promise((r) => setTimeout(r, 5))
		expect(fetchCount).toBe(1)

		c1.abort(new Error('caller 1 cancelled'))
		await expect(p1).rejects.toThrow('caller 1 cancelled')
		expect(underlyingSignal?.aborted).toBe(false)

		resolveUsers?.(fixtureUsers.filter((u) => u.tenantId === 'A'))
		const res2 = await p2
		expect(res2.totals).toEqual({ users: 2 })

		// Now abort the sole caller -> underlying signal aborts immediately.
		const c3 = new AbortController()
		const started2 = nextFetchStarted()
		const p3 = abortAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{},
			{ signal: c3.signal }
		)
		await started2
		c3.abort(new Error('all cancelled'))
		await expect(p3).rejects.toThrow('all cancelled')
		expect(underlyingSignal?.aborted).toBe(true)

		// 4. Per-tenant `cache: ({ client }) => client.cache` selector
		const cacheA = createFakeActionCache(60_000)
		const cacheB = createFakeActionCache(60_000)
		let perTenantHits = 0
		const perTenantCacheSource = rowSource({
			client: ({ tenant }) => ({
				cache: tenant === 'A' ? cacheA : cacheB,
				listUsers: async () => {
					perTenantHits++
					return hanzioResponse(
						fixtureUsers.filter((u) => u.tenantId === tenant)
					)
				}
			}),
			cache: ({ client }) => client.cache,
			resources: {
				users: ({ client }) => client.listUsers()
			},
			tables: {
				users: { key: 'all', load: ({ resource }) => resource('users') }
			}
		})
		const perTenantAnalytics = createAnalytics({
			datasets: [usersDataset],
			sources: { main: perTenantCacheSource },
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})
		await perTenantAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{ tenantId: 'A' }
		)
		await perTenantAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{ tenantId: 'A' }
		)
		expect(perTenantHits).toBe(1)
		expect(cacheA.size()).toBeGreaterThan(0)
		expect(cacheB.size()).toBe(0)
		await perTenantAnalytics.query(
			{ dataset: 'users', measures: ['users'], period: { all: true } },
			{ tenantId: 'B' }
		)
		expect(perTenantHits).toBe(2)
		expect(cacheB.size()).toBeGreaterThan(0)
		perTenantCacheSource.invalidate({ tenant: 'A' })
		expect(cacheA.size()).toBe(0)
		expect(cacheB.size()).toBeGreaterThan(0)

		// 5. Filter helper (`eq`, `in`, `range`, `all`)
		let captured:
			| {
					tenantEq: unknown
					statusIn: unknown
					createdRange: unknown
					allCreated: number
			  }
			| undefined
		const filterSource = rowSource({
			schema: { orders: table<Order>('orders') },
			tables: {
				orders: ({ filter }) => {
					captured = {
						tenantEq: filter.eq('tenantId'),
						statusIn: filter.in('status'),
						createdRange: filter.range('createdAt'),
						allCreated: filter.all('createdAt').length
					}
					return []
				}
			}
		})
		const filterAnalytics = analyticsOn(filterSource)
		await filterAnalytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID', 'OPEN'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			tenantA
		)
		expect(captured).toBeDefined()
		expect(captured as unknown).toEqual({
			tenantEq: 'A',
			statusIn: ['PAID', 'OPEN'],
			createdRange: {
				from: new Date('2026-10-01T00:00:00Z'),
				fromInclusive: true,
				to: new Date('2026-10-08T00:00:00Z'),
				toInclusive: false
			},
			allCreated: 2
		})
	})
})

describe('row source caching', () => {
	const period = { from: '2026-10-01', to: '2026-10-07' } as const

	/** The statements a query runs, captured once to replay against a source with chosen batches. */
	async function statementsOf(
		query: Parameters<ReturnType<typeof analyticsOn>['query']>[0],
		ctx: { tenantId: string } = tenantA
	): Promise<CompiledStatement[]> {
		const compiled: CompiledStatement[] = []
		const inner = memorySource(tables)
		const capture: AnalyticsSource = {
			dialect: inner.dialect,
			execute: (statement, options) => {
				compiled.push(statement)
				return inner.execute(statement, options)
			}
		}
		await analyticsOn(capture).query(query, ctx)
		return compiled
	}

	async function maintenanceStatementsOf(
		query: Parameters<ReturnType<typeof maintenanceAnalytics>['query']>[0]
	): Promise<CompiledStatement[]> {
		const compiled: CompiledStatement[] = []
		const inner = memorySource(tables)
		await maintenanceAnalytics({
			dialect: inner.dialect,
			execute: (statement, options) => {
				compiled.push(statement)
				return inner.execute(statement, options)
			}
		}).query(query, {})
		return compiled
	}
	const maintenanceAnalytics = (source: AnalyticsSource) =>
		createAnalytics({
			datasets: [maintenance],
			sources: { main: source },
			tenant: () => allTenants,
			now: () => NOW
		})

	/** Runs every statement on `source`, one after another, in `batch`. */
	async function replay(
		source: AnalyticsSource,
		statements: readonly CompiledStatement[],
		batch: object = {}
	): Promise<(readonly Record<string, unknown>[])[]> {
		const results: (readonly Record<string, unknown>[])[] = []
		for (const statement of statements) {
			results.push(await source.execute(statement, { batch, tenant: 'A' }))
		}
		return results
	}

	/** A loader result that waits until `open()` is called. */
	function gate() {
		let open = () => {}
		const opened = new Promise<void>((resolve) => {
			open = resolve
		})
		return { opened, open }
	}

	/** Only the columns asked for, as an API with field selection returns them. */
	const project = (rows: readonly object[], columns: readonly string[]) =>
		rows.map((row) =>
			Object.fromEntries(
				columns.map((col) => [col, (row as Record<string, unknown>)[col]])
			)
		)

	const counts = () => new Map<string, number>()
	const bump = (calls: Map<string, number>, key: string) =>
		calls.set(key, (calls.get(key) ?? 0) + 1)

	test('a batch reuses the rows it loaded; another batch loads them again', async () => {
		let calls = 0
		const source = rowSource({
			load: ({ table }) => {
				calls++
				return tables[table as keyof Tables]
			}
		})
		const statements = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period
		})
		const batch = {}
		await replay(source, statements, batch)
		await replay(source, statements, batch)
		expect(calls).toBe(statements.length)
		await replay(source, statements, {})
		expect(calls).toBe(2 * statements.length)
	})

	test('a batch reuses a resource that tables loaded one after another', async () => {
		let refCalls = 0
		const source = rowSource({
			resources: {
				ref: () => {
					refCalls++
					return [1]
				}
			},
			tables: {
				orders: async ({ resource }) => {
					await resource('ref')
					return tables.orders
				},
				regions: async ({ resource }) => {
					await resource('ref')
					return tables.regions
				}
			}
		})
		const statements = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			groupBy: ['region'],
			period
		})
		await replay(source, statements)
		expect(refCalls).toBe(1)
		await replay(source, statements)
		expect(refCalls).toBe(2)
	})

	test('rows cached without a column the next statement reads are loaded again', async () => {
		const calls: (readonly string[])[] = []
		const source = rowSource({
			ttlMs: 60_000,
			load: ({ table, columns }) => {
				calls.push(columns)
				return project(tables[table as keyof Tables], columns)
			}
		})
		const [countOnly] = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period
		})
		const [revenue] = await statementsOf({
			dataset: 'orders',
			measures: ['revenue'],
			period
		})
		const batch = {}
		await replay(source, [countOnly as CompiledStatement], batch)
		const [rows] = await replay(source, [revenue as CompiledStatement], batch)
		const [expected] = await replay(memorySource(tables), [
			revenue as CompiledStatement
		])
		expect(calls).toHaveLength(2)
		expect(calls[1]).toContain('amount')
		expect(rows).toEqual(expected as readonly Record<string, unknown>[])
	})

	test('a filtered load shares an unfiltered load in flight', async () => {
		let calls = 0
		const { opened, open } = gate()
		const source = rowSource({
			load: async ({ table }) => {
				calls++
				await opened
				return tables[table as keyof Tables]
			}
		})
		const [byKind] = await maintenanceStatementsOf({
			dataset: 'maintenance',
			measures: ['cases'],
			groupBy: ['kind'],
			period: { all: true }
		})
		const [repairs] = await maintenanceStatementsOf({
			dataset: 'maintenance',
			measures: ['cases'],
			filters: [{ dimension: 'kind', op: 'in', values: ['REPAIR'] }],
			period: { all: true }
		})
		const running = Promise.all([
			source.execute(byKind as CompiledStatement, { batch: {} }),
			source.execute(repairs as CompiledStatement, { batch: {} })
		])
		open()
		const [, repairRows] = await running
		expect(calls).toBe(1)
		expect(repairRows).toEqual(
			await memorySource(tables).execute(repairs as CompiledStatement)
		)
	})

	test('a load in flight with fewer columns does not answer a statement that reads more', async () => {
		const calls: (readonly string[])[] = []
		const { opened, open } = gate()
		const source = rowSource({
			load: async ({ table, columns }) => {
				calls.push(columns)
				await opened
				return project(tables[table as keyof Tables], columns)
			}
		})
		const [countOnly] = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period
		})
		const [revenue] = await statementsOf({
			dataset: 'orders',
			measures: ['revenue'],
			period
		})
		const running = Promise.all([
			source.execute(countOnly as CompiledStatement, {
				batch: {},
				tenant: 'A'
			}),
			source.execute(revenue as CompiledStatement, { batch: {}, tenant: 'A' })
		])
		open()
		const [, revenueRows] = await running
		expect(calls).toHaveLength(2)
		expect(revenueRows).toEqual(
			await memorySource(tables).execute(revenue as CompiledStatement)
		)
	})

	test('a range load in flight answers a narrower range asked later', async () => {
		let calls = 0
		const { opened, open } = gate()
		const source = rowSource({
			tables: {
				orders: {
					rangeColumn: 'createdAt',
					load: async () => {
						calls++
						await opened
						return tables.orders
					}
				}
			}
		})
		const [wide] = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period: { from: '2026-09-01', to: '2026-10-07' }
		})
		const [narrow] = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period
		})
		const wideRun = source.execute(wide as CompiledStatement, {
			batch: {},
			tenant: 'A'
		})
		await Bun.sleep(1)
		expect(calls).toBe(1)
		const narrowRun = source.execute(narrow as CompiledStatement, {
			batch: {},
			tenant: 'A'
		})
		await Bun.sleep(1)
		open()
		const [, narrowRows] = await Promise.all([wideRun, narrowRun])
		expect(calls).toBe(1)
		expect(narrowRows).toEqual(
			await memorySource(tables).execute(narrow as CompiledStatement)
		)
	})

	test('the statements of one query for its top groups and the previous period load one range', async () => {
		const ranges: unknown[] = []
		const source = rowSource({
			tables: {
				orders: {
					rangeColumn: 'createdAt',
					load: ({ filter }) => {
						ranges.push(filter.range('createdAt'))
						return tables.orders
					}
				},
				regions: () => tables.regions
			}
		})
		const result = await analyticsOn(source).query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['region'],
				period,
				compareToPrevious: true,
				limit: 2
			},
			tenantA
		)
		expect(ranges).toHaveLength(1)
		const expected = await analyticsOn(memorySource(tables)).query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['region'],
				period,
				compareToPrevious: true,
				limit: 2
			},
			tenantA
		)
		expect(result.rows).toEqual(expected.rows)
	})

	test('invalidating a table drops it from every batch, and only that table', async () => {
		const calls = counts()
		const source = rowSource({
			load: ({ table }) => {
				bump(calls, table)
				return tables[table as keyof Tables]
			}
		})
		const statements = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			groupBy: ['region'],
			period
		})
		const batch = {}
		await replay(source, statements, batch)
		source.invalidate({ table: 'regions' })
		await replay(source, statements, batch)
		expect(calls).toEqual(
			new Map([
				['orders', 1],
				['regions', 2]
			])
		)
		source.invalidate({ table: 'orders', tenant: 'B' })
		await replay(source, statements, batch)
		expect(calls.get('orders')).toBe(1)
	})

	test('rows loaded while their table is invalidated are not cached', async () => {
		let calls = 0
		let release = gate()
		const source = rowSource({
			ttlMs: 60_000,
			load: async ({ table }) => {
				calls++
				await release.opened
				return tables[table as keyof Tables]
			}
		})
		const statements = await statementsOf({
			dataset: 'orders',
			measures: ['orders'],
			period
		})
		const running = replay(source, statements)
		await Bun.sleep(1)
		source.invalidate({ table: 'orders' })
		release.open()
		await running
		release = gate()
		release.open()
		await replay(source, statements)
		expect(calls).toBe(2)
		// Without an invalidation the next query is answered from the cache.
		await replay(source, statements)
		expect(calls).toBe(2)
	})
})
