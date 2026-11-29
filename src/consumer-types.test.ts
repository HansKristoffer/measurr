/**
 * Checked again by `tsconfig.consumer.json`, which turns `exactOptionalPropertyTypes` off as
 * most apps do: there an optional property that may be undefined infers its type parameter
 * without `undefined`, which the library's own strict config never sees.
 */
import { describe, expect, test } from 'bun:test'
import { createAnalytics } from './analytics.js'
import { postgresDialect } from './dialects/postgres.js'
import { orders } from './fixtures/orders.js'
import { presentTimeseries } from './shapes.js'

const analytics = createAnalytics({
	datasets: [orders],
	sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
	tenant: () => 't1',
	now: () => new Date('2026-10-07T10:00:00Z')
})

// Both have closed keys: an open dimension's `string` keys would admit the measure anyway.
const SERIES = { byStatus: 'status', bySize: 'size' } as const

/** hellu's volume trend: one call, split by a dimension only when the filter asks for one. */
async function volumeTrend(groupBy: keyof typeof SERIES | undefined) {
	const result = await analytics.query(
		{
			dataset: 'orders',
			measures: ['orders'],
			groupBy: groupBy ? ['day', SERIES[groupBy]] : ['day'],
			period: { last: { days: 3 } }
		},
		{}
	)
	return presentTimeseries(result, {
		bucket: 'day',
		measure: 'orders',
		series: groupBy && SERIES[groupBy],
		keys: { orders: 'volume' },
		labels: { volume: 'Orders' },
		chartType: groupBy ? 'line' : 'bar'
	})
}

describe('presentTimeseries with a series that may be undefined', () => {
	test('keys can rename the measure, the one series drawn without a series', async () => {
		const output = await volumeTrend(undefined)
		expect(output.series.map(({ key, label }) => ({ key, label }))).toEqual([
			{ key: 'volume', label: 'Orders' }
		])
	})
})
