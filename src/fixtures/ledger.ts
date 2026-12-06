/**
 * A money ledger with hourly, daily and monthly rollups. Tenant t1 holds a test entry the scope
 * drops; `mix` books two currencies and `nullcur` one without a currency, so money measures refuse
 * to add them up; t3 has an entry without a status.
 */
import {
	defineDataset,
	defineRollup,
	eq,
	mapColumn,
	measure,
	rowColumn,
	type Expr,
	table,
	withRollups
} from '../index.js'

export type LedgerEntry = {
	id: string
	tenantId: string
	status: 'paid' | 'refunded' | null
	regionId: string
	regionName: string
	currency: string | null
	amountMinor: number
	note: string | null
	isTest: boolean
	createdAt: Date
}

type Sums = {
	eventCount: number
	paidCount: number
	amountSum: number
	amountMin: number
	amountMax: number
}

type Group = Pick<LedgerEntry, 'tenantId' | 'status' | 'currency'>
type Placed = Group & Pick<LedgerEntry, 'regionId' | 'regionName'>
export type LedgerHourly = Placed & Sums & { bucketHour: Date }
/** Keeps test entries: the daily rollup is not pre-scoped. */
export type LedgerDaily = Placed &
	Sums & { bucketDate: string; isTest: boolean }
export type LedgerMonthly = Group & Sums & { bucketMonth: Date }

/** The tables, for rollups and row scopes over them: a column belongs to its table object. */
export const entry = table<LedgerEntry>('ledger')
export const hourly = table<LedgerHourly>('ledger_hourly')
export const daily = table<LedgerDaily>('ledger_daily')
const monthly = table<LedgerMonthly>('ledger_monthly')

export const baseLedger = defineDataset({
	key: 'ledger',
	label: 'Ledger',
	description: 'One row per ledger entry. Test entries are excluded.',
	from: entry,
	tenantColumn: entry.col('tenantId'),
	currencyColumn: entry.col('currency'),
	scope: eq(entry.col('isTest'), false),
	time: { created: { column: entry.col('createdAt'), label: 'Created' } },
	measures: {
		count: measure.count({ label: 'Entries' }),
		uniqueIds: measure.countDistinct(entry.col('id'), { label: 'Unique IDs' }),
		revenue: measure.sum(entry.col('amountMinor'), {
			label: 'Revenue',
			money: { unit: 'minor' }
		}),
		eurRevenue: measure.sum(entry.col('amountMinor'), {
			label: 'EUR revenue',
			where: eq(entry.col('currency'), 'EUR'),
			money: { unit: 'minor' }
		}),
		avgAmount: measure.avg(entry.col('amountMinor'), { label: 'Avg amount' }),
		minAmount: measure.min(entry.col('amountMinor'), { label: 'Min amount' }),
		maxAmount: measure.max(entry.col('amountMinor'), { label: 'Max amount' }),
		paidShare: measure.share({
			label: 'Paid share',
			numerator: eq(entry.col('status'), 'paid')
		}),
		revenuePerDay: measure.perDay('revenue', { label: 'Revenue per day' })
	},
	dimensions: (d) => ({
		status: d.enum(entry.col('status'), {
			label: 'Status',
			labels: { paid: 'Paid', refunded: 'Refunded' },
			empty: 'None'
		}),
		region: d.relation({
			label: 'Region',
			key: entry.col('regionId'),
			name: entry.col('regionName')
		}),
		currency: d.relation({
			label: 'Currency',
			key: entry.col('currency'),
			name: entry.col('currency')
		}),
		hour: d.timeBucket('created', 'hour'),
		day: d.timeBucket('created', 'day'),
		week: d.timeBucket('created', 'week'),
		month: d.timeBucket('created', 'month'),
		weekday: d.timePart('created', 'isodow'),
		hourOfDay: d.timePart('created', 'hour')
	}),
	rows: {
		key: entry.col('id'),
		columns: {
			id: rowColumn(entry.col('id'), { label: 'ID' }),
			status: rowColumn(entry.col('status'), { label: 'Status' }),
			amountMinor: rowColumn(entry.col('amountMinor'), {
				label: 'Amount',
				money: { unit: 'minor' }
			}),
			note: rowColumn(entry.col('note'), { label: 'Note', searchable: true })
		},
		defaultSort: [{ by: 'id', direction: 'asc' }]
	}
})

/** Every rollup table holds the same sums, so the measures map onto them alike. */
const sums = (col: (key: keyof Sums) => Expr<'number', number>) => ({
	count: col('eventCount'),
	revenue: col('amountSum'),
	avgAmount: { sum: col('amountSum'), count: col('eventCount') },
	minAmount: col('amountMin'),
	maxAmount: col('amountMax'),
	paidShare: {
		numerator: col('paidCount'),
		denominator: col('eventCount')
	}
})

export const hourlyRollup = defineRollup(baseLedger, {
	key: 'hourly',
	from: hourly,
	tenantColumn: hourly.col('tenantId'),
	time: {
		field: 'created',
		grain: 'hour',
		column: hourly.col('bucketHour'),
		timezone: 'UTC'
	},
	preScoped: true,
	dimensions: {
		status: hourly.col('status'),
		region: { key: hourly.col('regionId'), name: hourly.col('regionName') }
	},
	measures: sums((key) => hourly.col(key)),
	columns: [mapColumn(entry.col('currency'), hourly.col('currency'))]
})

export const dailyRollup = defineRollup(baseLedger, {
	key: 'daily_date',
	from: daily,
	tenantColumn: daily.col('tenantId'),
	time: {
		field: 'created',
		grain: 'day',
		column: daily.col('bucketDate'),
		columnType: 'date',
		timezone: 'UTC'
	},
	preScoped: false,
	dimensions: {
		status: daily.col('status'),
		region: { key: daily.col('regionId'), name: daily.col('regionName') }
	},
	measures: sums((key) => daily.col(key)),
	columns: [
		mapColumn(entry.col('currency'), daily.col('currency')),
		mapColumn(entry.col('isTest'), daily.col('isTest'))
	]
})

export const monthlyRollup = defineRollup(baseLedger, {
	key: 'monthly',
	from: monthly,
	tenantColumn: monthly.col('tenantId'),
	time: {
		field: 'created',
		grain: 'month',
		column: monthly.col('bucketMonth'),
		timezone: 'UTC'
	},
	preScoped: true,
	dimensions: { status: monthly.col('status') },
	measures: sums((key) => monthly.col(key)),
	columns: [mapColumn(entry.col('currency'), monthly.col('currency'))]
})

export const ledger = withRollups(baseLedger, [
	hourlyRollup,
	dailyRollup,
	monthlyRollup
])

const at = (iso: string) => new Date(iso)
const row = (
	id: string,
	tenantId: string,
	status: LedgerEntry['status'],
	region: 'r1' | 'r2',
	currency: string | null,
	amountMinor: number,
	note: string | null,
	createdAt: string,
	isTest = false
): LedgerEntry => ({
	id,
	tenantId,
	status,
	regionId: region,
	regionName: region === 'r1' ? 'North' : 'South',
	currency,
	amountMinor,
	note,
	isTest,
	createdAt: at(createdAt)
})

/** January and February 2025, in UTC. */
export const ledgerEntries: LedgerEntry[] = [
	row('e1', 't1', 'paid', 'r1', 'EUR', 1000, 'alpha', '2025-01-05T10:15:00Z'),
	row('e2', 't1', 'paid', 'r1', 'EUR', 3000, 'beta', '2025-01-05T10:45:00Z'),
	row('e3', 't1', 'refunded', 'r2', 'EUR', 500, null, '2025-01-20T14:00:00Z'),
	row('e4', 't1', 'paid', 'r2', 'EUR', 2000, 'gamma', '2025-02-10T08:30:00Z'),
	row(
		'e-test',
		't1',
		'paid',
		'r1',
		'EUR',
		99999,
		'test',
		'2025-01-05T10:20:00Z',
		true
	),
	row('e-t2', 't2', 'paid', 'r1', 'USD', 700, 'delta', '2025-01-10T12:00:00Z'),
	row('m1', 'mix', 'paid', 'r1', 'EUR', 1000, 'm1', '2025-01-05T10:00:00Z'),
	row('m2', 'mix', 'paid', 'r1', 'DKK', 2500, 'm2', '2025-01-06T10:00:00Z'),
	row('n1', 'nullcur', 'paid', 'r1', null, 400, 'n1', '2025-01-05T10:00:00Z'),
	row('s1', 't3', null, 'r2', 'EUR', 800, 'x', '2025-02-10T09:00:00Z'),
	row('s2', 't3', 'paid', 'r2', 'EUR', 300, null, '2025-01-15T09:00:00Z')
]

/** Rolls entries up by `group`, as the job that fills a rollup table would. */
function rollUp<G extends object>(
	entries: readonly LedgerEntry[],
	group: (entry: LedgerEntry) => G
): (G & Sums)[] {
	const groups = new Map<string, G & Sums>()
	for (const e of entries) {
		const g = group(e)
		const key = JSON.stringify(g)
		const sum = groups.get(key)
		const paid = e.status === 'paid' ? 1 : 0
		if (!sum) {
			groups.set(key, {
				...g,
				eventCount: 1,
				paidCount: paid,
				amountSum: e.amountMinor,
				amountMin: e.amountMinor,
				amountMax: e.amountMinor
			})
			continue
		}
		sum.eventCount += 1
		sum.paidCount += paid
		sum.amountSum += e.amountMinor
		sum.amountMin = Math.min(sum.amountMin, e.amountMinor)
		sum.amountMax = Math.max(sum.amountMax, e.amountMinor)
	}
	return [...groups.values()]
}

const utc = (date: Date, unit: 'hour' | 'month') =>
	new Date(
		Date.UTC(
			date.getUTCFullYear(),
			date.getUTCMonth(),
			unit === 'month' ? 1 : date.getUTCDate(),
			unit === 'month' ? 0 : date.getUTCHours()
		)
	)

export function ledgerTables(entries: readonly LedgerEntry[] = ledgerEntries) {
	const live = entries.filter((e) => !e.isTest)
	const placed = (e: LedgerEntry) => ({
		tenantId: e.tenantId,
		status: e.status,
		regionId: e.regionId,
		regionName: e.regionName,
		currency: e.currency
	})
	return {
		ledger: [...entries],
		ledger_hourly: rollUp(live, (e) => ({
			...placed(e),
			bucketHour: utc(e.createdAt, 'hour')
		})) satisfies LedgerHourly[],
		ledger_daily: rollUp(entries, (e) => ({
			...placed(e),
			bucketDate: e.createdAt.toISOString().slice(0, 10),
			isTest: e.isTest
		})) satisfies LedgerDaily[],
		ledger_monthly: rollUp(live, (e) => ({
			tenantId: e.tenantId,
			status: e.status,
			currency: e.currency,
			bucketMonth: utc(e.createdAt, 'month')
		})) satisfies LedgerMonthly[]
	}
}
