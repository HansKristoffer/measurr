import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { createAnalytics } from './index.js'
import { postgresDialect } from './dialects/postgres.js'
import { orderBook, orders } from './fixtures/orders.js'
import { ledger } from './fixtures/ledger.js'

const analytics = createAnalytics({
	datasets: [orders, orderBook],
	sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
	tenant: () => 'tenant-1'
})
const schema = analytics.querySchema()

const issuesOf = (input: unknown) => {
	const parsed = schema.safeParse(input)
	return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
}

describe('query schema', () => {
	test('becomes a JSON Schema with labels as descriptions', () => {
		const json = JSON.stringify(z.toJSONSchema(schema))

		expect(json).toContain('One row per order. Test orders are excluded.')
		expect(json).toContain('refundRate: Refund rate')
		expect(json).toContain('An order with several tags counts once per tag.')
		expect(json).toContain('"enum":["OPEN","PAID","REFUNDED"]')
	})

	test('stays small: no date repeats a leap-year pattern, compareToPrevious points to compare', () => {
		const json = JSON.stringify(z.toJSONSchema(schema))

		// Every date in a model's schema once carried z.iso.date()'s 290-character pattern.
		expect(json).not.toContain('[13579][26]00')
		expect(json).toContain("Same as compare: 'previousPeriod'.")
		// Without both, the fixture's schema was 2 400 characters longer.
		expect(json.length).toBeLessThan(18_500)
	})

	test('dates are still checked against the calendar', () => {
		const query = (from: string, to: string) => ({
			dataset: 'orders',
			measures: ['orders'],
			period: { from, to }
		})
		expect(issuesOf(query('2024-02-29', '2024-03-31'))).toEqual([])
		expect(issuesOf(query('2000-02-29', '2000-12-31'))).toEqual([])
		expect(issuesOf(query('2026-02-29', '2026-03-31'))).toEqual([
			'Not a calendar date'
		])
		expect(issuesOf(query('1900-02-29', '1900-03-31'))).toEqual([
			'Not a calendar date'
		])
		expect(issuesOf(query('2026-04-31', '2026-05-01'))).toEqual([
			'Not a calendar date'
		])
		expect(issuesOf(query('2026-13-01', '2026-12-31'))).not.toEqual([])
		expect(issuesOf(query('2026-1-01', '2026-12-31'))).not.toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'day', op: 'gte', value: '2026-02-30' }]
			})
		).toEqual(['Not a calendar date'])
	})

	test('hour filters reject impossible dates in both the schema and the query parser', async () => {
		const app = createAnalytics({
			datasets: [ledger],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: () => 'tenant-1'
		})
		const query = (value: '2024-02-29T13:00' | '2026-02-29T13:00') =>
			({
				dataset: 'ledger',
				measures: ['count'],
				filters: [{ dimension: 'hour', op: 'gte', value }]
			}) as const
		const valid = query('2024-02-29T13:00')
		const invalid = query('2026-02-29T13:00')
		expect(app.querySchema().safeParse(valid).success).toBe(true)
		expect(app.querySchema().safeParse(invalid).success).toBe(false)
		await expect(app.query(invalid, {})).rejects.toMatchObject({
			code: 'invalid_query'
		})
	})

	test('names each dataset default period', () => {
		const json = JSON.stringify(z.toJSONSchema(schema))

		expect(json).toContain(
			'Which days to count, in the organization timezone. Defaults to the last 30 days.'
		)
		expect(json).toContain('Defaults to all time (no time filter).')
	})

	test('an all-time period has no previous period', () => {
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				period: { all: true }
			})
		).toEqual([])
		const message = 'An all-time period has no previous period to compare with'
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				period: { all: true },
				compareToPrevious: true
			})
		).toEqual([message])
		expect(
			issuesOf({
				dataset: 'orderBook',
				measures: ['orders'],
				compareToPrevious: true
			})
		).toEqual([message])
		expect(
			issuesOf({
				dataset: 'orderBook',
				measures: ['orders'],
				period: { preset: 'thisMonth' },
				compareToPrevious: true
			})
		).toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				period: { all: false }
			})
		).not.toEqual([])
	})

	test('accepts a full query', () => {
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders', 'paidShare'],
				groupBy: ['tag', 'week'],
				filters: [
					{ dimension: 'status', op: 'in', values: ['PAID'] },
					{ dimension: 'tag', op: 'notIn', values: ['Complaint'] },
					{ dimension: 'rating', op: 'between', from: 1, to: 3 },
					{ dimension: 'region', op: 'isEmpty' }
				],
				period: { preset: 'lastMonth' },
				time: 'shipped',
				compareToPrevious: true,
				sort: { by: 'orders', direction: 'asc' },
				limit: 100
			})
		).toEqual([])
	})

	test('rejects what a dataset does not have, with the valid options', () => {
		expect(
			issuesOf({ dataset: 'orders', measures: ['order'] }).join()
		).toContain('"orders"')
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['LOST'] }]
			}).join()
		).toContain('"REFUNDED"')
	})

	test('enforces the caps and per-kind operators', () => {
		const tooMany = [
			'orders',
			'customers',
			'revenue',
			'averageAmount',
			'medianAmount'
		]
		expect(issuesOf({ dataset: 'orders', measures: tooMany })).not.toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				sort: { by: 'revenue' }
			}).join()
		).toContain(
			'Sort by one of the asked measures or grouped dimensions: orders'
		)
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status'],
				sort: { by: 'status', direction: 'asc' }
			})
		).toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status', 'region', 'tag']
			})
		).not.toEqual([])
		expect(
			issuesOf({ dataset: 'orders', measures: ['orders'], limit: 101 })
		).not.toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'between', from: 1, to: 2 }]
			})
		).not.toEqual([])
		expect(
			issuesOf({
				dataset: 'orders',
				measures: ['orders'],
				period: { last: { days: 800 } }
			})
		).not.toEqual([])
	})

	test('the result schema accepts a shaped result', () => {
		const result = {
			period: { from: '2026-09-08', to: '2026-10-07', timezone: 'UTC' },
			rows: [{ status: { key: 'PAID', label: 'Paid' }, orders: 3 }],
			totals: { orders: 3 },
			notes: [],
			truncated: false
		}
		expect(analytics.resultSchema('orders').safeParse(result).success).toBe(
			true
		)
		const allTime = { ...result, period: { all: true, timezone: 'UTC' } }
		expect(analytics.resultSchema('orders').safeParse(allTime).success).toBe(
			true
		)
		expect(
			analytics.resultSchema('orders').safeParse({
				...allTime,
				previous: { period: allTime.period, rows: [], totals: {} }
			}).success
		).toBe(false)
	})
})
