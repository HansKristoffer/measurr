import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import { queryBatch, toHttpError } from './handler.js'
import {
	type allTenants,
	createAnalytics,
	defineDataset,
	eq,
	isAnalyticsError,
	measure,
	mixedCurrency,
	table
} from './index.js'
import {
	MetricOutputSchema,
	createMetricRegistry,
	metricDefiner
} from './metrics.js'
import { rowSource } from './rows.js'
import {
	formatMoney,
	minorUnitsOf,
	presentDistribution,
	presentKpi,
	presentLeaderboard,
	presentPivot,
	presentTable,
	presentTimeseries
} from './shapes.js'

type Payment = {
	id: string
	tenantId: string
	region: string
	currency: string | null
	amountMinor: number
	feeMinor: number
	createdAt: Date
}

const payment = table<Payment>('payments')

const paymentsWithCurrency = defineDataset({
	key: 'payments',
	label: 'Payments',
	description: 'One row per payment.',
	from: payment,
	tenantColumn: payment.col('tenantId'),
	currencyColumn: payment.col('currency'),
	time: { created: { column: payment.col('createdAt'), label: 'Created' } },
	measures: {
		count: measure.count({ label: 'Payments' }),
		gross: measure.sum(payment.col('amountMinor'), {
			label: 'Gross',
			money: { unit: 'minor' }
		}),
		eurGross: measure.sum(payment.col('amountMinor'), {
			label: 'EUR gross',
			where: eq(payment.col('currency'), 'EUR'),
			money: { unit: 'minor' }
		}),
		fees: measure.sum(payment.col('feeMinor'), {
			label: 'Fees',
			money: { unit: 'minor' }
		})
	},
	derivedMeasures: (m) => ({
		net: m.formula((ref) => ref('gross').sub(ref('fees')), {
			label: 'Net',
			result: 'money',
			unit: 'minor'
		})
	}),
	dimensions: (d) => ({
		currency: d.relation({
			label: 'Currency',
			key: payment.col('currency'),
			name: payment.col('currency')
		}),
		region: d.relation({
			label: 'Region',
			key: payment.col('region'),
			name: payment.col('region')
		}),
		day: d.timeBucket('created', 'day')
	})
})

const paymentsNoCurrencyCol = defineDataset({
	key: 'payments_static',
	label: 'Payments (static currency)',
	description: 'Money dataset without a currency column.',
	from: payment,
	tenantColumn: payment.col('tenantId'),
	time: { created: { column: payment.col('createdAt'), label: 'Created' } },
	measures: {
		gross: measure.sum(payment.col('amountMinor'), {
			label: 'Gross',
			money: { unit: 'minor' }
		})
	},
	dimensions: {}
})

const NOW = new Date('2026-10-08T12:00:00Z')

describe('money value type and currency safety', () => {
	test('minorUnitsOf and formatMoney handle 0, 2, 3 decimal ISO codes and custom overrides', () => {
		expect(minorUnitsOf('USD')).toBe(2)
		expect(minorUnitsOf('DKK')).toBe(2)
		expect(minorUnitsOf('JPY')).toBe(0)
		expect(minorUnitsOf('KWD')).toBe(3)
		expect(minorUnitsOf('CUSTOM', { CUSTOM: 4 })).toBe(4)
		expect(() => minorUnitsOf('INVALID_CODE')).toThrow(/minorUnits/)
		expect(formatMoney(1250, { currency: 'USD', unit: 'minor' })).toBe('$12.50')
		expect(formatMoney(500, { currency: 'JPY', unit: 'minor' })).toBe('¥500')
		expect(formatMoney(12.5, { currency: 'USD', unit: 'major' })).toBe('$12.50')
	})

	test('requires currency hook at startup when a money dataset has no currencyColumn', () => {
		expect(() =>
			createAnalytics({
				datasets: [paymentsNoCurrencyCol],
				sources: {
					db: { dialect: postgresDialect(), execute: async () => [] }
				},
				tenant: () => 't1'
			} as never)
		).toThrow(/currency hook/)
	})

	test('currency checks keep two predicates on different joins to the same table separate', async () => {
		const transfer = table<{
			senderId: string
			recipientId: string
			tenantId: string
			currency: string
			amountMinor: number
		}>('transfers')
		const account = table<{ id: string; enabled: boolean }>('accounts')
		const sender = transfer.leftJoin(account, (row) =>
			eq(row.col('id'), transfer.col('senderId'))
		)
		const recipient = transfer.leftJoin(account, (row) =>
			eq(row.col('id'), transfer.col('recipientId'))
		)
		const transfers = defineDataset({
			key: 'transfers',
			label: 'Transfers',
			description: 'Transfers between accounts',
			from: transfer,
			tenantColumn: transfer.col('tenantId'),
			currencyColumn: transfer.col('currency'),
			time: null,
			measures: {
				sent: measure.sum(transfer.col('amountMinor'), {
					label: 'Sent',
					where: eq(sender.col('enabled'), true),
					money: { unit: 'minor' }
				}),
				received: measure.sum(transfer.col('amountMinor'), {
					label: 'Received',
					where: eq(recipient.col('enabled'), true),
					money: { unit: 'minor' }
				})
			},
			dimensions: {}
		})
		const common = { tenantId: 't', recipientId: 'a', amountMinor: 100 }
		const analytics = createAnalytics({
			datasets: [transfers],
			sources: {
				main: rowSource({
					tables: {
						accounts: () => [
							{ id: 'a', enabled: true },
							{ id: 'b', enabled: false }
						],
						transfers: () => [
							{ ...common, senderId: 'a', currency: 'EUR' },
							{ ...common, senderId: 'b', currency: 'DKK' }
						]
					}
				})
			},
			tenant: () => 't'
		})
		await expect(
			analytics.query(
				{ dataset: 'transfers', measures: ['sent', 'received'] },
				{}
			)
		).rejects.toMatchObject({
			code: 'mixed_currency',
			details: { measure: 'received' }
		})
	})

	test('each currency check refuses with its own message and details', async () => {
		const paid = (tenantId: string, currency: string | null): Payment => ({
			id: `${tenantId}-${currency}`,
			tenantId,
			region: 'north',
			currency,
			amountMinor: 1000,
			feeMinor: 100,
			createdAt: new Date('2026-10-02T10:00:00Z')
		})
		const rows = [
			paid('mixed', 'EUR'),
			paid('mixed', 'DKK'),
			paid('missing', 'USD'),
			paid('missing', null),
			paid('yen', 'JPY')
		]
		const analytics = createAnalytics({
			datasets: [paymentsWithCurrency],
			sources: { db: rowSource({ tables: { payments: () => rows } }) },
			tenant: (ctx: {
				tenant: string
				currency: string | typeof mixedCurrency
			}) => ctx.tenant,
			currency: (ctx) => ctx.currency,
			now: () => NOW
		})
		const refusal = (tenant: string, currency = 'EUR') =>
			analytics
				.query(
					{
						dataset: 'payments',
						measures: ['gross'],
						period: { from: '2026-10-01', to: '2026-10-07' }
					},
					{ tenant, currency }
				)
				.then(
					() => null,
					(error: { code: string; message: string; details: unknown }) => ({
						code: error.code,
						message: error.message,
						details: error.details
					})
				)

		expect(await refusal('mixed', 'DKK')).toEqual({
			code: 'mixed_currency',
			message: 'Measure gross aggregates multiple currencies (DKK, EUR)',
			details: { measure: 'gross', currencies: ['DKK', 'EUR'] }
		})
		expect(await refusal('missing', 'USD')).toEqual({
			code: 'mixed_currency',
			message: 'Measure gross encountered rows with missing currency',
			details: { measure: 'gross', currencies: ['USD'] }
		})
		expect(await refusal('yen')).toEqual({
			code: 'mixed_currency',
			message: 'Measure gross returned currency JPY, expected EUR',
			details: { measure: 'gross', currencies: ['EUR', 'JPY'] }
		})

		const byCurrency = (currency: string | typeof mixedCurrency) =>
			analytics.query(
				{
					dataset: 'payments',
					measures: ['gross'],
					groupBy: ['currency'],
					totals: true,
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				{ tenant: 'mixed', currency }
			)
		await expect(byCurrency('DKK')).rejects.toThrow(
			'Measure gross returned currency EUR, expected DKK'
		)
		const grouped = await byCurrency(mixedCurrency)
		expect(grouped.totals.gross).toBeNull()
		expect(grouped.notes).toContain(
			'Gross spans multiple currencies (DKK, EUR), so totals are omitted.'
		)
	})
})

describe('a currency column', () => {
	const rows: Payment[] = [
		{
			id: 'p1',
			tenantId: 't1',
			region: 'north',
			currency: 'EUR',
			amountMinor: 1000,
			feeMinor: 100,
			createdAt: new Date('2026-10-02T10:00:00Z')
		},
		{
			id: 'p2',
			tenantId: 't1',
			region: 'south',
			currency: 'DKK',
			amountMinor: 5000,
			feeMinor: 250,
			createdAt: new Date('2026-10-03T10:00:00Z')
		},
		{
			id: 'p3',
			tenantId: 't2',
			region: 'west',
			currency: 'USD',
			amountMinor: 2500,
			feeMinor: 50,
			createdAt: new Date('2026-10-02T10:00:00Z')
		},
		{
			id: 'p4',
			tenantId: 't2',
			region: 'west',
			currency: null,
			amountMinor: 100,
			feeMinor: 0,
			createdAt: new Date('2026-10-03T10:00:00Z')
		},
		{
			id: 'p5',
			tenantId: 't3',
			region: 'east',
			currency: 'DKK',
			amountMinor: 3000,
			feeMinor: 100,
			createdAt: new Date('2026-09-25T10:00:00Z')
		},
		{
			id: 'p6',
			tenantId: 't3',
			region: 'east',
			currency: 'EUR',
			amountMinor: 4000,
			feeMinor: 200,
			createdAt: new Date('2026-10-02T10:00:00Z')
		},
		{
			id: 'p7',
			tenantId: 't4',
			region: 'tokyo',
			currency: 'JPY',
			amountMinor: 1500,
			feeMinor: 50,
			createdAt: new Date('2026-10-02T10:00:00Z')
		}
	]

	const analytics = createAnalytics({
		datasets: [paymentsWithCurrency],
		sources: { db: rowSource({ tables: { payments: () => rows } }) },
		tenant: (ctx: { tenant: string | typeof allTenants }) => ctx.tenant,
		now: () => NOW
	})
	const t1 = { tenant: 't1' }
	const grossByCurrency = () =>
		analytics.query(
			{
				dataset: 'payments',
				measures: ['gross', 'net'],
				groupBy: ['currency'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			t1
		)

	test('a mixed-currency refusal is a 400', async () => {
		const error = await analytics
			.query(
				{
					dataset: 'payments',
					measures: ['gross'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				t1
			)
			.catch((caught: unknown) => caught)

		expect(isAnalyticsError(error, 'mixed_currency')).toBe(true)
		expect(toHttpError(error as never).status).toBe(400)
	})

	test('a measure filtered to one currency adds up, in that currency', async () => {
		const filtered = await analytics.query(
			{
				dataset: 'payments',
				measures: ['eurGross'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ tenant: 't1' }
		)
		expect(Number(filtered.totals.eurGross)).toBe(1000)
		expect(filtered.fields.measures[0]?.money).toEqual({
			unit: 'minor',
			currency: 'EUR',
			minorUnits: 2
		})
	})

	test('a comparison whose periods are in different currencies is refused', async () => {
		await expect(
			analytics.query(
				{
					dataset: 'payments',
					measures: ['gross'],
					period: { from: '2026-10-01', to: '2026-10-07' },
					compare: 'previousPeriod'
				},
				{ tenant: 't3' }
			)
		).rejects.toMatchObject({ code: 'mixed_currency' })
	})

	test('grouped by currency, each row is one currency and the totals are left out', async () => {
		const byCurrency = await grossByCurrency()
		expect(byCurrency.rows).toHaveLength(2)
		expect(byCurrency.totals.gross).toBeNull()
		expect(byCurrency.totals.net).toBeNull()
		expect(byCurrency.notes.length).toBeGreaterThan(0)
		expect(byCurrency.fields.measures[0]?.money).toEqual({
			unit: 'minor',
			currency: null,
			minorUnits: null
		})
	})

	test('a presenter keeps minor units when the currencies differ', async () => {
		const byCurrency = await grossByCurrency()
		const multiDist = presentDistribution(byCurrency, {
			by: 'currency',
			measure: 'gross'
		})
		expect(multiDist.money).toEqual({
			currency: null,
			minorUnits: null,
			unit: 'minor'
		})
		expect(multiDist.total).toBe(6000)
	})

	test('presenters scale one currency by its minor units', async () => {
		const jpy = await analytics.query(
			{
				dataset: 'payments',
				measures: ['gross', 'net'],
				groupBy: ['day'],
				period: { from: '2026-10-01', to: '2026-10-03' }
			},
			{ tenant: 't4' }
		)
		expect(jpy.fields.measures[0]?.money).toEqual({
			unit: 'minor',
			currency: 'JPY',
			minorUnits: 0
		})
		const jpyKpi = presentKpi(jpy, 'gross')
		expect(jpyKpi.value).toBe(1500)
		expect(jpyKpi.money).toEqual({
			currency: 'JPY',
			minorUnits: 0,
			unit: 'major'
		})

		const eurGrouped = await analytics.query(
			{
				dataset: 'payments',
				measures: ['eurGross'],
				groupBy: ['day', 'region'],
				period: { from: '2026-10-01', to: '2026-10-03' }
			},
			{ tenant: 't1' }
		)
		const eurKpiMajor = presentKpi(eurGrouped)
		expect(eurKpiMajor.value).toBe(10)
		expect(eurKpiMajor.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'major'
		})
		expect(MetricOutputSchema.safeParse(eurKpiMajor).success).toBe(true)

		const eurKpiMinor = presentKpi(eurGrouped, { scale: 'minor' })
		expect(eurKpiMinor.value).toBe(1000)
		expect(eurKpiMinor.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'minor'
		})

		const eurTs = presentTimeseries(eurGrouped, {
			bucket: 'day',
			measure: 'eurGross'
		})
		expect(eurTs.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'major'
		})
		expect(eurTs.series[0]?.points[1]?.value).toBe(10)

		const eurLeader = presentLeaderboard(eurGrouped, {
			by: 'region',
			measure: 'eurGross'
		})
		expect(eurLeader.items[0]?.value).toBe(10)
		expect(eurLeader.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'major'
		})

		const eurPivot = presentPivot(eurGrouped, {
			rows: 'region',
			columns: 'day',
			measure: 'eurGross'
		})
		expect(eurPivot.values[0]?.[0]).toBe(10)
		expect(eurPivot.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'major'
		})

		const eurTable = presentTable(eurGrouped)
		expect(eurTable.rows[0]?.eurGross).toBe(10)
		expect(eurTable.columns.find((c) => c.key === 'eurGross')?.money).toEqual({
			currency: 'EUR',
			minorUnits: 2,
			unit: 'major'
		})
		expect(MetricOutputSchema.safeParse(eurTable).success).toBe(true)
	})
})

describe('money without a currency column', () => {
	const rows: Payment[] = [
		{
			id: 'p1',
			tenantId: 't1',
			region: 'north',
			currency: 'CUSTOM',
			amountMinor: 123456,
			feeMinor: 0,
			createdAt: new Date('2026-10-02T10:00:00Z')
		}
	]
	const store = new Map<string, unknown>()
	const analytics = createAnalytics({
		datasets: [paymentsNoCurrencyCol],
		sources: { db: rowSource({ tables: { payments: () => rows } }) },
		tenant: () => 't1',
		currency: (ctx: { cur: unknown }) => ctx.cur as never,
		minorUnits: { CUSTOM: 4 },
		cache: {
			get: (k) => store.get(k),
			set: (k, v) => {
				store.set(k, v)
			}
		},
		now: () => NOW
	})

	const gross = (cur: unknown) =>
		analytics.query(
			{
				dataset: 'payments_static',
				measures: ['gross'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			{ cur }
		)

	test('a currency hook that names no single currency is refused', async () => {
		for (const bad of [
			null,
			undefined,
			'',
			[],
			['USD', 'EUR'],
			mixedCurrency
		]) {
			await expect(gross(bad)).rejects.toMatchObject({ code: 'mixed_currency' })
		}
	})

	test('minorUnits names the decimals of a custom currency, kept through the cache', async () => {
		const first = await gross('CUSTOM')
		expect(first.fields.measures[0]?.money).toEqual({
			unit: 'minor',
			currency: 'CUSTOM',
			minorUnits: 4
		})
		expect(presentKpi(first).value).toBeCloseTo(12.3456, 6)
		expect((await gross('CUSTOM')).fields).toEqual(first.fields)
		expect((await gross('USD')).fields.measures[0]?.money).toEqual({
			unit: 'minor',
			currency: 'USD',
			minorUnits: 2
		})
	})

	test('queries of a batch keep their currency checks', async () => {
		const withCol = createAnalytics({
			datasets: [paymentsWithCurrency],
			sources: { db: rowSource({ tables: { payments: () => rows } }) },
			tenant: () => 't1',
			minorUnits: { CUSTOM: 4 },
			now: () => NOW
		})
		const batchRes = await queryBatch(
			withCol,
			{
				a: {
					dataset: 'payments',
					measures: ['gross'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				b: {
					dataset: 'payments',
					measures: ['fees'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				}
			},
			{}
		)
		expect(batchRes.results.a?.fields.measures[0]?.money?.currency).toBe(
			'CUSTOM'
		)
		expect(batchRes.results.b?.fields.measures[0]?.money?.minorUnits).toBe(4)
	})

	test('a metric cache keeps each currency apart', async () => {
		const defineM = metricDefiner<typeof analytics>()
		let resolveCalls = 0
		const mStore = new Map<string, unknown>()
		const revMetric = defineM({
			key: 'rev',
			description: 'Revenue',
			kind: 'kpi',
			resolve: ({ ctx }) => {
				resolveCalls++
				return { kind: 'kpi', value: ctx.cur === 'USD' ? 1 : 2 }
			}
		})
		const registry = createMetricRegistry({
			analytics,
			metrics: [revMetric],
			cache: {
				get: (k) => mStore.get(k),
				set: (k, v) => {
					mStore.set(k, v)
				}
			}
		})
		const r1 = await registry.one(
			'rev',
			{ period: { from: '2026-10-01', to: '2026-10-07' } },
			{ cur: 'USD' }
		)
		const r2 = await registry.one(
			'rev',
			{ period: { from: '2026-10-01', to: '2026-10-07' } },
			{ cur: 'EUR' }
		)
		expect(r1.current.value).toBe(1)
		expect(r2.current.value).toBe(2)
		expect(resolveCalls).toBe(2)
	})
})
