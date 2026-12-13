/** Run from the repo root. Optionally compare with another checkout on the same fixtures. */
import { deepStrictEqual, ok } from 'node:assert/strict'
import { resolve } from 'node:path'
import { NOW, orderTables, type orders } from '../src/fixtures/orders.js'
import type { DatasetQuery } from '../src/index.js'

const count = 64_000
const repetitions = 5
const sampleCount = 10
const tables = {
	...orderTables,
	orders: Array.from({ length: count }, (_, i) => ({
		...orderTables.orders[i % orderTables.orders.length],
		id: `o${i}`,
		customerId: `c${i % 4000}`
	})),
	refunds: Array.from({ length: count / 5 }, (_, i) => ({
		id: `r${i}`,
		orderId: `o${5 * i + 2}`,
		createdAt: NOW
	}))
}

const base = { dataset: 'orders', period: { last: { days: 100 } } } as const
const measures = [
	'orders',
	'customers',
	'revenue',
	'averageRating',
	'largestAmount',
	'paidShare'
] as const
const joined = {
	...base,
	measures: ['orders', 'revenue', 'refunded'],
	groupBy: ['region'],
	totals: false
} as const
type Query = DatasetQuery<typeof orders>
const queries: Record<string, Query> = {
	aggregates: { ...base, measures },
	grouped: { ...base, measures, groupBy: ['status', 'size'], totals: false },
	selective: { ...joined, period: { last: { days: 5 } } },
	joined,
	days: {
		...base,
		measures: ['orders', 'revenue'],
		groupBy: ['day'],
		totals: false,
		limit: 200
	},
	count: { ...base, measures: ['orders'] },
	percentiles: {
		...base,
		measures: ['averageAmount', 'p90Amount', 'medianAmount']
	}
}

async function setup(root: string) {
	const { createAnalytics }: typeof import('../src/index.js') = await import(
		resolve(root, 'src/index.ts')
	)
	const { memorySource }: typeof import('../src/rows.js') = await import(
		resolve(root, 'src/rows.ts')
	)
	const { orders }: typeof import('../src/fixtures/orders.js') = await import(
		resolve(root, 'src/fixtures/orders.ts')
	)
	const analytics = createAnalytics({
		datasets: [orders],
		sources: { main: memorySource(tables) },
		tenant: () => 'A',
		now: () => NOW,
		timezone: () => 'America/New_York',
		maxMeasures: 8,
		maxLimit: 1000
	})
	return async (query: Query) => {
		const start = performance.now()
		const result = await analytics.query(query, {})
		for (let i = 1; i < repetitions; i++) await analytics.query(query, {})
		return { ms: (performance.now() - start) / repetitions, result }
	}
}

function stats(samples: number[]) {
	const sorted = samples.toSorted((a, b) => a - b)
	const low = sorted[Math.floor((sorted.length - 1) / 2)]
	const high = sorted[Math.floor(sorted.length / 2)]
	const p90 = sorted[Math.ceil(sorted.length * 0.9) - 1]
	ok(low !== undefined && high !== undefined && p90 !== undefined)
	return `${((low + high) / 2).toFixed(2)} / ${p90.toFixed(2)}`
}

const reference = process.argv[2]
const before = reference ? await setup(reference) : undefined
const after = await setup('.')
console.log(
	`${count} orders, median / p90 ms per query (${sampleCount} samples of ${repetitions} runs)`
)
for (const [name, query] of Object.entries(queries)) {
	const control: number[] = []
	const current: number[] = []
	for (let i = -3; i < sampleCount; i++) {
		// Alternate which version runs first. Exclude warmup and equality checks from timings.
		const first = i % 2 === 0 ? await before?.(query) : undefined
		const sample = await after(query)
		const other = first ?? (await before?.(query))
		if (other) deepStrictEqual(sample.result, other.result, name)
		if (i >= 0) {
			current.push(sample.ms)
			if (other) control.push(other.ms)
		}
	}
	console.log(
		name,
		before ? `${stats(control)} → ${stats(current)}` : stats(current)
	)
}
