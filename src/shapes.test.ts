import { describe, expect, test } from 'bun:test'
import type { Ratio } from './dataset.js'
import type { RegionId, orders } from './fixtures/orders.js'
import type { IsoDate } from './period.js'
import type { DatasetQuery, ResultFields, ResultOf } from './query.js'
import {
	isKpi,
	isTimeSeries,
	OUTPUT_KINDS,
	pickRenderer,
	presentDistribution,
	presentPivot,
	presentTable,
	presentKpi,
	presentLeaderboard,
	presentTimeseries,
	renderOutput,
	toDistribution,
	toKpi,
	toLeaderboard,
	toPivot,
	toTimeseries
} from './shapes.js'

type Orders = typeof orders
type Field = ResultFields['groupBy'][number]

/** The orders' dimensions and measures, as a result's `fields` describes them. */
const dimensionFields = {
	day: { key: 'day', label: 'Day', kind: 'timeBucket', unit: 'day' },
	month: { key: 'month', label: 'Month', kind: 'timeBucket', unit: 'month' },
	status: {
		key: 'status',
		label: 'Status',
		kind: 'enum',
		values: [
			{ key: 'OPEN', label: 'Open' },
			{ key: 'PAID', label: 'Paid' },
			{ key: 'REFUNDED', label: 'Refunded' }
		]
	},
	tag: { key: 'tag', label: 'Tag', kind: 'manyToMany' },
	region: { key: 'region', label: 'Region', kind: 'relation' },
	weekday: { key: 'weekday', label: 'Weekday', kind: 'timePart' },
	hour: { key: 'hour', label: 'Hour', kind: 'timePart' }
} satisfies Record<string, Field>
const measureFields = {
	orders: { key: 'orders', label: 'Orders', valueType: 'count' },
	revenue: { key: 'revenue', label: 'Revenue', valueType: 'number' },
	averageAmount: {
		key: 'averageAmount',
		label: 'Average amount',
		valueType: 'number'
	},
	paidShare: { key: 'paidShare', label: 'Paid', valueType: 'ratio' }
} satisfies Record<string, ResultFields['measures'][number]>

type Result<Q> = ResultOf<Orders, Q>

/**
 * What `analytics.query(query)` gives over the orders with these rows, typed the same: the
 * presenters read nothing else, so no engine runs. Periods are local days in UTC.
 */
function resultOf<const Q extends DatasetQuery<Orders>>(
	query: Q,
	answer: {
		rows: Result<Q>['rows']
		totals?: Record<string, number | null>
		previous?: {
			rows: Result<Q>['rows']
			totals?: Record<string, number | null>
		}
		truncated?: boolean
	}
): Result<Q> {
	const { previous, ...current } = answer
	return {
		period:
			query.period && 'from' in query.period
				? { from: query.period.from, to: query.period.to, timezone: 'UTC' }
				: { all: true, timezone: 'UTC' },
		notes: [],
		truncated: false,
		fields: {
			groupBy: (query.groupBy ?? []).map(
				(key) => dimensionFields[key as keyof typeof dimensionFields]
			),
			measures: query.measures.map(
				(key) => measureFields[key as keyof typeof measureFields]
			)
		},
		...current,
		// `compareToPrevious` with `week`: the 7 days before.
		...(previous && {
			previous: {
				period: { from: '2026-09-24', to: '2026-09-30', timezone: 'UTC' },
				...previous
			}
		})
	} as unknown as Result<Q>
}

const week = { from: '2026-10-01', to: '2026-10-07' } as const
const day = (key: IsoDate) => ({ key, label: key })
const status = (key: 'OPEN' | 'PAID' | 'REFUNDED') => ({
	key,
	label: dimensionFields.status.values.find((value) => value.key === key)
		?.label as string
})
const region = (key: string | null, label: string) => ({
	key: key as RegionId | null,
	label
})
const monday = { key: 1, label: 'Monday' }
const tuesday = { key: 2, label: 'Tuesday' }
const nine = { key: 9, label: '09:00' }
const ten = { key: 10, label: '10:00' }

describe('toKpi', () => {
	test('the total, with the change against the previous period', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: week,
				compareToPrevious: true
			},
			{
				rows: [{ orders: 12 }],
				totals: { orders: 12 },
				previous: { rows: [{ orders: 8 }], totals: { orders: 8 } }
			}
		)

		expect(toKpi(result, 'orders')).toEqual({
			kind: 'kpi',
			value: 12,
			previous: 8,
			change: 0.5
		})
	})

	test('no change without a previous value to compare with', () => {
		const compared = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: week,
				compareToPrevious: true
			},
			{
				rows: [{ orders: 3 }],
				totals: { orders: 3 },
				previous: { rows: [{ orders: 0 }], totals: { orders: 0 } }
			}
		)
		const alone = resultOf(
			{ dataset: 'orders', measures: ['orders'], period: week },
			{ rows: [{ orders: 3 }], totals: { orders: 3 } }
		)

		expect(toKpi(compared, 'orders').change).toBeNull()
		expect(toKpi(alone, 'orders')).toEqual({ kind: 'kpi', value: 3 })
	})
})

describe('toTimeseries', () => {
	test('one series per value, every day of the period filled', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day', 'status'],
				period: { from: '2026-10-01', to: '2026-10-03' },
				limit: 100
			},
			{
				rows: [
					{ day: day('2026-10-01'), status: status('PAID'), orders: 2 },
					{ day: day('2026-10-03'), status: status('PAID'), orders: 1 },
					{ day: day('2026-10-03'), status: status('OPEN'), orders: 4 }
				],
				totals: { orders: 7 }
			}
		)

		expect(
			toTimeseries(result, {
				bucket: 'day',
				measure: 'orders',
				series: 'status'
			})
		).toEqual({
			kind: 'timeseries',
			unit: 'day',
			series: [
				{
					key: 'PAID',
					label: 'Paid',
					points: [
						{ bucket: '2026-10-01', value: 2 },
						{ bucket: '2026-10-02', value: 0 },
						{ bucket: '2026-10-03', value: 1 }
					]
				},
				{
					key: 'OPEN',
					label: 'Open',
					points: [
						{ bucket: '2026-10-01', value: 0 },
						{ bucket: '2026-10-02', value: 0 },
						{ bucket: '2026-10-03', value: 4 }
					]
				}
			],
			truncated: false
		})
	})

	test('the previous period on its own buckets, and a fill for averages', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['averageAmount'],
				groupBy: ['day'],
				period: week,
				compareToPrevious: true
			},
			{
				rows: [{ day: day('2026-10-02'), averageAmount: 50 }],
				totals: { averageAmount: 50 },
				previous: {
					rows: [{ day: day('2026-09-24'), averageAmount: 40 }],
					totals: { averageAmount: 40 }
				}
			}
		)

		const [series] = toTimeseries(result, {
			bucket: 'day',
			measure: 'averageAmount',
			fill: null
		}).series

		expect(series?.points).toHaveLength(7)
		expect(series?.points[1]).toEqual({ bucket: '2026-10-02', value: 50 })
		expect(series?.points[0]?.value).toBeNull()
		expect(series?.previous?.[0]).toEqual({ bucket: '2026-09-24', value: 40 })
		expect(series?.previous).toHaveLength(7)
	})

	test('an all-time series has only the buckets it found, in order', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['month'],
				period: { all: true }
			},
			{
				rows: [
					{ month: day('2026-03-01'), orders: 2 },
					{ month: day('2026-01-01'), orders: 1 }
				],
				totals: { orders: 3 }
			}
		)

		expect(
			toTimeseries(result, {
				bucket: 'month',
				measure: 'orders'
			}).series[0]?.points
		).toEqual([
			{ bucket: '2026-01-01', value: 1 },
			{ bucket: '2026-03-01', value: 2 }
		])
	})
})

describe('the bucket unit', () => {
	const result = {
		period: { from: '2026-10-01', to: '2026-10-21', timezone: 'UTC' },
		rows: [
			{ shippedWeek: { key: '2026-10-05', label: '2026-10-05' }, orders: 2 }
		],
		truncated: false,
		fields: {
			groupBy: [
				{
					key: 'shippedWeek',
					label: 'Shipped week',
					kind: 'timeBucket' as const,
					unit: 'week' as const
				}
			],
			measures: [
				{ key: 'orders', label: 'Orders', valueType: 'count' as const }
			]
		}
	}

	test('comes from the result, whatever the dimension is called', () => {
		const output = presentTimeseries(result, {
			bucket: 'shippedWeek',
			measure: 'orders'
		})

		expect(output.granularity).toBe('week')
		expect(
			output.series[0]?.points.map((point) => [point.bucket, point.value])
		).toEqual([
			['2026-09-28', 0],
			['2026-10-05', 2],
			['2026-10-12', 0],
			['2026-10-19', 0]
		])
	})

	test('must be given for a result that does not describe its fields', () => {
		const { fields: _, ...bare } = result
		const options = { bucket: 'shippedWeek', measure: 'orders' } as const

		expect(() => toTimeseries(bare, options)).toThrow('pass its unit')
		expect(toTimeseries(bare, { ...options, unit: 'week' }).unit).toBe('week')
	})
})

describe('toDistribution', () => {
	test('shares of the total, with each segment’s previous value', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['tag'],
				period: week,
				compareToPrevious: true
			},
			{
				rows: [
					{ tag: { key: 't1', label: 'Complaint' }, orders: 6 },
					{ tag: { key: 't2', label: 'Praise' }, orders: 4 }
				],
				totals: { orders: 8 },
				previous: {
					rows: [{ tag: { key: 't1', label: 'Complaint' }, orders: 3 }],
					totals: { orders: 3 }
				}
			}
		)

		expect(toDistribution(result, { by: 'tag', measure: 'orders' })).toEqual({
			kind: 'distribution',
			// Orders with two tags count once in the total, so shares add up to more than 1.
			total: 8,
			segments: [
				{ key: 't1', label: 'Complaint', value: 6, share: 0.75, previous: 3 },
				{ key: 't2', label: 'Praise', value: 4, share: 0.5, previous: null }
			],
			truncated: false
		})
	})
})

describe('toPivot', () => {
	test('a grid with numeric keys sorted and missing cells filled', () => {
		const result = resultOf(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['weekday', 'hour'] },
			{
				rows: [
					{ weekday: tuesday, hour: nine, orders: 5 },
					{ weekday: monday, hour: { key: 14, label: '14:00' }, orders: 3 },
					{ weekday: monday, hour: nine, orders: 1 }
				],
				totals: { orders: 9 }
			}
		)

		expect(
			toPivot(result, { rows: 'weekday', columns: 'hour', measure: 'orders' })
		).toEqual({
			kind: 'pivot',
			rows: [
				{ key: 1, label: 'Monday' },
				{ key: 2, label: 'Tuesday' }
			],
			columns: [
				{ key: 9, label: '09:00' },
				{ key: 14, label: '14:00' }
			],
			values: [
				[1, 3],
				[5, 0]
			],
			total: 9,
			truncated: false
		})
	})
})

describe('toLeaderboard', () => {
	test('ranks the rows in query order with every asked measure', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['region']
			},
			{
				rows: [
					{ region: region('r1', 'North'), orders: 9, revenue: 900 },
					{ region: region(null, 'No region'), orders: 2, revenue: null }
				],
				totals: { orders: 11, revenue: 900 }
			}
		)

		expect(
			toLeaderboard(result, { by: 'region', measure: 'orders' }).items
		).toEqual([
			{
				key: 'r1',
				label: 'North',
				rank: 1,
				value: 9,
				values: { orders: 9, revenue: 900 }
			},
			{
				key: null,
				label: 'No region',
				rank: 2,
				value: 2,
				values: { orders: 2, revenue: null }
			}
		])
	})
})

test('a dimension the query did not group by is an error', () => {
	const result = resultOf(
		{ dataset: 'orders', measures: ['orders'], groupBy: ['status'] },
		{ rows: [{ status: status('PAID'), orders: 1 }], totals: { orders: 1 } }
	)

	expect(() =>
		toDistribution(result, { by: 'region' as never, measure: 'orders' })
	).toThrow('not grouped by region')
})

describe('presentation', () => {
	test('a KPI is 0 when missing, and a share is a percentage', () => {
		const totals = { paidShare: 0.25 as Ratio, averageAmount: null }
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['paidShare', 'averageAmount'],
				period: week
			},
			{ rows: [totals], totals }
		)

		expect(
			presentKpi(result, 'paidShare', { label: 'Paid', percent: true })
		).toEqual({ kind: 'kpi', value: 25, unit: 'PERCENTAGE', label: 'Paid' })
		const average = presentKpi(result, 'averageAmount', { suffix: 'kr' })
		expect(average).toEqual({ kind: 'kpi', value: 0, suffix: 'kr' })
		expect(isKpi(average)).toBe(true)
		expect(isTimeSeries(average)).toBe(false)
	})

	test('a series has wire keys, labels, dates and 0 for empty buckets', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day', 'status'],
				period: { from: '2026-10-01', to: '2026-10-02' },
				limit: 100
			},
			{
				rows: [
					{ day: day('2026-10-01'), status: status('PAID'), orders: 2 },
					{ day: day('2026-10-02'), status: status('OPEN'), orders: 1 }
				],
				totals: { orders: 3 }
			}
		)

		expect(
			presentTimeseries(result, {
				bucket: 'day',
				measure: 'orders',
				series: 'status',
				keys: { PAID: 'paid' },
				labels: { paid: 'Settled' },
				chartType: 'line'
			})
		).toEqual({
			kind: 'timeseries',
			granularity: 'day',
			series: [
				{
					key: 'paid',
					label: 'Settled',
					points: [
						{
							ts: new Date('2026-10-01T00:00:00.000Z'),
							bucket: '2026-10-01',
							value: 2
						},
						{
							ts: new Date('2026-10-02T00:00:00.000Z'),
							bucket: '2026-10-02',
							value: 0
						}
					],
					chartType: 'line'
				},
				{
					key: 'OPEN',
					label: 'Open',
					points: [
						{
							ts: new Date('2026-10-01T00:00:00.000Z'),
							bucket: '2026-10-01',
							value: 0
						},
						{
							ts: new Date('2026-10-02T00:00:00.000Z'),
							bucket: '2026-10-02',
							value: 1
						}
					],
					chartType: 'line'
				}
			]
		})
	})

	test('wire keys and labels ignore inherited names and the first order entry wins', () => {
		const tags = ['constructor', 'toString', 'raw', '__proto__']
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['tag', 'day'],
				period: week
			},
			{
				rows: tags.map((key) => ({
					tag: { key, label: `Tag ${key}` },
					day: day('2026-10-01'),
					orders: 1
				}))
			}
		)
		const names = { keys: { raw: 'named' }, labels: { named: 'Named' } }
		const dist = presentDistribution(result, {
			by: 'tag',
			measure: 'orders',
			...names,
			order: ['named', 'constructor', 'named']
		})
		expect(dist.segments.map(({ key, label }) => [key, label])).toEqual([
			['named', 'Named'],
			['constructor', 'Tag constructor'],
			['toString', 'Tag toString'],
			['__proto__', 'Tag __proto__']
		])
		const time = presentTimeseries(result, {
			bucket: 'day',
			series: 'tag',
			measure: 'orders',
			...names
		})
		expect(time.series.map(({ key, label }) => [key, label])).toEqual([
			['constructor', 'Tag constructor'],
			['toString', 'Tag toString'],
			['named', 'Named'],
			['__proto__', 'Tag __proto__']
		])
	})

	test('segments add up to their own total, in the given order', () => {
		// Many-to-many: 7 orders, but tags count 6 + 4 + 2.
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['tag'],
				period: week
			},
			{
				rows: [
					{ tag: { key: 't1', label: 'Complaint' }, orders: 6 },
					{ tag: { key: null, label: 'None' }, orders: 2 },
					{ tag: { key: 't2', label: 'Praise' }, orders: 4 }
				],
				totals: { orders: 7 }
			}
		)

		expect(
			presentDistribution(result, {
				by: 'tag',
				measure: 'orders',
				chartType: 'bar',
				keys: { null: 'untagged' },
				labels: { untagged: 'Not tagged' },
				order: ['t2', 't1']
			})
		).toEqual({
			kind: 'distribution',
			total: 12,
			segments: [
				{ key: 't2', label: 'Praise', value: 4, percent: (4 / 12) * 100 },
				{ key: 't1', label: 'Complaint', value: 6, percent: 50 },
				{
					key: 'untagged',
					label: 'Not tagged',
					value: 2,
					percent: (2 / 12) * 100
				}
			],
			chartType: 'bar'
		})
	})

	test('leaderboard rows carry string ids and meta from every measure', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['region']
			},
			{
				rows: [
					{ region: region('r1', 'North'), orders: 9, revenue: 900 },
					{ region: region(null, 'No region'), orders: 0, revenue: null }
				],
				totals: { orders: 9, revenue: 900 }
			}
		)

		expect(
			presentLeaderboard(result, {
				by: 'region',
				measure: 'revenue',
				meta: (values) => ({ orders: values.orders ?? null })
			})
		).toEqual({
			kind: 'leaderboard',
			items: [
				{ rank: 1, id: 'r1', label: 'North', value: 900, meta: { orders: 9 } },
				{
					rank: 2,
					id: 'null',
					label: 'No region',
					value: 0,
					meta: { orders: 0 }
				}
			]
		})
	})
})

describe('zero-filled and truncated outputs', () => {
	test('an ungrouped series exists for a period without rows', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day'],
				period: week
			},
			{ rows: [], totals: { orders: 0 } }
		)

		const output = presentTimeseries(result, {
			bucket: 'day',
			measure: 'orders'
		})

		expect(output.series).toHaveLength(1)
		expect(output.series[0]?.points.map((point) => point.value)).toEqual([
			0, 0, 0, 0, 0, 0, 0
		])
	})

	test('seriesKeys and segmentKeys add zero lanes for keys without rows', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day', 'status'],
				period: { from: '2026-10-01', to: '2026-10-02' },
				limit: 100
			},
			{
				rows: [{ day: day('2026-10-01'), status: status('PAID'), orders: 2 }],
				totals: { orders: 2 }
			}
		)

		const all = presentTimeseries(result, {
			bucket: 'day',
			measure: 'orders',
			series: 'status',
			seriesKeys: 'all'
		})
		expect(all.series.map((series) => [series.key, series.label])).toEqual([
			['OPEN', 'Open'],
			['PAID', 'Paid'],
			['REFUNDED', 'Refunded']
		])
		expect(all.series[0]?.points.map((point) => point.value)).toEqual([0, 0])

		const listed = presentTimeseries(result, {
			bucket: 'day',
			measure: 'orders',
			series: 'status',
			seriesKeys: ['REFUNDED']
		})
		expect(listed.series.map((series) => series.key)).toEqual([
			'REFUNDED',
			'PAID'
		])

		const segments = presentDistribution(result, {
			by: 'status',
			measure: 'orders',
			segmentKeys: 'all'
		}).segments
		expect(segments.map((segment) => [segment.key, segment.value])).toEqual([
			['OPEN', 0],
			['PAID', 2],
			['REFUNDED', 0]
		])
	})

	test("'all' needs a closed dimension", () => {
		const result = resultOf(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['region'] },
			{ rows: [], totals: { orders: 0 } }
		)

		expect(() =>
			presentDistribution(result, {
				by: 'region',
				measure: 'orders',
				// @ts-expect-error 'all' is only valid for closed dimensions
				segmentKeys: 'all'
			})
		).toThrow('closed values of region')
	})

	test('a truncated result says so in its output', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day'],
				period: { from: '2026-10-01', to: '2026-12-31' }
			},
			{
				// The first 20 days: the default limit.
				rows: Array.from({ length: 20 }, (_, index) => ({
					day: day(`2026-10-${String(index + 1).padStart(2, '0')}` as IsoDate),
					orders: 1
				})),
				totals: { orders: 92 },
				truncated: true
			}
		)

		expect(
			presentTimeseries(result, { bucket: 'day', measure: 'orders' }).truncated
		).toBe(true)
		expect(
			presentDistribution(result, { by: 'day', measure: 'orders' })
		).toMatchObject({ truncated: true })
		expect(
			presentLeaderboard(result, { by: 'day', measure: 'orders' }).truncated
		).toBe(true)
	})

	test('the presenters draw a result without totals', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				totals: false
			},
			{
				rows: [
					{ status: status('PAID'), orders: 2, revenue: 50 },
					{ status: status('OPEN'), orders: 1, revenue: 10 }
				]
			}
		)

		expect(
			presentDistribution(result, { by: 'status', measure: 'orders' }).total
		).toBe(3)
		expect(
			presentLeaderboard(result, {
				by: 'status',
				measure: 'orders',
				meta: (values) => ({ revenue: values.revenue ?? 0 })
			}).items[0]
		).toEqual({
			rank: 1,
			id: 'PAID',
			label: 'Paid',
			value: 2,
			meta: { revenue: 50 }
		})
		expect(
			toDistribution(result, { by: 'status', measure: 'orders' }).total
		).toBeNull()
	})
})

describe('pivot and table presenters', () => {
	const grid = resultOf(
		{
			dataset: 'orders',
			measures: ['orders', 'revenue'],
			groupBy: ['weekday', 'hour'],
			period: week
		},
		{
			rows: [
				{ weekday: monday, hour: nine, orders: 2, revenue: 20 },
				{ weekday: tuesday, hour: ten, orders: 3, revenue: 30 },
				{ weekday: monday, hour: ten, orders: 1, revenue: 5 }
			],
			totals: { orders: 6, revenue: 55 }
		}
	)

	test('presentPivot draws a grid by label, with sums when asked', () => {
		expect(
			presentPivot(grid, {
				rows: 'weekday',
				columns: 'hour',
				measure: 'orders',
				totals: true
			})
		).toEqual({
			kind: 'pivot',
			rowDimension: { key: 'weekday', label: 'Weekday' },
			columnDimension: { key: 'hour', label: 'Hour' },
			rows: ['Monday', 'Tuesday'],
			columns: ['09:00', '10:00'],
			values: [
				[2, 1],
				[0, 3]
			],
			totals: { rowTotals: [3, 3], columnTotals: [2, 4], grandTotal: 6 }
		})
	})

	test('presentTable has a column per grouped dimension and measure', () => {
		const table = presentTable(grid, {
			columns: ['weekday', 'orders'],
			labels: { orders: 'Count' }
		})

		expect(table).toEqual({
			kind: 'table',
			columns: [
				{ key: 'weekday', label: 'Weekday', type: 'number' },
				{ key: 'orders', label: 'Count', type: 'number', nullable: false }
			],
			rows: [
				{ weekday: 1, orders: 2 },
				{ weekday: 2, orders: 3 },
				{ weekday: 1, orders: 1 }
			]
		})
		expect(presentTable(grid).columns.map((column) => column.key)).toEqual([
			'weekday',
			'hour',
			'orders',
			'revenue'
		])
	})
})

describe('presenters a dashboard needs', () => {
	test('presentTimeseries draws several measures, each on its own axis', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders', 'averageAmount'],
				groupBy: ['day'],
				period: { from: '2026-10-01', to: '2026-10-03' }
			},
			{
				rows: [
					{ day: day('2026-10-01'), orders: 2, averageAmount: 15 },
					{ day: day('2026-10-03'), orders: 4, averageAmount: 25 }
				]
			}
		)
		const output = presentTimeseries(result, {
			bucket: 'day',
			measures: [
				{ measure: 'orders', chartType: 'bar' },
				{
					measure: 'averageAmount',
					axis: 'right',
					chartType: 'line',
					key: 'avg'
				}
			]
		})
		expect(output.granularity).toBe('day')
		expect(
			output.series.map(({ key, label, axis, chartType, points }) => ({
				key,
				label,
				axis,
				chartType,
				values: points.map((point) => point.value)
			}))
		).toEqual([
			{
				key: 'orders',
				label: 'Orders',
				axis: undefined,
				chartType: 'bar',
				values: [2, 0, 4]
			},
			{
				key: 'avg',
				label: 'Average amount',
				axis: 'right',
				chartType: 'line',
				values: [15, 0, 25]
			}
		])
		// A plain list of measures works too.
		expect(
			presentTimeseries(result, { bucket: 'day', measures: ['orders'] })
				.series[0]?.key
		).toBe('orders')
		// @ts-expect-error a measure the result does not have
		presentTimeseries(result, { bucket: 'day', measures: ['refunds'] })
	})

	test('all-time measures share sorted buckets but scale independently', () => {
		const euro = { currency: 'EUR', minorUnits: 2, unit: 'minor' } as const
		const fields: ResultFields = {
			groupBy: [dimensionFields.day],
			measures: [
				{ key: 'net', label: 'Net', valueType: 'money', money: euro },
				{ key: 'gross', label: 'Gross', valueType: 'money', money: euro },
				measureFields.orders
			]
		}
		const result = {
			period: { all: true, timezone: 'UTC' } as const,
			fields,
			rows: [
				{ day: day('2026-10-03'), net: null, gross: 450, orders: 1 },
				{ day: { key: null, label: 'Unknown' }, net: 5, gross: 6, orders: 2 },
				{ day: day('2026-10-01'), net: 300, gross: 375, orders: 3 }
			],
			truncated: false
		}
		const totals = presentTimeseries(result, {
			bucket: 'day',
			measures: ['net', 'gross']
		})
		expect(totals.money).toEqual({ ...euro, unit: 'major' })
		expect(totals.series[0]?.points[0]?.ts).not.toBe(
			totals.series[1]?.points[0]?.ts
		)
		const mixed = presentTimeseries(result, {
			bucket: 'day',
			measures: ['net', 'orders', 'gross']
		})
		expect(mixed.money).toBeUndefined()
		expect(mixed.series[0]?.points.map((point) => point.bucket)).toEqual([
			'2026-10-01',
			'2026-10-03'
		])
		expect(
			mixed.series.map(({ points }) => points.map((point) => point.value))
		).toEqual([
			[3, 0],
			[3, 1],
			[3.75, 4.5]
		])
	})

	test('presentPivot reads totals from grouping sets, writes tooltips and lists every row', () => {
		const cells = [
			{ status: status('PAID'), weekday: monday, averageAmount: 10, orders: 1 },
			{ status: status('PAID'), weekday: tuesday, averageAmount: 30, orders: 3 }
		]
		const result = {
			...resultOf(
				{
					dataset: 'orders',
					measures: ['averageAmount', 'orders'],
					groupBy: ['status', 'weekday'],
					groupingSets: [['status', 'weekday'], ['status'], ['weekday'], []],
					period: week
				},
				{ rows: cells, totals: { averageAmount: 25, orders: 4 } }
			),
			groupingSets: [
				{ groupBy: ['status', 'weekday'], rows: cells },
				{
					groupBy: ['status'],
					rows: [{ status: status('PAID'), averageAmount: 25, orders: 4 }]
				},
				{
					groupBy: ['weekday'],
					rows: [
						{ weekday: monday, averageAmount: 10, orders: 1 },
						{ weekday: tuesday, averageAmount: 30, orders: 3 }
					]
				},
				{ groupBy: [], rows: [{ averageAmount: 25, orders: 4 }] }
			]
		}
		const output = presentPivot(result, {
			rows: 'status',
			columns: 'weekday',
			measure: 'averageAmount',
			totals: 'groupingSets',
			rowKeys: 'all',
			cellTooltip: ({ row, column, values }) =>
				`${row.label} on ${column.label}: ${values.orders} orders`
		})
		expect(output).toEqual({
			kind: 'pivot',
			rowDimension: { key: 'status', label: 'Status' },
			columnDimension: { key: 'weekday', label: 'Weekday' },
			rows: ['Open', 'Paid', 'Refunded'],
			columns: ['Monday', 'Tuesday'],
			values: [
				[0, 0],
				[10, 30],
				[0, 0]
			],
			cellTooltips: [
				['', ''],
				['Paid on Monday: 1 orders', 'Paid on Tuesday: 3 orders'],
				['', '']
			],
			// An average does not add up: 25, not 10 + 30.
			totals: { rowTotals: [0, 25, 0], columnTotals: [10, 30], grandTotal: 25 }
		})
		expect(
			presentPivot(result, {
				rows: 'status',
				columns: 'weekday',
				measure: 'averageAmount',
				columnKeys: [3, 1]
			}).columns
		).toEqual(['3', 'Monday', 'Tuesday'])
		const { groupingSets: _, ...withoutSets } = result
		expect(() =>
			presentPivot(withoutSets, {
				rows: 'status',
				columns: 'weekday',
				measure: 'averageAmount',
				totals: 'groupingSets'
			})
		).toThrow(
			"totals: 'groupingSets' needs the grouping sets [status], [weekday]"
		)
	})

	test('presentTable lists every row of a closed dimension', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders', 'revenue'],
				groupBy: ['status'],
				period: week
			},
			{ rows: [{ status: status('PAID'), orders: 2, revenue: 50 }] }
		)
		expect(presentTable(result, { rowKeys: 'all' }).rows).toEqual([
			{ status: 'Open', orders: 0, revenue: null },
			{ status: 'Paid', orders: 2, revenue: 50 },
			{ status: 'Refunded', orders: 0, revenue: null }
		])
		expect(() => presentTable(grid2(), { rowKeys: [1] })).toThrow(
			'rowKeys needs a result grouped by one dimension; it has weekday, hour'
		)
	})
})

const grid2 = () =>
	resultOf(
		{
			dataset: 'orders',
			measures: ['orders'],
			groupBy: ['weekday', 'hour'],
			period: week
		},
		{ rows: [{ weekday: monday, hour: nine, orders: 2 }] }
	)

test('pickRenderer covers every kind and falls back for an unknown one', () => {
	const map = Object.fromEntries(
		OUTPUT_KINDS.map((kind) => [kind, kind])
	) as Record<(typeof OUTPUT_KINDS)[number], string>

	expect(pickRenderer(map, { kind: 'pivot' }, 'none')).toBe('pivot')
	expect(pickRenderer(map, { kind: 'gauge' }, 'none')).toBe('none')
	expect(pickRenderer(map, { kind: 'toString' }, 'none')).toBe('none')
})

test('renderOutput dispatches narrowed outputs and falls back safely', () => {
	const handlers = {
		kpi: (output: { value: number }) => `kpi:${output.value}`,
		timeseries: (output: { granularity: string }) => `ts:${output.granularity}`,
		distribution: (output: { total: number }) => `dist:${output.total}`,
		table: (output: { columns: unknown[] }) => `table:${output.columns.length}`,
		leaderboard: (output: { items: unknown[] }) => `lb:${output.items.length}`,
		pivot: (output: { rows: string[] }) => `pivot:${output.rows.length}`
	}

	expect(
		renderOutput(
			{ kind: 'kpi', value: 42 },
			handlers,
			(o) => `fallback:${o.kind}`
		)
	).toBe('kpi:42')
	expect(
		renderOutput({ kind: 'gauge' }, handlers, (o) => `fallback:${o.kind}`)
	).toBe('fallback:gauge')
	expect(
		renderOutput({ kind: 'toString' }, handlers, (o) => `fallback:${o.kind}`)
	).toBe('fallback:toString')
})

describe('Top-N + Other rollup and extended time buckets', () => {
	test('presentDistribution folds tail segments into Other when exceeding maxSegments', () => {
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				period: week
			},
			{
				rows: [
					{ region: region('r1', 'North'), orders: 50 },
					{ region: region('r2', 'South'), orders: 30 },
					{ region: region('r3', 'East'), orders: 15 },
					{ region: region('r4', 'West'), orders: 5 }
				],
				totals: { orders: 100 }
			}
		)

		const dist = presentDistribution(result, {
			by: 'region',
			measure: 'orders',
			maxSegments: 2,
			otherLabel: 'Rest of world',
			otherKey: 'rest'
		})
		expect(dist).toEqual({
			kind: 'distribution',
			total: 100,
			segments: [
				{ key: 'r1', label: 'North', value: 50, percent: 50 },
				{ key: 'r2', label: 'South', value: 30, percent: 30 },
				{ key: 'rest', label: 'Rest of world', value: 20, percent: 20 }
			]
		})
	})

	test('presentTimeseries folds tail series bucket-by-bucket into Other while keeping pinned seriesKeys', () => {
		const regions = [
			region('r1', 'North'),
			region('r2', 'South'),
			region('r3', 'East'),
			region('r4', 'West')
		] as const
		const perDay = [
			[10, 5, 2, 1],
			[10, 4, 1, 1]
		]
		const result = resultOf(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day', 'region'],
				period: { from: '2026-10-05', to: '2026-10-06' }
			},
			{
				rows: regions.flatMap((entry, index) =>
					(['2026-10-05', '2026-10-06'] as const).map((bucket, dayIndex) => ({
						day: day(bucket),
						region: entry,
						orders: perDay[dayIndex]?.[index] ?? 0
					}))
				),
				totals: { orders: 34 }
			}
		)

		// Pin 'r4' (lowest total) + keep top 1 remaining ('r1'), folding r2 + r3 into 'other'.
		const ts = presentTimeseries(result, {
			bucket: 'day',
			measure: 'orders',
			series: 'region',
			seriesKeys: ['r4' as never],
			maxSeries: 2
		})
		expect(ts.series.map((s) => s.key)).toEqual(['r4', 'r1', 'other'])
		expect(ts.series[2]?.label).toBe('Other')
		expect(ts.series[2]?.points.map((p) => p.value)).toEqual([7, 5])
	})

	test('presentTimeseries parses hour, quarter and year buckets cleanly', () => {
		const hourly = presentTimeseries(
			{
				period: { from: '2026-10-07', to: '2026-10-07', timezone: 'UTC' },
				rows: [
					{
						hour: { key: '2026-10-07T09:00', label: '2026-10-07T09:00' },
						orders: 7
					}
				],
				truncated: false,
				fields: {
					groupBy: [
						{ key: 'hour', label: 'Hour', kind: 'timeBucket', unit: 'hour' }
					],
					measures: [{ key: 'orders', label: 'Orders', valueType: 'count' }]
				}
			},
			{ bucket: 'hour', measure: 'orders' }
		)
		expect(hourly.granularity).toBe('hour')
		expect(hourly.series[0]?.points).toHaveLength(24)
		expect(hourly.series[0]?.points[9]).toEqual({
			ts: new Date('2026-10-07T09:00:00.000Z'),
			bucket: '2026-10-07T09:00',
			value: 7
		})

		const quarterly = presentTimeseries(
			{
				period: { from: '2026-01-01', to: '2026-06-30', timezone: 'UTC' },
				rows: [
					{
						quarter: { key: '2026-04-01', label: '2026-04-01' },
						orders: 12
					}
				],
				truncated: false,
				fields: {
					groupBy: [
						{
							key: 'quarter',
							label: 'Quarter',
							kind: 'timeBucket',
							unit: 'quarter'
						}
					],
					measures: [{ key: 'orders', label: 'Orders', valueType: 'count' }]
				}
			},
			{ bucket: 'quarter', measure: 'orders' }
		)
		expect(quarterly.granularity).toBe('quarter')
		expect(quarterly.series[0]?.points.map((p) => [p.bucket, p.value])).toEqual(
			[
				['2026-01-01', 0],
				['2026-04-01', 12]
			]
		)
	})
})
