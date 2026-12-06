import { describe, expect, test } from 'bun:test'
import { NOW, maintenance, orderTables, sales } from './fixtures/orders.js'
import { sprays } from './fixtures/sprays.js'
import { usageDaily } from './fixtures/usage.js'
import {
	allTenants,
	createAnalytics,
	defineDataset,
	describeDatasets,
	measure,
	PeriodError,
	periodFromInstants,
	table
} from './index.js'
import { memorySource } from './rows.js'

type Viewer = { tenantId: string | typeof allTenants; staff: boolean }

const analytics = createAnalytics({
	datasets: [sales, sprays, maintenance, usageDaily],
	sources: { main: memorySource(orderTables) },
	tenant: (viewer: Viewer) => viewer.tenantId,
	// Sprays are for staff; maintenance has no tenant, so only allTenants sees it.
	authorize: (dataset, viewer) => dataset.key !== 'sprays' || viewer.staff,
	authorizeField: (_dataset, _key, access, viewer) =>
		access === 'staff' && viewer.staff,
	now: () => NOW,
	resolvers: {
		sprays: {
			spraysPerDay: ({ rows }) => ({ rows: rows.map(() => null), totals: null })
		}
	}
})

describe('describing datasets for a model', () => {
	test('one line per dataset a caller may query: key, label, first sentence, default period', async () => {
		expect(await analytics.describe({ tenantId: 'A', staff: false })).toBe(
			[
				'- `sales` (Sales): One row per order. Default period: the last 30 days.',
				'- `usageDaily` (Daily usage): One row per unit per UTC day, with the day at UTC midnight. Default period: the last 30 days.'
			].join('\n')
		)
		expect(
			await analytics.describe({ tenantId: allTenants, staff: true })
		).toBe(
			[
				'- `sales` (Sales): One row per order. Default period: the last 30 days.',
				'- `sprays` (Sprays): One row per status report a unit sent. Default period: the last 30 days.',
				'- `maintenance` (Maintenance): One row per maintenance case. Default period: the last 30 days.',
				'- `usageDaily` (Daily usage): One row per unit per UTC day, with the day at UTC midnight. Default period: the last 30 days.'
			].join('\n')
		)
	})

	test('the same as formatting listDatasets, and empty when nothing is allowed', async () => {
		const viewer = { tenantId: 'A', staff: true }
		expect(await analytics.describe(viewer)).toBe(
			describeDatasets(await analytics.listDatasets(viewer))
		)
		const nothing = createAnalytics({
			datasets: [sales],
			sources: { main: memorySource(orderTables) },
			tenant: (v: Viewer) => v.tenantId,
			authorize: () => false,
			authorizeField: () => false
		})
		expect(await nothing.listDatasets(viewer)).toEqual([])
		expect(await nothing.describe(viewer)).toBe('')
	})

	test('built once at startup, it leaves out what only some callers may see', () => {
		const t = table<{ tenantId: string; cost: number; createdAt: Date }>(
			'costs'
		)
		const staffOnly = defineDataset({
			key: 'costs',
			label: 'Costs',
			description: 'Internal costs! Never shown to customers.',
			from: t,
			tenantColumn: t.col('tenantId'),
			time: { created: { column: t.col('createdAt'), label: 'Created' } },
			defaultPeriod: { all: true },
			measures: {
				cost: measure.sum(t.col('cost'), { label: 'Cost', access: 'staff' })
			},
			dimensions: {}
		})
		const datasets = [sales, staffOnly]
		expect(describeDatasets({ datasets, excludeRestricted: true })).toBe(
			'- `sales` (Sales): One row per order. Default period: the last 30 days.'
		)
		expect(describeDatasets({ datasets, excludeRestricted: false })).toBe(
			[
				'- `sales` (Sales): One row per order. Default period: the last 30 days.',
				'- `costs` (Costs): Internal costs! Default period: all time (no time filter).'
			].join('\n')
		)
	})

	test('a catalog entry states the default period, and a day-grain field its timezone', async () => {
		const [entry] = await analytics.listDatasets({
			tenantId: 'A',
			staff: false
		})
		expect(entry?.defaultPeriod).toEqual({ last: { days: 30 } })
		const usage = (
			await analytics.listDatasets({ tenantId: 'A', staff: false })
		).find((candidate) => candidate.key === 'usageDaily')
		expect(usage?.time).toEqual([
			{ key: 'day', label: 'Day', grain: 'day', timezone: 'UTC' }
		])
		// Staff-only fields stay out of a customer's catalog.
		expect(entry?.measures.map((m) => m.key)).toEqual(['orders', 'revenue'])
	})
})

describe('periodFromInstants', () => {
	const now = new Date('2026-10-07T10:00:00Z')

	test('turns instants into the local days the registry counts', () => {
		const range = {
			from: new Date('2026-09-30T12:00:00Z'),
			to: new Date('2026-10-06T12:00:00Z')
		}
		expect(periodFromInstants(range, 'Pacific/Auckland', now)).toEqual({
			from: '2026-10-01',
			to: '2026-10-07'
		})
		expect(periodFromInstants(range, 'Pacific/Honolulu', now)).toEqual({
			from: '2026-09-30',
			to: '2026-10-06'
		})
	})

	test('from alone counts up to today, neither is no period, and to alone is refused', () => {
		expect(
			periodFromInstants({ from: new Date('2026-10-01T00:00:00Z') }, 'UTC', now)
		).toEqual({ from: '2026-10-01', to: '2026-10-07' })
		expect(periodFromInstants({}, 'UTC', now)).toBeNull()
		expect(() => periodFromInstants({ to: now }, 'UTC', now)).toThrow(
			PeriodError
		)
	})
})
