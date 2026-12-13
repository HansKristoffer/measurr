import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import {
	baseLedger,
	daily,
	dailyRollup,
	entry,
	hourly,
	type LedgerEntry,
	ledger,
	ledgerEntries,
	ledgerTables,
	monthlyRollup
} from './fixtures/ledger.js'
import {
	type AnalyticsSource,
	type AnyDataset,
	allRows,
	allTenants,
	createAnalytics,
	defineDataset,
	defineRollup,
	eq,
	gte,
	lower,
	mapColumn,
	measure,
	minutesAgo,
	mixedCurrency,
	type RowScopeResult,
	table,
	withRollups
} from './index.js'
import { NOW as USAGE_NOW } from './fixtures/orders.js'
import {
	type UsageDay,
	type UsageMonth,
	usageDaily,
	usageTables
} from './fixtures/usage.js'
import { memorySource } from './rows.js'
import {
	assertDatasetContract,
	assertRollupParity,
	checkRollupParity
} from './testing.js'

type Ctx = { tenant: string | typeof allTenants; timezone?: string }
type Counted = {
	totals: Record<string, number>
	rows: Record<string, unknown>[]
}
const t1: Ctx = { tenant: 't1' }
const january = { from: '2025-01-01', to: '2025-01-31' } as const

/** The ledger over memory, recording which rollup (or none) answered each query. */
function routing(
	options: {
		dataset?: AnyDataset
		tables?: Record<string, readonly object[]>
		rowScope?: (ctx: Ctx & { scope?: string }) => RowScopeResult
	} = {}
) {
	const routes: (string | undefined)[] = []
	const analytics = createAnalytics({
		datasets: [(options.dataset ?? ledger) as typeof ledger],
		sources: { db: memorySource(options.tables ?? ledgerTables()) },
		tenant: (ctx: Ctx & { scope?: string }) => ctx.tenant,
		timezone: (ctx) => ctx.timezone ?? 'UTC',
		currency: () => mixedCurrency,
		...(options.rowScope && {
			rowScope: (_dataset: unknown, ctx: Ctx & { scope?: string }) =>
				options.rowScope?.(ctx) ?? allRows
		}),
		onQuery: (event) => routes.push(event.rollup)
	})
	const run = async (
		query: Record<string, unknown>,
		ctx: Ctx & { scope?: string } = t1
	) => {
		const result = (await analytics.query(
			{ dataset: 'ledger', period: january, ...query } as never,
			ctx
		)) as unknown as Counted
		return { result, rollup: routes.at(-1) }
	}
	return { analytics, run }
}

describe('a query goes to the coarsest rollup that can answer it', () => {
	test('a dimension inherited from Object.prototype does not count as a rollup mapping', async () => {
		const dataset = {
			...ledger,
			dimensions: {
				...ledger.dimensions,
				constructor: ledger.dimensions.status
			}
		}
		const { result, rollup } = await routing({ dataset }).run({
			measures: ['count'],
			groupBy: ['constructor']
		})
		expect(rollup).toBeUndefined()
		expect(result.rows).toEqual([
			{ constructor: { key: 'paid', label: 'Paid' }, count: 2 },
			{ constructor: { key: 'refunded', label: 'Refunded' }, count: 1 }
		])
	})

	test('a whole month: the monthly rollup', async () => {
		const { result, rollup } = await routing().run({
			measures: ['count', 'revenue', 'avgAmount', 'paidShare']
		})

		expect(rollup).toBe('monthly')
		// e1, e2 and e3; the test entry is out of scope.
		expect(result.totals.count).toBe(3)
		expect(Number(result.totals.revenue)).toBe(4500)
		expect(result.totals.avgAmount).toBe(1500)
		expect(result.totals.paidShare).toBeCloseTo(2 / 3, 9)
	})

	test('a period that is not whole months: the daily rollup', async () => {
		const { result, rollup } = await routing().run({
			measures: ['count', 'revenue'],
			period: { from: '2025-01-15', to: '2025-02-14' }
		})

		expect(rollup).toBe('daily_date')
		expect(result.totals.count).toBe(2)
		expect(Number(result.totals.revenue)).toBe(2500)
	})

	test('a filter that cuts a month: the daily rollup', async () => {
		const { result, rollup } = await routing().run({
			measures: ['count'],
			filters: [{ dimension: 'day', op: 'gte', value: '2025-01-15' }]
		})

		expect(rollup).toBe('daily_date')
		expect(result.totals.count).toBe(1)
	})

	test('a dimension the monthly rollup lacks: the daily rollup', async () => {
		const { result, rollup } = await routing().run({
			measures: ['count', 'revenue'],
			groupBy: ['region']
		})

		expect(rollup).toBe('daily_date')
		expect(result.totals.count).toBe(3)
	})

	test('the hour of the day: only the hourly rollup', async () => {
		const { result, rollup } = await routing().run({
			measures: ['count'],
			groupBy: ['hourOfDay']
		})

		expect(rollup).toBe('hourly')
		expect(result.totals.count).toBe(3)
	})

	test('a measure no rollup maps: the raw rows', async () => {
		const { result, rollup } = await routing().run({ measures: ['uniqueIds'] })

		expect(rollup).toBeUndefined()
		expect(result.totals.uniqueIds).toBe(3)
	})

	test('a tenant without rows counts zero on a rollup, and sums nothing', async () => {
		const { result, rollup } = await routing().run(
			{ measures: ['count', 'revenue', 'avgAmount'] },
			{ tenant: 'nobody' }
		)

		expect(rollup).toBe('monthly')
		expect(result.totals as object).toEqual({
			count: 0,
			revenue: null,
			avgAmount: null
		})
	})

	test('a higher priority wins while its eligible check allows it', async () => {
		let eligible = true
		const preferred = defineRollup(baseLedger, {
			key: 'daily_priority',
			from: daily,
			tenantColumn: daily.col('tenantId'),
			time: {
				field: 'created',
				grain: 'day',
				column: daily.col('bucketDate'),
				columnType: 'date',
				timezone: 'UTC'
			},
			preScoped: false,
			priority: 10,
			eligible: async () => eligible,
			dimensions: { status: daily.col('status') },
			measures: { count: daily.col('eventCount') },
			columns: [mapColumn(entry.col('isTest'), daily.col('isTest'))]
		})
		const { run } = routing({
			dataset: withRollups(baseLedger, [monthlyRollup, preferred])
		})

		expect((await run({ measures: ['count'] })).rollup).toBe('daily_priority')
		eligible = false
		expect((await run({ measures: ['count'] })).rollup).toBe('monthly')
	})

	test('a week rollup serves weeks but never months, which weeks do not nest in', async () => {
		type Weekly = { tenantId: string; bucketWeek: Date; eventCount: number }
		const weekly = table<Weekly>('ledger_weekly')
		const weeklyRollup = defineRollup(baseLedger, {
			key: 'weekly',
			from: weekly,
			tenantColumn: weekly.col('tenantId'),
			time: {
				field: 'created',
				grain: 'week',
				column: weekly.col('bucketWeek'),
				timezone: 'UTC'
			},
			preScoped: true,
			dimensions: {},
			measures: { count: weekly.col('eventCount') }
		})
		// The week of Monday 27 January holds one entry in January and one in February.
		const [first, second] = ledgerEntries as [LedgerEntry, LedgerEntry]
		const { run } = routing({
			dataset: withRollups(baseLedger, [weeklyRollup]),
			tables: {
				ledger: [
					{ ...first, createdAt: new Date('2025-01-28T10:00:00Z') },
					{ ...second, createdAt: new Date('2025-02-01T10:00:00Z') }
				],
				ledger_weekly: [
					{
						tenantId: 't1',
						bucketWeek: new Date('2025-01-27T00:00:00Z'),
						eventCount: 2
					}
				]
			}
		})
		const period = { from: '2025-01-27', to: '2025-02-09' }

		const byWeek = await run({ measures: ['count'], groupBy: ['week'], period })
		expect(byWeek.rollup).toBe('weekly')
		expect(byWeek.result.totals.count).toBe(2)

		const byMonth = await run({
			measures: ['count'],
			groupBy: ['month'],
			period
		})
		expect(byMonth.rollup).toBeUndefined()
		expect(
			byMonth.result.rows.map((row: Record<string, unknown>) => [
				(row.month as { key: string }).key,
				row.count
			])
		).toEqual([
			['2025-01-01', 1],
			['2025-02-01', 1]
		])
	})
})

describe('a rollup answers only in a timezone it can bucket exactly', () => {
	test('whole-hour offsets can use the hourly rollup', async () => {
		const { result, rollup } = await routing().run(
			{ measures: ['count', 'revenue'] },
			{ ...t1, timezone: 'Europe/Copenhagen' }
		)

		expect(rollup).toBe('hourly')
		expect(result.totals.count).toBe(3)
	})

	test('a half-hour offset reads the raw rows', async () => {
		const { result, rollup } = await routing().run(
			{ measures: ['count'] },
			{ ...t1, timezone: 'Asia/Kolkata' }
		)

		expect(rollup).toBeUndefined()
		expect(result.totals.count).toBe(3)
	})

	test('all time outside UTC reads the raw rows: its offsets cannot be checked', async () => {
		const { rollup } = await routing().run(
			{ measures: ['count'], period: { all: true } },
			{ ...t1, timezone: 'Europe/Copenhagen' }
		)

		expect(rollup).toBeUndefined()
	})

	test('a rollup bucketed at a half-hour offset is refused even for UTC callers', async () => {
		const kolkata = defineRollup(baseLedger, {
			key: 'hourly_kolkata',
			from: hourly,
			tenantColumn: hourly.col('tenantId'),
			time: {
				field: 'created',
				grain: 'hour',
				column: hourly.col('bucketHour'),
				timezone: 'Asia/Kolkata'
			},
			preScoped: true,
			dimensions: {},
			measures: { count: hourly.col('eventCount') }
		})
		const { rollup } = await routing({
			dataset: withRollups(baseLedger, [kolkata])
		}).run({ measures: ['count'] })

		expect(rollup).toBeUndefined()
	})

	test('a date rollup in each tenant’s timezone serves only that timezone, one tenant at a time', async () => {
		const perTenant = defineRollup(baseLedger, {
			key: 'daily_per_tenant',
			from: daily,
			tenantColumn: daily.col('tenantId'),
			time: {
				field: 'created',
				grain: 'day',
				column: daily.col('bucketDate'),
				columnType: 'date',
				timezone: async (tenantId) =>
					tenantId === 't1' ? 'Europe/Copenhagen' : 'America/New_York'
			},
			preScoped: false,
			dimensions: {},
			measures: { count: daily.col('eventCount') },
			columns: [mapColumn(entry.col('isTest'), daily.col('isTest'))]
		})
		const { run } = routing({ dataset: withRollups(baseLedger, [perTenant]) })
		const count = { measures: ['count'] }

		expect(
			(await run(count, { ...t1, timezone: 'Europe/Copenhagen' })).rollup
		).toBe('daily_per_tenant')
		expect(
			(await run(count, { ...t1, timezone: 'UTC' })).rollup
		).toBeUndefined()
		expect(
			(await run(count, { tenant: allTenants, timezone: 'Europe/Copenhagen' }))
				.rollup
		).toBeUndefined()
	})
})

describe('rollups and row scopes', () => {
	const scoped = () =>
		routing({
			rowScope: (ctx) => {
				if (ctx.scope === 'r1') return eq(entry.col('regionId'), 'r1')
				if (ctx.scope === 'recent')
					return gte(entry.col('createdAt'), minutesAgo(60))
				return allRows
			}
		})

	test('a row scope is rewritten onto a rollup that maps its column', async () => {
		const { result, rollup } = await scoped().run(
			{ measures: ['count', 'revenue'] },
			{ ...t1, scope: 'r1' }
		)

		// The monthly rollup has no region, so the daily one answers.
		expect(rollup).toBe('daily_date')
		expect(result.totals.count).toBe(2)
		expect(Number(result.totals.revenue)).toBe(4000)
	})

	test('a row scope relative to now reads the raw rows', async () => {
		const { rollup } = await scoped().run(
			{ measures: ['count'] },
			{ ...t1, scope: 'recent' }
		)

		expect(rollup).toBeUndefined()
	})

	test('a batch shares a statement per rollup, apart from raw-row queries; rows never use one', async () => {
		const analytics = createAnalytics({
			datasets: [ledger],
			sources: { db: { dialect: postgresDialect(), execute: async () => [] } },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: () => 'UTC',
			rowScope: () => allRows
		})
		const query = (measure: 'count' | 'revenue' | 'uniqueIds') =>
			({ dataset: 'ledger', measures: [measure], period: january }) as const

		const statements = await analytics.explainBatch(
			[query('count'), query('revenue'), query('uniqueIds')],
			t1
		)
		expect(statements.map((s) => s.rollup ?? 'raw').sort()).toEqual([
			'monthly',
			'raw'
		])

		const [rows] = await analytics.explainRows(
			{ dataset: 'ledger', period: january },
			t1
		)
		expect(rows?.text).toContain('FROM "ledger"')
		expect(rows?.text).not.toContain('ledger_')
	})
})

describe('rollup parity', () => {
	const parity = {
		dataset: ledger,
		tenant: 't1',
		timezone: 'UTC',
		period: { from: '2025-01-01', to: '2025-02-28' },
		now: () => new Date('2025-03-01T00:00:00Z'),
		currency: mixedCurrency
	} as const

	test('the contract kit checks every rollup against the raw rows', async () => {
		const source = memorySource(ledgerTables())
		const report = await assertRollupParity({ ...parity, source })
		expect(report.checks.length).toBeGreaterThan(5)

		const contract = await assertDatasetContract({ ...parity, source })
		expect(
			contract.checks.some((check) => check.name.startsWith('rollup monthly:'))
		).toBe(true)
	})

	test('a rollup that drifted from its rows fails parity on the measure', async () => {
		const tables = ledgerTables()
		const report = await checkRollupParity({
			...parity,
			source: memorySource({
				...tables,
				ledger_monthly: tables.ledger_monthly.map((row) => ({
					...row,
					amountSum: row.amountSum + 1
				}))
			})
		})

		expect(report.ok).toBe(false)
		expect(
			report.checks.some(
				(check) =>
					!check.ok &&
					check.name.includes('monthly') &&
					check.message?.includes('revenue')
			)
		).toBe(true)
	})
})

// The daily rollup is not pre-scoped: the test entry it holds must stay out.
test('a rollup that is not pre-scoped applies the dataset scope', async () => {
	const { result, rollup } = await routing().run({
		measures: ['count', 'maxAmount'],
		groupBy: ['region']
	})

	expect(rollup).toBe(dailyRollup.key)
	expect(result.totals.maxAmount).toBe(3000)
})

describe('a distinct count on a rollup', () => {
	/** Memory over the usage tables, recording each statement. */
	const recording = () => {
		const statements: string[] = []
		const base = memorySource(usageTables)
		const source: AnalyticsSource = {
			dialect: base.dialect,
			execute: (statement, execution) => {
				statements.push(statement.text)
				return base.execute(statement, execution)
			}
		}
		return { source, statements }
	}
	const options = (source: AnalyticsSource, timezone = 'UTC') => ({
		sources: { main: source },
		tenant: (ctx: { tenantId: string }) => ctx.tenantId,
		timezone: () => timezone,
		now: () => USAGE_NOW
	})

	test('counts the key column of a rollup whose grain includes the key', async () => {
		const report = await assertRollupParity({
			dataset: usageDaily,
			source: memorySource(usageTables),
			tenant: 'A',
			now: () => USAGE_NOW
		})
		expect(report.checks.map((check) => check.name)).toContain(
			'rollup monthly_units: totals (sprays, rows, units, employees)'
		)

		// A per-unit-per-day rate reads the rollup too, from a caller anywhere.
		const { source, statements } = recording()
		const analytics = createAnalytics({
			datasets: [usageDaily],
			...options(source, 'Pacific/Honolulu')
		})
		const query = {
			dataset: 'usageDaily',
			measures: ['spraysPerUnitPerDay', 'units'],
			groupBy: ['month'],
			period: { from: '2026-08-01', to: '2026-09-30' }
		} as const
		const routed = await analytics.query(query, { tenantId: 'A' })
		expect(statements.at(-1)).toContain('usage_monthly')
		const onBase = await analytics.query(
			query,
			{ tenantId: 'A' },
			{ useRollups: false }
		)
		expect(statements.at(-1)).not.toContain('usage_monthly')
		expect(routed.rows).toEqual(onBase.rows)
		expect(routed.totals).toEqual(onBase.totals)
		expect(routed.totals.units).toBe(2)

		// Sorted by the rate, it still reads the rollup: the sort is computed from its leaves.
		const sortedQuery = {
			dataset: 'usageDaily',
			measures: ['spraysPerUnitPerDay'],
			groupBy: ['unit'],
			period: query.period,
			sort: { by: 'spraysPerUnitPerDay', direction: 'asc' }
		} as const
		const sorted = await analytics.query(sortedQuery, { tenantId: 'A' })
		expect(statements.at(-1)).toContain('usage_monthly')
		const sortedOnBase = await analytics.query(
			sortedQuery,
			{ tenantId: 'A' },
			{ useRollups: false }
		)
		expect(sorted.rows).toEqual(sortedOnBase.rows)
		expect(sorted.rows.map((row) => row.unit.key)).toEqual(['u2', 'u1'])
	})

	test('a condition the rollup cannot apply keeps the query on the base table', async () => {
		const days = table<UsageDay>('usage_daily')
		const months = table<UsageMonth>('usage_monthly')
		const base = defineDataset({
			key: 'busyUnits',
			label: 'Busy units',
			description: 'Units with many sprays.',
			from: days,
			tenantColumn: days.col('tenantId'),
			time: {
				day: {
					column: days.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				busy: measure.countDistinct(days.col('unitId'), {
					label: 'Busy units',
					where: gte(days.col('sprays'), 1000)
				}),
				named: measure.countDistinct(days.col('unitId'), {
					label: 'Unit u1',
					where: eq(days.col('unitId'), 'u1')
				})
			},
			dimensions: {}
		})
		const rollup = defineRollup(base, {
			key: 'monthly',
			from: months,
			tenantColumn: months.col('tenantId'),
			time: {
				field: 'day',
				grain: 'month',
				column: months.col('month'),
				timezone: 'UTC'
			},
			preScoped: true,
			dimensions: {},
			measures: { busy: months.col('unitId'), named: months.col('unitId') }
		})
		const { source, statements } = recording()
		const analytics = createAnalytics({
			datasets: [withRollups(base, [rollup])],
			...options(source)
		})
		const period = { from: '2026-09-01', to: '2026-09-30' } as const
		// Sprays per day are not on the rollup's rows: the base table answers.
		await analytics.query(
			{ dataset: 'busyUnits', measures: ['busy'], period },
			{ tenantId: 'A' }
		)
		expect(statements.at(-1)).not.toContain('usage_monthly')
		// The key itself is: the rollup answers, with the condition on its key column.
		const named = await analytics.query(
			{ dataset: 'busyUnits', measures: ['named'], period },
			{ tenantId: 'A' }
		)
		expect(statements.at(-1)).toContain('usage_monthly')
		expect(named.totals.named).toBe(1)
	})

	test('refuses a mapping that is not the key column', () => {
		const days = table<UsageDay>('usage_daily')
		const months = table<UsageMonth>('usage_monthly')
		const base = defineDataset({
			key: 'u',
			label: 'U',
			description: 'Usage.',
			from: days,
			tenantColumn: days.col('tenantId'),
			time: {
				day: {
					column: days.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				pairs: measure.countDistinct(lower(days.col('unitId')), {
					label: 'Pairs'
				})
			},
			dimensions: {}
		})
		expect(() =>
			defineRollup(base, {
				key: 'm',
				from: months,
				tenantColumn: months.col('tenantId'),
				time: {
					field: 'day',
					grain: 'month',
					column: months.col('month'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {},
				measures: { pairs: months.col('unitId') }
			})
		).toThrow('counts an expression, not a column')
	})
})
