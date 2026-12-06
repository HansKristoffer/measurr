import { describe, expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import {
	type AnalyticsQueryEvent,
	allRows,
	allTenants,
	createAnalytics,
	defineDataset,
	defineRollup,
	eq,
	gte,
	mapColumn,
	measure,
	minutesAgo,
	mixedCurrency,
	rowColumn,
	table,
	withRollups
} from './index.js'
import { rowSource } from './rows.js'
import {
	assertDatasetContract,
	assertRollupParity,
	checkRollupParity
} from './testing.js'

type EventRow = {
	id: string
	tenantId: string
	status: 'paid' | 'refunded'
	regionId: string
	regionName: string
	currency: string
	amountMinor: number
	isTest: boolean
	createdAt: Date
}

type HourlyRollupRow = {
	tenantId: string
	bucketHour: Date
	status: 'paid' | 'refunded'
	regionId: string
	regionName: string
	currency: string
	eventCount: number
	paidCount: number
	amountSum: number
	amountMin: number
	amountMax: number
}

type DailyDateRollupRow = {
	tenantId: string
	bucketDate: string
	status: 'paid' | 'refunded'
	regionId: string
	regionName: string
	currency: string
	isTest: boolean
	eventCount: number
	paidCount: number
	amountSum: number
	amountMin: number
	amountMax: number
}

type MonthlyRollupRow = {
	tenantId: string
	bucketMonth: Date
	status: 'paid' | 'refunded'
	currency: string
	eventCount: number
	paidCount: number
	amountSum: number
	amountMin: number
	amountMax: number
}

const ev = table<EventRow>('events')
const rHourly = table<HourlyRollupRow>('events_hourly')
const rDaily = table<DailyDateRollupRow>('events_daily')
const rMonthly = table<MonthlyRollupRow>('events_monthly')

const baseEvents = defineDataset({
	key: 'events',
	label: 'Events',
	description: 'Transactional events.',
	from: ev,
	tenantColumn: ev.col('tenantId'),
	currencyColumn: ev.col('currency'),
	scope: eq(ev.col('isTest'), false),
	time: {
		created: { column: ev.col('createdAt'), label: 'Created' }
	},
	measures: {
		count: measure.count({ label: 'Events' }),
		uniqueIds: measure.countDistinct(ev.col('id'), { label: 'Unique IDs' }),
		revenue: measure.sum(ev.col('amountMinor'), {
			label: 'Revenue',
			money: { unit: 'minor' }
		}),
		avgAmount: measure.avg(ev.col('amountMinor'), { label: 'Avg amount' }),
		minAmount: measure.min(ev.col('amountMinor'), { label: 'Min amount' }),
		maxAmount: measure.max(ev.col('amountMinor'), { label: 'Max amount' }),
		paidShare: measure.share({
			label: 'Paid share',
			numerator: eq(ev.col('status'), 'paid')
		})
	},
	dimensions: (d) => ({
		status: d.enum(ev.col('status'), {
			label: 'Status',
			labels: { paid: 'Paid', refunded: 'Refunded' }
		}),
		region: d.relation({
			label: 'Region',
			key: ev.col('regionId'),
			name: ev.col('regionName')
		}),
		hour: d.timeBucket('created', 'hour'),
		day: d.timeBucket('created', 'day'),
		week: d.timeBucket('created', 'week'),
		month: d.timeBucket('created', 'month'),
		weekday: d.timePart('created', 'isodow'),
		hourOfDay: d.timePart('created', 'hour')
	}),
	rows: {
		key: ev.col('id'),
		columns: {
			id: rowColumn(ev.col('id'), { label: 'ID' }),
			status: rowColumn(ev.col('status'), { label: 'Status' }),
			amountMinor: rowColumn(ev.col('amountMinor'), {
				label: 'Amount',
				money: { unit: 'minor' }
			})
		},
		defaultSort: [{ by: 'id', direction: 'asc' }]
	}
})

// Seed raw events spanning Jan 2025 and Feb 2025 (UTC).
const seedEvents: EventRow[] = [
	{
		id: 'e1',
		tenantId: 't1',
		status: 'paid',
		regionId: 'r1',
		regionName: 'North',
		currency: 'EUR',
		amountMinor: 1000,
		isTest: false,
		createdAt: new Date('2025-01-05T10:15:00Z')
	},
	{
		id: 'e2',
		tenantId: 't1',
		status: 'paid',
		regionId: 'r1',
		regionName: 'North',
		currency: 'EUR',
		amountMinor: 3000,
		isTest: false,
		createdAt: new Date('2025-01-05T10:45:00Z')
	},
	{
		id: 'e3',
		tenantId: 't1',
		status: 'refunded',
		regionId: 'r2',
		regionName: 'South',
		currency: 'EUR',
		amountMinor: 500,
		isTest: false,
		createdAt: new Date('2025-01-20T14:00:00Z')
	},
	{
		id: 'e4',
		tenantId: 't1',
		status: 'paid',
		regionId: 'r2',
		regionName: 'South',
		currency: 'EUR',
		amountMinor: 2000,
		isTest: false,
		createdAt: new Date('2025-02-10T08:30:00Z')
	},
	{
		id: 'e-test',
		tenantId: 't1',
		status: 'paid',
		regionId: 'r1',
		regionName: 'North',
		currency: 'EUR',
		amountMinor: 99999,
		isTest: true,
		createdAt: new Date('2025-01-05T10:20:00Z')
	},
	{
		id: 'e-t2',
		tenantId: 't2',
		status: 'paid',
		regionId: 'r1',
		regionName: 'North',
		currency: 'USD',
		amountMinor: 700,
		isTest: false,
		createdAt: new Date('2025-01-10T12:00:00Z')
	}
]

function buildHourlyRollupRows(rows: EventRow[]): HourlyRollupRow[] {
	const map = new Map<string, HourlyRollupRow>()
	for (const r of rows) {
		if (r.isTest) continue
		const bucket = new Date(
			Date.UTC(
				r.createdAt.getUTCFullYear(),
				r.createdAt.getUTCMonth(),
				r.createdAt.getUTCDate(),
				r.createdAt.getUTCHours()
			)
		)
		const key = `${r.tenantId}|${bucket.toISOString()}|${r.status}|${r.regionId}|${r.currency}`
		const existing = map.get(key)
		if (!existing) {
			map.set(key, {
				tenantId: r.tenantId,
				bucketHour: bucket,
				status: r.status,
				regionId: r.regionId,
				regionName: r.regionName,
				currency: r.currency,
				eventCount: 1,
				paidCount: r.status === 'paid' ? 1 : 0,
				amountSum: r.amountMinor,
				amountMin: r.amountMinor,
				amountMax: r.amountMinor
			})
		} else {
			existing.eventCount += 1
			existing.paidCount += r.status === 'paid' ? 1 : 0
			existing.amountSum += r.amountMinor
			existing.amountMin = Math.min(existing.amountMin, r.amountMinor)
			existing.amountMax = Math.max(existing.amountMax, r.amountMinor)
		}
	}
	return [...map.values()]
}

function buildDailyDateRollupRows(rows: EventRow[]): DailyDateRollupRow[] {
	// Intentionally includes isTest=true rows to test `preScoped: false` re-applying dataset.scope!
	const map = new Map<string, DailyDateRollupRow>()
	for (const r of rows) {
		const bucketDate = r.createdAt.toISOString().slice(0, 10)
		const key = `${r.tenantId}|${bucketDate}|${r.status}|${r.regionId}|${r.currency}|${r.isTest}`
		const existing = map.get(key)
		if (!existing) {
			map.set(key, {
				tenantId: r.tenantId,
				bucketDate,
				status: r.status,
				regionId: r.regionId,
				regionName: r.regionName,
				currency: r.currency,
				isTest: r.isTest,
				eventCount: 1,
				paidCount: r.status === 'paid' ? 1 : 0,
				amountSum: r.amountMinor,
				amountMin: r.amountMinor,
				amountMax: r.amountMinor
			})
		} else {
			existing.eventCount += 1
			existing.paidCount += r.status === 'paid' ? 1 : 0
			existing.amountSum += r.amountMinor
			existing.amountMin = Math.min(existing.amountMin, r.amountMinor)
			existing.amountMax = Math.max(existing.amountMax, r.amountMinor)
		}
	}
	return [...map.values()]
}

function buildMonthlyRollupRows(rows: EventRow[]): MonthlyRollupRow[] {
	const map = new Map<string, MonthlyRollupRow>()
	for (const r of rows) {
		if (r.isTest) continue
		const bucket = new Date(
			Date.UTC(r.createdAt.getUTCFullYear(), r.createdAt.getUTCMonth(), 1)
		)
		const key = `${r.tenantId}|${bucket.toISOString()}|${r.status}|${r.currency}`
		const existing = map.get(key)
		if (!existing) {
			map.set(key, {
				tenantId: r.tenantId,
				bucketMonth: bucket,
				status: r.status,
				currency: r.currency,
				eventCount: 1,
				paidCount: r.status === 'paid' ? 1 : 0,
				amountSum: r.amountMinor,
				amountMin: r.amountMinor,
				amountMax: r.amountMinor
			})
		} else {
			existing.eventCount += 1
			existing.paidCount += r.status === 'paid' ? 1 : 0
			existing.amountSum += r.amountMinor
			existing.amountMin = Math.min(existing.amountMin, r.amountMinor)
			existing.amountMax = Math.max(existing.amountMax, r.amountMinor)
		}
	}
	return [...map.values()]
}

const hourlyRollup = defineRollup(baseEvents, {
	key: 'hourly',
	from: rHourly,
	tenantColumn: rHourly.col('tenantId'),
	time: {
		field: 'created',
		grain: 'hour',
		column: rHourly.col('bucketHour'),
		timezone: 'UTC'
	},
	preScoped: true,
	dimensions: {
		status: rHourly.col('status'),
		region: { key: rHourly.col('regionId'), name: rHourly.col('regionName') }
	},
	measures: {
		count: rHourly.col('eventCount'),
		revenue: rHourly.col('amountSum'),
		avgAmount: {
			sum: rHourly.col('amountSum'),
			count: rHourly.col('eventCount')
		},
		minAmount: rHourly.col('amountMin'),
		maxAmount: rHourly.col('amountMax'),
		paidShare: {
			numerator: rHourly.col('paidCount'),
			denominator: rHourly.col('eventCount')
		}
	},
	columns: [mapColumn(ev.col('currency'), rHourly.col('currency'))]
})

const dailyRollup = defineRollup(baseEvents, {
	key: 'daily_date',
	from: rDaily,
	tenantColumn: rDaily.col('tenantId'),
	time: {
		field: 'created',
		grain: 'day',
		column: rDaily.col('bucketDate'),
		columnType: 'date',
		timezone: 'UTC'
	},
	preScoped: false,
	dimensions: {
		status: rDaily.col('status'),
		region: { key: rDaily.col('regionId'), name: rDaily.col('regionName') }
	},
	measures: {
		count: rDaily.col('eventCount'),
		revenue: rDaily.col('amountSum'),
		avgAmount: {
			sum: rDaily.col('amountSum'),
			count: rDaily.col('eventCount')
		},
		minAmount: rDaily.col('amountMin'),
		maxAmount: rDaily.col('amountMax'),
		paidShare: {
			numerator: rDaily.col('paidCount'),
			denominator: rDaily.col('eventCount')
		}
	},
	columns: [
		mapColumn(ev.col('currency'), rDaily.col('currency')),
		mapColumn(ev.col('isTest'), rDaily.col('isTest'))
	]
})

const monthlyRollup = defineRollup(baseEvents, {
	key: 'monthly',
	from: rMonthly,
	tenantColumn: rMonthly.col('tenantId'),
	time: {
		field: 'created',
		grain: 'month',
		column: rMonthly.col('bucketMonth'),
		timezone: 'UTC'
	},
	preScoped: true,
	dimensions: {
		status: rMonthly.col('status')
	},
	measures: {
		count: rMonthly.col('eventCount'),
		revenue: rMonthly.col('amountSum'),
		avgAmount: {
			sum: rMonthly.col('amountSum'),
			count: rMonthly.col('eventCount')
		},
		minAmount: rMonthly.col('amountMin'),
		maxAmount: rMonthly.col('amountMax'),
		paidShare: {
			numerator: rMonthly.col('paidCount'),
			denominator: rMonthly.col('eventCount')
		}
	},
	columns: [mapColumn(ev.col('currency'), rMonthly.col('currency'))]
})

const eventsWithRollups = withRollups(baseEvents, [
	hourlyRollup,
	dailyRollup,
	monthlyRollup
])

function makeSource(overrideMonthly?: MonthlyRollupRow[]) {
	const hourlyRows = buildHourlyRollupRows(seedEvents)
	const dailyRows = buildDailyDateRollupRows(seedEvents)
	const monthlyRows = overrideMonthly ?? buildMonthlyRollupRows(seedEvents)
	return rowSource({
		tables: {
			events: () => seedEvents,
			events_hourly: () => hourlyRows,
			events_daily: () => dailyRows,
			events_monthly: () => monthlyRows
		}
	})
}

type Ctx = {
	tenant: string | typeof allTenants
	timezone?: string
	scope?: 'all' | 'r1' | 'recent'
}

describe('declarative rollups', () => {
	test('routes by period alignment, coarsest grain, priority, and async eligible', async () => {
		const routed: (string | undefined)[] = []
		const analytics = createAnalytics({
			datasets: [eventsWithRollups],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: (ctx) => ctx.timezone ?? 'UTC',
			now: () => new Date('2025-03-01T00:00:00Z'),
			onQuery: (e: AnalyticsQueryEvent) => routed.push(e.rollup)
		})

		// Full calendar month (Jan 1..Jan 31) with only status -> picks coarsest eligible rollup: monthly
		const janRes = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue', 'avgAmount', 'paidShare'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('monthly')
		expect(janRes.totals.count).toBe(3)
		expect(Number(janRes.totals.revenue)).toBe(4500)
		expect(janRes.totals.avgAmount).toBe(1500)
		expect(janRes.totals.paidShare).toBeCloseTo(2 / 3, 9)

		// Unaligned mid-month period (Jan 15..Feb 14) MUST NOT hit monthly -> falls back to daily_date
		const midMonth = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue'],
				period: { from: '2025-01-15', to: '2025-02-14' }
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('daily_date')
		expect(midMonth.totals.count).toBe(2) // e3 (Jan 20) + e4 (Feb 10)
		expect(Number(midMonth.totals.revenue)).toBe(2500)

		// Mid-month time filter on day disqualifies monthly even when period is Jan 1..Jan 31
		const filteredMid = await analytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' },
				filters: [{ dimension: 'day', op: 'gte', value: '2025-01-15' }]
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('daily_date')
		expect(filteredMid.totals.count).toBe(1) // e3 only

		// Grouping by region (absent from monthly) -> picks daily_date
		const byRegion = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue'],
				groupBy: ['region'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('daily_date')
		expect(byRegion.totals.count).toBe(3)

		// Grouping by hourOfDay -> only hourly can serve it
		const byHour = await analytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				groupBy: ['hourOfDay'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('hourly')
		expect(byHour.totals.count).toBe(3)

		// Unmapped countDistinct measure -> falls back to base table (rollup: undefined)
		const distinct = await analytics.query(
			{
				dataset: 'events',
				measures: ['uniqueIds'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBeUndefined()
		expect(distinct.totals.uniqueIds).toBe(3)

		// Empty tenant returns count: 0 (coalesce(SUM, 0)), never null!
		const emptyTenant = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue', 'avgAmount'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 'nobody' }
		)
		expect(routed.at(-1)).toBe('monthly')
		expect(emptyTenant.totals.count).toBe(0)
		expect(emptyTenant.totals.revenue).toBeNull()
		expect(emptyTenant.totals.avgAmount).toBeNull()

		// Priority override and async eligible check
		let allowPriority = true
		const preferredDaily = defineRollup(baseEvents, {
			key: 'daily_priority',
			from: rDaily,
			tenantColumn: rDaily.col('tenantId'),
			time: {
				field: 'created',
				grain: 'day',
				column: rDaily.col('bucketDate'),
				columnType: 'date',
				timezone: 'UTC'
			},
			preScoped: false,
			priority: 10,
			eligible: async () => allowPriority,
			dimensions: { status: rDaily.col('status') },
			measures: { count: rDaily.col('eventCount') },
			columns: [mapColumn(ev.col('isTest'), rDaily.col('isTest'))]
		})
		const prioDs = withRollups(baseEvents, [monthlyRollup, preferredDaily])
		const prioRouted: (string | undefined)[] = []
		const prioAnalytics = createAnalytics({
			datasets: [prioDs],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: () => 'UTC',
			onQuery: (e) => prioRouted.push(e.rollup)
		})
		await prioAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(prioRouted.at(-1)).toBe('daily_priority')

		allowPriority = false
		await prioAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(prioRouted.at(-1)).toBe('monthly')
	})

	test('a week rollup serves weeks but never months, which weeks do not nest in', async () => {
		type WeeklyRow = { tenantId: string; bucketWeek: Date; eventCount: number }
		const rWeekly = table<WeeklyRow>('events_weekly')
		const weeklyRollup = defineRollup(baseEvents, {
			key: 'weekly',
			from: rWeekly,
			tenantColumn: rWeekly.col('tenantId'),
			time: {
				field: 'created',
				grain: 'week',
				column: rWeekly.col('bucketWeek'),
				timezone: 'UTC'
			},
			preScoped: true,
			dimensions: {},
			measures: { count: rWeekly.col('eventCount') }
		})
		// The week of Mon 2025-01-27 holds one event in January and one in February.
		const events: EventRow[] = [
			{
				...(seedEvents[0] as EventRow),
				createdAt: new Date('2025-01-28T10:00:00Z')
			},
			{
				...(seedEvents[1] as EventRow),
				createdAt: new Date('2025-02-01T10:00:00Z')
			}
		]
		const weeks: WeeklyRow[] = [
			{
				tenantId: 't1',
				bucketWeek: new Date('2025-01-27T00:00:00Z'),
				eventCount: 2
			}
		]
		const routed: (string | undefined)[] = []
		const analytics = createAnalytics({
			datasets: [withRollups(baseEvents, [weeklyRollup])],
			sources: {
				db: rowSource({
					tables: { events: () => events, events_weekly: () => weeks }
				})
			},
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: () => 'UTC',
			onQuery: (e) => routed.push(e.rollup)
		})
		const period = { from: '2025-01-27', to: '2025-02-09' } as const

		const byWeek = await analytics.query(
			{ dataset: 'events', measures: ['count'], groupBy: ['week'], period },
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBe('weekly')
		expect(byWeek.totals.count).toBe(2)

		const byMonth = await analytics.query(
			{ dataset: 'events', measures: ['count'], groupBy: ['month'], period },
			{ tenant: 't1' }
		)
		expect(routed.at(-1)).toBeUndefined()
		expect(byMonth.rows.map((row) => [row.month.key, row.count])).toEqual([
			['2025-01-01', 1],
			['2025-02-01', 1]
		])
	})

	test('enforces timezone soundness: whole-hour offsets, half-hour rejection, and per-tenant date timezone', async () => {
		const routed: (string | undefined)[] = []
		const analytics = createAnalytics({
			datasets: [eventsWithRollups],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: (ctx) => ctx.timezone ?? 'UTC',
			onQuery: (e) => routed.push(e.rollup)
		})

		// Europe/Copenhagen (+01:00 in Jan) has whole-hour offsets -> hourly UTC rollup IS eligible!
		const cph = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', timezone: 'Europe/Copenhagen' }
		)
		expect(routed.at(-1)).toBe('hourly')
		expect(cph.totals.count).toBe(3)

		// Asia/Kolkata (+05:30) does NOT have whole-hour offsets -> falls back to base table!
		const kolkata = await analytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', timezone: 'Asia/Kolkata' }
		)
		expect(routed.at(-1)).toBeUndefined()
		expect(kolkata.totals.count).toBe(3)

		// All-time (period: null) in non-UTC zone -> cannot verify offsets over unbounded time -> base table!
		await analytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { all: true }
			},
			{ tenant: 't1', timezone: 'Europe/Copenhagen' }
		)
		expect(routed.at(-1)).toBeUndefined()

		// Hourly rollup stored in Asia/Kolkata queried in UTC MUST also be rejected (both zones checked!)
		const kolkataHourly = defineRollup(baseEvents, {
			key: 'hourly_kolkata',
			from: rHourly,
			tenantColumn: rHourly.col('tenantId'),
			time: {
				field: 'created',
				grain: 'hour',
				column: rHourly.col('bucketHour'),
				timezone: 'Asia/Kolkata'
			},
			preScoped: true,
			dimensions: {},
			measures: { count: rHourly.col('eventCount') }
		})
		const kRouted: (string | undefined)[] = []
		const kAnalytics = createAnalytics({
			datasets: [withRollups(baseEvents, [kolkataHourly])],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: (ctx) => ctx.timezone ?? 'UTC',
			onQuery: (e) => kRouted.push(e.rollup)
		})
		await kAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', timezone: 'UTC' }
		)
		expect(kRouted.at(-1)).toBeUndefined()

		// Per-tenant timezone resolver on date rollup requires exact match and rejects allTenants
		const tenantTzRollup = defineRollup(baseEvents, {
			key: 'daily_per_tenant',
			from: rDaily,
			tenantColumn: rDaily.col('tenantId'),
			time: {
				field: 'created',
				grain: 'day',
				column: rDaily.col('bucketDate'),
				columnType: 'date',
				timezone: async (tenantId) =>
					tenantId === 't1' ? 'Europe/Copenhagen' : 'America/New_York'
			},
			preScoped: false,
			dimensions: {},
			measures: { count: rDaily.col('eventCount') },
			columns: [mapColumn(ev.col('isTest'), rDaily.col('isTest'))]
		})
		const tRouted: (string | undefined)[] = []
		const tAnalytics = createAnalytics({
			datasets: [withRollups(baseEvents, [tenantTzRollup])],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: (ctx) => ctx.timezone ?? 'UTC',
			onQuery: (e) => tRouted.push(e.rollup)
		})

		// Matching timezone -> hits rollup
		await tAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', timezone: 'Europe/Copenhagen' }
		)
		expect(tRouted.at(-1)).toBe('daily_per_tenant')

		// Mismatched caller timezone -> rejects rollup
		await tAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', timezone: 'UTC' }
		)
		expect(tRouted.at(-1)).toBeUndefined()

		// allTenants -> rejects per-tenant timezone rollup
		await tAnalytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: allTenants, timezone: 'Europe/Copenhagen' }
		)
		expect(tRouted.at(-1)).toBeUndefined()
	})

	test('rewrites rowScope onto rollups, rejects minutesAgo, partitions BatchPlanner, and never routes analytics.rows', async () => {
		const routed: (string | undefined)[] = []
		const analytics = createAnalytics({
			datasets: [eventsWithRollups],
			sources: { db: makeSource() },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: () => 'UTC',
			rowScope: (_ds, ctx) => {
				if (ctx.scope === 'r1') return eq(ev.col('regionId'), 'r1')
				if (ctx.scope === 'recent')
					return gte(ev.col('createdAt'), minutesAgo(60))
				return allRows
			},
			onQuery: (e) => routed.push(e.rollup)
		})

		// rowScope on regionId: monthly lacks regionId so it skips monthly and routes to daily_date!
		const r1Res = await analytics.query(
			{
				dataset: 'events',
				measures: ['count', 'revenue'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', scope: 'r1' }
		)
		expect(routed.at(-1)).toBe('daily_date')
		expect(r1Res.totals.count).toBe(2) // e1 + e2 (excludes test row and r2!)
		expect(Number(r1Res.totals.revenue)).toBe(4000)

		// rowScope using minutesAgo -> falls back to base table
		await analytics.query(
			{
				dataset: 'events',
				measures: ['count'],
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1', scope: 'recent' }
		)
		expect(routed.at(-1)).toBeUndefined()

		// BatchPlanner partitions rollup queries separately from base-table queries,
		// and coalesces two queries on the same rollup into 1 statement!
		const pgAnalytics = createAnalytics({
			datasets: [eventsWithRollups],
			sources: { db: { dialect: postgresDialect(), execute: async () => [] } },
			tenant: (ctx: Ctx) => ctx.tenant,
			timezone: () => 'UTC',
			rowScope: () => allRows
		})
		const batchStmts = await pgAnalytics.explainBatch(
			[
				{
					dataset: 'events',
					measures: ['count'],
					period: { from: '2025-01-01', to: '2025-01-31' }
				},
				{
					dataset: 'events',
					measures: ['revenue'],
					period: { from: '2025-01-01', to: '2025-01-31' }
				},
				{
					dataset: 'events',
					measures: ['uniqueIds'],
					period: { from: '2025-01-01', to: '2025-01-31' }
				}
			],
			{ tenant: 't1' }
		)
		// Queries 1 + 2 coalesce on monthly rollup; Query 3 runs solo on base table -> 2 statements!
		expect(batchStmts.length).toBe(2)
		const monthlyStmt = batchStmts.find((s) => s.rollup === 'monthly')
		const baseStmt = batchStmts.find((s) => s.rollup === undefined)
		expect(monthlyStmt?.text).toContain('"events_monthly"')
		expect(baseStmt?.text).toContain('"events"')

		// analytics.rows NEVER routes to a rollup
		const rowsStmts = await pgAnalytics.explainRows(
			{
				dataset: 'events',
				period: { from: '2025-01-01', to: '2025-01-31' }
			},
			{ tenant: 't1' }
		)
		expect(rowsStmts[0]?.text).toContain('"events"')
		expect(rowsStmts[0]?.text).not.toContain('events_monthly')
		expect(rowsStmts[0]?.text).not.toContain('events_daily')
	})

	test('assertRollupParity and assertDatasetContract verify parity and catch rollup drift', async () => {
		const report = await assertRollupParity({
			dataset: eventsWithRollups,
			source: makeSource(),
			tenant: 't1',
			timezone: 'UTC',
			period: { from: '2025-01-01', to: '2025-02-28' },
			now: () => new Date('2025-03-01T00:00:00Z'),
			currency: mixedCurrency
		})
		expect(report.ok).toBe(true)
		expect(report.checks.length).toBeGreaterThan(5)

		// assertDatasetContract automatically includes rollup parity checks!
		const contract = await assertDatasetContract({
			dataset: eventsWithRollups,
			source: makeSource(),
			tenant: 't1',
			timezone: 'UTC',
			period: { from: '2025-01-01', to: '2025-02-28' },
			now: () => new Date('2025-03-01T00:00:00Z'),
			currency: mixedCurrency
		})
		expect(contract.ok).toBe(true)
		expect(
			contract.checks.some((c) => c.name.startsWith('rollup monthly:'))
		).toBe(true)

		// Corrupted monthly rollup row is caught by checkRollupParity!
		const driftedMonthly = buildMonthlyRollupRows(seedEvents).map((row) => ({
			...row,
			amountSum: row.amountSum + 1
		}))
		const badReport = await checkRollupParity({
			dataset: eventsWithRollups,
			source: makeSource(driftedMonthly),
			tenant: 't1',
			timezone: 'UTC',
			period: { from: '2025-01-01', to: '2025-02-28' },
			now: () => new Date('2025-03-01T00:00:00Z'),
			currency: mixedCurrency
		})
		expect(badReport.ok).toBe(false)
		expect(
			badReport.checks.some(
				(c) =>
					!c.ok && c.name.includes('monthly') && c.message?.includes('revenue')
			)
		).toBe(true)
	})
})
