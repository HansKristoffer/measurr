import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import { BATCHES } from './fixtures/batches.js'
import { NOW, orderTables, orders, sales } from './fixtures/orders.js'
import { sprayTables, sprays } from './fixtures/sprays.js'
import { queryBatch } from './handler.js'
import {
	type AnalyticsCache,
	type AnalyticsSource,
	allRows,
	allTenants,
	caseWhen,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	exists,
	measure,
	type Tenant,
	table
} from './index.js'
import {
	createMetricRegistry,
	type MetricCache,
	metricDefiner
} from './metrics.js'
import { memorySource } from './rows.js'
import { presentDistribution, presentKpi } from './shapes.js'

type Ctx = { tenantId: string | readonly string[] }
const ctx: Ctx = { tenantId: 'A' }
const tables = { ...orderTables, ...sprayTables }

/** Memory over the seeded orders and sprays, recording the SQL of every statement it runs. */
function counting(
	options: {
		/** Fails every statement that selects this measure. */
		refuses?: string
		cache?: AnalyticsCache<Ctx>
		/** Runs before each statement; a promise that never settles keeps it running. */
		execute?: (text: string, signal: AbortSignal | undefined) => Promise<void>
		lookupCacheTtlMs?: number
		now?: () => Date
	} = {}
) {
	const statements: string[] = []
	const base = memorySource(tables)
	const source: AnalyticsSource = {
		dialect: base.dialect,
		execute: async (statement, execution) => {
			statements.push(statement.text)
			await options.execute?.(statement.text, execution?.signal)
			if (options.refuses && statement.text.includes(`_${options.refuses}"`))
				throw new Error('division by zero')
			return base.execute(statement, execution)
		}
	}
	const analytics = createAnalytics({
		datasets: [orders, sprays],
		sources: { main: source },
		tenant: (c: Ctx) => c.tenantId,
		now: options.now ?? (() => NOW),
		resolvers: {
			sprays: {
				spraysPerDay: ({ rows, totals }) => ({
					rows: rows.map(({ values }) => values.sprays),
					totals: totals.sprays
				})
			}
		},
		...(options.cache && { cache: options.cache }),
		...(options.lookupCacheTtlMs && {
			lookupCacheTtlMs: options.lookupCacheTtlMs
		})
	})
	return { analytics, statements }
}

/** The measure columns a statement selects. */
const selected = (text: string) =>
	[...text.matchAll(/AS "([mp]_\w+)"/g)].map(([, alias]) => alias)

const orderCount = { dataset: 'orders', measures: ['orders'] } as const
const revenue = { dataset: 'orders', measures: ['revenue'] } as const

describe('a batch counts what each query counts alone', () => {
	test('two joins to the same table can match different rows', async () => {
		const trip = table<{ tenant: string; origin: number; destination: number }>(
			'trips'
		)
		const stops = table<{ id: number; fare: number }>('stops')
		const origin = trip.innerJoin(stops, (s) =>
			eq(s.col('id'), trip.col('origin'))
		)
		const destination = trip.innerJoin(stops, (s) =>
			eq(s.col('id'), trip.col('destination'))
		)
		const trips = defineDataset({
			key: 'trips',
			label: 'Trips',
			description: 'Fares by stop',
			from: trip,
			tenantColumn: trip.col('tenant'),
			time: null,
			measures: {
				atOrigin: measure.sum(origin.col('fare'), { label: 'Origin fare' }),
				atDestination: measure.sum(destination.col('fare'), {
					label: 'Destination fare'
				})
			},
			dimensions: {
				origin: dimension.number(trip.col('origin'), { label: 'Origin' })
			}
		})
		const analytics = createAnalytics({
			datasets: [trips],
			sources: {
				main: memorySource({
					trips: [
						{ tenant: 'A', origin: 1, destination: 3 },
						{ tenant: 'A', origin: 3, destination: 2 }
					],
					stops: [
						{ id: 1, fare: 10 },
						{ id: 2, fare: 20 }
					]
				})
			},
			tenant: () => 'A'
		})
		const start = { dataset: 'trips', measures: ['atOrigin'] } as const
		const end = { dataset: 'trips', measures: ['atDestination'] } as const
		const { results, errors } = await queryBatch(
			analytics,
			{
				start,
				end,
				byStart: { ...start, groupBy: ['origin'], totals: false },
				byEnd: { ...end, groupBy: ['origin'], totals: false }
			},
			{}
		)
		expect(errors).toEqual({})
		expect(results.start?.totals.atOrigin).toBe(10)
		expect(results.end?.totals.atDestination).toBe(20)
		expect(results.byStart?.rows.map((r) => r.atOrigin)).toEqual([10])
		expect(results.byEnd?.rows.map((r) => r.atDestination)).toEqual([20])
	})

	for (const batch of BATCHES) {
		test(batch.name, async () => {
			const { analytics, statements } = counting()
			const solo = counting().analytics

			const { results, errors } = await queryBatch(
				analytics,
				batch.queries as never,
				ctx
			)

			expect(errors as object).toEqual({})
			expect(statements).toHaveLength(batch.statements.memory)
			batch.check?.(statements)
			for (const [key, query] of Object.entries(batch.queries)) {
				expect((results as Record<string, unknown>)[key], key).toEqual(
					await solo.query(query as never, ctx)
				)
			}
		})
	}
})

describe('a batch of your own', () => {
	test('shares statements between the queries given it', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()

		await Promise.all([
			analytics.query(orderCount, ctx, { batch }),
			analytics.query(revenue, ctx, { batch })
		])

		expect(statements).toHaveLength(1)
	})

	test('waits for every query, and selects in definition order whichever came first', async () => {
		const store = new Map<string, unknown>()
		const { analytics, statements } = counting({
			cache: {
				get: async (key, { metric }) => {
					await Bun.sleep(metric === 'slow' ? 5 : 0)
					return store.get(key)
				},
				set: (key, result) => store.set(key, result)
			}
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
		const { analytics, statements } = counting()

		await Promise.all([
			analytics.query(orderCount, ctx),
			analytics.query(revenue, ctx)
		])

		expect(statements).toHaveLength(2)
	})

	test('a query that comes later still runs', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()

		await analytics.query(orderCount, ctx, { batch })
		const late = await analytics.query(revenue, ctx, { batch })

		expect(statements).toHaveLength(2)
		expect(late).toEqual(await counting().analytics.query(revenue, ctx))
	})

	test('is refused by another analytics instance', async () => {
		const { analytics } = counting()
		const batch = counting().analytics.batch()

		await expect(analytics.query(orderCount, ctx, { batch })).rejects.toThrow(
			'another analytics instance'
		)
	})

	test('never shares across tenants', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()

		const [a, b] = await Promise.all([
			analytics.query(orderCount, { tenantId: 'A' }, { batch }),
			analytics.query(orderCount, { tenantId: 'B' }, { batch })
		])

		expect(statements).toHaveLength(2)
		expect(a.totals.orders).not.toBe(b.totals.orders)
	})
})

describe('a shared statement that fails', () => {
	test('is run again for each query, so only the measure refused fails', async () => {
		const { analytics, statements } = counting({ refuses: 'averageAmount' })

		const { results, errors } = await queryBatch(
			analytics,
			{
				orders: orderCount,
				revenue,
				average: { dataset: 'orders', measures: ['averageAmount'] }
			},
			ctx
		)

		// The shared statement, then one for each query.
		expect(statements).toHaveLength(4)
		expect(results.orders).toEqual(
			await counting().analytics.query(orderCount, ctx)
		)
		expect(errors).toEqual({
			average: { code: 'internal', message: 'The query failed' }
		})
	})

	test('is not run again for a query that asked for all of it', async () => {
		const { analytics, statements } = counting({ refuses: 'averageAmount' })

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
		const { analytics } = counting({
			execute: (_text, signal) => {
				signals.push(signal)
				return new Promise((resolve) => {
					release = resolve
				})
			}
		})
		const batch = analytics.batch()
		const controller = new AbortController()

		const gone = analytics.query(orderCount, ctx, {
			batch,
			signal: controller.signal
		})
		const kept = analytics.query(revenue, ctx, { batch })
		await Bun.sleep(1)
		controller.abort(new Error('closed'))

		await expect(gone).rejects.toThrow('closed')
		expect(signals.map((signal) => signal?.aborted)).toEqual([false])
		release()
		expect(await kept).toEqual(await counting().analytics.query(revenue, ctx))
	})

	test('stops the statement when every query has gone', async () => {
		const signals: (AbortSignal | undefined)[] = []
		const { analytics } = counting({
			execute: (_text, signal) => {
				signals.push(signal)
				return new Promise(() => {})
			}
		})
		const batch = analytics.batch()
		const controller = new AbortController()
		const options = { batch, signal: controller.signal }

		const both = Promise.allSettled([
			analytics.query(orderCount, ctx, options),
			analytics.query(revenue, ctx, options)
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

describe('a batch with label lookups and a cache', () => {
	test('a query that looks up labels does not hold up the others', async () => {
		const order: string[] = []
		const { analytics } = counting({
			execute: async (text) => {
				const lookup = text.includes('AS "label"')
				order.push(lookup ? 'lookup starts' : 'statement starts')
				if (lookup) await Bun.sleep(5)
				if (lookup) order.push('lookup ends')
			}
		})

		await queryBatch(
			analytics,
			{
				north: {
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
				},
				orders: orderCount,
				revenue
			},
			ctx
		)

		expect(order).toEqual([
			'lookup starts',
			'statement starts',
			'lookup ends',
			'statement starts'
		])
	})

	test('a cached query adds nothing, and each query is stored on its own', async () => {
		const store = new Map<string, unknown>()
		const { analytics, statements } = counting({
			cache: {
				get: (key) => store.get(key),
				set: (key, result) => store.set(key, result)
			}
		})
		await analytics.query(orderCount, ctx)

		await queryBatch(
			analytics,
			{
				orders: orderCount,
				revenue,
				average: { dataset: 'orders', measures: ['averageAmount'] }
			},
			ctx
		)

		expect(statements.map(selected)).toEqual([
			['m_orders'],
			['m_revenue', 'm_averageAmount']
		])
		expect(store.size).toBe(3)
	})

	test('reads a batch from the cache in one getMany, marking past periods historical', async () => {
		const store = new Map<string, unknown>()
		let gets = 0
		const getManySizes: number[] = []
		const historical: (boolean | undefined)[] = []
		const { analytics, statements } = counting({
			cache: {
				get(key) {
					gets++
					return store.get(key)
				},
				getMany(keys) {
					getManySizes.push(keys.length)
					return keys.map((key) => store.get(key))
				},
				set(key, value, entry) {
					store.set(key, value)
					historical.push(entry.historical)
				}
			}
		})
		const queries = {
			past: { ...orderCount, period: { preset: 'lastMonth' } },
			live: { ...revenue, period: { last: { days: 7 } } },
			average: {
				dataset: 'orders',
				measures: ['averageAmount'],
				period: { last: { days: 7 } }
			}
		} as const

		await queryBatch(analytics, queries, ctx)
		const ran = statements.length
		await queryBatch(analytics, queries, ctx)

		expect(gets).toBe(0)
		expect(getManySizes).toEqual([3, 3])
		expect(historical.sort()).toEqual([false, false, true])
		expect(statements).toHaveLength(ran)
	})

	test('a metric cache reads resolved metrics in one getMany', async () => {
		const store = new Map<string, unknown>()
		const getManySizes: number[] = []
		const historical: (boolean | undefined)[] = []
		const cache: MetricCache<Ctx> = {
			get: (key) => store.get(key),
			getMany: (keys) => {
				getManySizes.push(keys.length)
				return keys.map((key) => store.get(key))
			},
			set: (key, value, entry) => {
				store.set(key, value)
				historical.push(entry.historical)
			}
		}
		const { analytics } = counting()
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			cache,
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

		expect(getManySizes).toEqual([2])
		expect(historical).toEqual([true, true])
	})

	test('label lookups are cached for lookupCacheTtlMs, per tenant', async () => {
		let time = NOW.getTime()
		const lookups = () =>
			statements.filter((text) => text.includes('AS "label"')).length
		const { analytics, statements } = counting({
			lookupCacheTtlMs: 60_000,
			now: () => new Date(time)
		})
		const inRegion = (name: string, days: number) =>
			({
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days } },
				filters: [{ dimension: 'region', op: 'in', values: [name] }]
			}) as const

		await analytics.query(inRegion('North', 7), ctx)
		await analytics.query(inRegion('North', 30), ctx)
		expect(lookups()).toBe(1)
		await analytics.query(inRegion('East', 7), { tenantId: 'B' })
		expect(lookups()).toBe(2)
		time += 65_000
		await analytics.query(inRegion('North', 14), ctx)
		expect(lookups()).toBe(3)
	})

	test('identical queries in flight run once unless deduplication is off', async () => {
		const base = memorySource(tables)
		let executions = 0
		const make = (deduplicateInFlight?: boolean) =>
			createAnalytics({
				datasets: [orders],
				sources: {
					main: {
						dialect: base.dialect,
						execute: async (statement, options) => {
							executions++
							await Bun.sleep(5)
							return base.execute(statement, options)
						}
					}
				},
				tenant: (c: Ctx) => c.tenantId,
				deduplicateInFlight,
				now: () => NOW
			})

		const deduped = make()
		const results = await Promise.all(
			[1, 2, 3, 4].map(() => deduped.query(orderCount, ctx))
		)
		expect(executions).toBe(1)
		expect(new Set(results.map((r) => r.totals.orders)).size).toBe(1)

		executions = 0
		const each = make(false)
		await Promise.all([1, 2, 3].map(() => each.query(orderCount, ctx)))
		expect(executions).toBe(3)
	})
})

describe('the metric registry', () => {
	test('reads the numbers of a dashboard in one statement', async () => {
		const { analytics, statements } = counting()
		const defineMetric = metricDefiner<
			typeof analytics,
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
		const asked: string[] = []
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				kpi('orders.count', 'orders'),
				kpi('orders.revenue', 'revenue'),
				kpi('orders.secret', 'revenue', true)
			] as const,
			canRun: async (metric) => {
				asked.push(metric.key)
				await Bun.sleep(1)
				return !metric.staffOnly
			}
		})
		const period = { last: { days: 7 } } as const

		const { results, errors } = await registry.collect(
			{
				metrics: registry.keys.map((key) => ({ key })),
				period,
				compareToPrevious: true
			},
			ctx
		)

		expect(asked).toHaveLength(3)
		expect(statements).toHaveLength(1)
		const solo = await counting().analytics.query(
			{ ...revenue, period, compareToPrevious: true },
			ctx
		)
		expect(results['orders.revenue']?.current.value).toBe(
			solo.totals.revenue ?? undefined
		)
		expect(results['orders.revenue']?.previous?.value).toBe(
			solo.previous.totals.revenue ?? undefined
		)
		expect(errors['orders.secret']?.code).toBe('forbidden')
	})

	test('coalesces per source, shares a batch with resolve, and tags statements with metrics', async () => {
		const pg: string[] = []
		const ch: string[] = []
		const recorded = (texts: string[]): AnalyticsSource => {
			const base = memorySource(tables)
			return {
				dialect: base.dialect,
				execute: (statement, options) => {
					texts.push(statement.text)
					return base.execute(statement, options)
				}
			}
		}
		const analytics = createAnalytics({
			datasets: [
				{ ...orders, source: 'postgres' as const },
				{ ...sprays, source: 'clickhouse' as const }
			],
			sources: { postgres: recorded(pg), clickhouse: recorded(ch) },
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
						return {
							kind: 'kpi',
							value: (o.totals.revenue ?? 0) / (s.totals.sprays ?? 1)
						}
					}
				})
			] as const
		})
		const request = {
			metrics: registry.keys.map((key) => ({ key })),
			period: { last: { days: 30 } }
		} as const

		const explained = await registry.explain(request, ctx)
		expect(pg.length + ch.length).toBe(0)
		expect(explained.map((s) => [s.source, s.dataset])).toEqual([
			['postgres', 'orders'],
			['clickhouse', 'sprays']
		])
		expect(explained[0]?.text).toContain(
			'/* measurr: dataset=orders metrics=pg.byStatus,pg.revenue */'
		)

		const { results, errors } = await registry.collect(request, ctx)
		expect(errors).toEqual({})
		expect([pg.length, ch.length]).toEqual([1, 1])
		const solo = counting().analytics
		const [o, s] = await Promise.all([
			solo.query({ ...revenue, period: request.period }, ctx),
			solo.query(
				{ dataset: 'sprays', measures: ['sprays'], period: request.period },
				ctx
			)
		])
		expect(results['cross.revenuePerSpray']?.current.value).toBe(
			(o.totals.revenue ?? 0) / (s.totals.sprays ?? 1)
		)
	})
})

describe('the planner', () => {
	test('a grouped ratio totals the weighted ratio in the same statement', async () => {
		const { analytics, statements } = counting()

		const grouped = await analytics.query(
			{ dataset: 'orders', measures: ['refundRate'], groupBy: ['status'] },
			ctx
		)

		expect(statements).toHaveLength(1)
		const ungrouped = await counting().analytics.query(
			{ dataset: 'orders', measures: ['refundRate'] },
			ctx
		)
		expect(grouped.totals.refundRate).not.toBeNull()
		expect(grouped.totals.refundRate).toBe(ungrouped.totals.refundRate)
	})

	test('an unsatisfiable query runs no statement', async () => {
		const { analytics, statements } = counting()
		const empty = { orders: 0, revenue: null }

		expect(
			(
				await analytics.query(
					{ dataset: 'orders', measures: ['orders', 'revenue'] },
					{ tenantId: [] }
				)
			).totals
		).toEqual(empty)
		expect(
			(
				await analytics.query(
					{
						dataset: 'orders',
						measures: ['orders', 'revenue'],
						filters: [{ dimension: 'rating', op: 'between', from: 5, to: 1 }]
					},
					ctx
				)
			).totals
		).toEqual(empty)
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
		expect([disjoint.rows, disjoint.totals]).toEqual([[], { orders: 0 }])
		expect(
			(
				await analytics.query(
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
			).totals
		).toEqual({ orders: 0 })
		expect(statements).toHaveLength(0)
	})

	test('prepare hooks run once per batch and context, never shared across contexts', async () => {
		const calls = { timezone: 0, authorize: 0, rowScope: 0, authorizeField: 0 }
		const analytics = createAnalytics({
			datasets: [sales],
			sources: { main: memorySource(tables) },
			tenant: (c: Ctx) => c.tenantId,
			timezone: async () => {
				calls.timezone++
				return 'UTC'
			},
			authorize: async () => {
				calls.authorize++
				return true
			},
			rowScope: () => {
				calls.rowScope++
				return allRows
			},
			authorizeField: async () => {
				calls.authorizeField++
				return true
			},
			now: () => NOW
		})

		await queryBatch(
			analytics,
			{
				a: { dataset: 'sales', measures: ['margin'] },
				b: { dataset: 'sales', measures: ['orders', 'margin'] },
				c: { dataset: 'sales', measures: ['margin'], groupBy: ['status'] },
				d: { dataset: 'sales', measures: ['revenue'], groupBy: ['status'] }
			},
			ctx
		)
		expect(calls).toEqual({
			timezone: 1,
			authorize: 1,
			rowScope: 1,
			authorizeField: 1
		})

		const batch = analytics.batch()
		const sold = { dataset: 'sales', measures: ['margin'] } as const
		await Promise.all([
			analytics.query(sold, { tenantId: 'A' }, { batch }),
			analytics.query(sold, { tenantId: 'B' }, { batch })
		])
		expect(calls).toEqual({
			timezone: 3,
			authorize: 3,
			rowScope: 3,
			authorizeField: 3
		})
	})

	test('coalesces multi-pass queries sharing a single count(DISTINCT) key into one statement', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()
		const [a, b, c] = await Promise.all([
			analytics.query({ dataset: 'orders', measures: ['customers'] }, ctx, {
				batch
			}),
			analytics.query(
				{ dataset: 'orders', measures: ['customers', 'orders'] },
				ctx,
				{ batch }
			),
			analytics.query(
				{ dataset: 'orders', measures: ['customers', 'revenue'] },
				ctx,
				{ batch }
			)
		])
		expect(statements).toHaveLength(1)
		const soloA = await analytics.query(
			{ dataset: 'orders', measures: ['customers'] },
			ctx
		)
		const soloB = await analytics.query(
			{ dataset: 'orders', measures: ['customers', 'orders'] },
			ctx
		)
		const soloC = await analytics.query(
			{ dataset: 'orders', measures: ['customers', 'revenue'] },
			ctx
		)
		expect(a.totals).toEqual(soloA.totals)
		expect(b.totals).toEqual(soloB.totals)
		expect(c.totals).toEqual(soloC.totals)
	})

	test('coalesces bounded grouped queries with different sorts and sorts each caller independently', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()
		const [asc, desc] = await Promise.all([
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['status'],
					sort: { by: 'orders', direction: 'asc' },
					totals: false
				},
				ctx,
				{ batch }
			),
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['status'],
					sort: { by: 'revenue', direction: 'desc' },
					totals: false
				},
				ctx,
				{ batch }
			)
		])
		expect(statements).toHaveLength(1)
		const soloAsc = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				sort: { by: 'orders', direction: 'asc' },
				totals: false
			},
			ctx
		)
		const soloDesc = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				sort: { by: 'revenue', direction: 'desc' },
				totals: false
			},
			ctx
		)
		expect(asc.rows).toEqual(soloAsc.rows)
		expect(desc.rows).toEqual(soloDesc.rows)
	})

	test('pivots sibling EXISTS-filtered ungrouped KPIs into one GROUP BY statement', async () => {
		const orderRow = table<{
			id: string
			tenantId: string
			amount: number
			createdAt: Date
		}>('orders')
		const refundRow = table<{ id: string; orderId: string }>('refunds')
		const ds = defineDataset({
			key: 'ordersWithRefundDim',
			label: 'Orders',
			description: 'Orders with an EXISTS-backed computed dimension.',
			from: orderRow,
			tenantColumn: orderRow.col('tenantId'),
			time: {
				created: { column: orderRow.col('createdAt'), label: 'Created' }
			},
			measures: {
				orders: measure.count({ label: 'Orders' }),
				revenue: measure.sum(orderRow.col('amount'), { label: 'Revenue' })
			},
			dimensions: {
				hasRefund: dimension.computed({
					label: 'Has refund',
					expr: caseWhen(
						[
							[
								exists(
									refundRow,
									eq(refundRow.col('orderId'), orderRow.col('id'))
								),
								'yes'
							]
						],
						'no'
					),
					values: { yes: 'Yes', no: 'No' }
				})
			}
		})
		const statements: string[] = []
		const base = memorySource(orderTables)
		const analytics = createAnalytics({
			datasets: [ds],
			sources: {
				main: {
					dialect: base.dialect,
					execute: async (stmt, opts) => {
						statements.push(stmt.text)
						return base.execute(stmt, opts)
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})
		const batch = analytics.batch()
		const qYes = {
			dataset: 'ordersWithRefundDim' as const,
			measures: ['orders', 'revenue'] as const,
			filters: [
				{
					dimension: 'hasRefund' as const,
					op: 'in' as const,
					values: ['yes' as const]
				}
			]
		}
		const qNo = {
			dataset: 'ordersWithRefundDim' as const,
			measures: ['orders', 'revenue'] as const,
			filters: [
				{
					dimension: 'hasRefund' as const,
					op: 'in' as const,
					values: ['no' as const]
				}
			]
		}
		const [yes, no] = await Promise.all([
			analytics.query(qYes, ctx, { batch }),
			analytics.query(qNo, ctx, { batch })
		])
		expect(statements).toHaveLength(1)
		expect(statements[0]).toContain('GROUP BY 1')
		expect(statements[0]).toContain('EXISTS')
		expect(yes.totals).toEqual((await analytics.query(qYes, ctx)).totals)
		expect(no.totals).toEqual((await analytics.query(qNo, ctx)).totals)
	})

	test('coalesces single grouped query with same-span filtered bounded grouped query and KPI via GROUPING SETS', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()
		const qStatus = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['status'] as const
		}
		const qPaidBySize = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			groupBy: ['size'] as const,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['PAID' as const]
				}
			]
		}
		const qKpi = {
			dataset: 'orders' as const,
			measures: ['revenue'] as const
		}
		const [rStatus, rPaidBySize, rKpi] = await Promise.all([
			analytics.query(qStatus, ctx, { batch }),
			analytics.query(qPaidBySize, ctx, { batch }),
			analytics.query(qKpi, ctx, { batch })
		])
		expect(statements).toHaveLength(1)
		expect(rStatus.rows).toEqual((await analytics.query(qStatus, ctx)).rows)
		expect(rPaidBySize.rows).toEqual(
			(await analytics.query(qPaidBySize, ctx)).rows
		)
		expect(rPaidBySize.totals).toEqual(
			(await analytics.query(qPaidBySize, ctx)).totals
		)
		expect(rKpi.totals).toEqual((await analytics.query(qKpi, ctx)).totals)
	})

	test('comparisonUnion absorbs sibling same-span additive ungrouped KPI into one CTE statement', async () => {
		const sqls: string[] = []
		const pg = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						sqls.push(stmt.text)
						if (stmt.text.includes('"_cmp" AS MATERIALIZED')) {
							return [
								{
									__part: 0,
									g_region: 'r1',
									g_region__label: 'North',
									m_orders: 4,
									m_revenue: 400
								},
								{
									__part: 1,
									g_region: 'r1',
									g_region__label: 'North',
									m_orders: 2,
									m_revenue: 200
								},
								{
									__part: 2,
									g_region: null,
									g_region__label: null,
									m_orders: 10,
									m_revenue: 1000
								},
								{
									__part: 3,
									g_region: null,
									g_region__label: null,
									m_orders: 6,
									m_revenue: 600
								}
							]
						}
						return [{ m_orders: 3, p_orders: 1 }]
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})
		const batch = pg.batch()
		const qGroupedCmp = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['region'] as const,
			limit: 5,
			period: { from: '2026-10-01', to: '2026-10-07' } as const,
			compareToPrevious: true as const
		}
		const qSiblingKpi = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			period: { from: '2026-10-01', to: '2026-10-07' } as const,
			compareToPrevious: true as const
		}
		const qDifferentFilter = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['PAID' as const]
				}
			],
			period: { from: '2026-10-01', to: '2026-10-07' } as const,
			compareToPrevious: true as const
		}
		const [grouped, kpi, filtered] = await Promise.all([
			pg.query(qGroupedCmp, ctx, { batch }),
			pg.query(qSiblingKpi, ctx, { batch }),
			pg.query(qDifferentFilter, ctx, { batch })
		])
		// qGroupedCmp + qSiblingKpi share 1 CTE+UNION ALL; qDifferentFilter stays separate (2 total).
		expect(sqls).toHaveLength(2)
		expect(sqls.some((s) => s.includes('"_cmp" AS MATERIALIZED'))).toBe(true)
		expect(grouped.totals).toEqual({ orders: 10, revenue: 1000 })
		expect(grouped.previous.totals).toEqual({ orders: 6, revenue: 600 })
		expect(kpi.totals).toEqual({ orders: 10, revenue: 1000 })
		expect(kpi.previous.totals).toEqual({ orders: 6, revenue: 600 })
		expect(filtered.totals).toEqual({ orders: 3 })
		expect(filtered.previous.totals).toEqual({ orders: 1 })
	})

	test('coalesces contiguous finite periods on open-dimension grouped queries and falls back solo on truncation', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()
		const qCurr = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['region'] as const,
			totals: false,
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const qPrev = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['region'] as const,
			totals: false,
			period: { from: '2026-09-24', to: '2026-09-30' } as const
		}
		const [rCurr, rPrev] = await Promise.all([
			analytics.query(qCurr, ctx, { batch }),
			analytics.query(qPrev, ctx, { batch })
		])
		expect(statements).toHaveLength(1)
		expect(rCurr.rows).toEqual((await analytics.query(qCurr, ctx)).rows)
		expect(rPrev.rows).toEqual((await analytics.query(qPrev, ctx)).rows)

		// Force truncation on a merged sliced open-dimension scan (`limit: 1` when >1 group exists):
		// falls back transparently to solo runs so both callers get exact top-1 + truncated=true.
		const truncated = counting()
		const tBatch = truncated.analytics.batch()
		const tA = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			groupBy: ['region'] as const,
			totals: false,
			limit: 1,
			sort: { by: 'orders' as const, direction: 'desc' as const },
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const tB = {
			dataset: 'orders' as const,
			measures: ['revenue'] as const,
			groupBy: ['region'] as const,
			totals: false,
			limit: 1,
			sort: { by: 'revenue' as const, direction: 'desc' as const },
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const [resA, resB] = await Promise.all([
			truncated.analytics.query(tA, ctx, { batch: tBatch }),
			truncated.analytics.query(tB, ctx, { batch: tBatch })
		])
		expect(resA.rows).toEqual((await analytics.query(tA, ctx)).rows)
		expect(resB.rows).toEqual((await analytics.query(tB, ctx)).rows)
		expect(resA.truncated).toBe((await analytics.query(tA, ctx)).truncated)
		expect(resB.truncated).toBe((await analytics.query(tB, ctx)).truncated)
	})

	test('absorbs ungrouped KPIs with implied measure filters and overlapping finite spans into a grouped GROUPING SETS scan', async () => {
		const orderRow = table<(typeof orderTables.orders)[number]>('orders')
		const paidOrders = defineDataset({
			key: 'paidOrders',
			label: 'Paid orders',
			description: 'Orders with a measure-level PAID filter',
			from: orderRow,
			tenantColumn: orderRow.col('tenantId'),
			time: {
				created: { column: orderRow.col('createdAt'), label: 'Created' }
			},
			measures: {
				paidRevenue: measure.sum(orderRow.col('amount'), {
					label: 'Paid revenue',
					where: eq(orderRow.col('status'), 'PAID')
				})
			},
			dimensions: (d) => ({
				status: d.enum(orderRow.col('status'), {
					label: 'Status',
					labels: { PAID: 'Paid', OPEN: 'Open', REFUNDED: 'Refunded' }
				}),
				day: d.timeBucket('created', 'day')
			})
		})
		const statements: string[] = []
		const base = memorySource(orderTables)
		const analytics = createAnalytics({
			datasets: [paidOrders],
			sources: {
				main: {
					dialect: base.dialect,
					execute: (statement, options) => {
						statements.push(statement.text)
						return base.execute(statement, options)
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})
		const batch = analytics.batch()
		// `paidOrders.paidRevenue` has measure `where: eq(status, 'PAID')` (no explicit query filter),
		// while `qByDay` explicitly filters `status IN ['PAID']`.
		const qByDay = {
			dataset: 'paidOrders' as const,
			measures: ['paidRevenue'] as const,
			groupBy: ['day'] as const,
			totals: false,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['PAID' as const]
				}
			],
			period: { from: '2026-09-25', to: '2026-10-04' } as const
		}
		// Overlapping finite span (10-01..10-07 overlaps 09-25..10-04, union is 13d <= 1.5x of 10d).
		const qKpiContained = {
			dataset: 'paidOrders' as const,
			measures: ['paidRevenue'] as const,
			period: { from: '2026-09-28', to: '2026-10-03' } as const
		}
		const qKpiOverlap = {
			dataset: 'paidOrders' as const,
			measures: ['paidRevenue'] as const,
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const [rDay, rContained, rOverlap] = await Promise.all([
			analytics.query(qByDay, ctx, { batch }),
			analytics.query(qKpiContained, ctx, { batch }),
			analytics.query(qKpiOverlap, ctx, { batch })
		])
		expect(statements).toHaveLength(1)
		expect(rDay.rows).toEqual((await analytics.query(qByDay, ctx)).rows)
		expect(rContained.totals).toEqual(
			(await analytics.query(qKpiContained, ctx)).totals
		)
		expect(rOverlap.totals).toEqual(
			(await analytics.query(qKpiOverlap, ctx)).totals
		)
	})

	test('coalesces open-dimension relation groupings with sibling positive-IN bounded groupings via GROUPING SETS', async () => {
		const { analytics, statements } = counting()
		const batch = analytics.batch()
		const qPaidStatus = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			groupBy: ['status'] as const,
			totals: false,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['PAID' as const]
				}
			],
			period: { all: true } as const
		}
		const qOpenStatus = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['status'] as const,
			totals: false,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['OPEN' as const]
				}
			],
			period: { all: true } as const
		}
		// Joins deferrable to-one `regions` (`dimension.relation`), open dimension, same `OPEN` filter.
		const qOpenByRegion = {
			dataset: 'orders' as const,
			measures: ['orders', 'revenue'] as const,
			groupBy: ['region'] as const,
			totals: false,
			limit: 50,
			filters: [
				{
					dimension: 'status' as const,
					op: 'in' as const,
					values: ['OPEN' as const]
				}
			],
			period: { all: true } as const
		}
		const [rPaid, rOpen, rRegion] = await Promise.all([
			analytics.query(qPaidStatus, ctx, { batch }),
			analytics.query(qOpenStatus, ctx, { batch }),
			analytics.query(qOpenByRegion, ctx, { batch })
		])
		expect(statements).toHaveLength(1)
		expect(rPaid.rows).toEqual((await analytics.query(qPaidStatus, ctx)).rows)
		expect(rOpen.rows).toEqual((await analytics.query(qOpenStatus, ctx)).rows)
		expect(rRegion.rows).toEqual(
			(await analytics.query(qOpenByRegion, ctx)).rows
		)
	})

	test('buffers overflow statements while concurrency slots are busy so staggered arrivals coalesce and heavy scans run first', async () => {
		const executed: string[] = []
		const base = memorySource(tables)
		let releaseFirst!: () => void
		let firstStarted!: () => void
		const firstStartedP = new Promise<void>((r) => {
			firstStarted = r
		})
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r
		})
		const analytics = createAnalytics({
			datasets: [orders, sprays],
			concurrency: 1,
			resolvers: {
				sprays: {
					spraysPerDay: ({ rows, totals }) => ({
						rows: rows.map(({ values }) => values.sprays),
						totals: totals.sprays
					})
				}
			},
			sources: {
				main: {
					dialect: base.dialect,
					execute: async (stmt, options) => {
						executed.push(stmt.text)
						if (executed.length === 1) {
							firstStarted()
							await firstGate
						}
						return base.execute(stmt, options)
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})

		const batch = analytics.batch()
		// Submit 2 unrelated datasets: a wide time-bucketed spray scan (higher LPT priority) and a
		// lightweight unperioded orders KPI (overflows while concurrency=1 is occupied).
		const qHeavy = {
			dataset: 'sprays' as const,
			measures: ['sprays', 'units'] as const,
			groupBy: ['day'] as const,
			totals: false,
			period: { from: '2026-09-01', to: '2026-10-07' } as const
		}
		const qLightA = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			period: { all: true } as const
		}
		const qLightB = {
			dataset: 'orders' as const,
			measures: ['revenue'] as const,
			period: { all: true } as const
		}

		const pHeavy = analytics.query(qHeavy, ctx, { batch })
		const pLightA = analytics.query(qLightA, ctx, { batch })
		await firstStartedP
		// LPT launched the heavy `sprays` scan first; `qLightA` stayed un-frozen in pending!
		expect(executed).toHaveLength(1)
		expect(executed[0]).toContain('"sprays"')

		// Staggered arrival `qLightB` arrives while `qHeavy` is still executing — it must coalesce
		// with the un-frozen overflow `qLightA` into 1 single `orders` statement!
		const pLightB = analytics.query(qLightB, ctx, { batch })
		await Promise.resolve()
		releaseFirst()

		const [rHeavy, rA, rB] = await Promise.all([pHeavy, pLightA, pLightB])
		expect(executed).toHaveLength(2)
		expect(rHeavy.rows).toEqual((await analytics.query(qHeavy, ctx)).rows)
		expect(rA.totals).toEqual((await analytics.query(qLightA, ctx)).totals)
		expect(rB.totals).toEqual((await analytics.query(qLightB, ctx)).totals)
	})

	test('packs explicit groupingSets batches within MAX_GROUPING_SET_COLUMNS to avoid 32-bit gid overflow', async () => {
		const row = table<{
			id: string
			tenantId: string
			d1: 'a' | 'b'
			d2: 'a' | 'b'
			d3: 'a' | 'b'
			d4: 'a' | 'b'
			d5: 'a' | 'b'
			d6: 'a' | 'b'
			d7: 'a' | 'b'
			d8: 'a' | 'b'
			d9: 'a' | 'b'
			d10: 'a' | 'b'
			d11: 'a' | 'b'
			d12: 'a' | 'b'
			d13: 'a' | 'b'
			d14: 'a' | 'b'
			d15: 'a' | 'b'
			d16: 'a' | 'b'
			d17: 'a' | 'b'
			d18: 'a' | 'b'
		}>('wide')
		const labels = { a: 'A', b: 'B' } as const
		const wideDs = defineDataset({
			key: 'wide',
			label: 'Wide',
			description: '18 closed dims',
			from: row,
			tenantColumn: row.col('tenantId'),
			time: null,
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: (d) => ({
				d1: d.enum(row.col('d1'), { label: 'D1', labels }),
				d2: d.enum(row.col('d2'), { label: 'D2', labels }),
				d3: d.enum(row.col('d3'), { label: 'D3', labels }),
				d4: d.enum(row.col('d4'), { label: 'D4', labels }),
				d5: d.enum(row.col('d5'), { label: 'D5', labels }),
				d6: d.enum(row.col('d6'), { label: 'D6', labels }),
				d7: d.enum(row.col('d7'), { label: 'D7', labels }),
				d8: d.enum(row.col('d8'), { label: 'D8', labels }),
				d9: d.enum(row.col('d9'), { label: 'D9', labels }),
				d10: d.enum(row.col('d10'), { label: 'D10', labels }),
				d11: d.enum(row.col('d11'), { label: 'D11', labels }),
				d12: d.enum(row.col('d12'), { label: 'D12', labels }),
				d13: d.enum(row.col('d13'), { label: 'D13', labels }),
				d14: d.enum(row.col('d14'), { label: 'D14', labels }),
				d15: d.enum(row.col('d15'), { label: 'D15', labels }),
				d16: d.enum(row.col('d16'), { label: 'D16', labels }),
				d17: d.enum(row.col('d17'), { label: 'D17', labels }),
				d18: d.enum(row.col('d18'), { label: 'D18', labels })
			})
		})
		const pg = createAnalytics({
			datasets: [wideDs],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: Ctx) => c.tenantId,
			maxGroupBy: 10,
			now: () => NOW
		})
		// Two explicit groupingSets queries with 10 + 8 = 18 distinct columns (> 16 max) must split into 2 statements.
		const stmts = await pg.explainBatch(
			[
				{
					dataset: 'wide',
					measures: ['n'],
					groupBy: [
						'd1',
						'd2',
						'd3',
						'd4',
						'd5',
						'd6',
						'd7',
						'd8',
						'd9',
						'd10'
					],
					groupingSets: [
						['d1'],
						['d2'],
						['d3'],
						['d4'],
						['d5'],
						['d6'],
						['d7'],
						['d8'],
						['d9'],
						['d10']
					]
				},
				{
					dataset: 'wide',
					measures: ['n'],
					groupBy: ['d11', 'd12', 'd13', 'd14', 'd15', 'd16', 'd17', 'd18'],
					groupingSets: [
						['d11'],
						['d12'],
						['d13'],
						['d14'],
						['d15'],
						['d16'],
						['d17'],
						['d18']
					]
				}
			],
			ctx
		)
		expect(stmts).toHaveLength(2)
	})

	test('caps open-dimension distinct GROUPING SETS statements with LIMIT and preserves groupBy permutation tie-break order', async () => {
		const pg = createAnalytics({
			datasets: [sprays],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			resolvers: {
				sprays: {
					spraysPerDay: ({ rows, totals }) => ({
						rows: rows.map(({ values }) => values.sprays),
						totals: totals.sprays
					})
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			maxLimit: 1000,
			now: () => NOW
		})
		// Open-dimension `unit` (functionally determined by `unitId`, limit >= 100) coalesced
		// with KPI must carry outer LIMIT 4001 instead of an unbounded scan.
		const capped = await pg.explainBatch(
			[
				{
					dataset: 'sprays',
					measures: ['units'],
					groupBy: ['unit'],
					totals: false,
					limit: 200,
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				{
					dataset: 'sprays',
					measures: ['units'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				}
			],
			ctx
		)
		expect(capped).toHaveLength(1)
		expect(capped[0]?.text).toContain('LIMIT 4001')

		// Different `groupBy` permutations on `countDistinct` preserve each caller's own tie-break order.
		const { analytics } = counting()
		const batch = analytics.batch()
		const qAB = {
			dataset: 'orders' as const,
			measures: ['customers'] as const,
			groupBy: ['status', 'size'] as const,
			totals: false,
			sort: { by: 'customers' as const, direction: 'desc' as const },
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const qBA = {
			dataset: 'orders' as const,
			measures: ['customers'] as const,
			groupBy: ['size', 'status'] as const,
			totals: false,
			sort: { by: 'customers' as const, direction: 'desc' as const },
			period: { from: '2026-10-01', to: '2026-10-07' } as const
		}
		const [rAB, rBA] = await Promise.all([
			analytics.query(qAB, ctx, { batch }),
			analytics.query(qBA, ctx, { batch })
		])
		expect(rAB.rows).toEqual((await analytics.query(qAB, ctx)).rows)
		expect(rBA.rows).toEqual((await analytics.query(qBA, ctx)).rows)
	})

	test('syntheticPeriodForSpan reflects merged span bounds so oversized contiguous hourly timeBuckets do not exceed MAX_GROUPING_SET_ROWS', async () => {
		const ev = table<{ id: string; tenantId: string; createdAt: Date }>(
			'events'
		)
		const hourlyDs = defineDataset({
			key: 'events',
			label: 'Events',
			description: 'Hourly timeBucket dataset',
			from: ev,
			tenantColumn: ev.col('tenantId'),
			time: {
				created: { column: ev.col('createdAt'), label: 'Created' }
			},
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: (d) => ({
				hourBucket: d.timeBucket('created', 'hour')
			})
		})
		const pg = createAnalytics({
			datasets: [hourlyDs],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: Ctx) => c.tenantId,
			maxLimit: 1000,
			now: () => NOW
		})
		// Two contiguous 25-day hourly timeBucket queries = 1,200 buckets (> MAX_GROUPING_SET_ROWS=1000)
		// plus a KPI: must NOT cram 1,200 hourly buckets into a single GROUPING SETS scan.
		const stmts = await pg.explainBatch(
			[
				{
					dataset: 'events',
					measures: ['count'],
					groupBy: ['hourBucket'],
					limit: 1000,
					totals: false,
					period: { from: '2026-09-01', to: '2026-09-25' }
				},
				{
					dataset: 'events',
					measures: ['count'],
					groupBy: ['hourBucket'],
					limit: 1000,
					totals: false,
					period: { from: '2026-09-26', to: '2026-10-20' }
				},
				{
					dataset: 'events',
					measures: ['count'],
					period: { from: '2026-09-01', to: '2026-09-25' }
				}
			],
			ctx
		)
		expect(stmts.some((s) => s.text.includes('GROUPING SETS'))).toBe(false)
	})

	test('broad-tenant distinct scans decompose bucket bitmasks, use compact bucket pivots, and split wide disjoint spans while narrow tenants stay merged', async () => {
		const pg = createAnalytics({
			datasets: [sprays],
			resolvers: {
				sprays: {
					spraysPerDay: ({ rows, totals }) => ({
						rows: rows.map(({ values }) => values.sprays),
						totals: totals.sprays
					})
				}
			},
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: { tenant: Tenant }) => c.tenant,
			maxLimit: 20_000,
			now: () => NOW
		})

		const cur30 = { from: '2026-09-08', to: '2026-10-07' } as const
		const prev30 = { from: '2026-08-09', to: '2026-09-07' } as const
		const cur90 = { from: '2026-07-10', to: '2026-10-07' } as const
		const prev90 = { from: '2026-04-11', to: '2026-07-09' } as const

		// 1. Broad tenant (`allTenants`): time-bucketed distinct + KPIs decomposes into a
		//    one-pass bucket scan + a shared pure-FD bitmask GROUPING SETS scan (2 statements),
		//    and keeps two 90-day disjoint FD periods split into 2 parallel scans.
		const broad30 = await pg.explainBatch(
			[
				{
					dataset: 'sprays',
					measures: ['sprays', 'units'],
					period: cur30
				},
				{
					dataset: 'sprays',
					measures: ['sprays', 'units'],
					period: prev30
				},
				{
					dataset: 'sprays',
					measures: ['sprays', 'units'],
					groupBy: ['day'],
					limit: 500,
					totals: false,
					period: cur30
				},
				{
					dataset: 'sprays',
					measures: ['sprays', 'units'],
					groupBy: ['day'],
					limit: 500,
					totals: false,
					period: prev30
				}
			],
			{ tenant: allTenants }
		)
		expect(broad30).toHaveLength(2)
		expect(broad30.some((s) => s.text.includes('bit_or(1::bigint <<'))).toBe(
			true
		)

		// 2. Broad tenant with >62d disjoint FD periods stays split (2 scans), whereas a single
		//    narrow tenant merges both 90-day periods into 1 scan.
		const broad90 = await pg.explainBatch(
			[
				{ dataset: 'sprays', measures: ['units'], period: cur90 },
				{ dataset: 'sprays', measures: ['units'], period: prev90 }
			],
			{ tenant: allTenants }
		)
		expect(broad90).toHaveLength(2)

		const narrow90 = await pg.explainBatch(
			[
				{ dataset: 'sprays', measures: ['units'], period: cur90 },
				{ dataset: 'sprays', measures: ['units'], period: prev90 }
			],
			{ tenant: 'A' }
		)
		expect(narrow90).toHaveLength(1)

		// 3. Broad tenant open-dimension time-series (`day` + `unit`, limit >= 500) uses compact
		//    BucketPivot and keeps disjoint `cur` and `prev` periods in parallel scans; low limit
		//    or narrow tenant keeps standard grouped SQL.
		const pivotBatch = await pg.explainBatch(
			[
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['day', 'unit'],
					limit: 500,
					totals: false,
					period: cur30
				},
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['day', 'unit'],
					limit: 500,
					totals: false,
					period: prev30
				}
			],
			{ tenant: allTenants }
		)
		expect(pivotBatch).toHaveLength(2)
		expect(
			pivotBatch.every(
				(s) =>
					s.text.includes('bit_or(') &&
					s.text.includes('array_to_string(ARRAY[')
			)
		).toBe(true)

		const lowLimit = await pg.explainBatch(
			[
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['day', 'unit'],
					limit: 100,
					totals: false,
					period: cur30
				}
			],
			{ tenant: allTenants }
		)
		expect(lowLimit[0]?.text).not.toContain('array_to_string(ARRAY[')

		const narrowOpen = await pg.explainBatch(
			[
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['day', 'unit'],
					limit: 500,
					totals: false,
					period: cur30
				}
			],
			{ tenant: 'A' }
		)
		expect(narrowOpen[0]?.text).not.toContain('array_to_string(ARRAY[')
	})
})
