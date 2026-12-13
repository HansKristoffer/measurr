import { describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import {
	type AnalyticsCache,
	AnalyticsError,
	type AnalyticsQueryEvent,
	type AnalyticsStatementEvent,
	AnalyticsResultSchema,
	allRows,
	allTenants,
	createAnalytics,
	crossGroupingSets,
	defineDataset,
	dimension,
	eq,
	exists,
	hierarchySets,
	inList,
	mapColumn,
	measure,
	rowColumn,
	type Tenant,
	table
} from './index.js'
import { toHttpError } from './handler.js'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { rowSource } from './rows.js'
import {
	type Order,
	type Refund,
	maintenance,
	orderTables,
	orders,
	sales
} from './fixtures/orders.js'
import { sha256 } from './analytics.js'
import { queryBatch } from './handler.js'
import { memorySource } from './rows.js'

const refund = table<Refund>('refunds')
const refundedOrder = refund.leftJoin(table<Order>('orders'), (o) =>
	eq(o.col('id'), refund.col('orderId'))
)
const refunds = defineDataset({
	key: 'refunds',
	label: 'Refunds',
	description: 'One row per refund.',
	from: refund,
	tenantColumn: refundedOrder.col('tenantId'),
	time: { created: { column: refund.col('createdAt'), label: 'Created' } },
	measures: { refunds: measure.count({ label: 'Refunds' }) },
	dimensions: {}
})

type Row = Record<string, unknown>
type Ctx = { tenantId: string; canSeeRefunds: boolean; seesNothing?: boolean }
const ctx: Ctx = { tenantId: 't1', canSeeRefunds: false }

/** A Prisma `Decimal` as far as decoding cares. */
const decimal = (value: string) => ({ toNumber: () => Number(value) })

function analyticsWith(input: {
	rows?: Row[]
	onQuery?: (event: AnalyticsQueryEvent, ctx: Ctx) => unknown
}) {
	return createAnalytics({
		datasets: [orders, refunds],
		sources: {
			main: {
				dialect: postgresDialect(),
				execute: async () => input.rows ?? []
			}
		},
		tenant: (ctx: Ctx) => ctx.tenantId,
		authorize: (dataset, ctx) =>
			!ctx.seesNothing && (dataset.key !== 'refunds' || ctx.canSeeRefunds),
		...(input.onQuery && { onQuery: input.onQuery })
	})
}

describe('access-aware catalog', () => {
	const analytics = analyticsWith({})

	test('listDatasets offers only what authorize allows', async () => {
		const keys = async (ctx: Ctx) =>
			(await analytics.listDatasets(ctx)).map((dataset) => dataset.key)

		expect(await keys(ctx)).toEqual(['orders'])
		expect(await keys({ ...ctx, canSeeRefunds: true })).toEqual([
			'orders',
			'refunds'
		])
	})

	test('querySchemaFor(ctx) is the memoized schema for the allowed datasets', async () => {
		const schema = await analytics.querySchemaFor(ctx)

		expect(schema).toBe(analytics.querySchema({ datasets: ['orders'] }))
		expect(
			schema.safeParse({ dataset: 'refunds', measures: ['refunds'] }).success
		).toBe(false)
		expect(
			await analytics.querySchemaFor({ ...ctx, canSeeRefunds: true })
		).toBe(analytics.querySchema())
	})

	test('querySchemaFor(ctx) refuses a context that may see nothing', async () => {
		await expect(
			analytics.querySchemaFor({ ...ctx, seesNothing: true })
		).rejects.toMatchObject({ code: 'forbidden' })
	})
})

describe('datasets without a tenant column', () => {
	const sql: string[] = []
	const analytics = createAnalytics({
		datasets: [orders, maintenance],
		sources: {
			main: {
				dialect: postgresDialect(),
				execute: async ({ text }) => {
					sql.push(text)
					return []
				}
			}
		},
		tenant: (ctx: { tenant: Tenant }) => ctx.tenant
	})
	const everyTenant: { tenant: Tenant } = { tenant: allTenants }
	const byTechnician = {
		dataset: 'maintenance',
		measures: ['cases'],
		filters: [{ dimension: 'technician', op: 'in', values: ['Kim'] }]
	} as const

	test('are offered only to a caller who sees every tenant', async () => {
		const keys = async (tenant: Tenant) =>
			(await analytics.listDatasets({ tenant })).map((dataset) => dataset.key)

		expect(await keys('org-1')).toEqual(['orders'])
		expect(await keys([])).toEqual(['orders'])
		expect(await keys(allTenants)).toEqual(['orders', 'maintenance'])
		expect(await analytics.querySchemaFor({ tenant: 'org-1' })).toBe(
			analytics.querySchema({ datasets: ['orders'] })
		)
		expect(await analytics.querySchemaFor(everyTenant)).toBe(
			analytics.querySchema()
		)
	})

	test('refuse a scoped caller before any statement or lookup runs', async () => {
		sql.length = 0
		for (const tenant of ['org-1', ['org-1', 'org-2'], []]) {
			await expect(
				analytics.query(byTechnician, { tenant })
			).rejects.toMatchObject({ code: 'forbidden' })
			await expect(
				analytics.explain(byTechnician, { tenant })
			).rejects.toMatchObject({ code: 'forbidden' })
		}

		expect(sql).toEqual([])
	})

	test('defineDataset refuses a missing tenantColumn', () => {
		const order = table<Order>('orders')
		const withoutTenantColumn = {
			key: 'loose',
			label: 'Loose',
			description: 'No tenant column given.',
			from: order,
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {}
		}

		expect(() => defineDataset(withoutTenantColumn as never)).toThrow(
			/declare tenantColumn, or null/
		)
	})
})

describe('field access', () => {
	type Viewer = { role: 'staff' | 'customer' }
	const staff: Viewer = { role: 'staff' }
	const customer: Viewer = { role: 'customer' }
	const options = {
		datasets: [sales],
		sources: {
			main: { dialect: postgresDialect(), execute: async () => [] }
		},
		tenant: () => 'org-1'
	}
	const analytics = createAnalytics({
		...options,
		authorizeField: (_dataset, _key, access, viewer: Viewer) =>
			viewer.role === access
	})

	test('marking a field needs authorizeField', () => {
		// @ts-expect-error sales marks fields with access, so authorizeField is required
		expect(() => createAnalytics(options)).toThrow(/no authorizeField/)
	})

	test('authorizeField is asked only about the marked fields a query names', async () => {
		const asked: string[] = []
		const counting = createAnalytics({
			...options,
			authorizeField: (_dataset, key, _access, _viewer: Viewer) => {
				asked.push(key)
				return true
			}
		})

		await counting.query(
			{ dataset: 'sales', measures: ['orders'], groupBy: ['status'] },
			customer
		)
		expect(asked).toEqual([])

		await counting.query(
			{ dataset: 'sales', measures: ['marginRate'] },
			customer
		)
		expect(asked).toEqual(['marginRate'])
	})

	test('the catalog and schema for a caller leave out what it may not use', async () => {
		const [entry] = await analytics.listDatasets(customer)
		const schema = await analytics.querySchemaFor(customer)
		const parses = (query: object) =>
			schema.safeParse({ dataset: 'sales', ...query }).success

		expect(entry?.measures.map((measure) => measure.key)).toEqual([
			'orders',
			'revenue'
		])
		expect(entry?.dimensions.map((dimension) => dimension.key)).toEqual([
			'status'
		])
		expect(parses({ measures: ['orders'], groupBy: ['status'] })).toBe(true)
		expect(parses({ measures: ['margin'] })).toBe(false)
		expect(parses({ measures: ['marginRate'] })).toBe(false)
		expect(parses({ measures: ['orders'], groupBy: ['customer'] })).toBe(false)
		expect(await analytics.querySchemaFor(customer)).toBe(schema)

		const [full] = await analytics.listDatasets(staff)
		expect(full?.measures).toHaveLength(4)
		expect(await analytics.querySchemaFor(staff)).toBe(analytics.querySchema())
	})

	test('every query checks again, ratios included', async () => {
		const refused = [
			{ measures: ['margin'] },
			{ measures: ['marginRate'] },
			{ measures: ['orders'], groupBy: ['customer'] },
			{
				measures: ['orders'],
				groupBy: ['customer'],
				sort: { by: 'customer' }
			},
			{
				measures: ['orders'],
				filters: [{ dimension: 'customer', op: 'isEmpty' }]
			}
		] as const
		for (const query of refused) {
			await expect(
				analytics.query({ dataset: 'sales', ...query }, customer)
			).rejects.toMatchObject({ code: 'forbidden' })
			await analytics.query({ dataset: 'sales', ...query }, staff)
		}

		await expect(
			analytics.query(
				{ dataset: 'sales', measures: ['orders', 'margin'] },
				customer
			)
		).rejects.toThrow('Not allowed to use measure margin of sales')
		await analytics.query(
			{ dataset: 'sales', measures: ['orders'], groupBy: ['status'] },
			customer
		)
	})

	test('a dataset without a measure the caller may use is not offered', async () => {
		const order = table<Order>('orders')
		const margins = defineDataset({
			key: 'margins',
			label: 'Margins',
			description: 'Staff only.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: {
				margin: measure.sum(order.col('amount'), {
					label: 'Margin',
					access: 'staff'
				})
			},
			dimensions: {}
		})
		const onlyMargins = createAnalytics({
			...options,
			datasets: [margins],
			authorizeField: (_dataset, _key, access, viewer: Viewer) =>
				viewer.role === access
		})

		expect(await onlyMargins.listDatasets(customer)).toEqual([])
		await expect(onlyMargins.querySchemaFor(customer)).rejects.toMatchObject({
			code: 'forbidden'
		})
	})
})

describe('onQuery', () => {
	test('hears every query, successful or not', async () => {
		const events: AnalyticsQueryEvent[] = []
		const analytics = analyticsWith({
			rows: [{ m_orders: 3 }],
			onQuery: (event) => events.push(event)
		})

		await analytics.query({ dataset: 'orders', measures: ['orders'] }, ctx)
		await expect(
			analytics.query({ dataset: 'refunds', measures: ['refunds'] }, ctx)
		).rejects.toMatchObject({ code: 'forbidden' })
		await expect(
			analytics.query({ dataset: 'nope', measures: ['x'] } as never, ctx)
		).rejects.toMatchObject({ code: 'invalid_query' })

		expect(
			events.map(({ dataset, rows, outcome }) => ({ dataset, rows, outcome }))
		).toEqual([
			{ dataset: 'orders', rows: 1, outcome: 'success' },
			{ dataset: 'refunds', rows: 0, outcome: 'error' },
			{ dataset: null, rows: 0, outcome: 'error' }
		])
		expect(events[1]?.error).toMatchObject({ code: 'forbidden' })
		expect(events.every((event) => event.durationMs >= 0)).toBe(true)
	})

	test('a hook that throws never fails the query', async () => {
		const analytics = analyticsWith({
			rows: [{ m_orders: 3 }],
			onQuery: () => {
				throw new Error('metrics are down')
			}
		})

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			ctx
		)

		expect(result.totals.orders).toBe(3)
	})

	test('an async hook that rejects never leaves an unhandled rejection', async () => {
		const unhandled: unknown[] = []
		const listener = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', listener)
		try {
			const analytics = analyticsWith({
				rows: [{ m_orders: 3 }],
				onQuery: async () => {
					throw new Error('metrics are down')
				}
			})

			const result = await analytics.query(
				{ dataset: 'orders', measures: ['orders'] },
				ctx
			)
			await new Promise((resolve) => setTimeout(resolve, 10))

			expect(result.totals.orders).toBe(3)
			expect(unhandled).toEqual([])
		} finally {
			process.off('unhandledRejection', listener)
		}
	})
})

describe('onStatement', () => {
	type Row = Record<string, unknown>

	const NOW = new Date('2026-10-07T10:00:00Z')
	const analyticsHearing = (
		events: AnalyticsStatementEvent[],
		execute: (text: string) => Promise<Row[]> = async (text) =>
			text.includes('AS "label"')
				? [{ key: 'north', label: 'North' }]
				: [{ m_orders: 1, m_revenue: 2 }]
	) =>
		createAnalytics({
			datasets: [orders],
			sources: {
				warehouse: {
					dialect: postgresDialect(),
					execute: async (statement, options) => {
						options?.report?.({
							bytesProcessed: 1024,
							cached: false,
							id: 'job'
						})
						return execute(statement.text)
					}
				}
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			now: () => NOW,
			onStatement: (event) => {
				events.push(event)
			}
		})

	test('hears each statement, the label lookup too, with what the source reported', async () => {
		const events: AnalyticsStatementEvent[] = []

		await analyticsHearing(events).query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
			},
			ctx
		)

		expect(
			events.map(({ durationMs, ...event }) => {
				expect(durationMs).toBeGreaterThanOrEqual(0)
				return event
			})
		).toEqual([
			{
				dataset: 'orders',
				source: 'warehouse',
				rows: 1,
				outcome: 'success',
				stats: { bytesProcessed: 1024, cached: false, id: 'job' }
			},
			{
				dataset: 'orders',
				source: 'warehouse',
				rows: 1,
				outcome: 'success',
				stats: { bytesProcessed: 1024, cached: false, id: 'job' }
			}
		])
	})

	test('a statement a batch shares is heard once', async () => {
		const events: AnalyticsStatementEvent[] = []

		await queryBatch(
			analyticsHearing(events),
			{
				count: { dataset: 'orders', measures: ['orders'] },
				revenue: { dataset: 'orders', measures: ['revenue'] }
			},
			ctx
		)

		expect(events).toHaveLength(1)
	})

	test('a failing statement is heard with its error, and a failing hook fails nothing', async () => {
		const events: AnalyticsStatementEvent[] = []
		const failing = analyticsHearing(events, async () => {
			throw new Error('quota exceeded')
		})
		await expect(
			failing.query({ dataset: 'orders', measures: ['orders'] }, ctx)
		).rejects.toThrow('quota exceeded')

		expect(events).toMatchObject([
			{ outcome: 'error', rows: 0, error: new Error('quota exceeded') }
		])

		const throwing = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 3 }]
				}
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			onStatement: () => {
				throw new Error('metrics are down')
			}
		})
		const result = await throwing.query(
			{ dataset: 'orders', measures: ['orders'] },
			ctx
		)
		expect(result.totals.orders).toBe(3)
	})
})

describe('partitionDate and lookupPeriod', () => {
	type Event = {
		id: string
		orgId: string
		unitId: string
		at: Date
		day: string
	}
	type Unit = { id: string; name: string }
	const NOW = new Date('2026-10-07T10:00:00Z')
	const event = table<Event>('events')
	const unit = event.leftJoin(table<Unit>('units'), (u) =>
		eq(u.col('id'), event.col('unitId'))
	)
	const events = defineDataset({
		key: 'events',
		label: 'Events',
		description: 'One row per event, in a table partitioned by day.',
		from: event,
		tenantColumn: event.col('orgId'),
		time: {
			at: {
				column: event.col('at'),
				label: 'At',
				partitionDate: event.col('day')
			}
		},
		lookupPeriod: { last: { days: 7 } },
		measures: { events: measure.count({ label: 'Events' }) },
		dimensions: {
			unit: dimension.relation({
				label: 'Unit',
				key: unit.col('id'),
				name: unit.col('name')
			}),
			day: dimension.timeBucket('at', 'day')
		},
		rows: {
			key: event.col('id'),
			columns: { id: rowColumn(event.col('id'), { label: 'ID' }) }
		}
	})
	const texts: string[] = []
	const values: unknown[][] = []
	const sql = createAnalytics({
		datasets: [events],
		sources: {
			main: {
				dialect: postgresDialect(),
				execute: async (statement) => {
					texts.push(statement.text)
					values.push([...statement.values])
					return statement.text.includes('AS "label"')
						? [{ key: 'u1', label: 'Front desk' }]
						: []
				}
			}
		},
		tenant: (ctx: Ctx) => ctx.tenantId,
		timezone: () => 'Europe/Copenhagen',
		now: () => NOW
	})

	test('a period bounds the partition column a day wider on each side', async () => {
		const [statement] = await sql.explain(
			{
				dataset: 'events',
				measures: ['events'],
				period: { from: '2026-10-01', to: '2026-10-03' }
			},
			ctx
		)

		// Copenhagen days: from 2026-09-30T22:00Z up to 2026-10-03T22:00Z.
		expect(statement?.text).toContain(
			'("events"."day" >= \'2026-09-29\') AND ("events"."day" <= \'2026-10-04\')'
		)
	})

	test('a comparison and a batch bound the partitions by the span they read', async () => {
		const statements = await sql.explainBatch(
			[
				{
					dataset: 'events',
					measures: ['events'],
					period: { from: '2026-10-01', to: '2026-10-03' },
					compareToPrevious: true
				},
				{
					dataset: 'events',
					measures: ['events'],
					groupBy: ['day'],
					period: { from: '2026-10-01', to: '2026-10-03' }
				}
			],
			ctx
		)

		for (const statement of statements) {
			expect(statement.text).toContain('"events"."day" >= \'')
			expect(statement.text).toContain('"events"."day" <= \'')
		}
		// The comparison reads 2026-09-28 to 2026-10-03 in Copenhagen.
		const compared = statements.find((s) => s.text.includes('"p_events"'))
		expect(compared?.text).toContain('"events"."day" >= \'2026-09-26\'')
		expect(compared?.text).toContain('"events"."day" <= \'2026-10-04\'')
	})

	test('explain and explainRows show the partition bounds query and rows run with', async () => {
		const period = { from: '2026-10-01', to: '2026-10-03' } as const
		const grouped = {
			dataset: 'events',
			measures: ['events'],
			groupBy: ['day'],
			groupingSets: [['day'], []],
			period
		} as const
		const ran = async (run: () => Promise<unknown>) => {
			texts.length = 0
			values.length = 0
			await run()
			return texts.map((text, index) => ({ text, values: values[index] ?? [] }))
		}
		const shown = (
			statements: readonly { text: string; values: readonly unknown[] }[]
		) => statements.map(({ text, values }) => ({ text, values: [...values] }))

		const queried = await ran(() => sql.query(grouped, ctx))
		expect(queried[0]?.text).toContain('"events"."day" >= \'')
		expect(shown(await sql.explain(grouped, ctx))).toEqual(queried)

		const rowsQuery = { dataset: 'events', period } as const
		const listed = await ran(() => sql.rows(rowsQuery, ctx))
		expect(listed[0]?.text).toContain('"events"."day" >= \'')
		expect(shown(await sql.explainRows(rowsQuery, ctx))).toEqual(listed)
	})

	const lookupsOver = (dataset: typeof events) => {
		const lookups: { text: string; values: unknown[] }[] = []
		const analytics = createAnalytics({
			datasets: [dataset],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (statement) => {
						if (!statement.text.includes('AS "label"')) return []
						lookups.push({
							text: statement.text,
							values: [...statement.values]
						})
						return [{ key: 'u1', label: 'Front desk' }]
					}
				}
			},
			tenant: (c: { tenantId: string; timezone: string }) => c.tenantId,
			timezone: (c) => c.timezone,
			lookupCacheTtlMs: 60_000,
			now: () => NOW
		})
		return { analytics, lookups }
	}
	const byUnit = {
		dataset: 'events',
		measures: ['events'],
		filters: [{ dimension: 'unit', op: 'in', values: ['Front desk'] }]
	} as const

	test('cached label lookups are per timezone, as the lookup period is', async () => {
		const { analytics: cached, lookups } = lookupsOver(events)

		await cached.query(byUnit, { tenantId: 't1', timezone: 'UTC' })
		await cached.query(byUnit, { tenantId: 't1', timezone: 'UTC' })
		await cached.query(byUnit, { tenantId: 't1', timezone: 'Pacific/Auckland' })

		expect(lookups).toHaveLength(2)
		expect(lookups[1]).not.toEqual(lookups[0])
	})

	test('without a lookup period, a label lookup is shared across timezones', async () => {
		const { analytics, lookups } = lookupsOver({
			...events,
			lookupPeriod: undefined
		})

		await analytics.query(byUnit, { tenantId: 't1', timezone: 'UTC' })
		await analytics.query(byUnit, {
			tenantId: 't1',
			timezone: 'Pacific/Auckland'
		})
		const batch = analytics.batch()
		await Promise.all([
			analytics.query(byUnit, { tenantId: 't2', timezone: 'UTC' }, { batch }),
			analytics.query(
				byUnit,
				{ tenantId: 't2', timezone: 'Asia/Tokyo' },
				{ batch }
			)
		])

		expect(lookups).toHaveLength(2)
	})

	test('a label lookup reads only the lookup period, and its partitions', async () => {
		texts.length = 0
		values.length = 0
		await sql.query(
			{
				dataset: 'events',
				measures: ['events'],
				filters: [{ dimension: 'unit', op: 'in', values: ['Front desk'] }]
			},
			ctx
		)
		await sql.listValues('events', 'unit', ctx)

		const lookups = texts.filter((text) => text.includes('AS "label"'))
		expect(lookups).toHaveLength(2)
		for (const text of lookups) {
			expect(text).toContain('"events"."at" >= \'')
			expect(text).toContain('"events"."day" >= \'')
		}
		// The last 7 Copenhagen days: 1 to 7 October.
		expect(lookups[0]).toContain("'2026-09-29'")
		expect(lookups[0]).toContain(
			`'${new Date('2026-09-30T22:00:00.000Z').toISOString()}'`
		)
	})

	test('evaluated over rows, the bounds count what the period counts', async () => {
		const rows = createAnalytics({
			datasets: [events],
			sources: {
				main: memorySource<{ events: Event; units: Unit }>({
					events: [
						{
							id: 'e1',
							orgId: 't1',
							unitId: 'u1',
							at: new Date('2026-10-01T10:00:00Z'),
							day: '2026-10-01'
						},
						{
							id: 'e2',
							orgId: 't1',
							unitId: 'u1',
							at: new Date('2026-10-03T23:30:00Z'),
							day: '2026-10-04'
						},
						{
							id: 'e3',
							orgId: 't1',
							unitId: 'u2',
							at: new Date('2026-09-20T10:00:00Z'),
							day: '2026-09-20'
						}
					],
					units: [
						{ id: 'u1', name: 'Front desk' },
						{ id: 'u2', name: 'Back room' }
					]
				})
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			now: () => NOW
		})

		const result = await rows.query(
			{
				dataset: 'events',
				measures: ['events'],
				period: { from: '2026-10-01', to: '2026-10-03' }
			},
			ctx
		)
		// e2 is on 3 October in UTC but 4 October in its partition: the bound a day wider keeps it.
		expect(result.totals.events).toBe(2)
		// Back room was last seen before the lookup period.
		await expect(
			rows.query(
				{
					dataset: 'events',
					measures: ['events'],
					filters: [{ dimension: 'unit', op: 'in', values: ['Back room'] }]
				},
				ctx
			)
		).rejects.toMatchObject({ code: 'unknown_value' })
	})

	test('a timeless dataset refuses a lookup period, and a partition column must be reachable', () => {
		expect(() =>
			defineDataset({
				key: 'units',
				label: 'Units',
				description: 'One row per unit.',
				from: table<Unit>('units'),
				tenantColumn: null,
				time: null,
				lookupPeriod: { last: { days: 7 } } as never,
				measures: { units: measure.count({ label: 'Units' }) },
				dimensions: {}
			})
		).toThrow('has no time field for lookupPeriod')
		expect(() =>
			defineDataset({
				key: 'events',
				label: 'Events',
				description: 'One row per event.',
				from: event,
				tenantColumn: event.col('orgId'),
				time: {
					at: {
						column: event.col('at'),
						label: 'At',
						partitionDate: table<Event>('other').col('day')
					}
				},
				measures: { events: measure.count({ label: 'Events' }) },
				dimensions: {}
			})
		).toThrow('partitionDate of time field at reads other.day')
	})
})

describe('number decoding', () => {
	const { decodeNumber } = postgresDialect()

	test('accepts numbers, numeric strings, bigints and decimal objects', () => {
		expect(decodeNumber(4)).toBe(4)
		expect(decodeNumber('12.50')).toBe(12.5)
		expect(decodeNumber(9007199254740991n)).toBe(9007199254740991)
		expect(decodeNumber(decimal('1.25'))).toBe(1.25)
	})

	test('anything else is null', () => {
		expect(decodeNumber(null)).toBeNull()
		expect(decodeNumber(undefined)).toBeNull()
		expect(decodeNumber(Number.NaN)).toBeNull()
		expect(decodeNumber('many')).toBeNull()
		expect(decodeNumber('')).toBeNull()
		expect(decodeNumber('  ')).toBeNull()
		expect(decodeNumber({ value: 1 })).toBeNull()
		expect(decodeNumber(decimal('NaN'))).toBeNull()
	})

	test('a driver returning decimals and bigints gives plain numbers', async () => {
		const analytics = analyticsWith({
			rows: [{ m_orders: 3n, m_revenue: decimal('1250.75') }]
		})

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders', 'revenue'] },
			ctx
		)

		expect(result.totals).toEqual({ orders: 3, revenue: 1250.75 })
	})
})

describe('AnalyticsResultSchema', () => {
	test('accepts what any dataset returns', async () => {
		const analytics = analyticsWith({
			rows: [
				{ g_status: 'PAID', m_orders: 2 },
				{ g_status: 'OPEN', m_orders: null }
			]
		})

		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				compareToPrevious: true
			},
			ctx
		)

		expect(analytics.resultSchema('orders').parse(result)).toEqual(result)
		expect(AnalyticsResultSchema.parse(result)).toEqual(result)
	})

	test('an all-time result says so', async () => {
		const analytics = analyticsWith({ rows: [{ m_orders: 9 }] })

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders'], period: { all: true } },
			ctx
		)

		expect(result.period).toEqual({ all: true, timezone: 'UTC' })
		expect(result.previous).toBeUndefined()
		expect(AnalyticsResultSchema.parse(result)).toEqual(result)
	})

	test('rejects what no dataset returns', () => {
		expect(
			AnalyticsResultSchema.safeParse({
				period: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' },
				rows: [{ orders: '3' }],
				totals: {},
				notes: [],
				truncated: false
			}).success
		).toBe(false)
	})
})

describe('cache', () => {
	type CacheCtx = Ctx & { refresh?: boolean }

	function cachedAnalytics(cache: Partial<AnalyticsCache<CacheCtx>> = {}) {
		const store = new Map<string, unknown>()
		const statements: string[] = []
		const events: AnalyticsQueryEvent[] = []
		const analytics = createAnalytics({
			datasets: [orders, refunds],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						statements.push(text)
						return [{ m_orders: 3 }]
					}
				}
			},
			tenant: (ctx: CacheCtx) => ctx.tenantId,
			authorize: (dataset, ctx) =>
				dataset.key !== 'refunds' || ctx.canSeeRefunds,
			now: () => new Date('2026-10-20T12:00:00Z'),
			onQuery: (event) => events.push(event),
			cache: {
				get: (key, { ctx }) => (ctx.refresh ? undefined : store.get(key)),
				set: (key, result) => store.set(key, result),
				...cache
			}
		})
		return { analytics, store, statements, events }
	}

	const ordersQuery = { dataset: 'orders', measures: ['orders'] } as const

	test('answers a repeated query from the cache', async () => {
		const { analytics, statements, events } = cachedAnalytics()

		const first = await analytics.query(ordersQuery, ctx)
		const second = await analytics.query(ordersQuery, ctx)

		expect(second).toEqual(first)
		expect(statements).toHaveLength(1)
		expect(events.map((event) => event.cache)).toEqual(['miss', 'hit'])
	})

	test('keys name the dataset and ignore how the query is written', async () => {
		const { analytics, store } = cachedAnalytics()

		await analytics.query(
			{
				measures: ['orders'],
				dataset: 'orders',
				period: { last: { days: 30 } }
			},
			ctx
		)
		await analytics.query(ordersQuery, ctx)

		expect([...store.keys()]).toEqual([
			expect.stringMatching(/^measurr:orders:[0-9a-f]{64}$/)
		])
	})

	test('a tenant, a period or a timezone of its own is a different entry', async () => {
		const { analytics, store } = cachedAnalytics()

		await analytics.query(ordersQuery, ctx)
		await analytics.query(ordersQuery, { ...ctx, tenantId: 't2' })
		await analytics.query(
			{ ...ordersQuery, period: { last: { days: 7 } } },
			ctx
		)

		expect(store.size).toBe(3)
	})

	test('a query the caller may not run never reaches the cache', async () => {
		const { analytics, store } = cachedAnalytics()
		const refundsQuery = { dataset: 'refunds', measures: ['refunds'] } as const
		await analytics.query(refundsQuery, { ...ctx, canSeeRefunds: true })
		expect(store.size).toBe(1)

		await expect(analytics.query(refundsQuery, ctx)).rejects.toMatchObject({
			code: 'forbidden'
		})
	})

	test('a miss from get bypasses the cache and stores the fresh result', async () => {
		const { analytics, statements, store } = cachedAnalytics()

		await analytics.query(ordersQuery, ctx)
		await analytics.query(ordersQuery, { ...ctx, refresh: true })

		expect(statements).toHaveLength(2)
		expect(store.size).toBe(1)
	})

	test('a stored value that is not a result is a miss', async () => {
		const { analytics, statements } = cachedAnalytics({
			get: () => ({ rows: 'stale' })
		})

		const result = await analytics.query(ordersQuery, ctx)

		expect(result.totals.orders).toBe(3)
		expect(statements).toHaveLength(1)
	})

	test('a failing cache never fails the query', async () => {
		const { analytics } = cachedAnalytics({
			get: async () => {
				throw new Error('redis is down')
			},
			set: () => {
				throw new Error('redis is down')
			}
		})

		const result = await analytics.query(ordersQuery, ctx)

		expect(result.totals.orders).toBe(3)
	})

	test('a key hashes the same identity text from release to release (apps persist keys)', async () => {
		const keys: string[] = []
		const o = table<Order>('orders')
		const ordersOnly = defineDataset({
			key: 'orders',
			label: 'Orders',
			description: 'One row per order.',
			from: o,
			tenantColumn: o.col('tenantId'),
			time: { created: { column: o.col('createdAt'), label: 'Created' } },
			measures: {
				orders: measure.count({ label: 'Orders' }),
				revenue: measure.sum(o.col('amount'), { label: 'Revenue' })
			},
			dimensions: {
				status: dimension.enum(o.col('status'), {
					label: 'Status',
					labels: { PAID: 'Paid', OPEN: 'Open', REFUNDED: 'Refunded' }
				})
			}
		})
		const analytics = createAnalytics({
			datasets: [ordersOnly],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'Europe/Copenhagen',
			rowScope: () => ({
				where: eq(o.col('status'), 'PAID'),
				cacheKey: 'paid-only'
			}),
			currency: () => 'EUR',
			now: () => new Date('2026-10-20T12:00:00Z'),
			cache: {
				get: (key) => {
					keys.push(key)
					return undefined
				},
				set: () => {}
			}
		})
		const hashed: string[] = []
		const digest = crypto.subtle.digest.bind(crypto.subtle)
		const spy = spyOn(crypto.subtle, 'digest').mockImplementation(
			(algorithm, data) => {
				hashed.push(new TextDecoder().decode(data as Uint8Array))
				return digest(algorithm, data)
			}
		)
		try {
			await analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['status'],
					filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }],
					period: { last: { days: 7 } },
					compareToPrevious: true
				},
				{ tenantId: 't1' }
			)
		} finally {
			spy.mockRestore()
		}

		const [text] = hashed
		expect(hashed).toHaveLength(1)
		expect(keys).toEqual([`measurr:orders:${await sha256(text ?? '')}`])
		expect(
			text?.replace(/"definition":"[0-9a-f]{64}"/, '"definition":"…"')
		).toBe(
			'{"currency":"single:EUR","definition":"…","period":["2026-10-14","2026-10-20"],"previous":["2026-10-07","2026-10-13"],"query":{"compare":"previousPeriod","compareToPrevious":true,"dataset":"orders","filters":[{"dimension":"status","op":"in","values":["PAID"]}],"groupBy":["status"],"groupingSets":null,"limit":20,"measures":["orders","revenue"],"period":{"last":{"days":7}},"sort":null,"time":"created","totals":true},"rowScope":"paid-only","tenant":"t1","timezone":"Europe/Copenhagen"}'
		)
	})
})

test('listDatasets says what values each measure gives', async () => {
	const [entry] = await analyticsWith({}).listDatasets(ctx)

	expect(
		Object.fromEntries(
			(entry?.measures ?? []).map((measure) => [measure.key, measure.valueType])
		)
	).toEqual({
		orders: 'count',
		customers: 'count',
		refunded: 'count',
		revenue: 'number',
		averageAmount: 'number',
		medianAmount: 'number',
		averageRating: 'number',
		p90Amount: 'number',
		largestAmount: 'number',
		hoursToShip: 'number',
		paidShare: 'ratio',
		refundRate: 'ratio'
	})
})

describe('query options', () => {
	/** Records every statement; answers grouped statements with `rows`, the rest with totals. */
	function recording(
		options: {
			rows?: Row[]
			concurrency?: number
			maxLimit?: number
			cache?: AnalyticsCache<Ctx>
			execute?: (signal: AbortSignal | undefined) => Promise<void>
		} = {}
	) {
		const statements: string[] = []
		const signals: (AbortSignal | undefined)[] = []
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }, execution) => {
						statements.push(text)
						signals.push(execution?.signal)
						await options.execute?.(execution?.signal)
						return text.includes('"g_')
							? (options.rows ?? [])
							: // `p_orders` is read only from a statement that counts both periods.
								[{ m_orders: 3, p_orders: 1 }]
					}
				}
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			...(options.concurrency && { concurrency: options.concurrency }),
			...(options.maxLimit && { maxLimit: options.maxLimit }),
			...(options.cache && { cache: options.cache })
		})
		return { analytics, statements, signals }
	}

	const byStatus = {
		dataset: 'orders',
		measures: ['orders'],
		groupBy: ['status']
	} as const
	const byRegion = {
		dataset: 'orders',
		measures: ['orders'],
		groupBy: ['region']
	} as const

	test('totals: false skips the totals branches and leaves totals out', async () => {
		const { analytics, statements } = recording({
			rows: [
				{ __part: 0, g_region: 'r1', g_region__label: 'North', m_orders: 2 },
				{ __part: 1, g_region: 'r1', g_region__label: 'North', m_orders: 1 }
			]
		})

		const result = await analytics.query(
			{ ...byRegion, totals: false, compareToPrevious: true },
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(statements[0]).not.toContain('2 AS "__part"')
		expect('totals' in result).toBe(false)
		expect('totals' in result.previous).toBe(false)
		expect(result.rows[0]?.orders).toBe(2)
		expect(result.previous.rows[0]?.orders).toBe(1)
		// @ts-expect-error a result without totals says so in its type
		void result.totals
	})

	test('a comparison that does not group reads both periods in one statement', async () => {
		const { analytics, statements } = recording()

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['orders'], compareToPrevious: true },
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(result.totals).toEqual({ orders: 3 })
		expect(result.previous.totals).toEqual({ orders: 1 })
		expect(result.previous.rows).toEqual([{ orders: 1 }])
	})

	test('an unbounded grouped comparison reads rows and totals of both periods in one CTE statement', async () => {
		const { analytics, statements } = recording({
			rows: [
				{ __part: 0, g_region: 'r1', g_region__label: 'North', m_orders: 2 },
				{ __part: 1, g_region: 'r1', g_region__label: 'North', m_orders: 1 },
				{ __part: 2, g_region: null, g_region__label: null, m_orders: 3 },
				{ __part: 3, g_region: null, g_region__label: null, m_orders: 1 }
			]
		})

		const result = await analytics.query(
			{ ...byRegion, compareToPrevious: true },
			ctx
		)

		expect(statements).toHaveLength(1)
		expect(result.totals).toEqual({ orders: 3 })
		expect(result.previous.totals).toEqual({ orders: 1 })
	})

	test('bounded additive grouped comparison collapses rows and totals into one single scan', async () => {
		const { analytics, statements } = recording({
			rows: [
				{
					g_status: 'PAID',
					__c_curr: 2,
					__c_prev: 1,
					m_orders: 2,
					p_orders: 1
				},
				{
					g_status: 'OPEN',
					__c_curr: 1,
					__c_prev: 0,
					m_orders: 1,
					p_orders: 0
				}
			]
		})

		const result = await analytics.query(
			{ ...byStatus, compareToPrevious: true },
			ctx
		)

		// One single scan: both periods' rows AND JS-rolled-up totals.
		expect(statements).toHaveLength(1)
		expect(result.totals).toEqual({ orders: 3 })
		expect(result.previous.totals).toEqual({ orders: 1 })
		expect(result.rows.map((r) => [r.status.key, r.orders])).toEqual([
			['PAID', 2],
			['OPEN', 1]
		])
		// OPEN had 0 rows in previous period, so it is omitted from previous.rows.
		expect(result.previous.rows.map((r) => [r.status.key, r.orders])).toEqual([
			['PAID', 1]
		])
	})

	test('falsy filters are skipped, so a filter can be conditional', async () => {
		const { analytics, statements } = recording()
		const ordersWith = (status?: 'OPEN' | 'PAID') =>
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					filters: [
						status && { dimension: 'status', op: 'in', values: [status] },
						null,
						false
					]
				},
				ctx
			)

		await ordersWith()
		await ordersWith('PAID')

		expect(statements[0]).not.toContain('"status"')
		expect(statements[1]).toContain('"orders"."status" =')
		// A model is not offered the shortcut.
		expect(
			analytics.querySchema().safeParse({
				dataset: 'orders',
				measures: ['orders'],
				filters: [null]
			}).success
		).toBe(false)
	})

	test('label lookups for several filters run at once', async () => {
		let running = 0
		let most = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						if (!text.includes('AS "label"')) return [{ m_orders: 1 }]
						most = Math.max(most, ++running)
						await Bun.sleep(5)
						running--
						return text.includes('"tags"')
							? [{ key: 't1', label: 'Complaint' }]
							: [{ key: 'north', label: 'North' }]
					}
				}
			},
			tenant: (ctx: Ctx) => ctx.tenantId
		})

		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [
					{ dimension: 'region', op: 'in', values: ['North'] },
					{ dimension: 'tag', op: 'in', values: ['Complaint'] }
				]
			},
			ctx
		)

		expect(most).toBe(2)
	})

	test('totals stay the default, and models are not offered the option', async () => {
		const { analytics, statements } = recording()

		const result = await analytics.query(byRegion, ctx)

		expect(statements).toHaveLength(2)
		expect(result.totals.orders).toBe(3)
		expect(
			JSON.stringify(z.toJSONSchema(analytics.querySchema()))
		).not.toContain('"totals"')
	})

	test('maxLimit raises the limit for app code; the schema a model gets keeps 100', async () => {
		const { analytics, statements } = recording({ maxLimit: 500 })

		await analytics.query({ ...byStatus, limit: 300 }, ctx)

		expect(statements[0]).toContain('LIMIT 301')
		expect(
			analytics.querySchema().safeParse({ ...byStatus, limit: 300 }).success
		).toBe(false)
		await expect(
			recording().analytics.query({ ...byStatus, limit: 300 }, ctx)
		).rejects.toMatchObject({ code: 'invalid_query' })
	})

	test('a result describes its grouped dimensions and measures', async () => {
		const { analytics } = recording()

		const result = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'paidShare'],
				groupBy: ['day', 'size']
			},
			ctx
		)

		expect(result.fields).toEqual({
			groupBy: [
				{ key: 'day', label: 'Day', kind: 'timeBucket', unit: 'day' },
				{
					key: 'size',
					label: 'Size',
					kind: 'computed',
					values: [
						{ key: 'large', label: 'Large' },
						{ key: 'medium', label: 'Medium' },
						{ key: 'small', label: 'Small' }
					]
				}
			],
			measures: [
				{ key: 'orders', label: 'Orders', valueType: 'count' },
				{ key: 'paidShare', label: 'Paid', valueType: 'ratio' }
			]
		})
		expect(AnalyticsResultSchema.parse(result).fields).toEqual(result.fields)
	})

	test('concurrency caps the statements running at once', async () => {
		let running = 0
		let most = 0
		const { analytics, statements } = recording({
			concurrency: 2,
			execute: async () => {
				most = Math.max(most, ++running)
				await new Promise((resolve) => setTimeout(resolve, 5))
				running--
			}
		})

		await Promise.all(
			[1, 2, 3, 4].map((days) =>
				analytics.query(
					{ ...byRegion, period: { last: { days } }, compareToPrevious: true },
					ctx
				)
			)
		)

		// Each adjacent grouped comparison runs in one CTE statement.
		expect(statements).toHaveLength(4)
		expect(most).toBe(2)
	})

	test('an aborted query rejects with the reason and reaches the source', async () => {
		const controller = new AbortController()
		const { analytics, signals } = recording({
			execute: async (signal) => {
				controller.abort(new Error('gone'))
				signal?.throwIfAborted()
			}
		})

		await expect(
			analytics.query(byStatus, ctx, { signal: controller.signal })
		).rejects.toThrow('gone')
		expect(signals[0]?.aborted).toBe(true)
		expect(signals[0]?.reason).toBe(controller.signal.reason)
		await expect(
			analytics.query(byStatus, ctx, { signal: controller.signal })
		).rejects.toThrow('gone')
	})

	test('a waiting statement leaves the queue when its query aborts', async () => {
		let release = () => {}
		const { analytics, statements } = recording({
			concurrency: 1,
			execute: () => new Promise((resolve) => (release = resolve))
		})
		const first = analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			ctx
		)
		const controller = new AbortController()
		const second = analytics.query(
			{ dataset: 'orders', measures: ['revenue'] },
			ctx,
			{ signal: controller.signal }
		)
		await Bun.sleep(1)
		controller.abort(new Error('gone'))

		await expect(second).rejects.toThrow('gone')
		release()
		await first
		expect(statements).toHaveLength(1)
	})

	test('with a cache, identical queries in flight share one run', async () => {
		const store = new Map<string, unknown>()
		const cache: AnalyticsCache<Ctx> = {
			get: (key) => store.get(key),
			set: (key, result) => store.set(key, result)
		}
		const { analytics, statements } = recording({
			cache,
			execute: () => Bun.sleep(5)
		})

		const [a, b] = await Promise.all([
			analytics.query(byRegion, ctx),
			analytics.query(byRegion, ctx)
		])

		expect(a).toEqual(b)
		expect(statements).toHaveLength(2)
	})

	test('a shared run goes on while one of its callers still waits', async () => {
		const { analytics, statements } = recording({
			cache: { get: () => null, set: () => {} },
			execute: () => Bun.sleep(5)
		})
		const controller = new AbortController()

		const gone = analytics.query(byRegion, ctx, { signal: controller.signal })
		const kept = analytics.query(byRegion, ctx)
		await Bun.sleep(1)
		controller.abort(new Error('gone'))

		await expect(gone).rejects.toThrow('gone')
		expect((await kept).totals.orders).toBe(3)
		expect(statements).toHaveLength(2)
	})

	test('a changed definition is a different cache entry', async () => {
		const keys: string[] = []
		const cache: AnalyticsCache<Ctx> = {
			get: () => null,
			set: (key) => keys.push(key)
		}
		const relabeled = {
			...orders,
			measures: {
				...orders.measures,
				orders: { ...orders.measures.orders, label: 'Placed orders' }
			}
		}
		for (const dataset of [orders, relabeled]) {
			await createAnalytics({
				datasets: [dataset],
				sources: {
					main: { dialect: postgresDialect(), execute: async () => [] }
				},
				tenant: (ctx: Ctx) => ctx.tenantId,
				cache
			}).query({ dataset: 'orders', measures: ['orders'] }, ctx)
		}

		expect(keys).toHaveLength(2)
		expect(keys[0]).not.toBe(keys[1])
	})

	test('a parameter or a derived calculation changing invalidates persisted results', async () => {
		const store = new Map<string, unknown>()
		const order = table<Order>('orders')
		const read = async (status: Order['status'], invert: boolean) => {
			const counts = defineDataset({
				key: 'counts',
				label: 'Counts',
				description: 'Orders of the selected status',
				from: order,
				tenantColumn: order.col('tenantId'),
				time: null,
				measures: {
					total: measure.count({ label: 'Total' }),
					selected: measure.countWhere(eq(order.col('status'), status), {
						label: 'Selected'
					}),
					rate: invert
						? measure.ratio('total', 'selected', { label: 'Rate' })
						: measure.ratio('selected', 'total', { label: 'Rate' })
				},
				dimensions: {}
			})
			const analytics = createAnalytics({
				datasets: [counts],
				sources: {
					main: memorySource({
						orders: ['OPEN', 'PAID', 'PAID'].map((status) => ({
							status,
							tenantId: 't1'
						}))
					})
				},
				tenant: () => 't1',
				cache: {
					get: (key) => store.get(key),
					set: (key, value) => store.set(key, value)
				}
			})
			return (
				await analytics.query({ dataset: 'counts', measures: ['rate'] }, {})
			).totals.rate
		}
		expect(await read('OPEN', false)).toBeCloseTo(1 / 3)
		expect(await read('PAID', false)).toBeCloseTo(2 / 3)
		expect(await read('PAID', true)).toBeCloseTo(3 / 2)
		expect(await read('OPEN', false)).toBeCloseTo(1 / 3)
		expect(store.size).toBe(3)
	})

	test('onQuery and the cache hear the metric a query runs for', async () => {
		const events: AnalyticsQueryEvent[] = []
		const entries: unknown[] = []
		await createAnalytics({
			datasets: [orders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			onQuery: (event) => events.push(event),
			cache: { get: () => null, set: (_, __, entry) => entries.push(entry) }
		}).query({ dataset: 'orders', measures: ['orders'] }, ctx, {
			metric: 'orders.count'
		})

		expect(events[0]?.metric).toBe('orders.count')
		expect(entries).toMatchObject([
			{
				dataset: 'orders',
				ctx,
				metric: 'orders.count',
				historical: false
			}
		])
		expect((entries[0] as { period?: unknown }).period).toBeDefined()
	})
})

describe('period and scope', () => {
	const analytics = createAnalytics({
		datasets: [orders],
		sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
		tenant: (ctx: { tenantId?: string }) => ctx.tenantId,
		timezone: () => 'Europe/Copenhagen',
		now: () => new Date('2026-11-10T23:30:00Z')
	})

	test('period resolves local days in the timezone of ctx', async () => {
		expect(await analytics.period({ last: { days: 7 } }, {})).toMatchObject({
			from: '2026-11-05',
			to: '2026-11-11',
			timezone: 'Europe/Copenhagen',
			days: 7
		})
		expect(await analytics.period({ all: true }, {})).toBeNull()
		await expect(
			analytics.period({ from: '2026-11-02', to: '2026-11-01' }, {})
		).rejects.toMatchObject({ code: 'invalid_period' })
	})

	test('scope is the tenant every query gets, and refuses none', () => {
		expect(analytics.scope({ tenantId: 't1' })).toBe('t1')
		expect(() => analytics.scope({})).toThrow('without a tenant')
	})
})

test('listDatasets gives a resolved measure its own value type', async () => {
	const order = table<Order>('orders')
	const resolved = defineDataset({
		key: 'resolvedOrders',
		label: 'Orders',
		description: 'One row per order.',
		from: order,
		tenantColumn: order.col('tenantId'),
		time: { created: { column: order.col('createdAt'), label: 'Created' } },
		measures: {
			orders: measure.count({ label: 'Orders' }),
			forecast: measure.resolved({
				label: 'Forecast',
				result: 'count',
				uses: ['orders']
			}),
			perDay: measure.resolved({
				label: 'Per day',
				result: 'number',
				uses: ['orders']
			})
		},
		dimensions: {}
	})
	const [entry] = await createAnalytics({
		datasets: [resolved],
		sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
		tenant: () => 't1',
		resolvers: {
			resolvedOrders: {
				forecast: () => ({ rows: [], totals: 0 }),
				perDay: () => ({ rows: [], totals: null })
			}
		}
	}).listDatasets({})

	expect(entry?.measures.map((m) => m.valueType)).toEqual([
		'count',
		'count',
		'number'
	])
})

test('defineDataset merges derivedMeasures and callback dimensions and refuses duplicates', () => {
	const order = table<Order>('orders')
	const dataset = defineDataset({
		key: 'builderOrders',
		label: 'Orders',
		description: 'Built with callback helpers.',
		from: order,
		tenantColumn: order.col('tenantId'),
		time: { created: { column: order.col('createdAt'), label: 'Created' } },
		measures: {
			orders: measure.count({ label: 'Orders' }),
			revenue: measure.sum(order.col('amount'), { label: 'Revenue' })
		},
		derivedMeasures: ({ ratio }) => ({
			avgOrder: ratio('revenue', 'orders', { label: 'Avg order' })
		}),
		dimensions: (dim) => ({
			day: dim.timeBucket('created', 'day')
		})
	})

	expect(Object.keys(dataset.measures)).toEqual([
		'orders',
		'revenue',
		'avgOrder'
	])
	expect(Object.keys(dataset.dimensions)).toEqual(['day'])

	expect(() =>
		// @ts-expect-error typecheck catches the duplicate; the runtime check covers untyped definitions
		defineDataset({
			key: 'dupOrders',
			label: 'Orders',
			description: 'Duplicate derived measure.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			derivedMeasures: ({ resolved }) => ({
				orders: resolved({ label: 'Duplicate', result: 'count' })
			}),
			dimensions: {}
		})
	).toThrow('derived measure orders duplicates a measure')

	expect(() =>
		dimension.number(
			order.col('amount'),
			// @ts-expect-error cannot be both groupOnly and filterOnly
			{
				label: 'Amount',
				groupOnly: true,
				filterOnly: true
			}
		)
	).toThrow('cannot be both groupOnly and filterOnly')
})

describe('bypassCache, timeoutMs, rowScope, listValues and formula access', () => {
	test('bypassCache skips cache reads, skips in-flight dedupe, and writes fresh value back', async () => {
		const store = new Map<string, unknown>()
		let runs = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: ++runs }]
				}
			},
			tenant: () => 't1',
			cache: {
				get: (key) => store.get(key),
				set: (key, value) => store.set(key, value)
			}
		})

		const first = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{}
		)
		expect(first.totals.orders).toBe(1)

		// Cached hit
		const second = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{}
		)
		expect(second.totals.orders).toBe(1)

		// Bypass cache runs fresh and overwrites cached value
		const refreshed = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{},
			{ bypassCache: true }
		)
		expect(refreshed.totals.orders).toBe(2)

		// Subsequent normal query reads the refreshed cached value
		const afterRefresh = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{}
		)
		expect(afterRefresh.totals.orders).toBe(2)
		expect(runs).toBe(2)
	})

	test('timeoutMs aborts a slow query with TimeoutError', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: (_stmt, opts) =>
						new Promise((_resolve, reject) => {
							opts?.signal?.addEventListener('abort', () =>
								reject(opts.signal?.reason)
							)
						})
				}
			},
			tenant: () => 't1'
		})

		await expect(
			analytics.query(
				{ dataset: 'orders', measures: ['orders'] },
				{},
				{ timeoutMs: 15 }
			)
		).rejects.toMatchObject({ name: 'TimeoutError' })
	})

	test('rowScope isolates cache keys, validates columns and supports joined tables without cycles', async () => {
		type OrderRow = {
			id: string
			tenantId: string
			regionId: string
			createdAt: Date
		}
		type RegionRow = { id: string; code: string }
		const ord = table<OrderRow>('orders')
		const reg = ord.leftJoin(table<RegionRow>('regions'), (r) =>
			eq(r.col('id'), ord.col('regionId'))
		)
		const stray = table<{ id: string }>('stray')

		const ds = defineDataset({
			key: 'orders',
			label: 'Orders',
			description: 'Orders',
			from: ord,
			tenantColumn: ord.col('tenantId'),
			time: { created: { column: ord.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {}
		})

		const store = new Map<string, unknown>()
		let runs = 0
		const analytics = createAnalytics({
			datasets: [ds],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						runs++
						return [{ m_count: stmt.values.includes('EU') ? 10 : 20 }]
					}
				}
			},
			tenant: () => 't1',
			rowScope: (_dataset, c: { region: string; bad?: boolean }) =>
				c.bad ? eq(stray.col('id'), 'x') : eq(reg.col('code'), c.region),
			cache: {
				get: (key) => store.get(key),
				set: (key, value) => store.set(key, value)
			}
		})

		const eu = await analytics.query(
			{ dataset: 'orders', measures: ['count'] },
			{ region: 'EU' }
		)
		const us = await analytics.query(
			{ dataset: 'orders', measures: ['count'] },
			{ region: 'US' }
		)
		const euCached = await analytics.query(
			{ dataset: 'orders', measures: ['count'] },
			{ region: 'EU' }
		)
		expect([eu.totals.count, us.totals.count, euCached.totals.count]).toEqual([
			10, 20, 10
		])
		expect(runs).toBe(2)

		await expect(
			analytics.query(
				{ dataset: 'orders', measures: ['count'] },
				{ region: 'EU', bad: true }
			)
		).rejects.toThrow(/not joined to orders/)
	})

	test('formula inherits access from referenced measures and rejects empty between filters', async () => {
		const ord = table<Order>('orders')
		const ds = defineDataset({
			key: 'finance',
			label: 'Finance',
			description: 'Finance',
			from: ord,
			tenantColumn: ord.col('tenantId'),
			time: { created: { column: ord.col('createdAt'), label: 'Created' } },
			measures: {
				revenue: measure.sum(ord.col('amount'), { label: 'Revenue' }),
				cost: measure.sum(ord.col('cost'), { label: 'Cost', access: 'staff' })
			},
			derivedMeasures: ({ formula }) => ({
				profit: formula((m) => m('revenue').sub(m('cost')), { label: 'Profit' })
			}),
			dimensions: {
				rating: dimension.number(ord.col('rating'), { label: 'Rating' }),
				status: dimension.enum(ord.col('status'), {
					label: 'Status',
					labels: { OPEN: 'Open', PAID: 'Paid', REFUNDED: 'Refunded' },
					access: 'staff'
				})
			}
		})

		const analytics = createAnalytics({
			datasets: [ds],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: () => 't1',
			authorizeField: (_ds, _key, access, c: { staff: boolean }) =>
				access === 'staff' ? c.staff : true
		})

		await expect(
			analytics.query(
				{ dataset: 'finance', measures: ['profit'] },
				{ staff: false }
			)
		).rejects.toMatchObject({ code: 'forbidden' })

		// listValues enforces authorizeField and refuses non-discrete dimensions / bad limits
		await expect(
			analytics.listValues('finance', 'status', { staff: false })
		).rejects.toMatchObject({ code: 'forbidden' })
		expect(
			await analytics.listValues(
				'finance',
				'status',
				{ staff: true },
				{ limit: 2 }
			)
		).toEqual([
			{ key: 'OPEN', label: 'Open' },
			{ key: 'PAID', label: 'Paid' }
		])
		await expect(
			analytics.listValues('finance', 'rating' as never, { staff: true })
		).rejects.toMatchObject({ code: 'invalid_query' })
		await expect(
			analytics.listValues('finance', 'status', { staff: true }, { limit: 0 })
		).rejects.toMatchObject({ code: 'invalid_query' })

		// between with neither from nor to is refused at runtime
		await expect(
			analytics.query(
				{
					dataset: 'finance',
					measures: ['revenue'],
					filters: [{ dimension: 'rating', op: 'between' } as never]
				},
				{ staff: true }
			)
		).rejects.toMatchObject({ code: 'invalid_query' })
	})

	test('rowScope fails closed without allRows, maps to 401 and supports lookup.scopeColumns', async () => {
		type Item = {
			id: string
			tenantId: string
			locationId: string
			createdAt: Date
		}
		type Location = { id: string; tenantId: string; name: string }
		const item = table<Item>('items')
		const loc = item.leftJoin(table<Location>('locations'), (l) =>
			eq(l.col('id'), item.col('locationId'))
		)
		const ds = defineDataset({
			key: 'items',
			label: 'Items',
			description: 'Items',
			from: item,
			tenantColumn: item.col('tenantId'),
			time: { created: { column: item.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {
				location: dimension.relation({
					label: 'Location',
					key: loc.col('id'),
					name: loc.col('name'),
					lookup: {
						tenantColumn: loc.col('tenantId'),
						scopeColumns: [mapColumn(item.col('locationId'), loc.col('id'))]
					}
				})
			}
		})

		const seenSql: string[] = []
		const analytics = createAnalytics({
			datasets: [ds],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						seenSql.push(stmt.text)
						if (stmt.text.includes('AS "label"')) {
							return [{ key: 'l1', label: 'North' }]
						}
						return [{ m_count: 3 }]
					}
				}
			},
			tenant: () => 't1',
			rowScope: (
				_dataset,
				ctx: {
					locations?: string[] | 'all'
					itemId?: string
					withLocation?: boolean
				}
			) => {
				if (ctx.locations === 'all') return allRows
				if (ctx.itemId) return eq(item.col('id'), ctx.itemId)
				if (ctx.withLocation)
					return exists(table<Location>('locations'), (l) =>
						eq(l.col('id'), item.col('locationId'))
					)
				if (!ctx.locations) return undefined as never
				return inList(item.col('locationId'), ctx.locations)
			}
		})

		expect(analytics.hasRowScope).toBe(true)

		// Missing rowScope fails closed across query, explain, listValues and rowScope()
		await expect(
			analytics.query({ dataset: 'items', measures: ['count'] }, {})
		).rejects.toMatchObject({ code: 'missing_row_scope' })
		await expect(
			analytics.explain({ dataset: 'items', measures: ['count'] }, {})
		).rejects.toMatchObject({ code: 'missing_row_scope' })
		await expect(
			analytics.listValues('items', 'location', {})
		).rejects.toMatchObject({ code: 'missing_row_scope' })
		await expect(analytics.rowScope('items', {})).rejects.toMatchObject({
			code: 'missing_row_scope'
		})
		expect(
			toHttpError(new AnalyticsError('missing_row_scope', 'missing')).status
		).toBe(401)

		// allRows allows unrestricted access
		expect(await analytics.rowScope('items', { locations: 'all' })).toEqual({
			where: null,
			cacheKey: null
		})
		const allRes = await analytics.query(
			{ dataset: 'items', measures: ['count'] },
			{ locations: 'all' }
		)
		expect(allRes.totals.count).toBe(3)

		// Scoped lookup stays on lookup table when scopeColumns cover rowScope
		seenSql.length = 0
		await analytics.listValues('items', 'location', { locations: ['l1'] })
		expect(seenSql[0]).toContain('FROM "locations"')
		expect(seenSql[0]).not.toContain('FROM "items"')
		expect(seenSql[0]).toContain('"locations"."id" =')

		// A rowScope on a column scopeColumns does not map, or with a subquery, reads the items
		for (const ctx of [{ itemId: 'i1' }, { withLocation: true }]) {
			seenSql.length = 0
			await analytics.listValues('items', 'location', ctx)
			expect(seenSql[0]).toContain('FROM "items"')
		}
		expect(() =>
			mapColumn(eq(item.col('id'), 'x') as never, loc.col('id') as never)
		).toThrow()
	})

	test('sameWeekdays, previousYearSameWeekdays and configurable maxPeriodDays', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 1 }]
				}
			},
			tenant: () => 't1',
			now: () => new Date('2026-10-07T10:00:00Z'),
			maxPeriodDays: 1826
		})

		const sevenDayStmts = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'sameWeekdays'
			},
			{}
		)
		expect(sevenDayStmts).toHaveLength(1)

		const fiveDayStmts = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-05', to: '2026-10-09' },
				compare: 'sameWeekdays'
			},
			{}
		)
		expect(fiveDayStmts).toHaveLength(2)

		const yoySw = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYearSameWeekdays'
			},
			{}
		)
		expect(yoySw.previous.period).toEqual({
			from: '2025-10-02',
			to: '2025-10-08',
			timezone: 'UTC'
		})

		const threeYear = await analytics.period(
			{ from: '2023-01-01', to: '2026-01-01' },
			{}
		)
		expect(threeYear?.days).toBe(1097)
		expect(
			analytics.querySchema().safeParse({
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 1000 } }
			}).success
		).toBe(false)
	})

	test('app limits (maxMeasures, maxGroupBy) and exposed groupingSets', async () => {
		expect(hierarchySets(['status', 'region'])).toEqual([
			['status', 'region'],
			['status'],
			[]
		])
		expect(crossGroupingSets([['status'], []], [['region'], []])).toEqual([
			['status', 'region'],
			['status'],
			['region'],
			[]
		])

		const rowsData: Order[] = [
			{
				id: 'o1',
				tenantId: 't1',
				customerId: 'c1',
				status: 'PAID',
				amount: 100,
				cost: 40,
				rating: 5,
				regionId: 'r1' as Order['regionId'],
				isTest: false,
				createdAt: new Date('2026-10-02T10:00:00Z'),
				shippedAt: new Date('2026-10-03T10:00:00Z'),
				metadata: null
			},
			{
				id: 'o2',
				tenantId: 't1',
				customerId: 'c2',
				status: 'PAID',
				amount: 200,
				cost: 80,
				rating: 4,
				regionId: null,
				isTest: false,
				createdAt: new Date('2026-10-03T10:00:00Z'),
				shippedAt: new Date('2026-10-04T10:00:00Z'),
				metadata: null
			},
			{
				id: 'o3',
				tenantId: 't1',
				customerId: 'c1',
				status: 'OPEN',
				amount: 50,
				cost: 20,
				rating: 3,
				regionId: 'r2' as Order['regionId'],
				isTest: false,
				createdAt: new Date('2026-10-04T10:00:00Z'),
				shippedAt: null,
				metadata: null
			},
			{
				id: 'o4',
				tenantId: 't1',
				customerId: 'c3',
				status: 'REFUNDED',
				amount: 75,
				cost: 30,
				rating: 2,
				regionId: 'r1' as Order['regionId'],
				isTest: false,
				createdAt: new Date('2026-09-25T10:00:00Z'),
				shippedAt: null,
				metadata: null
			}
		]
		const regionRows = [
			{ id: 'r1', tenantId: 't1', name: 'North' },
			{ id: 'r2', tenantId: 't1', name: 'South' }
		]

		let executedCount = 0
		const inner = rowSource({
			tables: {
				orders: () => rowsData,
				regions: () => regionRows
			}
		})
		const countingSource = {
			dialect: inner.dialect,
			execute: async (
				stmt: Parameters<typeof inner.execute>[0],
				opts?: Parameters<typeof inner.execute>[1]
			) => {
				executedCount++
				return inner.execute(stmt, opts)
			}
		}

		const app = createAnalytics({
			datasets: [orders],
			sources: { db: countingSource },
			tenant: () => 't1',
			now: () => new Date('2026-10-07T10:00:00Z'),
			maxMeasures: 6,
			maxGroupBy: 3
		})
		expect(app.maxMeasures).toBe(6)
		expect(app.maxGroupBy).toBe(3)

		// LLM querySchema keeps default caps (4 measures, 2 groupBy, no groupingSets).
		expect(
			app.querySchema().safeParse({
				dataset: 'orders',
				measures: [
					'orders',
					'revenue',
					'averageAmount',
					'averageRating',
					'customers'
				]
			}).success
		).toBe(false)
		expect(
			app.querySchema().safeParse({
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status', 'region', 'day']
			}).success
		).toBe(false)

		// Raised caps work at runtime and single-scan groupingSets returns every level.
		const res = await app.query(
			{
				dataset: 'orders',
				measures: [
					'orders',
					'revenue',
					'averageAmount',
					'averageRating',
					'customers'
				],
				groupBy: ['status', 'region'],
				groupingSets: hierarchySets(['status', 'region']),
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(executedCount).toBe(1)
		expect(res.totals.orders).toBe(3)
		expect(res.totals.revenue).toBe(350)
		// `['status', 'region']` is in groupingSets, so `res.rows` mirrors it.
		expect(res.rows).toEqual(res.groupingSets[0].rows)
		expect(res.groupingSets.map((g) => g.groupBy)).toEqual([
			['status', 'region'],
			['status'],
			[]
		])
		// NULL region key stays distinct from subtotal rows!
		const nullRegionRow = res.groupingSets[0].rows.find(
			(r) => r.status.key === 'PAID' && r.region.key === null
		)
		expect(nullRegionRow?.revenue).toBe(200)
		const paidSubtotal = res.groupingSets[1].rows.find(
			(r) => r.status.key === 'PAID'
		)
		expect(paidSubtotal?.revenue).toBe(300)
		expect(res.groupingSets[2].rows).toHaveLength(1)
		expect(res.groupingSets[2].rows[0]?.revenue).toBe(350)

		// Without full groupBy in groupingSets, `rows` is empty, `totals` still populated from internal [].
		const partial = await app.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status', 'region'],
				groupingSets: [['status']],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(partial.rows).toEqual([])
		expect(partial.totals.orders).toBe(3)
		expect(partial.groupingSets).toHaveLength(1)
		expect(partial.groupingSets[0].rows).toHaveLength(2)

		// Per-set limit + truncated flag + totals: false + comparison.
		const limited = await app.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status', 'region'],
				groupingSets: [['status', 'region'], ['status']],
				limit: 1,
				totals: false,
				compare: 'previousPeriod',
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(limited.truncated).toBe(true)
		expect('totals' in limited).toBe(false)
		expect(limited.groupingSets[0].rows).toHaveLength(1)
		expect(limited.groupingSets[1].rows).toHaveLength(1)
		expect(limited.previous.groupingSets[0].rows).toHaveLength(1)
		expect(limited.previous.groupingSets[0].rows[0]?.status.key).toBe(
			'REFUNDED'
		)

		// Fallback dialect (capabilities.groupingSets = false) produces identical results.
		let fallbackExecCount = 0
		const fallbackApp = createAnalytics({
			datasets: [orders],
			sources: {
				db: {
					dialect: { ...inner.dialect, capabilities: { groupingSets: false } },
					execute: async (stmt, opts) => {
						fallbackExecCount++
						return inner.execute(stmt, opts)
					}
				}
			},
			tenant: () => 't1',
			now: () => new Date('2026-10-07T10:00:00Z')
		})
		const fallbackRes = await fallbackApp.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status', 'region'],
				groupingSets: [['status', 'region'], ['status']],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		// 3 unique sets: ['status', 'region'], ['status'], and internal [] for totals.
		expect(fallbackExecCount).toBe(3)
		expect(fallbackRes.totals.revenue).toBe(350)
		expect(fallbackRes.groupingSets[0].rows).toHaveLength(3)
		expect(fallbackRes.groupingSets[1].rows).toHaveLength(2)

		// Validation rejects manyToMany and dims outside groupBy.
		await expect(
			app.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['tag'],
					groupingSets: [['tag']] as never
				},
				{}
			)
		).rejects.toMatchObject({ code: 'invalid_query' })
		await expect(
			app.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['status'],
					groupingSets: [['region']] as never
				},
				{}
			)
		).rejects.toMatchObject({ code: 'invalid_query' })

		// Postgres and ClickHouse SQL emit bounded per-grouping-set limits.
		const pgExplainApp = createAnalytics({
			datasets: [orders],
			sources: { db: { dialect: postgresDialect(), execute: async () => [] } },
			tenant: () => 't1',
			now: () => new Date('2026-10-07T10:00:00Z')
		})
		const pgStmts = await pgExplainApp.explain(
			{
				dataset: 'orders',
				measures: ['revenue'],
				groupBy: ['status', 'region'],
				groupingSets: [['status', 'region'], ['status']],
				limit: 25,
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(pgStmts).toHaveLength(1)
		expect(pgStmts[0]?.text).toContain('GROUP BY GROUPING SETS')
		expect(pgStmts[0]?.text).toContain(
			'row_number() OVER (PARTITION BY "_gs"."__gid"'
		)
		expect(pgStmts[0]?.text).toContain('WHERE "_lim"."__rn" <= 26')

		const chExplainApp = createAnalytics({
			datasets: [sales],
			sources: {
				db: { dialect: clickhouseDialect(), execute: async () => [] }
			},
			tenant: () => 't1',
			authorizeField: () => true,
			now: () => new Date('2026-10-07T10:00:00Z')
		})
		const chStmts = await chExplainApp.explain(
			{
				dataset: 'sales',
				measures: ['revenue'],
				groupBy: ['status', 'customer'],
				groupingSets: [['status', 'customer'], ['status']],
				limit: 25,
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{}
		)
		expect(chStmts).toHaveLength(1)
		expect(chStmts[0]?.text).toContain('GROUP BY GROUPING SETS')
		expect(chStmts[0]?.text).toContain('LIMIT 26 BY `__gid`')
	})

	test('fast query parser and cache validator stay strictly equivalent to Zod schemas', async () => {
		const store = new Map<string, string>()
		let execs = 0
		const base = memorySource(orderTables)
		const app = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: base.dialect,
					execute: async (stmt, opts) => {
						execs++
						return base.execute(stmt, opts)
					}
				}
			},
			tenant: () => 'A',
			now: () => new Date('2026-10-07T10:00:00Z'),
			cache: {
				get: async (key) => {
					const raw = store.get(key)
					return raw ? JSON.parse(raw) : undefined
				},
				set: async (key, value) => {
					store.set(key, JSON.stringify(value))
				}
			}
		})

		// Valid query exercises fastParseQuery and populates cache, then hits fast isValidCachedResult
		const q = {
			dataset: 'orders' as const,
			measures: ['orders', 'averageAmount'] as const,
			groupBy: ['status'] as const,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['PAID' as const]
				}
			],
			period: { last: { days: 30 } },
			sort: { by: 'orders' as const, direction: 'desc' as const },
			limit: 10
		}
		const first = await app.query(q, {})
		const second = await app.query(q, {})
		expect(second).toEqual(first)
		expect(execs).toBe(1)

		// Corrupt cached entry (missing rows array) is rejected by isValidCachedResult and recomputed
		for (const key of store.keys()) {
			store.set(key, JSON.stringify({ dataset: 'orders', broken: true }))
		}
		const third = await app.query(q, {})
		expect(third).toEqual(first)
		expect(execs).toBe(2)

		// Malformed queries fall back to Zod and reject cleanly with invalid_query
		for (const bad of [
			{ dataset: 'orders', measures: ['nonexistent'] },
			{ dataset: 'orders', measures: ['constructor'] },
			{ dataset: 'orders', measures: ['orders'], time: 'toString' },
			...[
				{ dimension: 'status', op: 'in', values: ['__proto__'] },
				{ dimension: 'region', op: 'in', values: [Number.NaN] },
				{ dimension: 'rating', op: 'between', from: -Infinity },
				{ dimension: 'rating', op: 'lt', value: '3' },
				{ dimension: 'day', op: 'gte', value: '2026-02-29' },
				{ dimension: 'status', op: 'gt', value: 'PAID' }
			].map((filter) => ({
				dataset: 'orders',
				measures: ['orders'],
				filters: [filter]
			})),
			{ dataset: 'orders', measures: ['orders'], limit: -5 },
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 0 } }
			},
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'bogus', values: ['PAID'] }]
			},
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				groupingSets: Array.from({ length: 33 }, () => ['status'])
			}
		]) {
			await expect(app.query(bad as never, {})).rejects.toMatchObject({
				code: 'invalid_query'
			})
		}

		// Valid groupingSets query uses fastParseQuery + fast cache validation cleanly
		const gsQuery = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			groupBy: ['status'] as const,
			groupingSets: [['status'] as const, [] as const],
			period: { last: { days: 30 } }
		}
		const gs1 = await app.query(gsQuery, {})
		const gs2 = await app.query(gsQuery, {})
		expect(gs2).toEqual(gs1)
		expect(gs1.groupingSets).toHaveLength(2)
	})
})
