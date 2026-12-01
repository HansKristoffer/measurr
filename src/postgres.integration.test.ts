/**
 * Runs the example dataset against a real Postgres. Set ANALYTICS_TEST_DATABASE_URL to a
 * throwaway database (it creates and drops its own tables), for example:
 *
 *   ANALYTICS_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun test
 *
 * Not DATABASE_URL: Bun loads `.env` files, and that name may point at a real database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import {
	AnalyticsError,
	AnalyticsResultSchema,
	allRows,
	allTenants,
	caseWhen,
	createAnalytics,
	defineDataset,
	defineRollup,
	dimension,
	eq,
	gte,
	hierarchySets,
	mapColumn,
	measure,
	mixedCurrency,
	rowColumn,
	table,
	withRollups
} from './index.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type Order,
	type RegionId,
	maintenance,
	orderBook,
	orders,
	sales
} from './fixtures/orders.js'
import { orderMetrics } from './fixtures/metrics.js'
import { queryBatch } from './handler.js'
import { createMetricRegistry } from './metrics.js'
import { toTimeseries } from './shapes.js'
import { assertDatasetContract, assertRollupParity } from './testing.js'

const url = process.env.ANALYTICS_TEST_DATABASE_URL
const NOW = new Date('2026-10-07T10:00:00Z')

const SCHEMA = `
DROP TABLE IF EXISTS refunds, order_tags, tags, orders, regions, maintenance;
CREATE TABLE regions ("id" text PRIMARY KEY, "tenantId" text NOT NULL, "name" text NOT NULL);
CREATE TABLE tags ("id" text PRIMARY KEY, "tenantId" text NOT NULL, "name" text NOT NULL);
CREATE TABLE orders (
	"id" text PRIMARY KEY,
	"tenantId" text NOT NULL,
	"customerId" text NOT NULL,
	"status" text NOT NULL,
	"amount" integer NOT NULL,
	"cost" integer NOT NULL DEFAULT 0,
	"rating" integer,
	"regionId" text REFERENCES regions,
	"isTest" boolean NOT NULL DEFAULT false,
	"createdAt" timestamp(3) NOT NULL,
	"shippedAt" timestamp(3),
	"metadata" jsonb
);
CREATE TABLE order_tags ("orderId" text REFERENCES orders, "tagId" text REFERENCES tags);
CREATE TABLE refunds ("id" text PRIMARY KEY, "orderId" text REFERENCES orders, "createdAt" timestamp(3) NOT NULL);
CREATE TABLE maintenance (
	"id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"technician" text,
	"cost" integer NOT NULL,
	"createdAt" timestamp(3) NOT NULL
);
`

type SeedOrder = [
	id: string,
	tenant: string,
	customer: string,
	status: string,
	amount: number,
	rating: number | null,
	region: string | null,
	createdAt: string,
	isTest?: boolean
]

// Timestamps are UTC, stored without a zone the way Prisma stores DateTime.
const ORDERS: SeedOrder[] = [
	// 00:30 on 2 October in Auckland, still 1 October in UTC.
	['o1', 'A', 'c1', 'PAID', 50, 5, 'north', '2026-10-01 11:30:00'],
	['o2', 'A', 'c1', 'PAID', 150, 4, 'north', '2026-10-02 08:00:00'],
	['o3', 'A', 'c2', 'OPEN', 1500, null, null, '2026-10-03 23:30:00'],
	['o4', 'A', 'c3', 'REFUNDED', 200, 2, 'south', '2026-09-20 12:00:00'],
	// In the previous 30 days.
	['o5', 'A', 'c4', 'PAID', 80, 3, 'south', '2026-08-20 12:00:00'],
	// A test order, excluded by the scope.
	['o6', 'A', 'c1', 'PAID', 999, 5, 'north', '2026-10-04 10:00:00', true],
	// Another tenant.
	['b1', 'B', 'c9', 'PAID', 70, 1, 'east', '2026-10-02 08:00:00'],
	['b2', 'B', 'c9', 'OPEN', 70, 1, 'east', '2026-10-02 09:00:00']
]

describe.skipIf(!url)('postgres integration', () => {
	const sql = new SQL(url ?? '')
	const source = {
		dialect: postgresDialect({ timestamps: 'utc' }),
		execute: ({ text, values }: { text: string; values: readonly unknown[] }) =>
			sql.unsafe(text, [...values]) as Promise<Record<string, unknown>[]>
	}
	const analyticsIn = (timezone: string) =>
		createAnalytics({
			datasets: [orders, orderBook],
			sources: { main: source },
			tenant: (ctx: { tenantId: string | readonly string[] }) => ctx.tenantId,
			timezone: () => timezone,
			now: () => NOW
		})
	const analytics = analyticsIn('UTC')
	const tenantA = { tenantId: 'A' }

	beforeAll(async () => {
		await sql.unsafe(SCHEMA)
		await sql.unsafe(
			`INSERT INTO regions VALUES ('north','A','North'),('south','A','South'),('east','B','East')`
		)
		await sql.unsafe(
			`INSERT INTO tags VALUES ('complaint','A','Complaint'),('billing','A','Billing'),('other','B','Complaint')`
		)
		for (const [
			id,
			tenant,
			customer,
			status,
			amount,
			rating,
			region,
			createdAt,
			isTest
		] of ORDERS) {
			await sql.unsafe(
				`INSERT INTO orders ("id","tenantId","customerId","status","amount","rating","regionId","isTest","createdAt","shippedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
				[
					id,
					tenant,
					customer,
					status,
					amount,
					rating,
					region,
					isTest ?? false,
					createdAt
				]
			)
		}
		await sql.unsafe(
			`INSERT INTO order_tags VALUES ('o1','complaint'),('o1','billing'),('o2','complaint'),('o4','billing'),('b1','other')`
		)
		await sql.unsafe(
			`INSERT INTO refunds VALUES ('r1','o1','2026-10-03 00:00:00'),('r2','o4','2026-09-21 00:00:00')`
		)
		// Every amount is even, so the margin is exactly half the revenue.
		await sql.unsafe(`UPDATE orders SET "cost" = "amount" / 2`)
		await sql.unsafe(
			`INSERT INTO maintenance VALUES ('m1','REPAIR','Kim',300,'2026-10-01 09:00:00'),('m2','REPAIR',NULL,100,'2026-10-02 09:00:00'),('m3','SERVICE','Kim',50,'2026-09-15 09:00:00')`
		)
	})

	afterAll(async () => {
		await sql.unsafe(
			'DROP TABLE IF EXISTS refunds, order_tags, tags, orders, regions, maintenance'
		)
		await sql.close()
	})

	test('measures over the last 30 days', async () => {
		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'customers', 'revenue', 'medianAmount'],
				compareToPrevious: true
			},
			tenantA
		)

		expect(result.period).toEqual({
			from: '2026-09-08',
			to: '2026-10-07',
			timezone: 'UTC'
		})
		expect(result.totals).toEqual({
			orders: 4,
			customers: 3,
			revenue: 1900,
			medianAmount: 175
		})
		expect(result.previous?.totals.orders).toBe(1)
		// Counts and sums come back from Postgres as bigints and numerics.
		expect(AnalyticsResultSchema.parse(result)).toEqual(result)
	})

	test('a comparison counts what each period counts on its own', async () => {
		const period = { from: '2026-09-08', to: '2026-10-07' } as const
		const before = { from: '2026-08-09', to: '2026-09-07' } as const

		for (const measures of [
			['orders', 'customers', 'revenue', 'averageAmount'],
			['medianAmount', 'refunded', 'paidShare', 'refundRate']
		] as const) {
			for (const groupBy of [[], ['status']] as const) {
				const query = { dataset: 'orders', measures, groupBy } as const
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
		const counting = createAnalytics({
			datasets: [orders, orderBook],
			sources: {
				main: {
					dialect: source.dialect,
					execute: (statement) => {
						texts.push(statement.text)
						return source.execute(statement)
					}
				}
			},
			tenant: (ctx: { tenantId: string | readonly string[] }) => ctx.tenantId,
			now: () => NOW
		})
		const compared = { dataset: 'orders', compareToPrevious: true } as const
		const queries = {
			volume: { ...compared, measures: ['orders'] },
			money: { ...compared, measures: ['revenue', 'averageAmount'] },
			paid: { ...compared, measures: ['paidShare'] },
			// A distinct count, a median and `exists`: each a statement of its own.
			customers: { ...compared, measures: ['customers', 'medianAmount'] },
			refunds: { ...compared, measures: ['refundRate'] },
			byStatus: {
				...compared,
				measures: ['orders', 'revenue'],
				groupBy: ['status']
			}
		} as const

		const { results, errors } = await queryBatch(counting, queries, tenantA)

		expect(errors).toEqual({})
		// The distinct count and median, the `exists` count, and one GROUPING SETS statement for
		// `byStatus` whose grand-total row also holds the ungrouped measures of the rest.
		expect(texts).toHaveLength(3)
		expect(results.volume).toEqual(
			await analytics.query(queries.volume, tenantA)
		)
		expect(results.money).toEqual(await analytics.query(queries.money, tenantA))
		expect(results.paid).toEqual(await analytics.query(queries.paid, tenantA))
		expect(results.customers).toEqual(
			await analytics.query(queries.customers, tenantA)
		)
		expect(results.refunds).toEqual(
			await analytics.query(queries.refunds, tenantA)
		)
		expect(results.byStatus).toEqual(
			await analytics.query(queries.byStatus, tenantA)
		)
	})

	test('a weekly series keys buckets the way bucketStarts fills them', async () => {
		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['week'],
				period: { from: '2026-09-14', to: '2026-10-07' }
			},
			tenantA
		)

		expect(
			toTimeseries(result, { bucket: 'week', measure: 'orders' }).series[0]
				?.points
		).toEqual([
			{ bucket: '2026-09-14', value: 1 },
			{ bucket: '2026-09-21', value: 0 },
			{ bucket: '2026-09-28', value: 3 },
			{ bucket: '2026-10-05', value: 0 }
		])
	})

	test('a cached result is what the database returned', async () => {
		const store = new Map<string, unknown>()
		const cached = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 'A',
			now: () => NOW,
			cache: {
				// Through JSON, as Redis would store it.
				get: (key) => {
					const text = store.get(key)
					return typeof text === 'string' ? JSON.parse(text) : undefined
				},
				set: (key, result) => store.set(key, JSON.stringify(result))
			}
		})
		const query = {
			dataset: 'orders',
			measures: ['orders', 'revenue', 'paidShare'],
			groupBy: ['status'],
			compareToPrevious: true
		} as const

		const fresh = await cached.query(query, {})
		const hit = await cached.query(query, {})

		expect(store.size).toBe(1)
		expect(hit).toEqual(fresh)
	})

	test('shares, ratios and correlated exists', async () => {
		const { totals } = await analytics.query(
			{
				dataset: 'orders',
				measures: ['paidShare', 'refunded', 'refundRate', 'averageRating']
			},
			tenantA
		)

		// Ratios are branded numbers; compare them as plain numbers.
		expect(totals as Record<string, unknown>).toEqual({
			paidShare: 0.5,
			refunded: 2,
			refundRate: 0.5,
			averageRating: 11 / 3
		})
	})

	test('grouping by enum and relation, with labels', async () => {
		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region', 'status']
			},
			tenantA
		)

		expect(result.rows).toEqual([
			{
				region: { key: 'north' as RegionId, label: 'North' },
				status: { key: 'PAID', label: 'Paid' },
				orders: 2
			},
			{
				region: { key: 'south' as RegionId, label: 'South' },
				status: { key: 'REFUNDED', label: 'Refunded' },
				orders: 1
			},
			{
				region: { key: null, label: 'No region' },
				status: { key: 'OPEN', label: 'Open' },
				orders: 1
			}
		])
		expect(result.totals.orders).toBe(4)
	})

	test('many-to-many rows overlap, totals stay true', async () => {
		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['tag'] },
			tenantA
		)

		expect(result.rows).toEqual([
			{ tag: { key: 'billing', label: 'Billing' }, orders: 2 },
			{ tag: { key: 'complaint', label: 'Complaint' }, orders: 2 },
			{ tag: { key: null, label: 'None' }, orders: 1 }
		])
		expect(result.totals.orders).toBe(4)
		expect(result.notes).toEqual([
			'An order with several tags counts once per tag.'
		])
	})

	test('filters resolve labels case-insensitively and never cross tenants', async () => {
		const byLabel = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'tag', op: 'in', values: ['complaint'] }]
			},
			tenantA
		)
		const notTagged = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'tag', op: 'notIn', values: ['Complaint'] }]
			},
			tenantA
		)

		expect(byLabel.totals.orders).toBe(2)
		expect(notTagged.totals.orders).toBe(2)
	})

	test('allTenants counts every tenant and resolves labels across them', async () => {
		const everyTenant = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => allTenants,
			now: () => NOW
		})
		const query = {
			dataset: 'orders',
			measures: ['orders'],
			filters: [{ dimension: 'tag', op: 'in', values: ['complaint'] }]
		} as const

		expect((await analytics.query(query, tenantA)).totals.orders).toBe(2)
		// B's "other" tag is also named Complaint.
		expect((await everyTenant.query(query, {})).totals.orders).toBe(3)
		expect(
			(await everyTenant.query({ dataset: 'orders', measures: ['orders'] }, {}))
				.totals.orders
		).toBe(6)
	})

	test('a tenant list counts its tenants, an empty list counts nothing', async () => {
		const query = {
			dataset: 'orders',
			measures: ['orders'],
			filters: [{ dimension: 'tag', op: 'in', values: ['complaint'] }]
		} as const
		const count = async (tenantId: readonly string[]) =>
			(await analytics.query(query, { tenantId })).totals.orders

		// B's "other" tag is also named Complaint; the lookup resolves it in the list too.
		expect(await count(['A', 'B'])).toBe(3)
		expect(await count(['B'])).toBe(1)
		expect(
			(
				await analytics.query(
					{ dataset: 'orders', measures: ['orders'], groupBy: ['status'] },
					{ tenantId: [] }
				)
			).rows
		).toEqual([])
		await expect(count([])).rejects.toMatchObject({ code: 'unknown_value' })
	})

	test('a dataset without a tenant column is only for every-tenant callers', async () => {
		const everyTenant = createAnalytics({
			datasets: [maintenance],
			sources: { main: source },
			tenant: (ctx: { tenantId?: string }) => ctx.tenantId ?? allTenants,
			now: () => NOW
		})
		const query = {
			dataset: 'maintenance',
			measures: ['cases', 'cost'],
			filters: [{ dimension: 'technician', op: 'in', values: ['kim'] }]
		} as const

		expect((await everyTenant.query(query, {})).totals).toEqual({
			cases: 2,
			cost: 350
		})
		await expect(everyTenant.query(query, tenantA)).rejects.toMatchObject({
			code: 'forbidden'
		})
	})

	test('staff-only fields', async () => {
		type Viewer = { tenantId: string; role: 'staff' | 'customer' }
		const restricted = createAnalytics({
			datasets: [sales],
			sources: { main: source },
			tenant: (viewer: Viewer) => viewer.tenantId,
			authorizeField: (_dataset, _key, access, viewer: Viewer) =>
				viewer.role === access,
			now: () => NOW
		})
		const query = {
			dataset: 'sales',
			measures: ['revenue', 'margin', 'marginRate']
		} as const

		const { totals } = await restricted.query(query, {
			tenantId: 'A',
			role: 'staff'
		})
		expect(totals as Record<string, unknown>).toEqual({
			revenue: 1900,
			margin: 950,
			marginRate: 0.5
		})
		await expect(
			restricted.query(query, { tenantId: 'A', role: 'customer' })
		).rejects.toMatchObject({ code: 'forbidden' })
	})

	test('all-time periods count every row and still bucket by time', async () => {
		const byStatus = await analytics.query(
			{ dataset: 'orderBook', measures: ['orders'], groupBy: ['status'] },
			tenantA
		)
		const byMonth = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['month'],
				period: { all: true }
			},
			tenantA
		)

		expect(byStatus.period).toEqual({ all: true, timezone: 'UTC' })
		expect(byStatus.rows.map((row) => [row.status.key, row.orders])).toEqual([
			['PAID', 3],
			['OPEN', 1],
			['REFUNDED', 1]
		])
		expect(byMonth.rows.map((row) => [row.month.key, row.orders])).toEqual([
			['2026-08-01', 1],
			['2026-09-01', 1],
			['2026-10-01', 3]
		])
		expect(byMonth.totals.orders).toBe(5)
		expect(AnalyticsResultSchema.parse(byMonth)).toEqual(byMonth)
	})

	test('an unknown value lists the valid ones', async () => {
		const error = await analytics
			.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['West'] }]
				},
				tenantA
			)
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(AnalyticsError)
		expect((error as AnalyticsError).code).toBe('unknown_value')
		expect((error as AnalyticsError).message).toBe(
			'Unknown region: "West". Valid values: North (north), South (south).'
		)
	})

	test('days bucket in the timezone', async () => {
		const query = {
			dataset: 'orders',
			measures: ['orders'],
			groupBy: ['day'],
			filters: [
				{
					dimension: 'day',
					op: 'between',
					from: '2026-10-01',
					to: '2026-10-02'
				}
			]
		} as const

		const utc = await analytics.query(query, tenantA)
		const auckland = await analyticsIn('Pacific/Auckland').query(query, tenantA)

		expect(utc.rows.map((row) => [row.day.key, row.orders])).toEqual([
			['2026-10-01', 1],
			['2026-10-02', 1]
		])
		expect(auckland.rows.map((row) => [row.day.key, row.orders])).toEqual([
			['2026-10-02', 2]
		])
	})

	test('weekday and hour parts', async () => {
		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['weekday'],
				limit: 2
			},
			tenantA
		)

		// 1 Oct is a Thursday, 2 Oct a Friday, 3 Oct a Saturday, 20 Sep a Sunday.
		expect(result.rows).toEqual([
			{ weekday: { key: 4, label: 'Thursday' }, orders: 1 },
			{ weekday: { key: 5, label: 'Friday' }, orders: 1 }
		])
		expect(result.truncated).toBe(true)
	})

	test('the dataset passes the contract kit', async () => {
		const report = await assertDatasetContract({
			dataset: orders,
			source,
			tenant: 'A',
			timezone: 'Pacific/Auckland',
			now: () => NOW
		})

		expect(report.checks.length).toBeGreaterThan(20)
		await assertDatasetContract({
			dataset: orderBook,
			source,
			tenant: 'A',
			period: { all: true },
			now: () => NOW
		})
		await assertDatasetContract({
			dataset: sales,
			source,
			tenant: 'A',
			now: () => NOW
		})
		const global = await assertDatasetContract({
			dataset: maintenance,
			source,
			tenant: allTenants,
			now: () => NOW
		})
		expect(
			global.checks.filter((check) => check.name.startsWith('tenant isolation'))
		).toHaveLength(2)
	})

	test('the contract kit catches buckets in the wrong timezone', async () => {
		// Treating naive UTC columns as timestamptz reads them as Auckland wall-clock time.
		const misconfigured = {
			...source,
			dialect: postgresDialect({ timestamps: 'timestamptz' })
		}

		const failure = await assertDatasetContract({
			dataset: orders,
			source: misconfigured,
			tenant: 'A',
			timezone: 'Pacific/Auckland',
			now: () => NOW
		}).catch((error: unknown) => error)

		expect(String(failure)).toContain('day buckets of created')
	})

	test('every registered metric queries and shapes into its kind', async () => {
		const registry = createMetricRegistry({
			analytics,
			metrics: orderMetrics,
			canRun: (metric, ctx: { tenantId: string; role: 'owner' | 'member' }) =>
				!metric.allowedRoles || metric.allowedRoles.includes(ctx.role)
		})
		const from = new Date(NOW.getTime() - 29 * 86_400_000)
		const chunks = await Array.fromAsync(
			registry.run(
				{
					metrics: registry.keys.map((key) => ({ key })),
					from,
					to: NOW,
					compareToPrevious: true
				},
				{ ...tenantA, role: 'owner' }
			)
		)

		expect(chunks.filter((chunk) => chunk.error)).toEqual([])
		expect(chunks.map((chunk) => chunk.key).sort()).toEqual(
			[...registry.keys].sort()
		)
		for (const chunk of chunks) {
			expect(chunk.result?.current.kind).toBe(registry.get(chunk.key).kind)
		}
		expect(chunks.at(-1)?.done).toBe(true)

		const byKey = new Map(chunks.map((chunk) => [chunk.key, chunk.result]))
		expect(byKey.get('orders.count')).toMatchObject({
			current: { kind: 'kpi', value: 4, label: 'Orders' },
			previous: { kind: 'kpi', value: 1, label: 'Orders' },
			supportsTimeRange: true
		})
		expect(byKey.get('orders.byStatus')).toMatchObject({
			current: {
				total: 5,
				segments: [
					{ key: 'OPEN', value: 1 },
					{ key: 'PAID', value: 3 },
					{ key: 'REFUNDED', value: 1 }
				]
			}
		})
		expect(byKey.get('orders.byStatus')?.previous).toBeUndefined()
		const trend = byKey.get('orders.trend')
		const days = (output: unknown) =>
			(
				output as { series: { points: { ts: Date }[] }[] }
			).series[0]?.points.map((point) => point.ts)
		expect(days(trend?.current)).toHaveLength(30)
		expect(days(trend?.previous)).toEqual(days(trend?.current))
	})

	test('lookups on the dimension table, notIn on a computed value, totals: false', async () => {
		type Region = { id: RegionId; tenantId: string; name: string }
		const order = table<Order>('orders')
		const region = order.leftJoin(table<Region>('regions'), (r) =>
			eq(r.col('id'), order.col('regionId'))
		)
		const lookedUp = defineDataset({
			key: 'orders',
			label: 'Orders',
			description: 'One row per order.',
			from: order,
			tenantColumn: order.col('tenantId'),
			scope: eq(order.col('isTest'), false),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {
				size: dimension.computed({
					label: 'Size',
					expr: caseWhen(
						[
							[gte(order.col('amount'), 1000), 'large'],
							[gte(order.col('amount'), 100), 'medium']
						],
						'small'
					),
					values: { large: 'Large', medium: 'Medium', small: 'Small' }
				}),
				region: dimension.relation({
					label: 'Region',
					key: region.col('id'),
					name: region.col('name'),
					lookup: { tenantColumn: region.col('tenantId') }
				})
			}
		})
		const scoped = createAnalytics({
			datasets: [lookedUp],
			sources: { main: source },
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		const north = await scoped.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'in', values: ['NORTH'] }]
			},
			tenantA
		)
		expect(north.totals.orders).toBe(2)
		// East belongs to tenant B, so tenant A's lookup does not find it.
		await expect(
			scoped.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['East'] }]
				},
				tenantA
			)
		).rejects.toMatchObject({ code: 'unknown_value' })

		const bySize = await scoped.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['size'],
				filters: [{ dimension: 'size', op: 'notIn', values: ['large'] }],
				totals: false
			},
			tenantA
		)
		expect(bySize.rows.map((row) => [row.size.key, row.orders])).toEqual([
			['medium', 2],
			['small', 1]
		])
		expect('totals' in bySize).toBe(false)
	})

	test('a role outside the metric is denied, not run', async () => {
		const registry = createMetricRegistry({
			analytics,
			metrics: orderMetrics,
			canRun: (metric, ctx: { tenantId: string; role: 'owner' | 'member' }) =>
				!metric.allowedRoles || metric.allowedRoles.includes(ctx.role)
		})
		const [chunk] = await Array.fromAsync(
			registry.run(
				{ metrics: [{ key: 'orders.paidShare' }] },
				{ ...tenantA, role: 'member' }
			)
		)

		expect(chunk).toMatchObject({ error: 'Access denied', done: true })
	})

	test('bounded groupingSets, money currency safety, rows drill-down, and declarative rollups on Postgres', async () => {
		// 1. Bounded groupingSets on orders fixture (NULL region stays distinct from subtotals).
		const gsResult = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status', 'region'],
				groupingSets: hierarchySets(['status', 'region']),
				limit: 2,
				compare: 'sameWeekdays',
				period: { from: '2026-09-25', to: '2026-10-07' }
			},
			tenantA
		)
		expect(gsResult.groupingSets).toHaveLength(3)
		expect(gsResult.groupingSets[0].rows.length).toBeLessThanOrEqual(2)
		expect(gsResult.groupingSets[2].rows[0]?.orders).toBe(
			gsResult.totals.orders
		)
		expect(gsResult.previous?.groupingSets).toHaveLength(3)

		// 2. Seed a ledger + daily date rollup + hourly timestamp rollup for money, drill-down, and rollup parity.
		await sql.unsafe(`
			DROP TABLE IF EXISTS pg_ledger_hourly, pg_ledger_daily, pg_ledger;
			CREATE TABLE pg_ledger (
				"id" text PRIMARY KEY,
				"tenantId" text NOT NULL,
				"status" text,
				"currency" text,
				"amountMinor" integer NOT NULL,
				"note" text,
				"isTest" boolean NOT NULL DEFAULT false,
				"createdAt" timestamptz NOT NULL
			);
			INSERT INTO pg_ledger ("id", "tenantId", "status", "currency", "amountMinor", "note", "isTest", "createdAt") VALUES
				('l1', 'T1', 'paid', 'EUR', 1000, 'alpha', false, '2026-01-05T10:15:00Z'),
				('l2', 'T1', 'paid', 'EUR', 2000, 'beta', false, '2026-01-05T10:45:00Z'),
				('l3', 'T1', 'refunded', 'EUR', 500, NULL, false, '2026-01-20T14:00:00Z'),
				('l4', 'T1', NULL, 'EUR', 800, 'gamma', false, '2026-02-10T09:00:00Z'),
				('l5', 'T1', 'paid', 'EUR', 9999, 'test-row', true, '2026-01-05T10:20:00Z'),
				('l6', 'T_MIX', 'paid', 'EUR', 1000, 'mix1', false, '2026-01-05T10:00:00Z'),
				('l7', 'T_MIX', 'paid', 'DKK', 2500, 'mix2', false, '2026-01-06T10:00:00Z'),
				('l8', 'T_NULL', 'paid', NULL, 400, 'nullcur', false, '2026-01-05T10:00:00Z');
			CREATE TABLE pg_ledger_daily AS
				SELECT
					"tenantId",
					("createdAt" AT TIME ZONE 'UTC')::date AS "bucketDate",
					"status",
					"currency",
					"isTest",
					COUNT(*)::integer AS "cnt",
					SUM("amountMinor")::integer AS "amtSum",
					MIN("amountMinor")::integer AS "amtMin",
					MAX("amountMinor")::integer AS "amtMax"
				FROM pg_ledger
				GROUP BY 1, 2, 3, 4, 5;
			CREATE TABLE pg_ledger_hourly AS
				SELECT
					"tenantId",
					date_trunc('hour', "createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS "bucketHour",
					"status",
					"currency",
					COUNT(*)::integer AS "cnt",
					SUM("amountMinor")::integer AS "amtSum",
					MIN("amountMinor")::integer AS "amtMin",
					MAX("amountMinor")::integer AS "amtMax"
				FROM pg_ledger
				WHERE NOT "isTest"
				GROUP BY 1, 2, 3, 4;
		`)

		try {
			type Ledger = {
				id: string
				tenantId: string
				status: 'paid' | 'refunded' | null
				currency: string | null
				amountMinor: number
				note: string | null
				isTest: boolean
				createdAt: Date
			}
			type LedgerDaily = {
				tenantId: string
				bucketDate: string
				status: 'paid' | 'refunded' | null
				currency: string | null
				isTest: boolean
				cnt: number
				amtSum: number
				amtMin: number
				amtMax: number
			}
			type LedgerHourly = {
				tenantId: string
				bucketHour: Date
				status: 'paid' | 'refunded' | null
				currency: string | null
				cnt: number
				amtSum: number
				amtMin: number
				amtMax: number
			}

			const l = table<Ledger>('pg_ledger')
			const ld = table<LedgerDaily>('pg_ledger_daily')
			const lh = table<LedgerHourly>('pg_ledger_hourly')

			const baseLedger = defineDataset({
				key: 'pg_ledger',
				label: 'Ledger',
				description: 'PG ledger.',
				from: l,
				tenantColumn: l.col('tenantId'),
				currencyColumn: l.col('currency'),
				scope: eq(l.col('isTest'), false),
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
					currency: d.relation({
						label: 'Currency',
						key: l.col('currency'),
						name: l.col('currency')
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

			const dailyRu = defineRollup(baseLedger, {
				key: 'daily_date',
				from: ld,
				tenantColumn: ld.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ld.col('bucketDate'),
					columnType: 'date',
					timezone: 'UTC'
				},
				preScoped: false,
				dimensions: {
					status: ld.col('status'),
					currency: { key: ld.col('currency'), name: ld.col('currency') }
				},
				measures: {
					count: ld.col('cnt'),
					gross: ld.col('amtSum'),
					avgAmt: { sum: ld.col('amtSum'), count: ld.col('cnt') }
				},
				columns: [
					mapColumn(l.col('currency'), ld.col('currency')),
					mapColumn(l.col('isTest'), ld.col('isTest'))
				]
			})

			const hourlyRu = defineRollup(baseLedger, {
				key: 'hourly_ts',
				from: lh,
				tenantColumn: lh.col('tenantId'),
				time: {
					field: 'created',
					grain: 'hour',
					column: lh.col('bucketHour'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {
					status: lh.col('status'),
					currency: { key: lh.col('currency'), name: lh.col('currency') }
				},
				measures: {
					count: lh.col('cnt'),
					gross: lh.col('amtSum'),
					avgAmt: { sum: lh.col('amtSum'), count: lh.col('cnt') }
				},
				columns: [mapColumn(l.col('currency'), lh.col('currency'))]
			})

			const ledgerDs = withRollups(baseLedger, [hourlyRu, dailyRu])
			const pgTzSource = {
				dialect: postgresDialect({ timestamps: 'timestamptz' }),
				execute: (stmt: { text: string; values: readonly unknown[] }) =>
					sql.unsafe(stmt.text, stmt.values as unknown[])
			}
			const ledgerAnalytics = createAnalytics({
				datasets: [ledgerDs],
				sources: { db: pgTzSource },
				tenant: (c: { tenantId: string }) => c.tenantId,
				rowScope: () => allRows,
				timezone: () => 'UTC',
				now: () => new Date('2026-03-01T00:00:00Z')
			})

			// Money safety on real Postgres: mixed currency & NULL currency throw mixed_currency; filtered measure succeeds.
			await expect(
				ledgerAnalytics.query(
					{
						dataset: 'pg_ledger',
						measures: ['gross'],
						period: { from: '2026-01-01', to: '2026-01-31' }
					},
					{ tenantId: 'T_MIX' }
				)
			).rejects.toMatchObject({ code: 'mixed_currency' })

			await expect(
				ledgerAnalytics.query(
					{
						dataset: 'pg_ledger',
						measures: ['gross'],
						period: { from: '2026-01-01', to: '2026-01-31' }
					},
					{ tenantId: 'T_NULL' }
				)
			).rejects.toMatchObject({ code: 'mixed_currency' })

			const eurOnly = await ledgerAnalytics.query(
				{
					dataset: 'pg_ledger',
					measures: ['eurGross'],
					period: { from: '2026-01-01', to: '2026-01-31' }
				},
				{ tenantId: 'T_MIX' }
			)
			expect(Number(eurOnly.totals.eurGross)).toBe(1000)

			// Grouped by currency on mixed tenant nullifies totals and preserves per-row currency.
			const groupedMix = await ledgerAnalytics.query(
				{
					dataset: 'pg_ledger',
					measures: ['gross'],
					groupBy: ['currency'],
					period: { from: '2026-01-01', to: '2026-01-31' }
				},
				{ tenantId: 'T_MIX' }
			)
			expect(groupedMix.totals.gross).toBeNull()
			expect(groupedMix.rows).toHaveLength(2)

			// Drill-down analytics.rows on real Postgres: NULLS FIRST/LAST, OFFSET, search, and cell parity.
			const nullsFirst = await ledgerAnalytics.rows(
				{
					dataset: 'pg_ledger',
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
			expect(nullsFirst.rows[0]?.id).toBe('l3') // note is NULL
			expect(nullsFirst.totalCount).toBe(4)
			expect(nullsFirst.hasMore).toBe(true)

			const page2 = await ledgerAnalytics.rows(
				{
					dataset: 'pg_ledger',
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

			const nullStatusCell = await ledgerAnalytics.rows(
				{
					dataset: 'pg_ledger',
					period: { from: '2026-01-01', to: '2026-02-28' }
				},
				{ tenantId: 'T1' },
				{ cell: { status: null }, includeTotal: true }
			)
			expect(nullStatusCell.totalCount).toBe(1)
			expect(nullStatusCell.rows[0]?.id).toBe('l4')

			// Declarative rollup parity on real Postgres (both timestamp hourly and date daily!).
			const parity = await assertRollupParity({
				dataset: ledgerDs,
				source: pgTzSource,
				tenant: 'T1',
				timezone: 'UTC',
				period: { from: '2026-01-01', to: '2026-02-28' },
				now: () => new Date('2026-03-01T00:00:00Z'),
				currency: mixedCurrency
			})
			expect(parity.ok).toBe(true)
		} finally {
			await sql.unsafe(
				'DROP TABLE IF EXISTS pg_ledger_hourly, pg_ledger_daily, pg_ledger;'
			)
		}
	})
})
