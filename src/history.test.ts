import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import { NOW } from './fixtures/orders.js'
import {
	type AnalyticsSource,
	allTenants,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	measure,
	minutesAgo,
	gte,
	table
} from './index.js'
import { memorySource } from './rows.js'

type Reading = {
	unitId: string
	tenantId: string
	at: Date
	sprays: number
}
type Unit = { id: string; name: string }

const reading = table<Reading>('readings')
const unit = reading.leftJoin(table<Unit>('units'), (u) =>
	eq(u.col('id'), reading.col('unitId'))
)
const HOUR = 3_600_000
const TODAY = NOW.getTime()

const definition = {
	key: 'readings',
	label: 'Readings',
	description: 'One row per reading a unit sent.',
	from: reading,
	tenantColumn: reading.col('tenantId'),
	time: { at: { column: reading.col('at'), label: 'Sent' } },
	measures: {
		sprays: measure.sum(reading.col('sprays'), { label: 'Sprays' }),
		readings: measure.count({ label: 'Readings' }),
		units: measure.countDistinct(reading.col('unitId'), { label: 'Units' }),
		median: measure.median(reading.col('sprays'), { label: 'Median' }),
		recent: measure.countWhere(gte(reading.col('at'), minutesAgo(60)), {
			label: 'Last hour'
		})
	},
	dimensions: {
		unit: dimension.relation({
			label: 'Unit',
			key: unit.col('id'),
			name: unit.col('name')
		}),
		day: dimension.timeBucket('at', 'day')
	}
} as const

/** Readings over memory with an hour of history, counting the readings each statement reads. */
function setup(rows: Reading[], units: Unit[] = []) {
	const clock = { now: NOW }
	const read: number[] = []
	const source: AnalyticsSource = {
		dialect: memorySource({}).dialect,
		execute: async (statement, options) => {
			const seen = new Set<Reading>()
			const watched = rows.map(
				(row) =>
					new Proxy(row, {
						get: (target, key) => {
							if (key === 'sprays') seen.add(target)
							return target[key as keyof Reading]
						}
					})
			)
			const result = await memorySource({ readings: watched, units }).execute(
				statement,
				options
			)
			read.push(seen.size)
			return result
		}
	}
	const analytics = createAnalytics({
		datasets: [defineDataset({ ...definition, historyTtlMs: HOUR })],
		sources: { main: source },
		tenant: (ctx: { tenantId: string | typeof allTenants }) => ctx.tenantId,
		now: () => clock.now
	})
	const ask = async (
		query: object = {},
		tenantId: string | typeof allTenants = 'A',
		options?: Parameters<typeof analytics.query>[2]
	) => {
		read.length = 0
		const result = await analytics.query(
			{
				dataset: 'readings',
				measures: ['sprays', 'readings'],
				period: { last: { days: 10 } },
				...query
			} as { dataset: 'readings'; measures: ['sprays', 'readings'] },
			{ tenantId },
			options
		)
		return { ...result, read: read.reduce((sum, n) => sum + n, 0) }
	}
	return { ask, clock, analytics }
}

/** One reading per unit on each of the last `days` days, today included. */
const daily = (days: number, units = ['u1', 'u2']): Reading[] =>
	Array.from({ length: days }, (_, ago) =>
		units.map((unitId, i) => ({
			unitId,
			tenantId: 'A',
			at: new Date(TODAY - ago * 24 * HOUR),
			sprays: (ago + 1) * 10 + i
		}))
	).flat()
const total = (rows: Reading[]) =>
	rows.reduce((sum, { sprays }) => sum + sprays, 0)

describe('historyTtlMs', () => {
	test('from the third time on, a query reads only the rows of today', async () => {
		const rows = daily(10)
		const { ask } = setup(rows)
		const read: number[] = []
		for (let n = 0; n < 4; n++) {
			const result = await ask()
			expect(result.totals).toEqual({ sprays: total(rows), readings: 20 })
			read.push(result.read)
		}
		expect(read).toEqual([20, 20, 2, 2])
	})

	test('rows of today show at once, late ones of a finished day after the time to live', async () => {
		const rows = daily(10)
		const { ask, clock } = setup(rows)
		await ask()
		await ask()
		const before = total(rows)
		rows.push(
			{ unitId: 'u3', tenantId: 'A', at: NOW, sprays: 1000 },
			{
				unitId: 'u4',
				tenantId: 'A',
				at: new Date(TODAY - 48 * HOUR),
				sprays: 5
			}
		)
		expect((await ask()).totals).toEqual({
			sprays: before + 1000,
			readings: 21
		})
		clock.now = new Date(TODAY + HOUR)
		expect((await ask()).totals).toEqual({
			sprays: before + 1005,
			readings: 22
		})
	})

	test('bypassCache reads the finished days again', async () => {
		const rows = daily(10)
		const { ask } = setup(rows)
		for (let n = 0; n < 3; n++) await ask()
		rows.push({
			unitId: 'u1',
			tenantId: 'A',
			at: new Date(TODAY - 48 * HOUR),
			sprays: 5
		})
		const fresh = await ask({}, 'A', { bypassCache: true })
		expect(fresh.totals.sprays).toBe(total(rows))
		// And keeps what it read.
		expect((await ask()).totals.sprays).toBe(total(rows))
	})

	test('a new day counts the day before as finished', async () => {
		const rows = daily(3)
		const { ask, clock } = setup(rows)
		for (let n = 0; n < 3; n++) await ask()
		clock.now = new Date(TODAY + 24 * HOUR)
		rows.push({ unitId: 'u1', tenantId: 'A', at: clock.now, sprays: 7 })
		for (let n = 0; n < 3; n++) {
			expect((await ask()).totals).toEqual({ sprays: total(rows), readings: 7 })
		}
	})

	test('tenants never read what is kept for another', async () => {
		const rows = daily(5)
		const other = rows.map((row) => ({ ...row, tenantId: 'B', sprays: 1 }))
		const { ask } = setup([...rows, ...other])
		for (let n = 0; n < 3; n++) {
			expect((await ask()).totals.sprays).toBe(total(rows))
			expect((await ask({}, 'B')).totals.sprays).toBe(total(other))
			expect((await ask({}, allTenants)).totals.sprays).toBe(
				total([...rows, ...other])
			)
		}
	})

	test('a top list ranks over all days', async () => {
		// u1 leads the finished days, u3 today, and u2 over both.
		const at = (ago: number) => new Date(TODAY - ago * 24 * HOUR)
		const row = (unitId: string, ago: number, sprays: number) => ({
			unitId,
			tenantId: 'A',
			at: at(ago),
			sprays
		})
		const units = ['u1', 'u2', 'u3'].map((id) => ({ id, name: id }))
		const { ask } = setup(
			[
				row('u1', 3, 100),
				row('u2', 2, 90),
				row('u2', 0, 80),
				row('u3', 1, 10),
				row('u3', 0, 85)
			],
			units
		)
		const query = {
			measures: ['sprays'],
			groupBy: ['unit'],
			sort: { by: 'sprays', direction: 'desc' },
			limit: 1
		}
		const read: number[] = []
		for (let n = 0; n < 3; n++) {
			const result = await ask(query)
			expect(result.rows).toMatchObject([{ unit: { key: 'u2' }, sprays: 170 }])
			expect(result.truncated).toBe(true)
			read.push(result.read)
		}
		expect(read[2]).toBeLessThan(read[0] as number)
	})

	test('distinct keys and decimals of both parts add up as in the database', async () => {
		const asked: string[] = []
		const midnight = '2026-10-07T00:00:00.000Z'
		const analytics = createAnalytics({
			datasets: [defineDataset({ ...definition, historyTtlMs: HOUR })],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						const part = text.includes(`>= '${midnight}'`)
							? 'today'
							: text.includes(`< '${midnight}'`)
								? 'finished'
								: 'whole'
						asked.push(part)
						return [
							{
								whole: { m_sprays: '0.3', m_units: '3' },
								finished: { m_sprays: '0.10', m_units: '["1","2"]' },
								today: { m_sprays: '0.2', m_units: '["2","30","30"]' }
							}[part]
						]
					}
				}
			},
			tenant: () => 'A',
			now: () => NOW
		})
		for (let n = 0; n < 3; n++) {
			const { totals } = await analytics.query(
				{
					dataset: 'readings',
					measures: ['sprays', 'units'],
					period: { last: { days: 10 } }
				},
				{}
			)
			expect(totals).toEqual({ sprays: 0.3, units: 3 })
		}
		expect(asked).toEqual(['whole', 'finished', 'today', 'today'])
	})

	test('a group with too many distinct keys stays one statement', async () => {
		const asked: string[] = []
		const analytics = createAnalytics({
			datasets: [defineDataset({ ...definition, historyTtlMs: HOUR })],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						asked.push(text)
						return [{ m_units: '10001' }]
					}
				}
			},
			tenant: () => 'A',
			now: () => NOW
		})
		for (let n = 0; n < 3; n++) {
			const { totals } = await analytics.query(
				{ dataset: 'readings', measures: ['units'] },
				{}
			)
			expect(totals.units).toBe(10_001)
		}
		expect(new Set(asked).size).toBe(1)
	})

	test('a median still counts every row, and buckets it by finished days', async () => {
		const rows = daily(10)
		const { ask } = setup(rows)
		for (const [groupBy, warm] of [
			[[], 20],
			[['day'], 2]
		] as const) {
			const query = { measures: ['median'], groupBy, totals: false }
			const first = await ask(query)
			await ask(query)
			const third = await ask(query)
			expect(third.rows).toEqual(first.rows)
			expect(third.read).toBe(warm)
		}
	})

	test('a measure of the last minutes is never kept', async () => {
		const { ask, clock } = setup(daily(10))
		const query = { measures: ['recent'] }
		for (let n = 0; n < 3; n++) {
			expect((await ask(query)).totals).toMatchObject({ recent: 2 })
		}
		clock.now = new Date(TODAY + 2 * HOUR)
		expect((await ask(query)).totals).toMatchObject({ recent: 0 })
	})

	test('a unit renamed today is one group under its new name', async () => {
		const units = [
			{ id: 'u1', name: 'Front desk' },
			{ id: 'u2', name: 'Back room' }
		]
		const { ask } = setup(daily(5), units)
		const query = { groupBy: ['unit'], totals: false }
		for (let n = 0; n < 3; n++) await ask(query)
		units[0] = { id: 'u1', name: 'Lobby' }
		const { rows } = await ask(query)
		expect(
			(rows as unknown as { unit: { label: string } }[]).map(
				(row) => row.unit.label
			)
		).toEqual(['Back room', 'Lobby'])
	})

	test('a caller that gives up leaves the finished days to the others', async () => {
		const rows = daily(10)
		const { ask } = setup(rows)
		await ask()
		const controller = new AbortController()
		const gone = ask({}, 'A', { signal: controller.signal })
		const stays = ask({}, 'A')
		controller.abort(new Error('closed'))
		await expect(gone).rejects.toThrow('closed')
		expect((await stays).totals.sprays).toBe(total(rows))
		expect((await ask()).read).toBe(2)
	})

	test('refuses a time to live that is none', () => {
		for (const historyTtlMs of [0, -1, Number.NaN]) {
			expect(() => defineDataset({ ...definition, historyTtlMs })).toThrow(
				'Dataset readings: historyTtlMs must be a positive number of milliseconds'
			)
		}
	})
})
