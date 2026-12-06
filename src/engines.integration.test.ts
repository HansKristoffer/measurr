/**
 * One suite for every engine: the same seeded rows go into memory, Postgres (timestamp and
 * timestamptz columns), ClickHouse and BigQuery, and each engine must answer a broad grid of
 * queries exactly as the memory source does over those rows. A few answers are also computed by
 * hand from the seed, since the memory source runs the same plans and cannot catch a planner bug
 * that compiles wrong but valid SQL.
 *
 * An engine runs when its URL is set, each against a throwaway database:
 *
 *   ANALYTICS_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 *   ANALYTICS_TEST_CLICKHOUSE_URL=http://user:password@localhost:8123
 *   ANALYTICS_TEST_BIGQUERY_URL=http://localhost:9050   (goccy/bigquery-emulator, dataset measurr)
 *
 * Not DATABASE_URL: Bun loads `.env` files, and that name may point at a real database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { BigQuery } from '@google-cloud/bigquery'
import { SQL } from 'bun'
import { bigquerySource } from './dialects/bigquery.js'
import { clickhouseDialect, toQueryParams } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import { BATCHES, type Engine as BatchEngine } from './fixtures/batches.js'
import {
	baseLedger,
	hourlyRollup,
	ledger,
	ledgerTables,
	monthlyRollup
} from './fixtures/ledger.js'
import { orderMetrics } from './fixtures/metrics.js'
import {
	NOW,
	maintenance,
	orderBook,
	orderTables,
	orders,
	portableOrders,
	sales
} from './fixtures/orders.js'
import { sprayTables, sprays } from './fixtures/sprays.js'
import { queryBatch } from './handler.js'
import {
	type AnalyticsSource,
	AnalyticsResultSchema,
	allRows,
	allTenants,
	createAnalytics,
	hierarchySets,
	mixedCurrency,
	withRollups
} from './index.js'
import { createMetricRegistry } from './metrics.js'
import { memorySource } from './rows.js'
import { assertDatasetContract, assertRollupParity } from './testing.js'

const TABLES = { ...orderTables, ...sprayTables, ...ledgerTables() }
type TableName = keyof typeof TABLES

type ColumnType = 'text' | 'int' | 'bool' | 'timestamp' | 'date'
/** Column types by table; a column is nullable when a seeded row holds a null in it. */
const COLUMNS: Record<TableName, Record<string, ColumnType>> = {
	regions: { id: 'text', tenantId: 'text', name: 'text' },
	tags: { id: 'text', tenantId: 'text', name: 'text' },
	orders: {
		id: 'text',
		tenantId: 'text',
		customerId: 'text',
		status: 'text',
		amount: 'int',
		cost: 'int',
		rating: 'int',
		regionId: 'text',
		isTest: 'bool',
		createdAt: 'timestamp',
		shippedAt: 'timestamp'
	},
	order_tags: { orderId: 'text', tagId: 'text' },
	refunds: { id: 'text', orderId: 'text', createdAt: 'timestamp' },
	maintenance: {
		id: 'text',
		kind: 'text',
		technician: 'text',
		cost: 'int',
		createdAt: 'timestamp'
	},
	statuses: {
		unitId: 'text',
		createdAt: 'timestamp',
		sprays: 'int',
		batteryLevel: 'int',
		liquidLow: 'int'
	},
	units: {
		unitId: 'text',
		organizationId: 'text',
		placementType: 'text',
		name: 'text'
	},
	ledger: {
		id: 'text',
		tenantId: 'text',
		status: 'text',
		regionId: 'text',
		regionName: 'text',
		currency: 'text',
		amountMinor: 'int',
		note: 'text',
		isTest: 'bool',
		createdAt: 'timestamp'
	},
	ledger_hourly: {
		tenantId: 'text',
		bucketHour: 'timestamp',
		status: 'text',
		regionId: 'text',
		regionName: 'text',
		currency: 'text',
		eventCount: 'int',
		paidCount: 'int',
		amountSum: 'int',
		amountMin: 'int',
		amountMax: 'int'
	},
	ledger_daily: {
		tenantId: 'text',
		bucketDate: 'date',
		status: 'text',
		regionId: 'text',
		regionName: 'text',
		currency: 'text',
		isTest: 'bool',
		eventCount: 'int',
		paidCount: 'int',
		amountSum: 'int',
		amountMin: 'int',
		amountMax: 'int'
	},
	ledger_monthly: {
		tenantId: 'text',
		bucketMonth: 'timestamp',
		status: 'text',
		currency: 'text',
		eventCount: 'int',
		paidCount: 'int',
		amountSum: 'int',
		amountMin: 'int',
		amountMax: 'int'
	}
}

/** How one engine names column types and writes values in SQL. */
type Sql = {
	type(type: ColumnType, nullable: boolean): string
	literal(value: unknown, type: ColumnType): string
}

const nullable = (name: TableName, column: string) =>
	(TABLES[name] as readonly Record<string, unknown>[]).some(
		(row) => row[column] === null
	)
const createTable = (sql: Sql, name: TableName, suffix = '') =>
	`CREATE TABLE ${name} (${Object.entries(COLUMNS[name])
		.map(
			([column, type]) =>
				`${column === column.toLowerCase() ? column : `"${column}"`} ${sql.type(type, nullable(name, column))}`
		)
		.join(', ')})${suffix}`
const insertRows = (
	sql: Sql,
	name: TableName,
	quote = (c: string) => c,
	rows = TABLES[name] as readonly Record<string, unknown>[]
) => {
	const columns = Object.entries(COLUMNS[name])
	return `INSERT INTO ${name} (${columns.map(([c]) => quote(c)).join(', ')}) VALUES ${rows
		.map(
			(row) =>
				`(${columns.map(([c, type]) => sql.literal(row[c], type)).join(', ')})`
		)
		.join(', ')}`
}
const stamp = (date: Date) => date.toISOString().replace('T', ' ').slice(0, 23)
const day = (value: unknown) =>
	value instanceof Date ? value.toISOString().slice(0, 10) : String(value)

type Engine = {
	name: string
	enabled: boolean
	/** Runs correlated subqueries: `exists` measures and many-to-many filters. */
	correlated: boolean
	/** Too slow for the whole grid (the BigQuery emulator): runs every other case of it. */
	lean?: true
	/**
	 * Sorts NULL keys where Postgres and memory do not (see DIVERGENCES), so its rows are
	 * compared in any order.
	 */
	nullsSortApart?: true
	/** Cannot read the daily rollup's DATE column (see DIVERGENCES), so the ledger goes without it. */
	noDateRollup?: true
	connect(): Promise<{ source: AnalyticsSource; close(): Promise<void> }>
}

const postgres = (
	timestamps: 'utc' | 'timestamptz',
	schema: string
): Engine => {
	const url = process.env.ANALYTICS_TEST_DATABASE_URL
	const sql: Sql = {
		type: (type, isNullable) =>
			({
				text: 'text',
				int: 'integer',
				bool: 'boolean',
				timestamp: timestamps === 'utc' ? 'timestamp(3)' : 'timestamptz',
				date: 'date'
			})[type] + (isNullable ? '' : ' NOT NULL'),
		literal: (value, type) => {
			if (value === null || value === undefined) return 'NULL'
			if (type === 'timestamp')
				return `'${stamp(value as Date)}${timestamps === 'utc' ? '' : '+00'}'`
			if (type === 'date') return `'${day(value)}'`
			if (type === 'text') return `'${String(value).replaceAll("'", "''")}'`
			return String(value)
		}
	}
	return {
		name: timestamps === 'utc' ? 'postgres' : 'postgres timestamptz',
		enabled: Boolean(url),
		correlated: true,
		async connect() {
			// One connection, so the search path set on it holds for every statement.
			const client = new SQL(url ?? '', { max: 1 })
			const quoted = { ...sql }
			await client.unsafe(
				`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}; SET search_path TO ${schema};`
			)
			for (const name of Object.keys(COLUMNS) as TableName[]) {
				await client.unsafe(createTable(quoted, name))
				await client.unsafe(insertRows(quoted, name, (c) => `"${c}"`))
			}
			return {
				source: {
					dialect: postgresDialect({ timestamps }),
					execute: ({ text, values }) =>
						client.unsafe(text, [...values]) as Promise<
							Record<string, unknown>[]
						>
				},
				async close() {
					await client.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
					await client.close()
				}
			}
		}
	}
}

const clickhouse = (): Engine => {
	const url = process.env.ANALYTICS_TEST_CLICKHOUSE_URL
	const sql: Sql = {
		type: (type, isNullable) => {
			const base = {
				text: 'String',
				int: 'Int64',
				bool: 'Bool',
				timestamp: "DateTime('UTC')",
				date: 'Date'
			}[type]
			return isNullable ? `Nullable(${base})` : base
		},
		literal: (value, type) => {
			if (value === null || value === undefined) return 'NULL'
			if (type === 'timestamp') return `'${stamp(value as Date).slice(0, 19)}'`
			if (type === 'date') return `'${day(value)}'`
			if (type === 'text')
				return `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
			return String(value)
		}
	}
	return {
		name: 'clickhouse',
		enabled: Boolean(url),
		correlated: false,
		nullsSortApart: true,
		async connect() {
			const endpoint = new URL(url ?? 'http://localhost:8123')
			const authorization = `Basic ${btoa(`${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}`)}`
			const database = 'measurr_engines'
			const send = async (
				query: string,
				params: Record<string, unknown> = {},
				inDatabase = true
			) => {
				const search = new URLSearchParams({ default_format: 'JSONEachRow' })
				if (inDatabase) search.set('database', database)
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
			await send(`DROP DATABASE IF EXISTS ${database}`, {}, false)
			await send(`CREATE DATABASE ${database}`, {}, false)
			for (const name of Object.keys(COLUMNS) as TableName[]) {
				await send(
					createTable(sql, name, ' ENGINE = MergeTree ORDER BY tuple()')
				)
				await send(insertRows(sql, name))
			}
			return {
				source: {
					dialect: clickhouseDialect(),
					execute: (statement) => send(statement.text, toQueryParams(statement))
				},
				async close() {
					await send(`DROP DATABASE IF EXISTS ${database}`, {}, false)
				}
			}
		}
	}
}

const bigquery = (): Engine => {
	const url = process.env.ANALYTICS_TEST_BIGQUERY_URL
	const sql: Sql = {
		type: (type) =>
			({
				text: 'STRING',
				int: 'INT64',
				bool: 'BOOL',
				timestamp: 'TIMESTAMP',
				date: 'DATE'
			})[type],
		literal: (value, type) => {
			if (value === null || value === undefined) return 'NULL'
			if (type === 'timestamp') return `TIMESTAMP '${stamp(value as Date)}+00'`
			if (type === 'date') return `DATE '${day(value)}'`
			if (type === 'text') return `'${String(value).replaceAll("'", "\\'")}'`
			return String(value)
		}
	}
	return {
		name: 'bigquery',
		enabled: Boolean(url),
		correlated: true,
		lean: true,
		nullsSortApart: true,
		noDateRollup: true,
		async connect() {
			const client = new BigQuery({ projectId: 'test', apiEndpoint: url ?? '' })
			const run = (query: string) =>
				client.query({ query, defaultDataset: { datasetId: 'measurr' } })
			// The emulator panics dropping a table once it holds several, and its tables go with
			// the container: so empty them instead, and leave them after.
			for (const name of Object.keys(COLUMNS) as TableName[]) {
				await run(
					createTable(sql, name)
						.replace(/"/g, '`')
						.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')
				)
				await run(`DELETE FROM ${name} WHERE TRUE`)
				// The emulator fails on long statements, so a few rows at a time.
				const rows = TABLES[name] as readonly Record<string, unknown>[]
				for (let start = 0; start < rows.length; start += 40) {
					await run(
						insertRows(sql, name, undefined, rows.slice(start, start + 40))
					)
				}
			}
			return {
				source: bigquerySource(
					{
						// The emulator reads parameter values as strings; BigQuery also takes JSON
						// numbers and booleans, which is what the client sends.
						createQueryJob: (options) =>
							client.createQueryJob({
								...options,
								params: Object.fromEntries(
									Object.entries(options.params).map(([key, value]) => [
										key,
										typeof value === 'number' || typeof value === 'boolean'
											? String(value)
											: value
									])
								)
							})
					},
					{ defaultDataset: 'measurr' }
				),
				close: async () => {}
			}
		}
	}
}

const memory: Engine = {
	name: 'memory',
	enabled: true,
	correlated: true,
	connect: async () => ({ source: memorySource(TABLES), close: async () => {} })
}

const ENGINES = [
	memory,
	postgres('utc', 'measurr_engines_utc'),
	postgres('timestamptz', 'measurr_engines_tz'),
	clickhouse(),
	bigquery()
]

// The emulator answers in tens of milliseconds a query, and the grids run hundreds.
const SLOW = 300_000

type Ctx = { tenantId: string | readonly string[] | typeof allTenants }
const tenantA: Ctx = { tenantId: 'A' }

/** The ledger with every rollup, or without the date one an engine cannot read. */
const ledgerOn = (engine: Engine) =>
	(engine.noDateRollup
		? withRollups(baseLedger, [hourlyRollup, monthlyRollup])
		: ledger) as typeof ledger

const analyticsOver = (
	source: AnalyticsSource,
	engine: Engine,
	timezone = 'UTC'
) =>
	createAnalytics({
		datasets: [
			engine.correlated ? orders : portableOrders,
			orderBook,
			sprays,
			ledgerOn(engine)
		],
		sources: { main: source },
		tenant: (ctx: Ctx) => ctx.tenantId,
		rowScope: () => allRows,
		currency: () => mixedCurrency,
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
type EngineAnalytics = ReturnType<typeof analyticsOver>

/** Numbers to ten significant digits: an average is a decimal in SQL and a float in memory. */
const rounded = (value: unknown): unknown => {
	if (typeof value === 'number') return Number(value.toPrecision(10))
	if (Array.isArray(value)) return value.map(rounded)
	if (typeof value !== 'object' || value === null || value instanceof Date)
		return value
	return Object.fromEntries(
		Object.entries(value).map(([key, inner]) => [key, rounded(inner)])
	)
}
const outcome = (run: () => Promise<unknown>) =>
	run().then(
		rounded,
		(error: { code?: string; message?: string; details?: unknown }) => ({
			failed: error.code ?? String(error),
			message: error.message,
			details: error.details
		})
	)

/** A result with its rows in a fixed order, wherever they are in it. */
const unordered = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(unordered)
	if (typeof value !== 'object' || value === null || value instanceof Date)
		return value
	return Object.fromEntries(
		Object.entries(value).map(([key, inner]) => [
			key,
			key === 'rows' && Array.isArray(inner)
				? inner
						.map(unordered)
						.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
				: unordered(inner)
		])
	)
}

/** The seeded orders a query for tenant A counts, in JavaScript. */
const ordersOfA = (from: Date, to = new Date(NOW.getTime() + 86_400_000)) =>
	orderTables.orders.filter(
		(order) =>
			order.tenantId === 'A' &&
			!order.isTest &&
			order.createdAt >= from &&
			order.createdAt < to
	)

const ORDER_MEASURES = [
	['orders', 'customers', 'revenue', 'averageAmount'],
	['medianAmount', 'averageRating', 'refunded', 'paidShare'],
	['refundRate', 'orders']
]
const ORDER_GROUPINGS = [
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
const ORDER_FILTERS = [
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
const byWeek = {
	dataset: 'orders',
	measures: ['orders', 'revenue'],
	groupBy: ['week']
}
const ORDER_VARIANTS = [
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
	{ ...byWeek, compare: 'previousYear' },
	{
		dataset: 'orders',
		measures: ['orders'],
		groupBy: ['region', 'tag'],
		limit: 4
	},
	{
		dataset: 'orders',
		measures: ['customers'],
		groupBy: ['hour'],
		sort: { by: 'customers' },
		limit: 7
	},
	{
		dataset: 'orders',
		measures: ['orders', 'revenue', 'medianAmount'],
		groupBy: ['status', 'region'],
		groupingSets: hierarchySets(['status', 'region']),
		limit: 2,
		compare: 'sameWeekdays',
		period: { from: '2026-09-25', to: '2026-10-07' }
	},
	{
		dataset: 'orders',
		measures: ['revenue'],
		groupBy: ['status', 'week'],
		groupingSets: [['status', 'week'], ['week'], []],
		sort: { by: 'revenue', direction: 'desc' },
		limit: 3
	},
	{ dataset: 'orderBook', measures: ['orders'], groupBy: ['status'] },
	{ dataset: 'orderBook', measures: ['orders'], groupBy: ['month', 'region'] },
	{
		dataset: 'orderBook',
		measures: ['orders'],
		groupBy: ['status'],
		filters: [{ dimension: 'region', op: 'in', values: ['NORTH', 'west'] }]
	},
	// East is B's: A's lookup does not find it.
	{
		dataset: 'orderBook',
		measures: ['orders'],
		filters: [{ dimension: 'region', op: 'notIn', values: ['East'] }]
	},
	{
		dataset: 'orders',
		measures: ['orders', 'revenue', 'averageRating'],
		period: { from: '2026-01-01', to: '2026-01-31' }
	}
]
/**
 * Where an engine answers differently from memory: bugs to fix. Each is a todo test on the
 * engines listed (`bun test --todo` runs it) and a plain comparison everywhere else.
 */
const DIVERGENCES: {
	engines: string[]
	expected: string
	query: object
	timezone?: string
	ctx?: Ctx
	/** Runs on the full ledger even where the engine goes without its date rollup. */
	withDateRollup?: true
}[] = [
	{
		engines: ['bigquery'],
		expected: 'rows tied on the sorted measure order an empty group last',
		// No NULLS FIRST/LAST in ORDER BY: BigQuery sorts NULL first ascending, Postgres and
		// memory last, so the dimension tiebreak puts the empty group elsewhere.
		query: {
			dataset: 'orders',
			measures: ['orders', 'revenue'],
			groupBy: ['tag', 'status'],
			period: { last: { days: 60 } }
		},
		timezone: 'Pacific/Auckland'
	},
	{
		engines: ['bigquery'],
		expected: 'a month bucket reads a DATE rollup column',
		// The BigQuery dialect wraps the daily rollup's DATE column in DATE(column, 'UTC'), which
		// BigQuery has no signature for, so the query fails.
		query: {
			dataset: 'ledger',
			measures: ['count', 'paidShare'],
			groupBy: ['region', 'month'],
			period: { from: '2025-01-01', to: '2025-02-28' }
		},
		ctx: { tenantId: 't1' },
		withDateRollup: true
	},
	{
		engines: ['clickhouse', 'bigquery'],
		expected:
			'a descending sort by a nullable dimension puts its empty group first',
		// ClickHouse and BigQuery sort NULL last descending; Postgres and memory first.
		query: {
			dataset: 'orders',
			measures: ['averageRating'],
			groupBy: ['rating'],
			sort: { by: 'rating', direction: 'desc' }
		}
	}
]
/** Tenant scopes: a list, one with a tenant whose tag shares A's label, none, and all of them. */
const TENANTS: Ctx[] = [
	{ tenantId: ['A', 'B'] },
	{ tenantId: ['B'] },
	{ tenantId: [] },
	{ tenantId: allTenants }
]
const TENANT_QUERIES = [
	{ dataset: 'orders', measures: ['orders', 'revenue'], groupBy: ['status'] },
	{
		dataset: 'orders',
		measures: ['orders'],
		groupBy: ['region'],
		filters: [{ dimension: 'tag', op: 'in', values: ['complaint'] }]
	},
	{ dataset: 'sprays', measures: ['sprays', 'units'], groupBy: ['unit'] }
]

const SPRAY_MEASURES = [
	['sprays', 'reports', 'units', 'averageBattery'],
	['medianBattery', 'lowLiquidShare', 'spraysPerUnit', 'spraysPerDay']
]
const SPRAY_GROUPINGS = [
	[],
	['placement'],
	['unit'],
	['battery'],
	['day'],
	['week'],
	['weekday', 'hour'],
	['placement', 'month']
]
const SPRAY_FILTERS = [
	{ dimension: 'placement', op: 'in', values: ['OFFICE'] },
	{ dimension: 'placement', op: 'isEmpty' },
	{ dimension: 'unit', op: 'notIn', values: ['Front desk'] },
	{ dimension: 'battery', op: 'between', from: 10, to: 60 },
	{ dimension: 'battery', op: 'gte', value: 50 }
]

const LEDGER_TENANTS = ['t1', 't2', 'mix', 'nullcur', 't3']
const LEDGER_QUERIES = [
	{ measures: ['count', 'revenue', 'avgAmount'], groupBy: [] },
	{ measures: ['revenue', 'minAmount', 'maxAmount'], groupBy: ['status'] },
	{ measures: ['count', 'paidShare'], groupBy: ['region', 'month'] },
	{ measures: ['revenue'], groupBy: ['currency'] },
	{ measures: ['eurRevenue', 'uniqueIds'], groupBy: ['day'] },
	{ measures: ['count', 'revenue'], groupBy: ['hour'] },
	{ measures: ['avgAmount'], groupBy: ['weekday', 'hourOfDay'] }
].map((query) => ({
	...query,
	dataset: 'ledger',
	period: { from: '2025-01-01', to: '2025-02-28' }
}))

for (const engine of ENGINES) {
	describe.skipIf(!engine.enabled)(engine.name, () => {
		let source: AnalyticsSource
		let close = async () => {}
		const sameTimezone: Record<string, [EngineAnalytics, EngineAnalytics]> = {}
		/** This engine and memory, set up to answer in `timezone`. */
		const pair = (timezone = 'UTC') => {
			sameTimezone[timezone] ??= [
				analyticsOver(source, engine, timezone),
				analyticsOver(memorySource(TABLES), engine, timezone)
			]
			return sameTimezone[timezone]
		}
		const measuresOf = (measures: readonly string[]) =>
			engine.correlated
				? measures
				: measures.filter((m) => m !== 'refunded' && m !== 'refundRate')
		/** Asserts this engine answers `query` as memory does, refusals included. */
		const same = async (query: object, timezone = 'UTC', ctx = tenantA) => {
			const [onEngine, inMemory] = pair(timezone)
			const run = (analytics: EngineAnalytics) =>
				outcome(() => analytics.query(query as never, ctx))
			const [fromEngine, fromMemory] = await Promise.all([
				run(onEngine),
				run(inMemory)
			])
			const order = engine.nullsSortApart
				? unordered
				: (value: unknown) => value
			expect(order(fromEngine), `${JSON.stringify(query)} ${timezone}`).toEqual(
				order(fromMemory)
			)
			return fromEngine as { rows?: unknown[]; failed?: string }
		}

		beforeAll(async () => {
			;({ source, close } = await engine.connect())
		}, SLOW)
		afterAll(() => close())

		/** All of `cases`, or every other one on a lean engine. */
		const grid = <T>(cases: readonly T[]) =>
			engine.lean ? cases.filter((_, index) => index % 2 === 0) : cases

		for (const timezone of grid([
			'Pacific/Auckland',
			'UTC',
			'America/New_York'
		])) {
			test(
				`orders: every measure by every grouping, in ${timezone}`,
				async () => {
					let rows = 0
					for (const measures of ORDER_MEASURES) {
						for (const groupBy of grid(ORDER_GROUPINGS)) {
							const result = await same(
								{
									dataset: 'orders',
									measures: measuresOf(measures),
									groupBy,
									period: { last: { days: 60 } },
									compareToPrevious: true,
									limit: 100
								},
								timezone
							)
							rows += result.rows?.length ?? 0
						}
					}
					expect(rows).toBeGreaterThan(engine.lean ? 100 : 500)
				},
				SLOW
			)
		}

		test(
			'orders: every kind of filter',
			async () => {
				for (const filter of ORDER_FILTERS) {
					for (const groupBy of grid([[], ['tag'], ['status']])) {
						const result = await same(
							{
								dataset: 'orders',
								measures: ['orders', 'revenue', 'paidShare', 'medianAmount'],
								groupBy,
								filters: [filter, { dimension: 'hour', op: 'isNotEmpty' }],
								period: { last: { days: 90 } }
							},
							'Pacific/Auckland'
						)
						// Only the unknown label is refused, and tag filters where they need a subquery.
						expect(result.failed !== undefined).toBe(
							JSON.stringify(filter).includes('Nowhere') ||
								(filter.dimension === 'tag' && !engine.correlated)
						)
					}
				}
			},
			SLOW
		)

		test(
			'orders: periods, time fields, comparisons, grouping sets, sorting and limits',
			async () => {
				for (const query of ORDER_VARIANTS)
					await same(query, 'America/New_York')
			},
			SLOW
		)

		test(
			'a comparison counts what each period counts alone',
			async () => {
				const [onEngine] = pair('Pacific/Auckland')
				// From a Wednesday: the first week holds days of both periods.
				const period = { from: '2026-09-30', to: '2026-10-06' } as const
				const before = { from: '2026-09-23', to: '2026-09-29' } as const
				for (const query of [
					{
						dataset: 'orders',
						measures: ['orders', 'customers', 'medianAmount']
					},
					{
						dataset: 'orders',
						measures: ['revenue', 'paidShare'],
						groupBy: ['status']
					},
					{
						dataset: 'orders',
						measures: ['orders', 'revenue'],
						groupBy: ['week']
					},
					{
						dataset: 'sprays',
						measures: ['units', 'spraysPerUnit'],
						groupBy: ['placement']
					}
				]) {
					type Counted = { rows: unknown[]; totals: unknown }
					const [compared, current, previous] = await Promise.all([
						onEngine.query(
							{ ...query, period, compareToPrevious: true } as never,
							tenantA
						) as Promise<Counted & { previous: Counted }>,
						onEngine.query({ ...query, period } as never, tenantA),
						onEngine.query({ ...query, period: before } as never, tenantA)
					])
					const counts = (result: Counted) => {
						const { rows, totals } = result
						return rounded(
							engine.nullsSortApart
								? unordered({ rows, totals })
								: { rows, totals }
						)
					}
					expect(counts(compared)).toEqual(counts(current))
					expect(counts(compared.previous)).toEqual(counts(previous))
				}
			},
			SLOW
		)

		for (const divergence of DIVERGENCES) {
			const { engines, expected, query, timezone, ctx = tenantA } = divergence
			;(engines.includes(engine.name) ? test.todo : test)(
				expected,
				async () => {
					const { noDateRollup: _, ...withDate } = engine
					const full = divergence.withDateRollup ? withDate : engine
					const rows = (on: AnalyticsSource) =>
						analyticsOver(on, full, timezone)
							.query(query as never, ctx)
							.then((r) => rounded((r as { rows: unknown }).rows))
					expect(await rows(source)).toEqual(await rows(memorySource(TABLES)))
				},
				SLOW
			)
		}

		test(
			'tenant lists, an empty list and every tenant',
			async () => {
				for (const ctx of TENANTS) {
					for (const query of TENANT_QUERIES) await same(query, 'UTC', ctx)
				}
			},
			SLOW
		)

		test(
			'sprays: a tenant through a joined table, by every grouping and filter',
			async () => {
				for (const timezone of grid(['Pacific/Auckland', 'UTC'])) {
					for (const measures of SPRAY_MEASURES) {
						for (const groupBy of grid(SPRAY_GROUPINGS)) {
							await same(
								{
									dataset: 'sprays',
									measures,
									groupBy,
									period: { last: { days: 30 } },
									compareToPrevious: true
								},
								timezone
							)
						}
					}
				}
				for (const filter of SPRAY_FILTERS) {
					await same({
						dataset: 'sprays',
						measures: ['sprays', 'medianBattery'],
						groupBy: ['placement'],
						filters: [filter],
						period: { all: true }
					})
				}
			},
			SLOW
		)

		test(
			'ledger: rollups and currency checks, tenant by tenant',
			async () => {
				for (const tenantId of LEDGER_TENANTS) {
					for (const query of LEDGER_QUERIES) {
						await same(query, 'UTC', { tenantId })
					}
				}
				const [onEngine] = pair()
				const gross = (tenantId: string) =>
					onEngine.query(
						{
							dataset: 'ledger',
							measures: ['revenue'],
							period: { from: '2025-01-01', to: '2025-01-31' }
						},
						{ tenantId }
					)
				// Two currencies, or a missing one, cannot be added up.
				await expect(gross('mix')).rejects.toMatchObject({
					code: 'mixed_currency'
				})
				await expect(gross('nullcur')).rejects.toMatchObject({
					code: 'mixed_currency'
				})
				expect(Number((await gross('t1')).totals.revenue)).toBe(4500)
			},
			SLOW
		)

		test(
			'ledger: a rollup counts what its raw rows count',
			async () => {
				for (const tenant of ['t1', 't3']) {
					const parity = await assertRollupParity({
						dataset: ledgerOn(engine),
						source,
						tenant,
						timezone: 'UTC',
						period: { from: '2025-01-01', to: '2025-02-28' },
						now: () => NOW,
						currency: mixedCurrency
					})
					expect(parity.ok).toBe(true)
				}
			},
			SLOW
		)

		test(
			'ledger: the rows behind each cell are what the cell counts',
			async () => {
				const [onEngine, inMemory] = pair()
				const ctx = { tenantId: 't1' }
				const period = { from: '2025-01-01', to: '2025-02-28' } as const
				for (const groupBy of ['status', 'region', 'day', 'hour'] as const) {
					const cells = await onEngine.query(
						{
							dataset: 'ledger',
							measures: ['count', 'revenue'],
							groupBy: [groupBy],
							period
						},
						ctx
					)
					for (const cell of cells.rows) {
						const drill = await onEngine.rows(
							{ dataset: 'ledger', period },
							ctx,
							{
								cell: { [groupBy]: cell[groupBy]?.key ?? null },
								includeTotal: true
							}
						)
						expect(drill.totalCount).toBe(cell.count)
						expect(
							drill.rows.reduce((sum, row) => sum + Number(row.amountMinor), 0)
						).toBe(Number(cell.revenue))
					}
				}

				const requests = [
					{
						sort: [{ by: 'note', direction: 'asc', nulls: 'first' }],
						pageSize: 2
					},
					{
						sort: [{ by: 'note', direction: 'asc', nulls: 'first' }],
						pageSize: 2,
						page: 2
					},
					{ sort: [{ by: 'note', direction: 'desc', nulls: 'last' }] },
					{ sort: [{ by: 'amountMinor', direction: 'desc' }], pageSize: 3 },
					{ search: 'ta' },
					{ cell: { status: null } },
					{ measure: 'paidShare', columns: ['id'] }
				] as const
				for (const tenantId of ['t1', 't3']) {
					for (const request of requests) {
						const run = (analytics: EngineAnalytics) =>
							outcome(() =>
								analytics.rows({ dataset: 'ledger', period }, { tenantId }, {
									...request,
									includeTotal: true
								} as never)
							)
						expect(await run(onEngine), JSON.stringify(request)).toEqual(
							await run(inMemory)
						)
					}
				}
				// A null note sorts first: e3 has none.
				const first = await onEngine.rows({ dataset: 'ledger', period }, ctx, {
					sort: [{ by: 'note', direction: 'asc', nulls: 'first' }],
					pageSize: 1
				})
				expect(first.rows.map((row) => row.id)).toEqual(['e3'])
			},
			SLOW
		)

		describe('a batch counts what each query counts alone', () => {
			const kind = engine.name.split(' ')[0] as BatchEngine
			for (const batch of BATCHES) {
				test.skipIf(Boolean(batch.correlated) && !engine.correlated)(
					batch.name,
					async () => {
						const statements: string[] = []
						const counting = analyticsOver(
							{
								dialect: source.dialect,
								execute: (statement, options) => {
									statements.push(statement.text)
									return source.execute(statement, options)
								}
							},
							engine
						)

						const { results, errors } = await queryBatch(
							counting,
							batch.queries as never,
							tenantA
						)

						expect(errors as object).toEqual({})
						expect(statements).toHaveLength(batch.statements[kind])
						const [solo] = pair()
						for (const [key, query] of Object.entries(batch.queries)) {
							expect((results as Record<string, unknown>)[key], key).toEqual(
								await solo.query(query as never, tenantA)
							)
						}
					},
					SLOW
				)
			}
		})

		test(
			'the datasets pass the contract kit',
			async () => {
				const contract = { source, tenant: 'A', now: () => NOW }
				const report = await assertDatasetContract({
					...contract,
					dataset: engine.correlated ? orders : portableOrders,
					timezone: 'Pacific/Auckland'
				})
				expect(report.checks.length).toBeGreaterThan(20)
				await assertDatasetContract({
					...contract,
					dataset: orderBook,
					period: { all: true }
				})
				await assertDatasetContract({ ...contract, dataset: sales })
				await assertDatasetContract({ ...contract, dataset: sprays })
				await assertDatasetContract({
					...contract,
					dataset: ledgerOn(engine),
					tenant: 't1',
					currency: mixedCurrency,
					period: { from: '2025-01-01', to: '2025-02-28' }
				})
				const global = await assertDatasetContract({
					...contract,
					dataset: maintenance,
					tenant: allTenants
				})
				expect(
					global.checks.filter((check) =>
						check.name.startsWith('tenant isolation')
					)
				).toHaveLength(2)
			},
			SLOW
		)

		test.skipIf(!engine.correlated)(
			'every registered metric shapes what it shapes over memory',
			async () => {
				const [onEngine, inMemory] = pair()
				const run = (analytics: EngineAnalytics) =>
					Array.fromAsync(
						createMetricRegistry({
							analytics: analytics as never,
							metrics: orderMetrics
						}).run(
							{
								metrics: orderMetrics.map(({ key }) => ({ key })),
								from: new Date(NOW.getTime() - 29 * 86_400_000),
								to: NOW,
								compareToPrevious: true
							},
							{ ...tenantA, role: 'owner' }
						)
					)
				// Chunks stream as metrics finish, so in no set order.
				const byKey = async (analytics: EngineAnalytics) =>
					rounded(
						(await run(analytics))
							.map(({ done: _, ...chunk }) => chunk)
							.sort((a, b) => a.key.localeCompare(b.key))
					)
				const chunks = await byKey(onEngine)
				expect(JSON.stringify(chunks)).not.toContain('"error"')
				expect(chunks).toEqual(await byKey(inMemory))
			},
			SLOW
		)

		test(
			'a result survives JSON, as a cache stores it, and parses with its schema',
			async () => {
				const [onEngine] = pair()
				const result = await onEngine.query(
					{
						dataset: 'orders',
						measures: ['orders', 'revenue', 'paidShare', 'medianAmount'],
						groupBy: ['status', 'day'],
						compareToPrevious: true
					},
					tenantA
				)
				expect(JSON.parse(JSON.stringify(result))).toEqual(result)
				expect(AnalyticsResultSchema.parse(result)).toEqual(result)
			},
			SLOW
		)

		describe('answers computed by hand from the seed', () => {
			const october = { from: '2026-10-01', to: '2026-10-07' } as const
			const inOctober = ordersOfA(new Date('2026-10-01T00:00:00Z'))

			test(
				'counts, sums, distinct counts and medians',
				async () => {
					const [onEngine] = pair()
					const { totals } = await onEngine.query(
						{
							dataset: 'orders',
							measures: ['orders', 'revenue', 'customers', 'medianAmount'],
							period: october
						},
						tenantA
					)
					const amounts = inOctober.map((o) => o.amount).sort((a, b) => a - b)
					const middle = (amounts.length - 1) / 2

					expect(inOctober.length).toBeGreaterThan(10)
					expect(totals).toEqual({
						orders: inOctober.length,
						revenue: amounts.reduce((sum, amount) => sum + amount, 0),
						customers: new Set(inOctober.map((o) => o.customerId)).size,
						medianAmount:
							((amounts[Math.floor(middle)] ?? 0) +
								(amounts[Math.ceil(middle)] ?? 0)) /
							2
					})
				},
				SLOW
			)

			test(
				'joins, many-to-many links and correlated subqueries',
				async () => {
					const [onEngine] = pair()
					const refunded = new Set(orderTables.refunds.map((r) => r.orderId))
					const tagsOf = (id: string) =>
						orderTables.order_tags
							.filter((link) => link.orderId === id)
							.map((link) => link.tagId)
					const byRegion = await onEngine.query(
						{
							dataset: 'orders',
							measures: ['orders'],
							groupBy: ['region'],
							filters: [{ dimension: 'size', op: 'in', values: ['large'] }],
							period: october
						},
						tenantA
					)
					const large = inOctober.filter((o) => o.amount >= 1000)
					expect(byRegion.totals.orders).toBe(large.length)
					expect(
						byRegion.rows.find((row) => row.region.key === 'north')?.orders
					).toBe(large.filter((o) => o.regionId === 'north').length)

					// An order with several tags is in several rows; the total counts it once.
					const byTag = await onEngine.query(
						{
							dataset: 'orders',
							measures: ['orders'],
							groupBy: ['tag'],
							period: october
						},
						tenantA
					)
					expect(byTag.totals.orders).toBe(inOctober.length)
					expect(byTag.rows.map((row) => [row.tag.key, row.orders])).toEqual(
						expect.arrayContaining([
							[
								'complaint',
								inOctober.filter((o) => tagsOf(o.id).includes('complaint'))
									.length
							],
							[null, inOctober.filter((o) => tagsOf(o.id).length === 0).length]
						])
					)

					if (engine.correlated) {
						const complaints = await onEngine.query(
							{
								dataset: 'orders',
								measures: ['orders', 'refunded'] as never,
								filters: [
									{ dimension: 'tag', op: 'in', values: ['Complaint'] }
								],
								period: october
							},
							tenantA
						)
						const tagged = inOctober.filter((o) =>
							tagsOf(o.id).includes('complaint')
						)
						expect(complaints.totals).toEqual({
							orders: tagged.length,
							refunded: tagged.filter((o) => refunded.has(o.id)).length
						})
					}
				},
				SLOW
			)

			test(
				'days bucket in the timezone',
				async () => {
					const [inAuckland] = pair('Pacific/Auckland')
					const result = await inAuckland.query(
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
				},
				SLOW
			)

			test(
				'every tenant counts every row; an empty group is null, a count zero',
				async () => {
					const [onEngine] = pair()
					const everyone = await onEngine.query(
						{ dataset: 'orders', measures: ['orders'], period: { all: true } },
						{ tenantId: allTenants }
					)
					expect(everyone.totals.orders).toBe(
						orderTables.orders.filter((o) => !o.isTest).length
					)

					const empty = await onEngine.query(
						{
							dataset: 'sprays',
							measures: [
								'sprays',
								'averageBattery',
								'medianBattery',
								'reports'
							],
							period: { from: '2026-01-01', to: '2026-01-31' }
						},
						tenantA
					)
					expect(empty.totals).toEqual({
						sprays: null,
						averageBattery: null,
						medianBattery: null,
						reports: 0
					})
				},
				SLOW
			)
		})

		test.skipIf(engine.name !== 'postgres')(
			'the contract kit catches buckets in the wrong timezone',
			async () => {
				// Reading naive UTC columns as timestamptz takes them for Auckland wall-clock time.
				const failure = await assertDatasetContract({
					dataset: orders,
					source: {
						...source,
						dialect: postgresDialect({ timestamps: 'timestamptz' })
					},
					tenant: 'A',
					timezone: 'Pacific/Auckland',
					now: () => NOW
				}).catch((error: unknown) => error)

				expect(String(failure)).toContain('day buckets of created')
			}
		)
	})
}
