import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test'
import {
	SpanKind,
	SpanStatusCode,
	type Tracer,
	context,
	trace
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
	BasicTracerProvider,
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor
} from '@opentelemetry/sdk-trace-base'
import pkg from '../package.json'
import { postgresDialect } from './dialects/postgres.js'
import { ledger, ledgerTables } from './fixtures/ledger.js'
import {
	type Order,
	type Refund,
	type RegionId,
	type Tag,
	orders
} from './fixtures/orders.js'
import { queryBatch, streamBatch } from './handler.js'
import {
	type AnalyticsCache,
	type AnalyticsSource,
	type OtelSpanLike,
	type OtelTracerLike,
	allTenants,
	caseWhen,
	createAnalytics,
	defineDataset,
	defineRollup,
	dimension,
	eq,
	exists,
	hierarchySets,
	measure,
	table,
	withRollups
} from './index.js'
import {
	type MetricCache,
	createMetricRegistry,
	metricDefiner
} from './metrics.js'
import { memorySource } from './rows.js'
import { presentKpi } from './shapes.js'

const NOW = new Date('2026-10-07T10:00:00Z')

const contextManager = new AsyncLocalStorageContextManager()
const exporter = new InMemorySpanExporter()
const provider = new BasicTracerProvider({
	spanProcessors: [new SimpleSpanProcessor(exporter)]
})
const sdkTracer: Tracer = provider.getTracer('measurr-test')

beforeAll(() => {
	contextManager.enable()
	context.setGlobalContextManager(contextManager)
})

beforeEach(() => {
	exporter.reset()
})

afterAll(async () => {
	await provider.shutdown()
	context.disable()
})

function mustSpan(
	spans: readonly ReadableSpan[],
	predicate: (span: ReadableSpan) => boolean,
	description: string
): ReadableSpan {
	const found = spans.find(predicate)
	if (!found) {
		throw new Error(
			`Expected span (${description}) not found. Captured: ${spans.map((s) => s.name).join(', ')}`
		)
	}
	return found
}

function parentNameOf(span: ReadableSpan, all: readonly ReadableSpan[]) {
	const parentId = span.parentSpanContext?.spanId
	if (!parentId) return undefined
	return all.find((s) => s.spanContext().spanId === parentId)?.name
}

describe('OpenTelemetry tracing: standalone queries & core adapter', () => {
	test('package.json keeps @opentelemetry/* out of dependencies and peerDependencies', () => {
		const deps = {
			...('dependencies' in pkg
				? (pkg.dependencies as Record<string, string>)
				: {}),
			...pkg.peerDependencies
		}
		const otelDeps = Object.keys(deps).filter((name) =>
			name.startsWith('@opentelemetry/')
		)
		expect(otelDeps).toEqual([])
	})

	test('accepts a real @opentelemetry/api Tracer directly and inside options', async () => {
		const apiTracer: Tracer = trace.getTracer('noop-test')
		const source: AnalyticsSource = {
			dialect: postgresDialect(),
			execute: async () => [{ m_orders: 5 }]
		}

		const a1 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: apiTracer
		})
		const a2 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: (ctx: { orgId: string }) => ctx.orgId,
			now: () => NOW,
			tracer: {
				tracer: apiTracer,
				includeSql: true,
				attributes: (info, ctx) => ({
					'tenant.id': ctx.orgId,
					'custom.op': info.operation
				})
			}
		})

		const r1 = await a1.query({ dataset: 'orders', measures: ['orders'] }, {})
		const r2 = await a2.query(
			{ dataset: 'orders', measures: ['orders'] },
			{ orgId: 't1' }
		)
		expect(r1.totals.orders).toBe(5)
		expect(r2.totals.orders).toBe(5)
	})

	test('nests query -> statement -> driver spans with rich attributes, rollup, stats, and custom attributes', async () => {
		type DailyOrderRollup = {
			tenantId: string
			day: string
			orderCount: number
		}
		const dailyRollupTable = table<DailyOrderRollup>('daily_orders_rollup')
		const ordersWithRollup = withRollups(orders, [
			defineRollup(orders, {
				key: 'daily_orders',
				from: dailyRollupTable,
				tenantColumn: dailyRollupTable.col('tenantId'),
				preScoped: true,
				time: {
					field: 'created',
					column: dailyRollupTable.col('day'),
					grain: 'day',
					columnType: 'date',
					timezone: 'UTC'
				},
				dimensions: {},
				measures: {
					orders: dailyRollupTable.col('orderCount')
				}
			})
		])

		const source: AnalyticsSource = {
			dialect: postgresDialect(),
			execute: async (_stmt, opts) =>
				sdkTracer.startActiveSpan('pg.query', async (dbSpan) => {
					try {
						opts?.report?.({
							bytesProcessed: 4096,
							cached: false,
							id: 'job-123'
						})
						return [{ m_orders: 42 }]
					} finally {
						dbSpan.end()
					}
				})
		}

		const analytics = createAnalytics({
			datasets: [ordersWithRollup],
			sources: { warehouse: source },
			tenant: (ctx: { orgId: string }) => ctx.orgId,
			now: () => NOW,
			tracer: {
				tracer: sdkTracer,
				includeSql: true,
				attributes: (info, ctx) => ({
					'tenant.id': ctx.orgId,
					'trace.op': info.operation,
					'dropped.undef': undefined
				})
			}
		})

		await sdkTracer.startActiveSpan('http.request', async (rootSpan) => {
			try {
				const res = await analytics.query(
					{
						dataset: 'orders',
						measures: ['orders'],
						period: { from: '2026-09-01', to: '2026-09-30' },
						compare: 'previousPeriod'
					},
					{ orgId: 'org-1' }
				)
				expect(res.totals.orders).toBe(42)
			} finally {
				rootSpan.end()
			}
		})

		const spans = exporter.getFinishedSpans()
		const querySpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'query'
		)
		const stmtSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement warehouse.orders',
			'statement'
		)
		const dbSpan = mustSpan(spans, (s) => s.name === 'pg.query', 'driver')

		expect(parentNameOf(querySpan, spans)).toBe('http.request')
		expect(parentNameOf(stmtSpan, spans)).toBe('measurr.query orders')
		expect(parentNameOf(dbSpan, spans)).toBe(
			'measurr.statement warehouse.orders'
		)

		expect(querySpan.kind).toBe(SpanKind.INTERNAL)
		expect(stmtSpan.kind).toBe(SpanKind.INTERNAL)
		expect(querySpan.status.code).toBe(SpanStatusCode.UNSET)
		expect(stmtSpan.status.code).toBe(SpanStatusCode.UNSET)

		expect(querySpan.attributes).toMatchObject({
			'measurr.operation': 'query',
			'measurr.dataset': 'orders',
			'measurr.measures': ['orders'],
			'measurr.compare': 'previousPeriod',
			'measurr.period.days': 30,
			'measurr.rollup': 'daily_orders',
			'measurr.rows': 1,
			'tenant.id': 'org-1',
			'trace.op': 'query'
		})
		expect('dropped.undef' in querySpan.attributes).toBe(false)

		expect(stmtSpan.attributes).toMatchObject({
			'measurr.operation': 'statement',
			'measurr.dataset': 'orders',
			'measurr.source': 'warehouse',
			'measurr.dialect': 'postgres',
			'measurr.statement.kind': 'query',
			'measurr.rollup': 'daily_orders',
			'measurr.rows': 1,
			'measurr.db.bytes_processed': 4096,
			'measurr.db.cached': false,
			'measurr.db.job_id': 'job-123'
		})
		expect(typeof stmtSpan.attributes['db.query.text']).toBe('string')
		expect(String(stmtSpan.attributes['db.query.text'])).toContain(
			'daily_orders_rollup'
		)
	})

	test('skips db.query.text by default and always skips it for rows dialect', async () => {
		const sqlAnalytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 1 }]
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})
		await sqlAnalytics.query({ dataset: 'orders', measures: ['orders'] }, {})
		const sqlStmt = mustSpan(
			exporter.getFinishedSpans(),
			(s) => s.name === 'measurr.statement main.orders',
			'sql statement'
		)
		expect(sqlStmt.attributes['db.query.text']).toBeUndefined()

		exporter.reset()

		const rowsAnalytics = createAnalytics({
			datasets: [orders],
			sources: {
				api: memorySource({
					orders: [
						{
							id: '1',
							tenantId: 't1',
							customerId: 'c1',
							status: 'PAID',
							amount: 100,
							cost: 40,
							rating: 5,
							regionId: null,
							isTest: false,
							createdAt: new Date('2026-10-05T12:00:00Z'),
							shippedAt: new Date('2026-10-05T12:05:00Z'),
							metadata: null
						}
					]
				})
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: { tracer: sdkTracer, includeSql: true }
		})
		const res = await rowsAnalytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				groupingSets: hierarchySets(['status']),
				period: { all: true }
			},
			{}
		)
		expect(res.totals.orders).toBe(1)
		const spans = exporter.getFinishedSpans()
		const qSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'rows query'
		)
		const rowsStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement api.orders',
			'rows statement'
		)
		expect(qSpan.attributes['measurr.period.all']).toBe(true)
		expect(qSpan.attributes['measurr.group_by']).toEqual(['status'])
		expect(qSpan.attributes['measurr.grouping_sets']).toBe(2)
		expect(rowsStmt.attributes['measurr.dialect']).toBe('rows')
		expect(rowsStmt.attributes['db.query.text']).toBeUndefined()
	})

	test('records cache hit, cache miss, and swallowed cache error on measurr.cache.get', async () => {
		const store = new Map<string, unknown>()
		let failGet = false
		let dbCalls = 0
		const cache: AnalyticsCache<unknown, 'orders'> = {
			get: async (key) => {
				if (failGet) throw new Error('redis down')
				return store.get(key)
			},
			set: (key, value) => {
				store.set(key, value)
			}
		}
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => {
						dbCalls++
						return [{ m_orders: 7 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			cache,
			tracer: sdkTracer
		})

		// 1. Cache miss
		await analytics.query({ dataset: 'orders', measures: ['orders'] }, {})
		let spans = exporter.getFinishedSpans()
		let cacheSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.cache.get',
			'cache miss'
		)
		let qSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'query miss'
		)
		expect(parentNameOf(cacheSpan, spans)).toBe('measurr.query orders')
		expect(cacheSpan.attributes['measurr.cache']).toBe('miss')
		expect(qSpan.attributes['measurr.cache']).toBe('miss')
		expect(dbCalls).toBe(1)

		// 2. Cache hit
		exporter.reset()
		await analytics.query({ dataset: 'orders', measures: ['orders'] }, {})
		spans = exporter.getFinishedSpans()
		cacheSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.cache.get',
			'cache hit'
		)
		qSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'query hit'
		)
		expect(cacheSpan.attributes['measurr.cache']).toBe('hit')
		expect(qSpan.attributes['measurr.cache']).toBe('hit')
		expect(spans.some((s) => s.name.startsWith('measurr.statement'))).toBe(
			false
		)
		expect(dbCalls).toBe(1)

		// 3. Cache get throws -> cache span is ERROR, query still succeeds as miss
		exporter.reset()
		failGet = true
		const res = await analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{}
		)
		expect(res.totals.orders).toBe(7)
		spans = exporter.getFinishedSpans()
		cacheSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.cache.get',
			'cache err'
		)
		qSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'query fallback'
		)
		expect(cacheSpan.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: 'redis down'
		})
		expect(cacheSpan.events.some((e) => e.name === 'exception')).toBe(true)
		expect(qSpan.status.code).toBe(SpanStatusCode.UNSET)
		expect(qSpan.attributes['measurr.cache']).toBe('miss')
		expect(dbCalls).toBe(2)
	})

	test('traces open-dimension lookups and measure.resolved resolvers', async () => {
		const ticket = table<Order>('orders')
		const ticketTag = ticket.leftJoin(table<Tag>('tags'), (t) =>
			eq(t.col('id'), ticket.col('regionId'))
		)
		const ds = defineDataset({
			key: 'tickets',
			label: 'Tickets',
			description: 'Support tickets.',
			from: ticket,
			tenantColumn: ticket.col('tenantId'),
			time: { created: { label: 'Created', column: ticket.col('createdAt') } },
			defaultPeriod: { last: { days: 7 } },
			measures: {
				count: measure.count({ label: 'Count' }),
				scored: measure.resolved({
					label: 'Scored',
					uses: ['count'],
					result: 'number'
				})
			},
			dimensions: {
				tag: dimension.relation({
					label: 'Tag',
					key: ticketTag.col('id'),
					name: ticketTag.col('name')
				})
			}
		})

		const analytics = createAnalytics({
			datasets: [ds],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						if (stmt.text.includes('"tags"')) {
							return [{ key: 'tag-1', label: 'Urgent' }]
						}
						return [{ m_count: 10 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			resolvers: {
				tickets: {
					scored: async ({ totals }) =>
						sdkTracer.startActiveSpan('external.score', async (s) => {
							try {
								return { rows: [totals.count * 2], totals: totals.count * 2 }
							} finally {
								s.end()
							}
						})
				}
			},
			tracer: sdkTracer
		})

		const res = await analytics.query(
			{
				dataset: 'tickets',
				measures: ['scored'],
				filters: [{ dimension: 'tag', op: 'in', values: ['Urgent'] }]
			},
			{}
		)
		expect(res.totals.scored).toBe(20)

		const spans = exporter.getFinishedSpans()
		const lookupSpan = mustSpan(
			spans,
			(s) =>
				s.name === 'measurr.statement main.tickets' &&
				s.attributes['measurr.statement.kind'] === 'lookup',
			'lookup'
		)
		const queryStmtSpan = mustSpan(
			spans,
			(s) =>
				s.name === 'measurr.statement main.tickets' &&
				s.attributes['measurr.statement.kind'] === 'query',
			'query stmt'
		)
		const resolverSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.resolver tickets.scored',
			'resolver'
		)
		const externalSpan = mustSpan(
			spans,
			(s) => s.name === 'external.score',
			'external'
		)

		expect(parentNameOf(lookupSpan, spans)).toBe('measurr.query tickets')
		expect(lookupSpan.attributes['measurr.dimension']).toBe('tag')
		expect(parentNameOf(queryStmtSpan, spans)).toBe('measurr.query tickets')
		expect(parentNameOf(resolverSpan, spans)).toBe('measurr.query tickets')
		expect(resolverSpan.attributes).toMatchObject({
			'measurr.operation': 'resolver',
			'measurr.dataset': 'tickets',
			'measurr.measure': 'scored',
			'measurr.rows': 1
		})
		expect(parentNameOf(externalSpan, spans)).toBe(
			'measurr.resolver tickets.scored'
		)
	})

	test('marks deduplicated in-flight queries and links follower to leader', async () => {
		let releaseDb!: () => void
		const gate = new Promise<void>((r) => {
			releaseDb = r
		})
		let dbCalls = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => {
						dbCalls++
						await gate
						return [{ m_orders: 9 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})

		const req1 = sdkTracer.startActiveSpan('req-1', async (s) => {
			try {
				return await analytics.query(
					{ dataset: 'orders', measures: ['orders'] },
					{}
				)
			} finally {
				s.end()
			}
		})
		const req2 = sdkTracer.startActiveSpan('req-2', async (s) => {
			try {
				return await analytics.query(
					{ dataset: 'orders', measures: ['orders'] },
					{}
				)
			} finally {
				s.end()
			}
		})
		releaseDb()
		const [r1, r2] = await Promise.all([req1, req2])
		expect(r1.totals.orders).toBe(9)
		expect(r2.totals.orders).toBe(9)
		expect(dbCalls).toBe(1)

		const spans = exporter.getFinishedSpans()
		const querySpans = spans.filter((s) => s.name === 'measurr.query orders')
		expect(querySpans).toHaveLength(2)
		const leader = mustSpan(
			querySpans,
			(s) => s.attributes['measurr.deduplicated'] !== true,
			'leader'
		)
		const follower = mustSpan(
			querySpans,
			(s) => s.attributes['measurr.deduplicated'] === true,
			'follower'
		)
		expect(follower.links).toHaveLength(1)
		expect(follower.links[0]?.context.spanId).toBe(leader.spanContext().spanId)
	})

	test('records concurrency queue wait time on queued statement spans', async () => {
		let releaseFirst!: () => void
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r
		})
		let calls = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => {
						if (++calls === 1) await firstGate
						return [{ m_orders: calls }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			concurrency: 1,
			deduplicateInFlight: false,
			tracer: sdkTracer
		})

		const p1 = analytics.query({ dataset: 'orders', measures: ['orders'] }, {})
		const p2 = analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 7 } }
			},
			{}
		)
		await new Promise((r) => setTimeout(r, 25))
		releaseFirst()
		await Promise.all([p1, p2])

		const stmtSpans = exporter
			.getFinishedSpans()
			.filter((s) => s.name === 'measurr.statement main.orders')
		expect(stmtSpans).toHaveLength(2)
		const waited = stmtSpans.find(
			(s) => Number(s.attributes['measurr.queue_wait_ms'] ?? 0) >= 10
		)
		expect(waited).toBeDefined()

		// Queued statement that times out while waiting in semaphore still records queue_wait_ms
		exporter.reset()
		let releaseBlocker!: () => void
		const blocker = new Promise<void>((r) => {
			releaseBlocker = r
		})
		let qCalls = 0
		const queuedTimeoutAnalytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => {
						if (++qCalls === 1) await blocker
						return [{ m_orders: 1 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			concurrency: 1,
			deduplicateInFlight: false,
			tracer: sdkTracer
		})
		const holder = queuedTimeoutAnalytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{}
		)
		await queuedTimeoutAnalytics
			.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					period: { last: { days: 7 } }
				},
				{},
				{ timeoutMs: 25 }
			)
			.catch(() => {})
		releaseBlocker()
		await holder

		const timedOutStmt = mustSpan(
			exporter.getFinishedSpans(),
			(s) =>
				s.name === 'measurr.statement main.orders' &&
				s.status.code === SpanStatusCode.ERROR,
			'queued timeout stmt'
		)
		expect(timedOutStmt.attributes['error.type']).toBe('TimeoutError')
		expect(
			Number(timedOutStmt.attributes['measurr.queue_wait_ms'] ?? 0)
		).toBeGreaterThanOrEqual(10)
	})

	test('distinguishes AnalyticsError, DB errors, timeouts, and caller aborts', async () => {
		let mode: 'ok' | 'db_err' | 'hang' | 'hang_fresh_abort' = 'ok'
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (_stmt, opts) => {
						if (mode === 'db_err') throw new Error('connection lost\ndetails')
						if (mode === 'hang' || mode === 'hang_fresh_abort') {
							return new Promise((_, reject) => {
								opts?.signal?.addEventListener(
									'abort',
									() =>
										reject(
											mode === 'hang_fresh_abort'
												? new DOMException('driver aborted', 'AbortError')
												: opts.signal?.reason
										),
									{ once: true }
								)
							})
						}
						return [{ m_orders: 1 }]
					}
				}
			},
			tenant: () => allTenants,
			now: () => NOW,
			tracer: sdkTracer
		})

		// 1. Unknown dataset -> safe low-cardinality span name, AnalyticsError code
		await analytics
			.query({ dataset: 'evil; DROP TABLE' as never, measures: ['orders'] }, {})
			.catch(() => {})
		let spans = exporter.getFinishedSpans()
		expect(spans).toHaveLength(1)
		const invalidSpan = mustSpan(spans, () => true, 'invalid query')
		expect(invalidSpan.name).toBe('measurr.query')
		expect(invalidSpan.attributes['measurr.dataset']).toBeUndefined()
		expect(invalidSpan.attributes['error.type']).toBe('invalid_query')
		expect(invalidSpan.attributes['measurr.error.code']).toBe('invalid_query')
		expect(invalidSpan.status.code).toBe(SpanStatusCode.ERROR)
		expect(invalidSpan.status.message).not.toContain('\n')

		// 2. DB error
		exporter.reset()
		mode = 'db_err'
		await analytics
			.query({ dataset: 'orders', measures: ['orders'] }, {})
			.catch(() => {})
		spans = exporter.getFinishedSpans()
		const stmtErr = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'stmt error'
		)
		const queryErr = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'query error'
		)
		expect(stmtErr.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: 'connection lost'
		})
		expect(stmtErr.attributes['error.type']).toBe('Error')
		expect(queryErr.status.code).toBe(SpanStatusCode.ERROR)

		// 3. Timeout -> ERROR
		exporter.reset()
		mode = 'hang'
		await analytics
			.query({ dataset: 'orders', measures: ['orders'] }, {}, { timeoutMs: 15 })
			.catch(() => {})
		spans = exporter.getFinishedSpans()
		const timeoutQuery = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'timeout query'
		)
		expect(timeoutQuery.status.code).toBe(SpanStatusCode.ERROR)
		expect(timeoutQuery.attributes['error.type']).toBe('TimeoutError')

		// 4. Caller abort -> measurr.cancelled: true, status UNSET (no ERROR spam)
		exporter.reset()
		const controller = new AbortController()
		const pending = analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{},
			{ signal: controller.signal }
		)
		setTimeout(() => controller.abort(), 10)
		await pending.catch(() => {})
		spans = exporter.getFinishedSpans()
		const abortedQuery = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders',
			'aborted query'
		)
		const abortedStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'aborted stmt'
		)
		expect(abortedQuery.attributes['measurr.cancelled']).toBe(true)
		expect(abortedQuery.status.code).toBe(SpanStatusCode.UNSET)
		expect(abortedQuery.events).toHaveLength(0)
		expect(abortedStmt.attributes['measurr.cancelled']).toBe(true)
		expect(abortedStmt.status.code).toBe(SpanStatusCode.UNSET)

		// 5. Driver throws a fresh AbortError (not === signal.reason):
		//    - caller abort => cancelled (UNSET)
		//    - timeoutMs => ERROR (not misclassified as benign cancel)
		exporter.reset()
		mode = 'hang_fresh_abort'
		const controller2 = new AbortController()
		const pendingFresh = analytics.query(
			{ dataset: 'orders', measures: ['orders'] },
			{},
			{ signal: controller2.signal }
		)
		setTimeout(() => controller2.abort(), 10)
		await pendingFresh.catch(() => {})
		spans = exporter.getFinishedSpans()
		const freshCancelStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'fresh AbortError cancel'
		)
		expect(freshCancelStmt.attributes['measurr.cancelled']).toBe(true)
		expect(freshCancelStmt.status.code).toBe(SpanStatusCode.UNSET)

		exporter.reset()
		await analytics
			.query({ dataset: 'orders', measures: ['orders'] }, {}, { timeoutMs: 15 })
			.catch(() => {})
		spans = exporter.getFinishedSpans()
		const freshTimeoutStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'fresh AbortError timeout'
		)
		expect(freshTimeoutStmt.status.code).toBe(SpanStatusCode.ERROR)
		expect(freshTimeoutStmt.attributes['measurr.cancelled']).toBeUndefined()
	})

	test('swallows hostile/broken tracer and span failures without double-executing, and ignores all-zero span contexts', async () => {
		let dbCalls = 0
		const source: AnalyticsSource = {
			dialect: postgresDialect(),
			execute: async () => {
				dbCalls++
				return [{ m_orders: 3, m_revenue: 100 }]
			}
		}

		// Case A: startActiveSpan throws before calling fn
		const throwBefore: OtelTracerLike = {
			startActiveSpan() {
				throw new Error('tracer init boom')
			}
		}
		const a1 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: throwBefore
		})
		expect(
			(await a1.query({ dataset: 'orders', measures: ['orders'] }, {})).totals
				.orders
		).toBe(3)
		expect(dbCalls).toBe(1)

		// Case B: startActiveSpan calls fn and throws afterwards (must NOT double-execute)
		const throwAfter: OtelTracerLike = {
			startActiveSpan(_name, _opts, fn) {
				const brokenSpan: OtelSpanLike = {
					setAttributes() {
						throw new Error('setAttributes boom')
					},
					setStatus() {
						throw new Error('setStatus boom')
					},
					recordException() {
						throw new Error('recordException boom')
					},
					end() {
						throw new Error('end boom')
					},
					spanContext() {
						throw new Error('spanContext boom')
					},
					addLink() {
						throw new Error('addLink boom')
					}
				}
				fn(brokenSpan)
				throw new Error('post-fn tracer boom')
			}
		}
		const a2 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: {
				tracer: throwAfter,
				attributes: () => {
					throw new Error('attributes hook boom')
				}
			}
		})
		expect(
			(await a2.query({ dataset: 'orders', measures: ['orders'] }, {})).totals
				.orders
		).toBe(3)
		expect(dbCalls).toBe(2)

		// Case C: startActiveSpan silently skips fn and returns undefined
		const skipFn: OtelTracerLike = {
			startActiveSpan() {
				return undefined as never
			}
		}
		const a3 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: skipFn
		})
		expect(
			(await a3.query({ dataset: 'orders', measures: ['orders'] }, {})).totals
				.orders
		).toBe(3)
		expect(dbCalls).toBe(3)

		// Case D: all-zero invalid spanContext produces no links
		const seenLinks: unknown[] = []
		const invalidCtxTracer: OtelTracerLike = {
			startActiveSpan(_name, opts, fn) {
				if (opts.links) seenLinks.push(...opts.links)
				const span: OtelSpanLike = {
					setAttributes() {},
					setStatus() {},
					recordException() {},
					end() {},
					spanContext: () => ({
						traceId: '00000000000000000000000000000000',
						spanId: '0000000000000000',
						traceFlags: 0
					}),
					addLink(link) {
						seenLinks.push(link)
					}
				}
				return fn(span) as ReturnType<typeof fn>
			}
		}
		const a4 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: invalidCtxTracer
		})
		await queryBatch(
			a4,
			{
				a: { dataset: 'orders', measures: ['orders'] },
				b: { dataset: 'orders', measures: ['revenue'] }
			},
			{}
		)
		expect(seenLinks).toEqual([])

		// Case E: custom tracer that invokes fn(span) without returning its return value
		const forgotReturn: OtelTracerLike = {
			startActiveSpan(_name, _opts, fn) {
				const span: OtelSpanLike = {
					setAttributes() {},
					setStatus() {},
					recordException() {},
					end() {}
				}
				fn(span)
				return undefined as never
			}
		}
		const a5 = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: forgotReturn
		})
		expect(
			(await a5.query({ dataset: 'orders', measures: ['orders'] }, {})).totals
				.orders
		).toBe(3)

		// Case F: startSync records ERROR and ends span if sync launch throws
		exporter.reset()
		const throwingBatchAnalytics = createAnalytics({
			datasets: [orders],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})
		const wrappedAnalytics = {
			...throwingBatchAnalytics,
			batch: () => {
				throw new Error('batch init failed')
			}
		}
		Object.defineProperties(
			wrappedAnalytics,
			Object.getOwnPropertyDescriptors(throwingBatchAnalytics)
		)
		wrappedAnalytics.batch = () => {
			throw new Error('batch init failed')
		}
		await queryBatch(
			wrappedAnalytics as typeof throwingBatchAnalytics,
			{ a: { dataset: 'orders', measures: ['orders'] } },
			{}
		).catch(() => {})
		const failedBatchSpan = mustSpan(
			exporter.getFinishedSpans(),
			(s) => s.name === 'measurr.batch',
			'sync throwing batch'
		)
		expect(failedBatchSpan.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: 'batch init failed'
		})
	})
})

describe('OpenTelemetry tracing: batching, cache.getMany, rows, listValues, handler & metrics', () => {
	test('nests solo batch statements under their own query even when flushed by a slower sibling', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 1, m_revenue: 10 }]
				}
			},
			tenant: () => 't1',
			// Force different prepare timing via async authorizeField/timezone per ctx, or different periods
			timezone: async (ctx: { tz: string; delayMs: number }) => {
				if (ctx.delayMs > 0) {
					await new Promise((r) => setTimeout(r, ctx.delayMs))
				}
				return ctx.tz
			},
			now: () => NOW,
			tracer: sdkTracer
		})

		await sdkTracer.startActiveSpan('dashboard', async (root) => {
			try {
				const batch = analytics.batch()
				// Two non-coalesceable queries (different non-overlapping periods) in one batch.
				// qFast finishes prepare first; qSlow finishes prepare last and triggers flush().
				const [r1, r2] = await Promise.all([
					analytics.query(
						{
							dataset: 'orders',
							measures: ['orders'],
							period: { from: '2026-08-01', to: '2026-08-10' }
						},
						{ tz: 'UTC', delayMs: 0 },
						{ batch, metric: 'fast.metric' }
					),
					analytics.query(
						{
							dataset: 'orders',
							measures: ['revenue'],
							period: { from: '2026-09-01', to: '2026-09-10' }
						},
						{ tz: 'UTC', delayMs: 15 },
						{ batch, metric: 'slow.metric' }
					)
				])
				expect(r1.totals.orders).toBe(1)
				expect(r2.totals.revenue).toBe(10)
			} finally {
				root.end()
			}
		})

		const spans = exporter.getFinishedSpans()
		const fastQuery = mustSpan(
			spans,
			(s) => s.name === 'measurr.query fast.metric',
			'fast query'
		)
		const slowQuery = mustSpan(
			spans,
			(s) => s.name === 'measurr.query slow.metric',
			'slow query'
		)
		const stmts = spans.filter(
			(s) => s.name === 'measurr.statement main.orders'
		)
		expect(stmts).toHaveLength(2)
		const parentIds = stmts.map((s) => s.parentSpanContext?.spanId)
		expect(parentIds).toContain(fastQuery.spanContext().spanId)
		expect(parentIds).toContain(slowQuery.spanContext().spanId)
		for (const stmt of stmts) {
			expect(stmt.attributes['measurr.statement.shared']).toBeUndefined()
			expect(stmt.links).toHaveLength(0)
		}
	})

	test('nests shared statements under measurr.batch with links across all six planner strategies', async () => {
		const orderTbl = table<Order>('orders')
		const refundTbl = table<Refund>('refunds')
		const refundOrders = defineDataset({
			key: 'refundOrders',
			label: 'Refund orders',
			description: 'Orders with exists refund dimension.',
			from: orderTbl,
			tenantColumn: orderTbl.col('tenantId'),
			time: {
				created: { column: orderTbl.col('createdAt'), label: 'Created' }
			},
			measures: {
				orders: measure.count({ label: 'Orders' })
			},
			dimensions: {
				refundState: dimension.computed({
					label: 'Refund state',
					expr: caseWhen(
						[
							[
								exists(
									refundTbl,
									eq(refundTbl.col('orderId'), orderTbl.col('id'))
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

		const makeAnalytics = () =>
			createAnalytics({
				datasets: [orders, refundOrders],
				sources: {
					main: {
						dialect: postgresDialect(),
						execute: async () => []
					}
				},
				tenant: () => 't1',
				now: () => NOW,
				tracer: sdkTracer
			})

		const assertSharedStrategy = async (
			expectedStrategy: string,
			datasetKey: 'orders' | 'refundOrders',
			queries: Record<string, unknown>
		) => {
			exporter.reset()
			const analytics = makeAnalytics()
			await queryBatch(analytics, queries as never, {})
			const spans = exporter.getFinishedSpans()
			const batchSpan = mustSpan(
				spans,
				(s) => s.name === 'measurr.batch',
				`${expectedStrategy} batch`
			)
			const querySpans = spans.filter(
				(s) => s.name === `measurr.query ${datasetKey}`
			)
			expect(querySpans).toHaveLength(2)
			const sharedStmt = mustSpan(
				spans,
				(s) =>
					s.name === `measurr.statement main.${datasetKey}` &&
					s.attributes['measurr.statement.shared'] === true,
				`${expectedStrategy} shared stmt`
			)
			expect(sharedStmt.parentSpanContext?.spanId).toBe(
				batchSpan.spanContext().spanId
			)
			expect(sharedStmt.attributes['measurr.statement.strategy']).toBe(
				expectedStrategy
			)
			expect(sharedStmt.attributes['measurr.statement.query_count']).toBe(2)
			const linkedIds = sharedStmt.links.map((l) => l.context.spanId).sort()
			const expectedIds = querySpans.map((q) => q.spanContext().spanId).sort()
			expect(linkedIds).toEqual(expectedIds)
		}

		// 1. ungrouped
		await assertSharedStrategy('ungrouped', 'orders', {
			a: { dataset: 'orders', measures: ['orders'] },
			b: { dataset: 'orders', measures: ['revenue'] }
		})

		// 2. grouped (same unbounded grouping + sort, different measures -> runGroupedSlot)
		await assertSharedStrategy('grouped', 'orders', {
			a: {
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				sort: { by: 'orders', direction: 'desc' },
				totals: false
			},
			b: {
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['region'],
				sort: { by: 'orders', direction: 'desc' },
				totals: false
			}
		})

		// 3. grouping_sets (bounded grouped + ungrouped KPI)
		await assertSharedStrategy('grouping_sets', 'orders', {
			a: {
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				totals: false
			},
			b: { dataset: 'orders', measures: ['revenue'] }
		})

		// 4. comparison_union (unbounded grouped adjacent comparison + ungrouped additive KPI)
		await assertSharedStrategy('comparison_union', 'orders', {
			a: {
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				compare: 'previousPeriod',
				totals: false
			},
			b: {
				dataset: 'orders',
				measures: ['revenue'],
				compare: 'previousPeriod'
			}
		})

		// 5. multi_pass (two countDistinct queries over same expression)
		await assertSharedStrategy('multi_pass', 'orders', {
			a: { dataset: 'orders', measures: ['customers'] },
			b: { dataset: 'orders', measures: ['customers', 'orders'] }
		})

		// 6. exists_pivot (sibling clusters differing only on scalar EXISTS-based computed dim)
		await assertSharedStrategy('exists_pivot', 'refundOrders', {
			a: {
				dataset: 'refundOrders',
				measures: ['orders'],
				filters: [{ dimension: 'refundState', op: 'in', values: ['yes'] }]
			},
			b: {
				dataset: 'refundOrders',
				measures: ['orders'],
				filters: [{ dimension: 'refundState', op: 'in', values: ['no'] }]
			}
		})
	})

	test('retries solo under each owning query span with retry_solo when a shared statement fails', async () => {
		let call = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						call++
						// First call is the shared coalesced statement; fail it so both retry solo.
						if (call === 1) throw new Error('shared failed')
						if (stmt.text.toLowerCase().includes('sum('))
							throw new Error('revenue failed')
						return [{ m_orders: 11 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})

		const res = await queryBatch(
			analytics,
			{
				ok: { dataset: 'orders', measures: ['orders'] },
				bad: { dataset: 'orders', measures: ['revenue'] }
			},
			{}
		)
		expect(res.results.ok?.totals.orders).toBe(11)
		expect(res.errors.bad?.code).toBe('internal')

		const spans = exporter.getFinishedSpans()
		const batchSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.batch',
			'batch'
		)
		expect(batchSpan.attributes['measurr.batch.errors']).toBe(1)

		const stmts = spans.filter(
			(s) => s.name === 'measurr.statement main.orders'
		)
		expect(stmts).toHaveLength(3)
		const sharedStmt = mustSpan(
			stmts,
			(s) => s.attributes['measurr.statement.shared'] === true,
			'shared'
		)
		expect(sharedStmt.parentSpanContext?.spanId).toBe(
			batchSpan.spanContext().spanId
		)
		expect(sharedStmt.status.code).toBe(SpanStatusCode.ERROR)

		const retries = stmts.filter(
			(s) => s.attributes['measurr.statement.retry_solo'] === true
		)
		expect(retries).toHaveLength(2)
		const queryIds = spans
			.filter((s) => s.name === 'measurr.query orders')
			.map((q) => q.spanContext().spanId)
			.sort()
		const retryParents = retries.map((r) => r.parentSpanContext?.spanId).sort()
		expect(retryParents).toEqual(queryIds)
	})

	test('traces coalesced cache.getMany under measurr.batch with hit/miss counts, links, and error swallowing', async () => {
		const store = new Map<string, unknown>()
		let failMany = false
		const cache: AnalyticsCache<unknown, 'orders'> = {
			get: (k) => store.get(k),
			getMany: async (keys) => {
				if (failMany) throw new Error('mget timeout')
				return keys.map((k) => store.get(k) ?? null)
			},
			set: (k, v) => {
				store.set(k, v)
			}
		}
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 3, m_revenue: 30 }]
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			cache,
			tracer: sdkTracer
		})

		// Seed only the first query
		await analytics.query({ dataset: 'orders', measures: ['orders'] }, {})
		exporter.reset()

		// Batch with 1 hit + 1 miss
		await queryBatch(
			analytics,
			{
				hit: { dataset: 'orders', measures: ['orders'] },
				miss: { dataset: 'orders', measures: ['revenue'] }
			},
			{}
		)
		let spans = exporter.getFinishedSpans()
		let batchSpan = mustSpan(spans, (s) => s.name === 'measurr.batch', 'batch')
		let mgetSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.cache.get_many',
			'mget'
		)
		const qSpans = spans.filter((s) => s.name === 'measurr.query orders')
		expect(mgetSpan.parentSpanContext?.spanId).toBe(
			batchSpan.spanContext().spanId
		)
		expect(mgetSpan.attributes).toMatchObject({
			'measurr.operation': 'cache_get_many',
			'measurr.cache.keys': 2,
			'measurr.cache.hits': 1,
			'measurr.cache.misses': 1
		})
		expect(mgetSpan.links.map((l) => l.context.spanId).sort()).toEqual(
			qSpans.map((q) => q.spanContext().spanId).sort()
		)
		expect(spans.some((s) => s.name === 'measurr.cache.get')).toBe(false)

		// Failing getMany -> ERROR on cache span, queries still succeed
		exporter.reset()
		failMany = true
		const res = await queryBatch(
			analytics,
			{
				a: { dataset: 'orders', measures: ['orders'] },
				b: { dataset: 'orders', measures: ['revenue'] }
			},
			{}
		)
		expect(res.results.a?.totals.orders).toBe(3)
		expect(res.results.b?.totals.revenue).toBe(30)
		spans = exporter.getFinishedSpans()
		batchSpan = mustSpan(spans, (s) => s.name === 'measurr.batch', 'batch2')
		mgetSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.cache.get_many',
			'mget err'
		)
		expect(mgetSpan.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: 'mget timeout'
		})
		expect(batchSpan.status.code).toBe(SpanStatusCode.UNSET)
	})

	test('traces analytics.rows (page + count) and analytics.listValues (closed, open, unknown)', async () => {
		const ledgerAnalytics = createAnalytics({
			datasets: [ledger],
			sources: { main: memorySource(ledgerTables()) },
			tenant: () => 't1',
			currency: () => 'EUR',
			now: () => NOW,
			tracer: {
				tracer: sdkTracer,
				attributes: (info) => ({ 'called.op': info.operation })
			}
		})

		const page = await ledgerAnalytics.rows(
			{ dataset: 'ledger', period: { from: '2025-01-01', to: '2025-01-31' } },
			{},
			{ page: 1, pageSize: 2, includeTotal: true }
		)
		expect(page.rows.length).toBeGreaterThan(0)

		let spans = exporter.getFinishedSpans()
		const rowsSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.rows ledger',
			'rows span'
		)
		const pageStmt = mustSpan(
			spans,
			(s) => s.attributes['measurr.statement.kind'] === 'rows',
			'rows stmt'
		)
		const countStmt = mustSpan(
			spans,
			(s) => s.attributes['measurr.statement.kind'] === 'rows_count',
			'count stmt'
		)
		expect(parentNameOf(pageStmt, spans)).toBe('measurr.rows ledger')
		expect(parentNameOf(countStmt, spans)).toBe('measurr.rows ledger')
		expect(rowsSpan.attributes).toMatchObject({
			'measurr.operation': 'rows',
			'measurr.dataset': 'ledger',
			'measurr.rows': page.rows.length,
			'measurr.rows.page': 1,
			'measurr.rows.page_size': 2,
			'measurr.rows.has_more': page.hasMore,
			'measurr.rows.total_count': page.totalCount,
			'called.op': 'rows'
		})

		// listValues: closed + open + unknown
		exporter.reset()
		const ordersAnalytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ key: 'r1', label: 'Europe' }]
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: {
				tracer: sdkTracer,
				attributes: (info) => ({ 'called.op': info.operation })
			}
		})

		const closed = await ordersAnalytics.listValues('orders', 'status', {})
		expect(closed).toHaveLength(3)
		spans = exporter.getFinishedSpans()
		const closedSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.list_values orders.status',
			'closed listValues'
		)
		expect(closedSpan.attributes).toMatchObject({
			'measurr.operation': 'list_values',
			'measurr.dataset': 'orders',
			'measurr.dimension': 'status',
			'measurr.dimension.category': 'closed',
			'measurr.rows': 3,
			'called.op': 'list_values'
		})
		expect(spans.some((s) => s.name.startsWith('measurr.statement'))).toBe(
			false
		)

		exporter.reset()
		const open = await ordersAnalytics.listValues('orders', 'region', {})
		expect(open).toEqual([{ key: 'r1' as RegionId, label: 'Europe' }])
		spans = exporter.getFinishedSpans()
		const openSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.list_values orders.region',
			'open listValues'
		)
		const lookupStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'open listValues stmt'
		)
		expect(parentNameOf(lookupStmt, spans)).toBe(
			'measurr.list_values orders.region'
		)
		expect(lookupStmt.attributes['measurr.statement.kind']).toBe('lookup')
		expect(lookupStmt.attributes['measurr.dimension']).toBe('region')
		expect(openSpan.attributes['measurr.dimension.category']).toBe('open')

		// Unknown dataset/dimension and prototype keys stay low-cardinality
		exporter.reset()
		await ordersAnalytics
			.listValues('evil_ds' as never, 'evil_dim' as never, {})
			.catch(() => {})
		spans = exporter.getFinishedSpans()
		const errSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.list_values',
			'unknown listValues'
		)
		expect(errSpan.attributes['measurr.dataset']).toBeUndefined()
		expect(errSpan.attributes['measurr.dimension']).toBeUndefined()
		expect(errSpan.attributes['measurr.error.code']).toBe('invalid_query')

		exporter.reset()
		await ordersAnalytics
			.listValues('orders', 'toString' as never, {})
			.catch(() => {})
		spans = exporter.getFinishedSpans()
		const protoSpan = mustSpan(
			spans,
			(s) => s.name === 'measurr.list_values orders',
			'prototype key listValues'
		)
		expect(protoSpan.attributes['measurr.dataset']).toBe('orders')
		expect(protoSpan.attributes['measurr.dimension']).toBeUndefined()
		expect(protoSpan.attributes['measurr.error.code']).toBe('invalid_query')
	})

	test('streamBatch early break closes measurr.batch cleanly as cancelled (not ERROR)', async () => {
		let releaseSlow!: () => void
		const slowGate = new Promise<void>((r) => {
			releaseSlow = r
		})
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt, opts) => {
						if (stmt.text.includes('SUM')) {
							return new Promise((_, reject) => {
								opts?.signal?.addEventListener(
									'abort',
									() => reject(opts.signal?.reason),
									{ once: true }
								)
								void slowGate.then(() => reject(new Error('should abort')))
							})
						}
						return [{ m_orders: 5 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})

		const seen: string[] = []
		for await (const chunk of streamBatch(
			analytics,
			{
				fast: {
					dataset: 'orders',
					measures: ['orders'],
					period: { from: '2026-08-01', to: '2026-08-10' }
				},
				slow: {
					dataset: 'orders',
					measures: ['revenue'],
					period: { from: '2026-09-01', to: '2026-09-10' }
				}
			},
			{}
		)) {
			seen.push(chunk.key)
			break
		}
		releaseSlow()
		// Let aborted slow query settle its span
		await new Promise((r) => setTimeout(r, 10))

		expect(seen).toEqual(['fast'])
		const spans = exporter.getFinishedSpans()
		const batchSpans = spans.filter((s) => s.name === 'measurr.batch')
		expect(batchSpans).toHaveLength(1)
		const batchSpan = mustSpan(batchSpans, () => true, 'batch')
		expect(batchSpan.attributes['measurr.cancelled']).toBe(true)
		expect(batchSpan.status.code).toBe(SpanStatusCode.UNSET)
	})

	test('traces createMetricRegistry (collect, one, run, dataset + resolve metrics, cache, dedupe, early break)', async () => {
		let releaseResolve!: () => void
		const resolveGate = new Promise<void>((r) => {
			releaseResolve = r
		})
		const metricStore = new Map<string, unknown>()
		const metricCache: MetricCache<{ orgId: string }, string> = {
			get: (k) => metricStore.get(k),
			getMany: async (keys) => keys.map((k) => metricStore.get(k) ?? null),
			set: (k, v) => {
				metricStore.set(k, v)
			}
		}

		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ m_orders: 12, m_revenue: 1200 }]
				}
			},
			tenant: (ctx: { orgId: string }) => ctx.orgId,
			now: () => NOW,
			tracer: {
				tracer: sdkTracer,
				attributes: (info, ctx) => ({
					'tenant.id': ctx.orgId,
					'trace.op': info.operation
				})
			}
		})

		const defineMetric = metricDefiner<typeof analytics>()
		const orderCount = defineMetric({
			key: 'orders.count',
			description: 'Order count',
			kind: 'kpi',
			query: () => ({ dataset: 'orders', measures: ['orders'] }),
			shape: (res) => presentKpi(res, 'orders')
		})
		const orderRevenue = defineMetric({
			key: 'orders.revenue',
			description: 'Order revenue',
			kind: 'kpi',
			query: () => ({ dataset: 'orders', measures: ['revenue'] }),
			shape: (res) => presentKpi(res, 'revenue')
		})
		const customActive = defineMetric({
			key: 'custom.active',
			description: 'Active accounts',
			kind: 'kpi',
			resolve: async () =>
				sdkTracer.startActiveSpan('prisma.count', async (dbSpan) => {
					try {
						await resolveGate
						return { kind: 'kpi' as const, value: 77 }
					} finally {
						dbSpan.end()
					}
				})
		})

		const registry = createMetricRegistry({
			analytics,
			metrics: [orderCount, orderRevenue, customActive],
			cache: metricCache
		})

		// 1. collect with 2 coalesced dataset metrics + 1 resolve metric + 1 unknown metric
		const pending = registry.collect(
			{
				period: { last: { days: 7 } },
				metrics: [
					{ key: 'orders.count' },
					{ key: 'orders.revenue' },
					{ key: 'custom.active' },
					{ key: 'nope' as never }
				]
			},
			{ orgId: 'org-9' }
		)
		// Concurrent call to `one('custom.active')` while first is in flight -> deduplicated!
		await new Promise((r) => setTimeout(r, 10))
		const dedupedOne = registry.one(
			'custom.active',
			{ period: { last: { days: 7 } } },
			{ orgId: 'org-9' }
		)
		await new Promise((r) => setTimeout(r, 10))
		releaseResolve()
		const [collected, single] = await Promise.all([pending, dedupedOne])

		expect(collected.results['orders.count']?.current.value).toBe(12)
		expect(collected.results['orders.revenue']?.current.value).toBe(1200)
		expect(collected.results['custom.active']?.current.value).toBe(77)
		expect(
			(collected.errors as Record<string, { code: string } | undefined>).nope
				?.code
		).toBe('unknown_metric')
		expect(single.current.value).toBe(77)

		const spans = exporter.getFinishedSpans()
		const metricsSpans = spans.filter((s) => s.name === 'measurr.metrics')
		// One for collect, one for one (no double wrapping!)
		expect(metricsSpans).toHaveLength(2)
		const collectSpan = mustSpan(
			metricsSpans,
			(s) => s.attributes['measurr.metrics.count'] === 4,
			'collect metrics span'
		)
		const oneSpan = mustSpan(
			metricsSpans,
			(s) => s.attributes['measurr.metrics.count'] === 1,
			'one metrics span'
		)
		expect(collectSpan.attributes['measurr.metrics.errors']).toBe(1)
		expect(oneSpan.attributes['measurr.metrics.errors']).toBeUndefined()

		// Dataset-backed metrics are measurr.query <metric.key> directly under measurr.metrics
		const qCount = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders.count',
			'orders.count query'
		)
		const qRev = mustSpan(
			spans,
			(s) => s.name === 'measurr.query orders.revenue',
			'orders.revenue query'
		)
		expect(qCount.parentSpanContext?.spanId).toBe(
			collectSpan.spanContext().spanId
		)
		expect(qRev.parentSpanContext?.spanId).toBe(
			collectSpan.spanContext().spanId
		)
		// Shared SQL statement is directly under measurr.metrics with links to both dataset metrics!
		const sharedStmt = mustSpan(
			spans,
			(s) => s.name === 'measurr.statement main.orders',
			'shared metric stmt'
		)
		expect(sharedStmt.parentSpanContext?.spanId).toBe(
			collectSpan.spanContext().spanId
		)
		expect(sharedStmt.attributes['measurr.statement.shared']).toBe(true)
		expect(sharedStmt.attributes['measurr.metrics']).toEqual([
			'orders.count',
			'orders.revenue'
		])
		expect(sharedStmt.links.map((l) => l.context.spanId).sort()).toEqual(
			[qCount.spanContext().spanId, qRev.spanContext().spanId].sort()
		)

		// Resolve metric spans: leader under collectSpan, follower deduplicated under oneSpan with link
		const resolveSpans = spans.filter(
			(s) => s.name === 'measurr.metric custom.active'
		)
		expect(resolveSpans).toHaveLength(2)
		const leaderResolve = mustSpan(
			resolveSpans,
			(s) => s.parentSpanContext?.spanId === collectSpan.spanContext().spanId,
			'leader resolve'
		)
		const followerResolve = mustSpan(
			resolveSpans,
			(s) => s.parentSpanContext?.spanId === oneSpan.spanContext().spanId,
			'follower resolve'
		)
		expect(leaderResolve.attributes).toMatchObject({
			'measurr.operation': 'metric',
			'measurr.metric': 'custom.active',
			'measurr.metric.kind': 'kpi',
			'measurr.cache': 'miss',
			'tenant.id': 'org-9',
			'trace.op': 'metric'
		})
		expect(followerResolve.attributes['measurr.deduplicated']).toBe(true)
		expect(followerResolve.links).toHaveLength(1)
		expect(followerResolve.links[0]?.context.spanId).toBe(
			leaderResolve.spanContext().spanId
		)

		// Nested Prisma span inside resolve() is a child of leaderResolve
		const prismaSpan = mustSpan(
			spans,
			(s) => s.name === 'prisma.count',
			'prisma span'
		)
		expect(prismaSpan.parentSpanContext?.spanId).toBe(
			leaderResolve.spanContext().spanId
		)

		// 2. Cache hit on resolve metric on second call
		exporter.reset()
		const hit = await registry.one(
			'custom.active',
			{ period: { last: { days: 7 } } },
			{ orgId: 'org-9' }
		)
		expect(hit.current.value).toBe(77)
		const hitSpans = exporter.getFinishedSpans()
		const hitMetric = mustSpan(
			hitSpans,
			(s) => s.name === 'measurr.metric custom.active',
			'hit metric'
		)
		expect(hitMetric.attributes['measurr.cache']).toBe('hit')
		expect(hitSpans.some((s) => s.name === 'prisma.count')).toBe(false)

		// 3. Early break from registry.run ends measurr.metrics cleanly as cancelled (UNSET)
		exporter.reset()
		for await (const _chunk of registry.run(
			{
				period: { last: { days: 7 } },
				metrics: [{ key: 'orders.count' }, { key: 'orders.revenue' }]
			},
			{ orgId: 'org-9' }
		)) {
			break
		}
		const earlySpans = exporter.getFinishedSpans()
		const earlyMetrics = mustSpan(
			earlySpans,
			(s) => s.name === 'measurr.metrics',
			'early break metrics'
		)
		expect(earlyMetrics.attributes['measurr.cancelled']).toBe(true)
		expect(earlyMetrics.status.code).toBe(SpanStatusCode.UNSET)

		// 4. Failed resolve metric after cache miss still records measurr.cache = 'miss'
		exporter.reset()
		const failingMetric = defineMetric({
			key: 'custom.boom',
			description: 'Fails after cache miss',
			kind: 'kpi',
			resolve: async () => {
				throw new Error('resolve boom')
			}
		})
		const failingRegistry = createMetricRegistry({
			analytics,
			metrics: [failingMetric],
			cache: {
				get: () => null,
				set: () => {}
			}
		})
		await failingRegistry
			.one('custom.boom', { period: { last: { days: 7 } } }, { orgId: 'org-9' })
			.catch(() => {})
		const failSpans = exporter.getFinishedSpans()
		const failMetricSpan = mustSpan(
			failSpans,
			(s) => s.name === 'measurr.metric custom.boom',
			'failed resolve metric'
		)
		expect(failMetricSpan.status.code).toBe(SpanStatusCode.ERROR)
		expect(failMetricSpan.attributes['measurr.cache']).toBe('miss')
		const failCacheGet = mustSpan(
			failSpans,
			(s) => s.name === 'measurr.cache.get',
			'resolve single cache.get'
		)
		expect(failCacheGet.parentSpanContext?.spanId).toBe(
			failMetricSpan.spanContext().spanId
		)
	})

	test('links sibling queries sharing a deduplicated open-dimension lookup in a batch', async () => {
		let lookupCalls = 0
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						if (stmt.text.includes('"regions"')) {
							lookupCalls++
							return [{ key: 'r1', label: 'Europe' }]
						}
						return [{ m_orders: 4, m_revenue: 400 }]
					}
				}
			},
			tenant: () => 't1',
			now: () => NOW,
			tracer: sdkTracer
		})

		const res = await queryBatch(
			analytics,
			{
				a: {
					dataset: 'orders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
				},
				b: {
					dataset: 'orders',
					measures: ['revenue'],
					filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
				}
			},
			{}
		)
		expect(res.results.a?.totals.orders).toBe(4)
		expect(res.results.b?.totals.revenue).toBe(400)
		expect(lookupCalls).toBe(1)

		const spans = exporter.getFinishedSpans()
		const querySpans = spans.filter((s) => s.name === 'measurr.query orders')
		expect(querySpans).toHaveLength(2)
		const lookupStmt = mustSpan(
			spans,
			(s) => s.attributes['measurr.statement.kind'] === 'lookup',
			'shared lookup stmt'
		)
		const leaderQuery = mustSpan(
			querySpans,
			(q) => q.spanContext().spanId === lookupStmt.parentSpanContext?.spanId,
			'lookup leader query'
		)
		const followerQuery = mustSpan(
			querySpans,
			(q) => q.spanContext().spanId !== leaderQuery.spanContext().spanId,
			'lookup follower query'
		)
		expect(followerQuery.links.map((l) => l.context.spanId)).toContain(
			leaderQuery.spanContext().spanId
		)
	})
})
