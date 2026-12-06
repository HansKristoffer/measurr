import { describe, expect, test } from 'bun:test'
import { ledger, ledgerTables } from './fixtures/ledger.js'
import { NOW } from './fixtures/orders.js'
import {
	type UsageDay,
	usageDaily,
	usageDates,
	usageTables
} from './fixtures/usage.js'
import { queryBatch } from './handler.js'
import {
	type AnalyticsSource,
	createAnalytics,
	defineDataset,
	isAnalyticsError,
	type MeasureValue,
	type MinorUnits,
	measure,
	mixedCurrency,
	table
} from './index.js'
import { crossGroupingSets } from './query.js'
import { memorySource } from './rows.js'
import { presentPivot } from './shapes.js'

type Ctx = { tenantId: string }
const ctx: Ctx = { tenantId: 'A' }

/** The usage datasets over memory, recording each statement. */
function usage(timezone = 'UTC') {
	const statements: string[] = []
	const base = memorySource(usageTables)
	const source: AnalyticsSource = {
		dialect: base.dialect,
		execute: (statement, execution) => {
			statements.push(statement.text)
			return base.execute(statement, execution)
		}
	}
	const analytics = createAnalytics({
		datasets: [usageDaily, usageDates],
		sources: { main: source },
		tenant: (c: Ctx) => c.tenantId,
		timezone: () => timezone,
		now: () => NOW
	})
	return { analytics, statements }
}

/** Tenant A's seeded rows on the UTC dates `from` to `to`. */
const rowsOfA = (from: string, to: string) =>
	usageTables.usage_daily.filter((row) => {
		const day = row.day.toISOString().slice(0, 10)
		return row.tenantId === 'A' && day >= from && day <= to
	})
const sum = (rows: readonly UsageDay[], key: 'sprays' | 'employees') =>
	rows.reduce((total, row) => total + row[key], 0)

describe('measure.perDay', () => {
	test('divides by the days of the period, and by per', async () => {
		const { analytics } = usage('Pacific/Honolulu')
		const period = { from: '2026-09-10', to: '2026-09-16' } as const
		const rows = rowsOfA(period.from, period.to)
		const { totals } = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: [
					'spraysPerDay',
					'spraysPerUnitPerDay',
					'spraysPerEmployeePerDay'
				],
				period
			},
			ctx
		)
		expect(totals.spraysPerDay).toBeCloseTo(sum(rows, 'sprays') / 7, 9)
		expect(totals.spraysPerUnitPerDay).toBeCloseTo(
			sum(rows, 'sprays') / 2 / 7,
			9
		)
		expect(totals.spraysPerEmployeePerDay).toBeCloseTo(
			sum(rows, 'sprays') / sum(rows, 'employees') / 7,
			9
		)
	})

	test("clips each bucket to the period, the finest bucket's days counting", async () => {
		const { analytics } = usage()
		// From Wednesday 2 September to Sunday 20 September: the first week has five days.
		const period = { from: '2026-09-02', to: '2026-09-20' } as const
		const byWeek = await analytics.query(
			{
				dataset: 'usageDates',
				measures: ['spraysPerDay', 'sprays'],
				groupBy: ['week'],
				period,
				sort: { by: 'week', direction: 'asc' }
			},
			ctx
		)
		expect(
			byWeek.rows.map((row): unknown[] => [row.week.key, row.spraysPerDay])
		).toEqual([
			['2026-08-31', sum(rowsOfA('2026-09-02', '2026-09-06'), 'sprays') / 5],
			['2026-09-07', sum(rowsOfA('2026-09-07', '2026-09-13'), 'sprays') / 7],
			['2026-09-14', sum(rowsOfA('2026-09-14', '2026-09-20'), 'sprays') / 7]
		])
		expect(byWeek.totals.spraysPerDay).toBe(
			sum(rowsOfA(period.from, period.to), 'sprays') / 19
		)

		const byMonth = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay'],
				groupBy: ['month'],
				period: { from: '2026-08-25', to: '2026-09-10' },
				sort: { by: 'month', direction: 'asc' }
			},
			ctx
		)
		expect(byMonth.rows.map((row) => row.spraysPerDay)).toEqual([
			sum(rowsOfA('2026-08-25', '2026-08-31'), 'sprays') / 7,
			sum(rowsOfA('2026-09-01', '2026-09-10'), 'sprays') / 10
		])

		// Months and days: each row is one day.
		const byMonthAndDay = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay', 'sprays'],
				groupBy: ['month', 'date'],
				period: { from: '2026-08-30', to: '2026-09-02' },
				limit: 10
			},
			ctx
		)
		for (const row of byMonthAndDay.rows)
			expect(row.spraysPerDay).toBe(row.sprays)
	})

	test('a weekday filter still divides by every day of the period', async () => {
		const { analytics } = usage()
		const period = { from: '2026-09-07', to: '2026-09-13' } as const
		const { totals } = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay'],
				filters: [{ dimension: 'weekday', op: 'between', from: 1, to: 5 }],
				period
			},
			ctx
		)
		expect(totals.spraysPerDay).toBe(
			sum(rowsOfA('2026-09-07', '2026-09-11'), 'sprays') / 7
		)
	})

	test('all time and a zero per give null', async () => {
		const { analytics } = usage()
		const allTime = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay', 'sprays'],
				groupBy: ['unit'],
				period: { all: true }
			},
			ctx
		)
		expect(allTime.totals.spraysPerDay).toBeNull()
		expect(allTime.rows.every((row) => row.spraysPerDay === null)).toBe(true)
		expect(allTime.totals.sprays).toBeGreaterThan(0)

		const nobody = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerUnitPerDay'],
				filters: [{ dimension: 'unit', op: 'in', values: ['u2'] }],
				period: { from: '2026-09-11', to: '2026-09-11' }
			},
			ctx
		)
		expect(nobody.totals.spraysPerUnitPerDay).toBeNull()
	})

	test('each period of a comparison divides by its own days, across a leap day', async () => {
		type Tick = { tenantId: string; day: Date; n: number }
		const ticks = table<Tick>('ticks')
		const daily = defineDataset({
			key: 'ticks',
			label: 'Ticks',
			description: 'One tick per day.',
			from: ticks,
			tenantColumn: ticks.col('tenantId'),
			time: {
				day: {
					column: ticks.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				n: measure.sum(ticks.col('n'), { label: 'Ticks' }),
				perDay: measure.perDay('n', { label: 'Ticks per day' })
			},
			dimensions: {}
		})
		const rows: Tick[] = []
		for (
			let ms = Date.UTC(2022, 0, 1);
			ms <= Date.UTC(2025, 11, 31);
			ms += 86_400_000
		)
			rows.push({ tenantId: 'A', day: new Date(ms), n: 1 })
		const analytics = createAnalytics({
			datasets: [daily],
			sources: { main: memorySource({ ticks: rows }) },
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})
		// 29 days against 28: one tick a day is one per day in both.
		const leap = await analytics.query(
			{
				dataset: 'ticks',
				measures: ['perDay', 'n'],
				period: { from: '2024-02-01', to: '2024-02-29' },
				compare: 'previousYear'
			},
			ctx
		)
		expect(leap.totals).toEqual({ perDay: 1, n: 29 })
		expect(leap.previous.totals).toEqual({ perDay: 1, n: 28 })
		expect(leap.previous.period).toEqual({
			from: '2023-02-01',
			to: '2023-02-28',
			timezone: 'UTC'
		})
		// 366 days against 365, adjacent, so one statement reads both.
		const year = await analytics.query(
			{
				dataset: 'ticks',
				measures: ['perDay', 'n'],
				period: { from: '2024-01-01', to: '2024-12-31' },
				compareToPrevious: true
			},
			ctx
		)
		expect(year.totals).toEqual({ perDay: 1, n: 366 })
		expect(year.previous.totals).toEqual({ perDay: 1, n: 366 })
	})

	test('sorts by of / per where every row has as many days, and refuses uneven buckets', async () => {
		const { analytics } = usage()
		const period = { from: '2026-09-01', to: '2026-09-30' } as const
		const byUnit = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay'],
				groupBy: ['unit'],
				period,
				sort: { by: 'spraysPerDay', direction: 'asc' }
			},
			ctx
		)
		expect(byUnit.rows.map((row) => row.unit.key)).toEqual(['u1', 'u2'])
		expect(byUnit.rows[0]?.spraysPerDay).toBe(
			rowsOfA(period.from, period.to)
				.filter((row) => row.unitId === 'u1')
				.reduce((total, row) => total + row.sprays, 0) / 30
		)

		const byDay = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerUnitPerDay'],
				groupBy: ['date'],
				period,
				sort: { by: 'spraysPerUnitPerDay', direction: 'desc' },
				limit: 3
			},
			ctx
		)
		const values = byDay.rows.map((row) => row.spraysPerUnitPerDay ?? 0)
		expect(values).toEqual([...values].sort((a, b) => b - a))

		const refused = await analytics
			.query(
				{
					dataset: 'usageDaily',
					measures: ['spraysPerDay'],
					groupBy: ['week'],
					period,
					sort: { by: 'spraysPerDay', direction: 'desc' }
				},
				ctx
			)
			.catch((error: unknown) => error)
		expect(isAnalyticsError(refused, 'invalid_query')).toBe(true)
		expect(String(refused)).toContain(
			'spraysPerDay is per day, and rows grouped by week have different numbers of days'
		)
		// With days inside the months, every row is one day again.
		const byMonthAndDay = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay'],
				groupBy: ['month', 'date'],
				period,
				sort: { by: 'spraysPerDay', direction: 'desc' },
				limit: 3
			},
			ctx
		)
		const perDay = byMonthAndDay.rows.map((row) => row.spraysPerDay ?? 0)
		expect(perDay).toEqual([...perDay].sort((a, b) => b - a))
	})

	test('shares a statement with the queries counting the same rows', async () => {
		const { analytics, statements } = usage()
		const period = { from: '2026-09-10', to: '2026-09-16' } as const
		const { results } = await queryBatch(
			analytics,
			{
				perDay: {
					dataset: 'usageDaily',
					measures: ['spraysPerDay'],
					period,
					compareToPrevious: true
				},
				perUnit: {
					dataset: 'usageDaily',
					measures: ['spraysPerUnitPerDay'],
					period,
					compareToPrevious: true
				},
				total: {
					dataset: 'usageDaily',
					measures: ['sprays'],
					period,
					compareToPrevious: true
				}
			},
			ctx
		)
		expect(statements).toHaveLength(1)
		const rows = rowsOfA(period.from, period.to)
		expect(results.perDay?.totals.spraysPerDay).toBe(sum(rows, 'sprays') / 7)
		expect(results.perUnit?.totals.spraysPerUnitPerDay).toBe(
			sum(rows, 'sprays') / 2 / 7
		)
		expect(results.perDay?.previous.totals.spraysPerDay).toBe(
			sum(rowsOfA('2026-09-03', '2026-09-09'), 'sprays') / 7
		)
	})

	test('grouping sets divide each set by its own days', async () => {
		const { analytics } = usage()
		const period = { from: '2026-09-02', to: '2026-09-13' } as const
		const result = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerDay'],
				groupBy: ['week'],
				groupingSets: [['week'], []],
				period
			},
			ctx
		)
		const [weeks, total] = result.groupingSets
		expect(weeks?.rows.map((row) => row.spraysPerDay)).toEqual([
			sum(rowsOfA('2026-09-02', '2026-09-06'), 'sprays') / 5,
			sum(rowsOfA('2026-09-07', '2026-09-13'), 'sprays') / 7
		])
		expect(total?.rows[0]?.spraysPerDay).toBe(
			sum(rowsOfA(period.from, period.to), 'sprays') / 12
		)
		expect(result.totals.spraysPerDay).toBe(
			sum(rowsOfA(period.from, period.to), 'sprays') / 12
		)
	})

	test('each grouping set keeps the groups with the highest rate', async () => {
		type Group = {
			tenantId: string
			day: Date
			group: string
			sprays: number
			units: number
		}
		const groups = table<Group>('groups')
		const dataset = defineDataset({
			key: 'groups',
			label: 'Groups',
			description: 'Sprays per group.',
			from: groups,
			tenantColumn: groups.col('tenantId'),
			time: {
				day: {
					column: groups.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				sprays: measure.sum(groups.col('sprays'), { label: 'Sprays' }),
				units: measure.sum(groups.col('units'), { label: 'Units' }),
				rate: measure.perDay('sprays', {
					per: 'units',
					label: 'Sprays per unit per day'
				})
			},
			dimensions: (d) => ({
				group: d.relation({
					label: 'Group',
					key: groups.col('group'),
					name: groups.col('group')
				}),
				month: d.timeBucket('day', 'month')
			})
		})
		// Most sprays is not the highest rate: B has the fewest sprays and the highest rate.
		const day = new Date('2026-09-01T00:00:00Z')
		const rows: Group[] = [
			['A', 1000, 10],
			['D', 900, 10],
			['C', 800, 2],
			['B', 500, 1]
		].map(([group, sprays, units]) => ({
			tenantId: 'A',
			day,
			group: String(group),
			sprays: Number(sprays),
			units: Number(units)
		}))
		const analytics = createAnalytics({
			datasets: [dataset],
			sources: { main: memorySource({ groups: rows }) },
			tenant: (c: Ctx) => c.tenantId,
			now: () => NOW
		})
		const period = { from: '2026-09-01', to: '2026-09-30' } as const
		const result = await analytics.query(
			{
				dataset: 'groups',
				measures: ['rate'],
				groupBy: ['group', 'month'],
				groupingSets: crossGroupingSets([['group'], []], [['month'], []]),
				period,
				limit: 2
			},
			ctx
		)
		const byGroup = result.groupingSets.find(
			(set) => set.groupBy.length === 1 && set.groupBy[0] === 'group'
		)
		expect(
			byGroup?.rows.map((row) => ('group' in row ? row.group.key : null))
		).toEqual(['B', 'C'])
	})

	test('needs the access of what it divides', async () => {
		const t = table<UsageDay>('usage_daily')
		const dataset = defineDataset({
			key: 'costs',
			label: 'Costs',
			description: 'Costs per day.',
			from: t,
			tenantColumn: t.col('tenantId'),
			time: {
				day: {
					column: t.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				sprays: measure.sum(t.col('sprays'), { label: 'Sprays' }),
				staff: measure.sum(t.col('employees'), {
					label: 'Staff',
					access: 'staff'
				}),
				spraysPerDay: measure.perDay('sprays', { label: 'Sprays per day' }),
				spraysPerStaffPerDay: measure.perDay('sprays', {
					per: 'staff',
					label: 'Sprays per staff member per day'
				})
			},
			dimensions: {}
		})
		type Viewer = Ctx & { staff: boolean }
		const analytics = createAnalytics({
			datasets: [dataset],
			sources: { main: memorySource(usageTables) },
			tenant: (c: Viewer) => c.tenantId,
			authorizeField: (_dataset, _key, _access, viewer) => viewer.staff,
			now: () => NOW
		})
		const customer = { tenantId: 'A', staff: false }
		const refused = await analytics
			.query({ dataset: 'costs', measures: ['spraysPerStaffPerDay'] }, customer)
			.catch((error: unknown) => error)
		expect(isAnalyticsError(refused, 'forbidden')).toBe(true)
		const [entry] = await analytics.listDatasets(customer)
		expect(entry?.measures.map((m) => m.key)).toEqual([
			'sprays',
			'spraysPerDay'
		])
		const allowed = await analytics.query(
			{ dataset: 'costs', measures: ['spraysPerStaffPerDay'] },
			{ tenantId: 'A', staff: true }
		)
		expect(typeof allowed.totals.spraysPerStaffPerDay).toBe('number')
	})

	test('a pivot of a per-unit rate takes its totals from grouping sets', async () => {
		const { analytics } = usage()
		const period = { from: '2026-08-25', to: '2026-09-30' } as const
		const result = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerUnitPerDay'],
				groupBy: ['unit', 'month'],
				groupingSets: crossGroupingSets([['unit'], []], [['month'], []]),
				period
			},
			ctx
		)
		const pivot = presentPivot(result, {
			rows: 'unit',
			columns: 'month',
			measure: 'spraysPerUnitPerDay',
			totals: 'groupingSets'
		})
		const alone = await analytics.query(
			{
				dataset: 'usageDaily',
				measures: ['spraysPerUnitPerDay'],
				groupBy: ['month'],
				period
			},
			ctx
		)
		expect(pivot.rows).toEqual(['u1', 'u2'])
		expect(pivot.totals?.columnTotals).toEqual(
			alone.rows.map((row) => row.spraysPerUnitPerDay ?? 0)
		)
		expect(pivot.totals?.grandTotal).toBe(alone.totals.spraysPerUnitPerDay ?? 0)
		// Not the sum of the cells: a rate per unit does not add up.
		expect(pivot.totals?.grandTotal).not.toBe(
			pivot.values.flat().reduce((total, value) => total + value, 0)
		)
	})

	test('a per-day measure of money is money, and reads a rollup when its parts can', async () => {
		const statements: string[] = []
		const base = memorySource(ledgerTables())
		const analytics = createAnalytics({
			datasets: [ledger],
			sources: {
				main: {
					dialect: base.dialect,
					execute: (statement, execution) => {
						statements.push(statement.text)
						return base.execute(statement, execution)
					}
				}
			},
			tenant: (c: Ctx) => c.tenantId,
			currency: () => mixedCurrency,
			now: () => new Date('2025-03-01T00:00:00Z')
		})
		const [catalog] = await analytics.listDatasets({ tenantId: 't1' })
		expect(
			catalog?.measures.find((entry) => entry.key === 'revenuePerDay')
		).toMatchObject({
			valueType: 'money',
			moneyUnit: 'minor'
		})
		const result = await analytics.query(
			{
				dataset: 'ledger',
				measures: ['revenuePerDay'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenantId: 't1' }
		)
		expect(Number(result.totals.revenuePerDay)).toBe((1000 + 3000 + 500) / 31)
		expect(
			result.fields.measures.find((field) => field.key === 'revenuePerDay')
		).toMatchObject({
			valueType: 'money',
			money: { currency: 'EUR' }
		})
		expect(statements.at(-1)).toContain('ledger_monthly')

		// Two currencies in one total are refused, as for the revenue itself.
		const mixed = await analytics
			.query(
				{
					dataset: 'ledger',
					measures: ['revenuePerDay'],
					period: { from: '2025-01-01', to: '2025-01-31' }
				},
				{ tenantId: 'mix' }
			)
			.catch((error: unknown) => error)
		expect(isAnalyticsError(mixed, 'mixed_currency')).toBe(true)
	})

	test('types and definitions', () => {
		const value: MeasureValue<(typeof ledger)['measures']['revenuePerDay']> =
			null
		const minor: MeasureValue<(typeof ledger)['measures']['revenuePerDay']> =
			5 as unknown as MinorUnits
		// @ts-expect-error a per-day measure of minor units is minor units, not a plain number
		const plain: MeasureValue<(typeof ledger)['measures']['revenuePerDay']> = 5
		expect([value, minor, plain] as unknown[]).toEqual([null, 5, 5])
		expect(usageDaily.measures.spraysPerDay.result).toBe('number')

		const t = table<UsageDay>('usage_daily')
		const base = {
			key: 'u',
			label: 'U',
			description: 'Usage.',
			from: t,
			tenantColumn: t.col('tenantId'),
			time: { day: { column: t.col('day'), label: 'Day' } },
			dimensions: {}
		} as const
		const sprays = measure.sum(t.col('sprays'), { label: 'Sprays' })
		const units = measure.countDistinct(t.col('unitId'), { label: 'Units' })
		expect(() =>
			defineDataset({
				...base,
				measures: {
					sprays,
					units,
					perUnit: measure.ratio('sprays', 'units', { label: 'Per unit' }),
					// @ts-expect-error per takes an aggregate or a formula, not a ratio
					bad: measure.perDay('sprays', { per: 'perUnit', label: 'Bad' })
				}
			})
		).toThrow('per-day measure bad divides by perUnit, a ratio measure')
		expect(() =>
			defineDataset({
				...base,
				measures: {
					sprays,
					units,
					perDay: measure.perDay('sprays', { label: 'Per day' }),
					// @ts-expect-error a ratio cannot divide a per-day measure
					bad: measure.ratio('perDay', 'units', { label: 'Bad' })
				}
			})
		).toThrow('names perDay, which is per day')
		expect(() =>
			defineDataset({
				...base,
				measures: {
					sprays,
					// @ts-expect-error of must be a measure of the dataset
					bad: measure.perDay('spray', { label: 'Bad' })
				}
			})
		).toThrow('per-day measure bad names unknown measure spray')
		// In derivedMeasures the keys autocomplete, and per-day measures are left out of them.
		const derived = defineDataset({
			...base,
			measures: { sprays, units },
			derivedMeasures: (m) => ({
				perUnitPerDay: m.perDay('sprays', {
					per: 'units',
					label: 'Per unit per day'
				})
			})
		})
		expect(derived.measures.perUnitPerDay.per).toBe('units')
	})
})
