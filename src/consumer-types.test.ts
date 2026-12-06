/**
 * Checked again by `tsconfig.consumer.json`, which turns `exactOptionalPropertyTypes` off as
 * most apps do: there an optional property that may be undefined infers its type parameter
 * without `undefined`, which the library's own strict config never sees.
 */
import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import { orders } from './fixtures/orders.js'
import {
	type MinorUnits,
	allRows,
	createAnalytics,
	crossGroupingSets,
	defineDataset,
	defineRollup,
	eq,
	hierarchySets,
	mapColumn,
	measure,
	mixedCurrency,
	rowColumn,
	table,
	withRollups
} from './index.js'
import { createMetricRegistry, metricDefiner } from './metrics.js'
import { rowSource } from './rows.js'
import { formatMoney, presentKpi, presentTimeseries } from './shapes.js'

const analytics = createAnalytics({
	datasets: [orders],
	sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
	tenant: () => 't1',
	now: () => new Date('2026-10-07T10:00:00Z')
})

// Both have closed keys: an open dimension's `string` keys would admit the measure anyway.
const SERIES = { byStatus: 'status', bySize: 'size' } as const

/** One call, split by a dimension only when the filter asks for one. */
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

type PaymentRow = {
	id: string
	tenantId: string
	status: 'paid' | 'refunded'
	currency: string
	amountMinor: number
	note: string | null
	createdAt: Date
}
type PaymentDailyRow = {
	tenantId: string
	bucketDate: string
	status: 'paid' | 'refunded'
	currency: string
	cnt: number
	amtSum: number
}

const pay = table<PaymentRow>('consumer_payments')
const payDaily = table<PaymentDailyRow>('consumer_payments_daily')

const basePayments = defineDataset({
	key: 'payments',
	label: 'Payments',
	description: 'Payments.',
	from: pay,
	tenantColumn: pay.col('tenantId'),
	currencyColumn: pay.col('currency'),
	time: { created: { column: pay.col('createdAt'), label: 'Created' } },
	measures: {
		count: measure.count({ label: 'Count' }),
		gross: measure.sum(pay.col('amountMinor'), {
			label: 'Gross',
			money: { unit: 'minor' }
		})
	},
	dimensions: (d) => ({
		status: d.enum(pay.col('status'), {
			label: 'Status',
			labels: { paid: 'Paid', refunded: 'Refunded' }
		}),
		day: d.timeBucket('created', 'day'),
		hour: d.timeBucket('created', 'hour')
	}),
	rows: {
		key: pay.col('id'),
		columns: {
			id: rowColumn(pay.col('id'), { label: 'ID' }),
			amountMinor: rowColumn(pay.col('amountMinor'), {
				label: 'Amount',
				money: { unit: 'minor' }
			}),
			note: rowColumn(pay.col('note'), { label: 'Note', searchable: true })
		},
		defaultSort: [{ by: 'id', direction: 'asc', nulls: 'last' }]
	}
})

const dailyRollup = defineRollup(basePayments, {
	key: 'daily',
	from: payDaily,
	tenantColumn: payDaily.col('tenantId'),
	time: {
		field: 'created',
		grain: 'day',
		column: payDaily.col('bucketDate'),
		columnType: 'date',
		timezone: 'UTC'
	},
	preScoped: true,
	dimensions: { status: payDaily.col('status') },
	measures: { count: payDaily.col('cnt'), gross: payDaily.col('amtSum') },
	columns: [mapColumn(pay.col('currency'), payDaily.col('currency'))]
})

const payments = withRollups(basePayments, [dailyRollup])

const consumerAnalytics = createAnalytics({
	datasets: [payments],
	sources: { main: { dialect: postgresDialect(), execute: async () => [] } },
	tenant: (ctx: { tenantId: string; scope?: string }) => ctx.tenantId,
	rowScope: (_ds, ctx) => (ctx.scope ? eq(pay.col('status'), 'paid') : allRows),
	currency: () => mixedCurrency,
	maxMeasures: 6,
	maxGroupBy: 3,
	maxPeriodDays: 1096,
	maxRowsPageSize: 100,
	maxRowsOffset: 10_000
})

async function exerciseNewApis(
	optionalNoteSearch: string | undefined,
	optionalCompare: 'sameWeekdays' | 'previousYearSameWeekdays' | undefined
) {
	const gs = await consumerAnalytics.query(
		{
			dataset: 'payments',
			measures: ['count', 'gross'],
			groupBy: ['status', 'day'],
			groupingSets: hierarchySets(['status', 'day']),
			compare: optionalCompare
		},
		{ tenantId: 't1' }
	)
	const cross = crossGroupingSets([['status'], []], [['day'], []])
	const kpi = presentKpi(gs, 'gross', { scale: 'major' })
	const drill = await consumerAnalytics.rows(
		{ dataset: 'payments', period: { from: '2026-01-01', to: '2026-01-31' } },
		{ tenantId: 't1' },
		{
			columns: ['id', 'amountMinor'],
			search: optionalNoteSearch,
			page: 1,
			pageSize: 20,
			includeTotal: true
		}
	)
	const minorVal: MinorUnits | undefined = drill.rows[0]?.amountMinor
	const totalRows: number = drill.totalCount
	void totalRows
	const formatted = formatMoney(minorVal ?? 0, {
		currency: 'EUR',
		unit: 'minor'
	})

	const def = metricDefiner<typeof consumerAnalytics>()
	const hourlyMetric = def({
		key: 'payments.trend',
		description: 'Trend',
		kind: 'timeseries',
		query: ({ bucket }) => ({
			dataset: 'payments',
			measures: ['count'],
			groupBy: [bucket === 'hour' ? 'hour' : 'day']
		}),
		shape: (result, { bucket }) =>
			presentTimeseries(result, {
				bucket: bucket === 'hour' ? 'hour' : 'day',
				measure: 'count'
			})
	})
	const registry = createMetricRegistry({
		analytics: consumerAnalytics,
		metrics: [hourlyMetric]
	})

	// An async client factory types the client without a schema.
	const api = rowSource({
		client: async () => ({ listUsers: async () => [{ id: 'u1' }] }),
		tables: { users: ({ client }) => client.listUsers() }
	})

	return { gs, cross, kpi, drill, formatted, registry, api }
}

describe('consumer tsconfig compatibility', () => {
	test('presentTimeseries with optional series and all Stage 1-7 APIs typecheck under relaxed consumer config', async () => {
		const output = await volumeTrend(undefined)
		expect(output.series.map(({ key, label }) => ({ key, label }))).toEqual([
			{ key: 'volume', label: 'Orders' }
		])
		expect(typeof exerciseNewApis).toBe('function')
	})
})
