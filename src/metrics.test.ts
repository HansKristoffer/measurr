import { describe, expect, expectTypeOf, test } from 'bun:test'
import { z } from 'zod'
import { postgresDialect } from './dialects/postgres.js'
import {
	type MetricCtx as Ctx,
	orderMetrics,
	type Role
} from './fixtures/metrics.js'
import {
	type Order,
	type RegionId,
	orderBook,
	orders
} from './fixtures/orders.js'
import {
	type Analytics,
	type AnalyticsSource,
	type CompiledStatement,
	createAnalytics,
	eq,
	table
} from './index.js'
import {
	createMetricRegistry,
	type MetricChunk,
	MetricError,
	type MetricFiltersOf,
	type MetricKeysOfKind,
	MetricOutputSchema,
	type MetricOutputOf,
	type MetricResult,
	MetricResultSchema,
	metricDefiner,
	metricOutputSchemas
} from './metrics.js'
import { presentKpi, presentTimeseries } from './shapes.js'
import { assertMetricContract, checkMetricContract } from './testing.js'
import { rowSource } from './rows.js'
import type {
	KpiOutput,
	LeaderboardOutput,
	TimeSeriesOutput
} from './shapes.js'

/** What `metricDefiner` needs: the datasets and the context of an analytics instance. */
type OrdersAnalytics<Ctx = unknown> = Analytics<readonly [typeof orders], Ctx>

const DAY_MS = 86_400_000
const TIMEZONE = 'Pacific/Auckland'

/** An order of tenant t1 at `createdAt`; the rest of its columns are null. */
function order(createdAt: string, fields: Partial<Order> = {}): Partial<Order> {
	return {
		id: createdAt,
		tenantId: 't1',
		isTest: false,
		status: 'PAID',
		createdAt: new Date(createdAt),
		...fields
	}
}

/**
 * A source over seed rows that records each statement it runs. A table named in `fail` throws
 * like a dropped connection; `onExecute` runs before each statement.
 */
function seededSource(
	tables: Readonly<Record<string, readonly object[]>>,
	options: {
		fail?: string
		onExecute?: (
			statement: CompiledStatement,
			signal: AbortSignal | undefined
		) => unknown
	} = {}
) {
	const statements: CompiledStatement[] = []
	const rows = rowSource({
		load: ({ table: name }) => {
			if (name === options.fail) throw new Error('connection reset')
			return (tables[name] ?? []) as readonly Record<string, unknown>[]
		}
	})
	const source: AnalyticsSource = {
		dialect: rows.dialect,
		execute: async (statement, execution) => {
			statements.push(statement)
			await options.onExecute?.(statement, execution?.signal)
			return rows.execute(statement, execution)
		}
	}
	return { source, statements }
}

/**
 * The order metrics over 2 orders on 1 October in Auckland (the first day of `week`), one of
 * them paid, and 1 paid order on 24 September (the first day of the week before). Records
 * what ran.
 */
function registryWith(options: { failRegions?: boolean } = {}) {
	const north = { regionId: 'north' as RegionId }
	const { source, statements } = seededSource(
		{
			orders: [
				// 01:30 and 02:00 on 1 October in Auckland (NZDT), 00:30 on 24 September (NZST).
				order('2026-09-30T12:30:00Z', { ...north, amount: 60 }),
				order('2026-09-30T13:00:00Z', { ...north, amount: 40, status: 'OPEN' }),
				order('2026-09-23T12:30:00Z', { ...north, amount: 10 })
			],
			regions: [{ id: 'north', tenantId: 't1', name: 'North' }]
		},
		options.failRegions ? { fail: 'regions' } : {}
	)
	const analytics = createAnalytics({
		datasets: [orders, orderBook],
		sources: { main: source },
		tenant: () => 't1',
		timezone: (ctx: Ctx) => ctx.timezone
	})
	const failures: string[] = []
	const registry = createMetricRegistry({
		analytics,
		metrics: orderMetrics,
		canRun: (metric, ctx) =>
			!metric.allowedRoles || metric.allowedRoles.includes(ctx.role),
		onError: (_, failure) => failures.push(`${failure.key}: ${failure.code}`)
	})
	return { registry, statements, failures }
}

type Registry = ReturnType<typeof registryWith>['registry']

/** The trend's result: a chunk's key narrows its output, so no cast is needed. */
function trendOf(chunk: MetricChunk<Registry['metrics'][number]> | undefined) {
	if (chunk?.key !== 'orders.trend' || !chunk.result)
		throw new Error(`Not a trend result: ${JSON.stringify(chunk)}`)
	return chunk.result
}

const owner: Ctx = { role: 'owner', timezone: TIMEZONE }

// Noon UTC on 30 September is 01:00 on 1 October in Auckland.
const week = {
	from: new Date('2026-09-30T12:00:00Z'),
	to: new Date(new Date('2026-09-30T12:00:00Z').getTime() + 6 * DAY_MS)
}

async function run(
	registry: ReturnType<typeof registryWith>['registry'],
	request: Parameters<typeof registry.run>[0],
	ctx: Ctx = owner
) {
	return Array.fromAsync(registry.run(request, ctx))
}

describe('createMetricRegistry', () => {
	test('collect preserves custom request keys on failures', async () => {
		const { registry } = registryWith()
		const { errors } = await registry.collect(
			{ metrics: [{ key: 'orders.paidShare', requestKey: '__proto__' }] },
			{ ...owner, role: 'member' }
		)
		expect(Object.getPrototypeOf(errors)).toBe(Object.prototype)
		expect(Object.keys(errors)).toEqual(['__proto__'])
		expect(Object.values(errors)[0]?.code).toBe('forbidden')
	})

	test('runs every metric and marks the last chunk done', async () => {
		const { registry, statements } = registryWith()
		const chunks = await run(registry, {
			metrics: registry.keys.map((key) => ({ key })),
			...week,
			compareToPrevious: true
		})

		expect(chunks.filter((chunk) => chunk.error)).toEqual([])
		expect(chunks.map((chunk) => chunk.key).sort()).toEqual(
			[...registry.keys].sort()
		)
		for (const chunk of chunks) {
			expect(chunk.result?.current.kind).toBe(registry.get(chunk.key).kind)
		}
		expect(chunks.map((chunk) => chunk.done)).toEqual([
			false,
			false,
			false,
			false,
			true
		])
		// All order metrics (KPIs, series and leaderboard across both periods) coalesce onto 2 scans.
		expect(statements).toHaveLength(2)
	})

	test('counts the local days the instants fall on, in the timezone of ctx', async () => {
		const { registry } = registryWith()
		const [chunk] = await run(registry, {
			metrics: [{ key: 'orders.trend' }],
			...week
		})

		const output = trendOf(chunk).current
		expect(output.granularity).toBe('day')
		expect(output.series[0]?.key).toBe('volume')
		expect(output.series[0]?.label).toBe('Orders')
		expect(output.series[0]?.points.map((point) => point.ts)).toEqual(
			Array.from(
				{ length: 7 },
				(_, day) => new Date(Date.UTC(2026, 9, 1 + day))
			)
		)
		// Every bucket has a point; buckets without rows are 0.
		expect(output.series[0]?.points.map((point) => point.value)).toEqual([
			2, 0, 0, 0, 0, 0, 0
		])
	})

	test('groups a series by the bucket nearest the granularity', async () => {
		const { registry } = registryWith()
		const [chunk] = await run(registry, {
			metrics: [{ key: 'orders.trend' }],
			...week,
			granularity: 'quarter'
		})

		const { current } = trendOf(chunk)
		expect(current.granularity).toBe('month')
		expect(current.series[0]?.points).toEqual([
			{ ts: new Date('2026-10-01'), bucket: '2026-10-01', value: 2 }
		])
	})

	test('puts the previous period on the current buckets', async () => {
		const { registry } = registryWith()
		const [chunk] = await run(registry, {
			metrics: [{ key: 'orders.trend' }],
			...week,
			compareToPrevious: true
		})

		const { current, previous } = trendOf(chunk)
		expect(previous?.series[0]?.points.map((point) => point.ts)).toEqual(
			current.series[0]?.points.map((point) => point.ts)
		)
		expect(previous?.series[0]?.points[0]?.value).toBe(1)
	})

	test('a snapshot counts all time and has no previous period', async () => {
		const { registry } = registryWith()
		const [chunk] = await run(registry, {
			metrics: [{ key: 'orders.byStatus' }],
			...week,
			compareToPrevious: true
		})

		// The order of 24 September counts too.
		expect(chunk?.result).toEqual({
			current: {
				kind: 'distribution',
				total: 3,
				segments: [
					{ key: 'OPEN', label: 'Open', value: 1, percent: (1 / 3) * 100 },
					{ key: 'PAID', label: 'Paid', value: 2, percent: (2 / 3) * 100 }
				],
				chartType: 'donut'
			},
			supportsTimeRange: false,
			period: { all: true, timezone: TIMEZONE }
		})
	})

	test('a metric over a time range counts all time without one', async () => {
		const { registry } = registryWith()
		const [chunk] = await run(registry, { metrics: [{ key: 'orders.count' }] })

		expect(chunk?.result?.current).toEqual({
			kind: 'kpi',
			value: 3,
			label: 'Orders'
		})
	})

	test('access, filters and shapes fail one metric, not the request', async () => {
		const { registry, failures } = registryWith()
		const chunks = await run(
			registry,
			{
				metrics: [
					{ key: 'orders.paidShare' },
					{ key: 'orders.count', filters: { status: 'LOST' } },
					{
						key: 'orders.count',
						requestKey: 'paid',
						filters: { status: 'PAID' }
					},
					{ key: 'orders.topRegions', filters: { limit: 5 } }
				],
				...week
			},
			{ role: 'member', timezone: TIMEZONE }
		)

		expect(chunks[0]).toEqual({
			key: 'orders.paidShare',
			requestKey: 'orders.paidShare',
			error: 'Access denied',
			code: 'forbidden',
			done: false
		})
		expect(chunks[1]?.error).toStartWith('Invalid filters:')
		expect(chunks.find((chunk) => chunk.requestKey === 'paid')?.result).toEqual(
			{
				current: { kind: 'kpi', value: 1, label: 'Orders' },
				supportsTimeRange: true,
				period: { from: '2026-10-01', to: '2026-10-07', timezone: TIMEZONE }
			}
		)
		expect(chunks.find((chunk) => chunk.key === 'orders.topRegions')).toEqual({
			key: 'orders.topRegions',
			requestKey: 'orders.topRegions',
			result: {
				current: {
					kind: 'leaderboard',
					items: [
						{
							rank: 1,
							id: 'north',
							label: 'North',
							value: 2,
							meta: { revenue: 100 }
						}
					]
				},
				supportsTimeRange: true,
				period: { from: '2026-10-01', to: '2026-10-07', timezone: TIMEZONE }
			},
			done: expect.any(Boolean)
		})
		expect(chunks.at(-1)?.done).toBe(true)
		expect(failures).toEqual([
			'orders.paidShare: forbidden',
			'orders.count: invalid_filters'
		])
	})

	test('an engine error carries its message; a driver error does not', async () => {
		const { registry } = registryWith({ failRegions: true })
		const [chunk] = await run(registry, {
			metrics: [{ key: 'orders.topRegions' }],
			...week
		})

		expect(chunk?.error).toBe('The query failed')
	})

	test('a shape that throws fails its metric', async () => {
		const heard: string[] = []
		const broken = createMetricRegistry({
			analytics: createAnalytics({
				datasets: [orders],
				sources: {
					main: { dialect: postgresDialect(), execute: async () => [] }
				},
				tenant: () => 't1'
			}),
			metrics: [
				metricDefiner<OrdersAnalytics>()({
					key: 'orders.broken',
					kind: 'kpi',
					description: 'Throws while drawing',
					supportsTimeRange: false,
					query: () => ({ dataset: 'orders', measures: ['orders'] }),
					shape: (result) => {
						throw new Error(`no rows in ${result.rows.length}`)
					}
				})
			],
			onError: (error, failure) =>
				heard.push(`${failure.code}: ${(error as Error).message}`)
		})
		const [failed] = await Array.fromAsync(
			broken.run({ metrics: [{ key: 'orders.broken' }] }, {})
		)
		expect(failed).toEqual({
			key: 'orders.broken',
			requestKey: 'orders.broken',
			error: 'The metric could not be drawn',
			code: 'shape_failed',
			done: true
		})
		expect(heard).toEqual(['shape_failed: no rows in 0'])
	})

	test('lists the metrics ctx may run, and refuses duplicate keys', async () => {
		const { registry } = registryWith()
		const member = await registry.available({ role: 'member', timezone: 'UTC' })

		expect(member.map((metric) => metric.key)).not.toContain('orders.paidShare')
		expect(member).toHaveLength(orderMetrics.length - 1)
		expect(() =>
			createMetricRegistry(
				// @ts-expect-error duplicate metric keys fail typecheck
				{
					analytics: createAnalytics({
						datasets: [orders],
						sources: {
							main: { dialect: postgresDialect(), execute: async () => [] }
						},
						tenant: () => 't1'
					}),
					metrics: [orderMetrics[0], orderMetrics[0]]
				}
			)
		).toThrow('Two metrics use the key orders.count')
	})

	test('the request schema takes known keys and dates', () => {
		const { registry } = registryWith()

		expect(
			registry.requestSchema.parse({ metrics: [{ key: 'orders.count' }] })
		).toEqual({ metrics: [{ key: 'orders.count' }], compareToPrevious: false })
		expect(
			registry.requestSchema.safeParse({ metrics: [{ key: 'orders.lost' }] })
				.success
		).toBe(false)
		expect(
			registry.requestSchema
				.extend({ refresh: registry.requestSchema.shape.compareToPrevious })
				.parse({
					metrics: [{ key: 'orders.count' }]
				}).refresh
		).toBe(false)
	})
})

describe('registry types', () => {
	test('keys, outputs and filters stay per metric', () => {
		expectTypeOf<
			MetricOutputOf<Registry, 'orders.count'>
		>().toEqualTypeOf<KpiOutput>()
		expectTypeOf<
			MetricOutputOf<Registry, 'orders.topRegions'>
		>().toEqualTypeOf<LeaderboardOutput>()
		expectTypeOf<MetricFiltersOf<Registry, 'orders.count'>>().toEqualTypeOf<{
			status?: 'OPEN' | 'PAID' | 'REFUNDED' | undefined
		}>()
		expectTypeOf<MetricKeysOfKind<Registry, 'kpi'>>().toEqualTypeOf<
			'orders.count' | 'orders.paidShare'
		>()
		expectTypeOf(
			registryWith().registry.get('orders.trend').kind
		).toEqualTypeOf<'timeseries'>()
	})

	test('a chunk narrows to its metric by key', () => {
		const chunk = {} as MetricChunk<Registry['metrics'][number]>
		if (chunk.key === 'orders.trend' && chunk.result) {
			expectTypeOf(chunk.result.current).toEqualTypeOf<TimeSeriesOutput>()
		}
		expectTypeOf(chunk.key).toEqualTypeOf<
			| 'orders.count'
			| 'orders.paidShare'
			| 'orders.trend'
			| 'orders.byStatus'
			| 'orders.topRegions'
		>()
	})

	test('an app adds its own fields', () => {
		const defineMetric = metricDefiner<
			OrdersAnalytics,
			{ catalog?: { owner: string } }
		>()
		const metric = defineMetric({
			key: 'orders.owned',
			kind: 'kpi',
			description: '',
			catalog: { owner: 'sales' },
			query: () => ({ dataset: 'orders', measures: ['orders'] }),
			shape: (result) => ({ kind: 'kpi', value: result.totals.orders })
		})
		expectTypeOf(metric.key).toEqualTypeOf<'orders.owned'>()
		expectTypeOf(metric.catalog).toEqualTypeOf<{ owner: string } | undefined>()
		// @ts-expect-error not a field of the definitions
		defineMetric({ ...metric, unknownField: true })
	})

	test('presenters take a query whose measures are picked at runtime', () => {
		const defineMetric = metricDefiner<OrdersAnalytics>()
		const metric = defineMetric({
			key: 'orders.picked',
			kind: 'timeseries',
			description: '',
			filterSchema: z.object({ revenue: z.boolean().optional() }),
			query: ({ bucket, filters }) => {
				const dim = bucket === 'hour' ? 'day' : bucket
				return {
					dataset: 'orders',
					measures: filters.revenue ? ['orders', 'revenue'] : ['orders'],
					groupBy: filters.revenue ? [dim] : [dim, 'status']
				}
			},
			shape: (result, { bucket }) => {
				// Neither list is literal, so nothing says which keys a row holds.
				expectTypeOf(result.rows[0]?.orders).toEqualTypeOf<number | undefined>()
				return presentTimeseries(result, {
					bucket: bucket === 'hour' ? 'day' : bucket,
					measure: 'orders',
					series: 'status'
				})
			}
		})
		expectTypeOf(metric.kind).toEqualTypeOf<'timeseries'>()
	})

	test('a query and a shape are checked against the dataset', () => {
		const defineMetric = metricDefiner<
			OrdersAnalytics,
			{ allowedRoles?: readonly Role[] }
		>()
		defineMetric({
			key: 'orders.typo',
			kind: 'kpi',
			description: '',
			// @ts-expect-error not a role
			allowedRoles: ['admin'],
			// @ts-expect-error not a measure of orders
			query: () => ({ dataset: 'orders', measures: ['refunds'] }),
			shape: () => ({ kind: 'kpi', value: 0 })
		})
		defineMetric({
			key: 'orders.ownPeriod',
			kind: 'kpi',
			description: '',
			// @ts-expect-error the registry sets the period from the request
			query: () => ({
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 7 } }
			}),
			shape: () => ({ kind: 'kpi', value: 0 })
		})
		defineMetric({
			key: 'orders.wrongSort',
			kind: 'leaderboard',
			description: '',
			// @ts-expect-error revenue is not one of the query's measures
			query: () => ({
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				sort: { by: 'revenue' }
			}),
			shape: () => ({ kind: 'leaderboard', items: [] })
		})
		defineMetric({
			key: 'orders.wrongKind',
			kind: 'kpi',
			description: '',
			query: () => ({ dataset: 'orders', measures: ['orders'] }),
			// @ts-expect-error a kpi metric draws a kpi
			shape: () => ({ kind: 'leaderboard', items: [] })
		})
	})
})

describe('periods, resolve metrics and errors', () => {
	type Viewer = { tenantId?: string; userId: string }
	const NOW = new Date('2026-11-10T10:00:00Z')
	const defineMetric = metricDefiner<OrdersAnalytics<Viewer>>()

	const mine = defineMetric({
		key: 'orders.mine',
		kind: 'kpi',
		description: 'Orders of the customer signed in',
		query: ({ ctx }) => ({
			dataset: 'orders',
			measures: ['orders'],
			filters: [{ dimension: 'region', op: 'in', values: [ctx.userId] }]
		}),
		shape: (result) => presentKpi(result, 'orders')
	})
	const seats = defineMetric({
		key: 'seats.used',
		kind: 'kpi',
		description: 'Seats in use, from the billing database',
		resolve: async ({ period, tenant, ctx }) => ({
			kind: 'kpi',
			value: period?.days ?? 0,
			label: `${String(tenant)}:${ctx.userId}`
		})
	})
	const daily = defineMetric({
		key: 'orders.daily',
		kind: 'timeseries',
		description: 'Orders per day',
		query: ({ bucket }) => ({
			dataset: 'orders',
			measures: ['orders'],
			groupBy: [bucket === 'hour' ? 'day' : bucket],
			limit: 2
		}),
		shape: (result, { bucket }) =>
			presentTimeseries(result, {
				bucket: bucket === 'hour' ? 'day' : bucket,
				measure: 'orders'
			})
	})

	function setup(seed: Partial<Order>[] = [], statementMs = 0) {
		const signals: AbortSignal[] = []
		const failures: [unknown, string, string][] = []
		const { source, statements } = seededSource(
			{
				// The region `orders.mine` filters by has a label to find.
				orders: [
					...seed,
					order('2026-01-01T10:00:00Z', { regionId: 'u1' as RegionId })
				],
				regions: [{ id: 'u1', tenantId: 't1', name: 'u1' }]
			},
			{
				onExecute: async (_, signal) => {
					if (signal) signals.push(signal)
					if (statementMs) await Bun.sleep(statementMs)
				}
			}
		)
		const analytics = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: (ctx: Viewer) => ctx.tenantId,
			timezone: () => 'Europe/Copenhagen',
			now: () => NOW
		})
		const registry = createMetricRegistry({
			analytics,
			metrics: [mine, seats, daily] as const,
			onError: (error, failure) =>
				failures.push([error, failure.code, failure.requestKey])
		})
		return { registry, statements, signals, failures }
	}
	const viewer: Viewer = { tenantId: 't1', userId: 'u1' }

	test('a request names its period in local days, and each result echoes it', async () => {
		const { registry } = setup()
		const { results } = await registry.collect(
			{
				metrics: [{ key: 'orders.mine' }, { key: 'seats.used' }],
				period: { last: { days: 7 } }
			},
			viewer
		)

		const period = {
			from: '2026-11-04',
			to: '2026-11-10',
			timezone: 'Europe/Copenhagen'
		} as const
		expect(results['orders.mine']?.period).toEqual(period)
		expect(results['seats.used']).toEqual({
			current: { kind: 'kpi', value: 7, label: 't1:u1' },
			supportsTimeRange: true,
			period
		})
	})

	test('from without to counts up to today; to without from, or both forms, is refused', async () => {
		const { registry } = setup()
		const result = await registry.one(
			'seats.used',
			{ from: new Date('2026-11-01T12:00:00Z') },
			viewer
		)
		expect(result.period).toEqual({
			from: '2026-11-01',
			to: '2026-11-10',
			timezone: 'Europe/Copenhagen'
		})

		await expect(
			// @ts-expect-error to without from fails typecheck
			registry.one('seats.used', { to: NOW }, viewer)
		).rejects.toMatchObject({ code: 'invalid_period' })
		await expect(
			registry.one(
				'seats.used',
				// @ts-expect-error period and from cannot be combined
				{ from: NOW, period: { last: { days: 7 } } },
				viewer
			)
		).rejects.toMatchObject({ code: 'invalid_period' })
	})

	test('a resolve metric gets its previous period and the tenant from ctx', async () => {
		const { registry } = setup()
		const result = await registry.one(
			'seats.used',
			{
				period: { from: '2026-11-01', to: '2026-11-03' },
				compareToPrevious: true
			},
			viewer
		)

		expect(result.current.value).toBe(3)
		expect(result.previous).toEqual({ kind: 'kpi', value: 3, label: 't1:u1' })

		const { registry: scoped, failures } = setup()
		await expect(
			scoped.one('seats.used', {}, { userId: 'u1' })
		).rejects.toMatchObject({ code: 'missing_tenant' })
		expect(failures.map(([, code]) => code)).toEqual(['missing_tenant'])
	})

	test('a query gets ctx, and the tenant scope still applies', async () => {
		const { registry, statements } = setup()
		await registry.one('orders.mine', {}, viewer)

		const query = statements.at(-1)
		expect(query?.values).toContain('t1')
		expect(query?.values).toContain('u1')
	})

	test('every failure has a code, and onError hears each one', async () => {
		const { registry, failures } = setup()
		const invalidRequest = {
			metrics: [
				{ key: 'orders.lost' as 'seats.used', requestKey: 'orders.lost' },
				{ key: 'seats.used' as const, requestKey: 'bad', filters: 'x' as never }
			]
		}
		const { errors } = await registry.collect(invalidRequest, viewer)

		expect(errors).toEqual({
			'orders.lost': { code: 'unknown_metric', message: 'Unknown metric' },
			bad: {
				code: 'invalid_filters',
				message: expect.stringContaining('Invalid filters')
			}
		})
		expect(
			failures.map(([error, code]) => [code, error instanceof MetricError])
		).toEqual([
			['unknown_metric', true],
			['invalid_filters', true]
		])
	})

	test('a time series cut at its limit fails instead of drawing zeros', async () => {
		const { registry } = setup(
			['08', '09', '10'].map((day) => order(`2026-11-${day}T08:00:00Z`))
		)

		await expect(
			registry.one('orders.daily', { period: { last: { days: 3 } } }, viewer)
		).rejects.toMatchObject({ code: 'truncated' })
	})

	test('collect and one are typed per metric', async () => {
		const { registry } = setup()
		const { results } = await registry.collect(
			{ metrics: [{ key: 'orders.daily' }] },
			viewer
		)
		expectTypeOf(results['orders.daily']).toEqualTypeOf<
			| MetricResult<TimeSeriesOutput, { all: true; timezone: string }, false>
			| undefined
		>()
		const one = await registry.one('seats.used', {}, viewer)
		expectTypeOf(one.current).toEqualTypeOf<{
			kind: 'kpi'
			value: number
			label: string
		}>()
	})

	test('a consumer that stops reading aborts the statements', async () => {
		const { registry, signals } = setup([], 20)
		for await (const chunk of registry.run(
			{ metrics: [{ key: 'seats.used' }, { key: 'orders.daily' }] },
			viewer
		)) {
			expect(chunk.key).toBe('seats.used')
			break
		}

		expect(signals.length).toBeGreaterThan(0)
		expect(signals.every((signal) => signal.aborted)).toBe(true)
	})

	test('a run with an aborted signal rejects with its reason', async () => {
		const { registry } = setup()
		const controller = new AbortController()
		controller.abort(new Error('closed'))

		await expect(
			registry.collect({ metrics: [{ key: 'seats.used' }] }, viewer, {
				signal: controller.signal
			})
		).rejects.toThrow('closed')
	})
})

describe('previous-period alignment', () => {
	test('weeks pair from the end, and a series only in the previous period gets current buckets', async () => {
		// The previous period (2026-09-16 to 2026-09-30) spans three ISO weeks.
		const open = { status: 'OPEN' } as const
		const { source } = seededSource({
			orders: [
				order('2026-09-17T10:00:00Z', open),
				...['22', '23'].map((day) => order(`2026-09-${day}T10:00:00Z`, open)),
				...['28', '29', '30'].map((day) =>
					order(`2026-09-${day}T10:00:00Z`, open)
				),
				...[1, 2, 3, 4, 5].map((hour) => order(`2026-10-06T0${hour}:00:00Z`))
			]
		})
		const analytics = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			timezone: () => 'Europe/Copenhagen'
		})
		const registry = createMetricRegistry({
			analytics,
			metrics: [orderMetrics[2]] as const
		})

		const result = await registry.one(
			'orders.trend',
			{
				period: { from: '2026-10-01', to: '2026-10-15' },
				granularity: 'week',
				compareToPrevious: true,
				filters: { byStatus: true }
			},
			{}
		)

		const buckets = result.current.series[0]?.points.map(
			(point) => point.bucket
		)
		expect(buckets).toEqual(['2026-09-28', '2026-10-05', '2026-10-12'])
		const previous = result.previous?.series[0]
		expect(previous?.key).toBe('OPEN')
		expect(
			previous?.points.map((point) => [point.bucket, point.value])
		).toEqual([
			['2026-09-28', 1],
			['2026-10-05', 2],
			['2026-10-12', 3]
		])
	})
})

describe('output schemas', () => {
	test('every presented output parses, also back from JSON', async () => {
		const { registry } = registryWith()
		const { results } = await registry.collect(
			{
				metrics: registry.keys.map((key) => ({ key })),
				...week,
				compareToPrevious: true
			},
			owner
		)

		for (const result of Object.values(results)) {
			if (!result) continue
			const json = JSON.parse(JSON.stringify(result))
			expect(MetricResultSchema.parse(json)).toEqual(result)
			expect(
				metricOutputSchemas[result.current.kind].parse(json.current)
			).toEqual(result.current)
		}
		expect(MetricOutputSchema.safeParse({ kind: 'gauge' }).success).toBe(false)
	})
})

describe('what the registry decides for a metric query', () => {
	type Viewer = { tenantId: string }
	const defineMetric = metricDefiner<OrdersAnalytics<Viewer>>()

	const series = defineMetric({
		key: 'orders.series',
		kind: 'timeseries',
		description: 'Orders per bucket',
		query: ({ bucket }) => ({
			dataset: 'orders',
			measures: ['orders'],
			groupBy: [bucket === 'hour' ? 'day' : bucket]
		}),
		shape: (result, { bucket }) => {
			// @ts-expect-error a grouped metric query has no totals unless it asks for them
			void result.totals
			return presentTimeseries(result, {
				bucket: bucket === 'hour' ? 'day' : bucket,
				measure: 'orders'
			})
		}
	})
	const split = defineMetric({
		key: 'orders.split',
		kind: 'distribution',
		description: 'Orders by status, next to the number of orders',
		filterSchema: z.object({ status: z.enum(['OPEN', 'PAID']).optional() }),
		query: ({ filters }) => ({
			dataset: 'orders',
			measures: ['orders'],
			groupBy: ['status'],
			filters: [
				filters.status && {
					dimension: 'status',
					op: 'in',
					values: [filters.status]
				}
			],
			totals: true
		}),
		shape: (result) => ({
			kind: 'distribution',
			total: result.totals.orders,
			segments: []
		})
	})
	const total = defineMetric({
		key: 'orders.total',
		kind: 'kpi',
		description: 'Orders',
		query: () => ({ dataset: 'orders', measures: ['orders'] }),
		shape: (result) => ({ kind: 'kpi', value: result.totals.orders })
	})

	/** 4 orders in the last 7 days and 3 in the 7 before. */
	function setup() {
		const { source, statements } = seededSource({
			orders: [
				...[3, 4, 5, 6].map((day) => order(`2026-10-0${day}T10:00:00Z`)),
				...[28, 29, 30].map((day) => order(`2026-09-${day}T10:00:00Z`))
			]
		})
		const registry = createMetricRegistry({
			analytics: createAnalytics({
				datasets: [orders],
				sources: { main: source },
				tenant: (ctx: Viewer) => ctx.tenantId,
				now: () => new Date('2026-10-07T10:00:00Z'),
				maxLimit: 500
			}),
			metrics: [series, split, total] as const
		})
		return { registry, statements }
	}
	const viewer: Viewer = { tenantId: 't1' }
	const compared = {
		period: { last: { days: 7 } },
		compareToPrevious: true
	} as const

	test('a grouped query runs without totals unless it asks for them', async () => {
		const { registry, statements } = setup()

		await registry.one('orders.series', compared, viewer)
		// Single-scan compared time series (both periods in one grouped scan, no totals).
		expect(statements).toHaveLength(1)

		const result = await registry.one('orders.split', compared, viewer)
		// `status` is a bounded closed dimension with additive `orders`, so comparison rows and
		// totals collapse into one single-scan statement instead of three.
		expect(statements).toHaveLength(2)
		expect(result.current.total).toBe(4)
		expect(result.previous?.total).toBe(3)
	})

	test('a series asks for every row the instance allows; other kinds keep the default', async () => {
		const { registry, statements } = setup()

		await registry.one('orders.series', {}, viewer)
		await registry.one('orders.split', {}, viewer)

		expect(statements[0]?.text).toContain('LIMIT 501')
		expect(statements[1]?.text).toContain('LIMIT 21')
	})

	test('a number compared with the previous period is one statement', async () => {
		const { registry, statements } = setup()

		const result = await registry.one('orders.total', compared, viewer)

		expect(statements).toHaveLength(1)
		expect(result.current).toEqual({ kind: 'kpi', value: 4 })
		expect(result.previous).toEqual({ kind: 'kpi', value: 3 })
	})

	test('one takes the filters its metric accepts', async () => {
		const { registry, statements } = setup()

		await registry.one('orders.split', { filters: { status: 'PAID' } }, viewer)
		expect(statements[0]?.values).toContain('PAID')

		const typeOnly = () => {
			// @ts-expect-error not a status the metric filters by
			registry.one('orders.split', { filters: { status: 'LOST' } }, viewer)
			// @ts-expect-error the metric takes no filters
			registry.one('orders.total', { filters: { status: 'PAID' } }, viewer)
		}
		void typeOnly
	})
})

test('the metric contract kit runs every metric of a registry', async () => {
	const { registry } = registryWith()
	expect((await checkMetricContract({ registry, ctx: owner })).ok).toBe(true)

	const report = await checkMetricContract({
		registry,
		ctx: { role: 'member', timezone: TIMEZONE }
	})
	expect(report.checks.filter((check) => !check.ok)).toEqual([
		{
			name: 'metric orders.paidShare',
			ok: false,
			message: 'forbidden: Access denied'
		}
	])
	await expect(
		assertMetricContract({
			registry,
			ctx: { role: 'member', timezone: TIMEZONE }
		})
	).rejects.toThrow('orders.paidShare')
})

describe('resolve cache, includeExecution, compare previousYear and timeoutMs', () => {
	const makeAnalytics = (
		statements?: CompiledStatement[]
	): OrdersAnalytics<Ctx> =>
		createAnalytics({
			datasets: [orders],
			sources: {
				main: seededSource(
					{ orders: [] },
					{ onExecute: (statement) => statements?.push(statement) }
				).source
			},
			tenant: () => 't1',
			timezone: (c: Ctx) => c.timezone,
			now: () => new Date('2026-10-07T10:00:00Z')
		})

	test('caches resolve metrics, validates entries, deduplicates in-flight and honors bypassCache', async () => {
		const analytics = makeAnalytics()
		const defineMetric = metricDefiner<typeof analytics>()
		let calls = 0
		const custom = defineMetric({
			key: 'custom.kpi',
			kind: 'kpi',
			description: 'Custom KPI',
			resolve: async () => {
				calls++
				await Bun.sleep(5)
				return { kind: 'kpi', value: calls * 10 }
			}
		})

		const store = new Map<string, unknown>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [custom] as const,
			cache: {
				get: (key) => store.get(key),
				set: (key, output) => store.set(key, output)
			}
		})

		// Concurrent calls deduplicate to 1 resolve run
		const [a, b] = await Promise.all([
			registry.one(
				'custom.kpi',
				{ period: { from: '2026-10-01', to: '2026-10-07' } },
				owner
			),
			registry.one(
				'custom.kpi',
				{ period: { from: '2026-10-01', to: '2026-10-07' } },
				owner
			)
		])
		expect(calls).toBe(1)
		expect(a.current.value).toBe(10)
		expect(b.current.value).toBe(10)

		// Cached hit with includeExecution
		const chunks: MetricChunk<typeof custom>[] = []
		for await (const chunk of registry.run(
			{
				metrics: [{ key: 'custom.kpi' }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			owner,
			{ includeExecution: true }
		)) {
			chunks.push(chunk)
		}
		expect(calls).toBe(1)
		expect(chunks[0]?.execution?.cached).toBe(true)
		expect(typeof chunks[0]?.execution?.durationMs).toBe('number')

		// Corrupt cached entry counts as a miss and recomputes
		for (const key of store.keys())
			store.set(key, { kind: 'kpi', value: 'bad' })
		const recovered = await registry.one(
			'custom.kpi',
			{ period: { from: '2026-10-01', to: '2026-10-07' } },
			owner
		)
		expect(calls).toBe(2)
		expect(recovered.current.value).toBe(20)

		// bypassCache forces recomputation and reports cached: false
		const bypassed: MetricChunk<typeof custom>[] = []
		for await (const chunk of registry.run(
			{
				metrics: [{ key: 'custom.kpi' }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			owner,
			{ bypassCache: true, includeExecution: true }
		)) {
			bypassed.push(chunk)
		}
		expect(calls).toBe(3)
		expect(bypassed[0]?.execution?.cached).toBe(false)
		expect(bypassed[0]?.result?.current.value).toBe(30)
	})

	test('the resolve reads of a run go to getMany in one call, next to dataset metrics', async () => {
		const analytics = makeAnalytics()
		const defineMetric = metricDefiner<typeof analytics>()
		const store = new Map<string, unknown>()
		const reads: (readonly string[])[] = []
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'custom.kpi',
					kind: 'kpi',
					description: 'Custom KPI',
					resolve: () => ({ kind: 'kpi', value: 1 })
				}),
				defineMetric({
					key: 'orders.total',
					kind: 'kpi',
					description: 'Orders',
					query: () => ({ dataset: 'orders', measures: ['orders'] }),
					shape: (result) => presentKpi(result, 'orders')
				})
			] as const,
			cache: {
				get: () => {
					throw new Error('getMany reads every key')
				},
				getMany: (keys) => {
					reads.push(keys)
					return keys.map((key) => store.get(key))
				},
				set: (key, output) => store.set(key, output)
			}
		})
		const request = {
			metrics: [{ key: 'custom.kpi' }, { key: 'orders.total' }],
			period: { from: '2026-10-01', to: '2026-10-07' },
			compareToPrevious: true
		} as const

		const { results } = await registry.collect(request, owner)
		expect(results['custom.kpi']?.previous).toEqual({ kind: 'kpi', value: 1 })
		expect(results['orders.total']?.current.value).toBe(0)
		expect(reads.map((keys) => keys.length)).toEqual([2])

		await registry.collect(request, owner)
		expect(reads.map((keys) => keys.length)).toEqual([2, 2])
		expect(store.size).toBe(2)
	})

	test('includeExecution reports dataset cache hit/miss and stays absent when omitted', async () => {
		const store = new Map<string, unknown>()
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: seededSource({ orders: [] }).source
			},
			tenant: () => 't1',
			timezone: (c: Ctx) => c.timezone,
			now: () => new Date('2026-10-07T10:00:00Z'),
			cache: {
				get: (key) => store.get(key),
				set: (key, value) => store.set(key, value)
			}
		})
		const defineMetric = metricDefiner<typeof analytics>()
		const total = defineMetric({
			key: 'orders.total',
			kind: 'kpi',
			description: 'Total',
			query: () => ({ dataset: 'orders', measures: ['orders'] }),
			shape: (result) => presentKpi(result, 'orders')
		})
		const registry = createMetricRegistry({
			analytics,
			metrics: [total] as const
		})

		const first: MetricChunk<typeof total>[] = []
		for await (const chunk of registry.run(
			{
				metrics: [{ key: 'orders.total' }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			owner,
			{ includeExecution: true }
		)) {
			first.push(chunk)
		}
		expect(first[0]?.execution?.cached).toBe(false)

		const second: MetricChunk<typeof total>[] = []
		for await (const chunk of registry.run(
			{
				metrics: [{ key: 'orders.total' }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			owner,
			{ includeExecution: true }
		)) {
			second.push(chunk)
		}
		expect(second[0]?.execution?.cached).toBe(true)

		// Default run omits execution property altogether
		const plain: MetricChunk<typeof total>[] = []
		for await (const chunk of registry.run(
			{
				metrics: [{ key: 'orders.total' }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			owner
		)) {
			plain.push(chunk)
		}
		expect('execution' in (plain[0] ?? {})).toBe(false)
	})

	test('compare previousYear shifts the period by a year, for dataset and resolve metrics', async () => {
		const seenPeriods: (string | null)[] = []
		const statements: CompiledStatement[] = []
		const analytics = makeAnalytics(statements)
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'orders.count',
					kind: 'kpi',
					description: 'Count',
					query: () => ({ dataset: 'orders', measures: ['orders'] }),
					shape: (result) => presentKpi(result, 'orders')
				}),
				defineMetric({
					key: 'resolved.yoy',
					kind: 'kpi',
					description: 'YoY',
					resolve: ({ period }) => {
						seenPeriods.push(period ? `${period.from}..${period.to}` : null)
						return {
							kind: 'kpi',
							value: period?.from.startsWith('2026') ? 100 : 80
						}
					}
				})
			] as const
		})

		const { results } = await registry.collect(
			{
				metrics: [{ key: 'orders.count' }, { key: 'resolved.yoy' }],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYear'
			},
			owner
		)

		expect(seenPeriods).toEqual([
			'2026-10-01..2026-10-07',
			'2025-10-01..2025-10-07'
		])
		expect(results['resolved.yoy']?.previous?.value).toBe(80)
		// The dataset metric reads each year in a statement of its own.
		expect(statements).toHaveLength(2)
	})

	test('timeoutMs aborts a slow run', async () => {
		const analytics = makeAnalytics([])
		const defineMetric = metricDefiner<typeof analytics>()
		const registry = createMetricRegistry({
			analytics,
			metrics: [
				defineMetric({
					key: 'slow.metric',
					kind: 'kpi',
					description: 'Slow',
					resolve: ({ signal }) =>
						new Promise<KpiOutput>((_resolve, reject) => {
							signal.addEventListener('abort', () => reject(signal.reason))
						})
				})
			] as const
		})

		await expect(
			registry.one(
				'slow.metric',
				{ period: { from: '2026-10-01', to: '2026-10-07' } },
				owner,
				{ timeoutMs: 15 }
			)
		).rejects.toMatchObject({ name: 'TimeoutError' })
	})

	test('refuses cached resolve metrics without rowScopeKey when analytics uses rowScope, and isolates cache with rowScopeKey', async () => {
		const orderTable = table<Order>('orders')
		const scopedAnalytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: { tenantId: string; scope: string }) => c.tenantId,
			rowScope: (_ds, c) => eq(orderTable.col('customerId'), c.scope)
		})
		const defineScoped = metricDefiner<typeof scopedAnalytics>()
		const resolved = defineScoped({
			key: 'custom.kpi',
			kind: 'kpi',
			description: 'Scoped resolved',
			resolve: ({ ctx }) => ({ kind: 'kpi', value: ctx.scope === 'a' ? 1 : 2 })
		})
		const store = new Map<string, unknown>()
		const cache = {
			get: (k: string) => store.get(k),
			set: (k: string, v: unknown) => {
				store.set(k, v)
			}
		}

		expect(() =>
			createMetricRegistry({
				analytics: scopedAnalytics,
				metrics: [resolved] as const,
				cache
			})
		).toThrow(/rowScopeKey/)

		const registry = createMetricRegistry({
			analytics: scopedAnalytics,
			metrics: [resolved] as const,
			cache,
			rowScopeKey: (c) => c.scope
		})
		const a = await registry.one(
			'custom.kpi',
			{},
			{ tenantId: 't1', scope: 'a' }
		)
		const b = await registry.one(
			'custom.kpi',
			{},
			{ tenantId: 't1', scope: 'b' }
		)
		expect(a.current.value).toBe(1)
		expect(b.current.value).toBe(2)
	})

	test('propagates the ambient QueryBatch into nested resolve metrics while isolating foreign instances', async () => {
		const seed = {
			orders: [
				order('2026-09-30T12:30:00Z', { amount: 60 }),
				order('2026-09-30T13:00:00Z', { amount: 40, status: 'OPEN' }),
				order('2026-09-23T12:30:00Z', { amount: 10 })
			]
		}
		const primary = seededSource(seed)
		const foreign = seededSource(seed)
		const analytics = createAnalytics({
			datasets: [orders],
			sources: { main: primary.source },
			tenant: () => 't1',
			timezone: (c: Ctx) => c.timezone,
			now: () => new Date('2026-10-07T10:00:00Z')
		})
		const foreignAnalytics = createAnalytics({
			datasets: [orders],
			sources: { main: foreign.source },
			tenant: () => 't1',
			timezone: (c: Ctx) => c.timezone,
			now: () => new Date('2026-10-07T10:00:00Z')
		})
		const def = metricDefiner<typeof analytics>()
		const datasetKpi = def({
			key: 'orders.total',
			kind: 'kpi',
			description: 'Total orders',
			query: () => ({
				dataset: 'orders',
				measures: ['orders']
			}),
			shape: ({ totals }) => ({ kind: 'kpi', value: totals.orders })
		})
		const nestedResolve = def({
			key: 'orders.nestedResolve',
			kind: 'kpi',
			description: 'Calls analytics.query without explicit batch',
			async resolve({ period, ctx }) {
				// Intentionally omits `{ batch }` — ambient AsyncLocalStorage scope coalesces it!
				const [res, other] = await Promise.all([
					analytics.query(
						{
							dataset: 'orders',
							measures: ['revenue'],
							period
						},
						ctx
					),
					foreignAnalytics.query(
						{
							dataset: 'orders',
							measures: ['orders'],
							period
						},
						ctx
					)
				])
				return {
					kind: 'kpi',
					value: (res.totals.revenue ?? 0) + other.totals.orders
				}
			}
		})

		const registry = createMetricRegistry({
			analytics,
			metrics: [datasetKpi, nestedResolve] as const
		})
		const { results, errors } = await registry.collect(
			{
				metrics: [{ key: 'orders.total' }, { key: 'orders.nestedResolve' }],
				...week,
				compareToPrevious: true
			},
			owner
		)

		expect(errors).toEqual({})
		// Dataset KPI (current+prev) and nested resolve query (current+prev) coalesce into 1 statement!
		expect(primary.statements).toHaveLength(1)
		// Foreign analytics instance ignored the ambient batch instead of throwing!
		expect(foreign.statements).toHaveLength(2)
		const soloTotal = await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compareToPrevious: true
			},
			owner
		)
		expect(results['orders.total']?.current.value).toBe(soloTotal.totals.orders)
		expect(results['orders.nestedResolve']?.current.value).toBe(
			(soloTotal.totals.revenue ?? 0) + soloTotal.totals.orders
		)
		expect(results['orders.nestedResolve']?.previous?.value).toBe(
			(soloTotal.previous.totals.revenue ?? 0) +
				soloTotal.previous.totals.orders
		)
	})
})
