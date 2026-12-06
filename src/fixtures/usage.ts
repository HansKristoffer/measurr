/**
 * A daily summary table, one row per unit per UTC day, stored twice: with the day as a
 * timestamp at UTC midnight (`usage_daily`) and as a `DATE` (`usage_dates`). Both datasets
 * declare `grain: 'day', timezone: 'UTC'`, so a caller anywhere reads the rows of each date.
 */
import { defineDataset, measure, rowColumn, table } from '../index.js'
import { NOW } from './orders.js'

type UsageRow = {
	id: string
	unitId: string
	tenantId: string
	sprays: number
	employees: number
}
export type UsageDay = UsageRow & { day: Date }
export type UsageDate = UsageRow & { day: string }

const days = table<UsageDay>('usage_daily')
const dates = table<UsageDate>('usage_dates')

export const usageDaily = defineDataset({
	key: 'usageDaily',
	label: 'Daily usage',
	description: 'One row per unit per UTC day, with the day at UTC midnight.',
	from: days,
	tenantColumn: days.col('tenantId'),
	time: {
		day: {
			column: days.col('day'),
			label: 'Day',
			grain: 'day',
			timezone: 'UTC'
		}
	},
	measures: {
		sprays: measure.sum(days.col('sprays'), { label: 'Sprays' }),
		rows: measure.count({ label: 'Unit days' }),
		units: measure.countDistinct(days.col('unitId'), { label: 'Units' }),
		employees: measure.sum(days.col('employees'), { label: 'Employees' }),
		spraysPerDay: measure.perDay('sprays', { label: 'Sprays per day' }),
		spraysPerUnitPerDay: measure.perDay('sprays', {
			per: 'units',
			label: 'Sprays per unit per day'
		}),
		spraysPerEmployeePerDay: measure.perDay('sprays', {
			per: 'employees',
			label: 'Sprays per employee per day'
		})
	},
	dimensions: (d) => ({
		unit: d.relation({
			label: 'Unit',
			key: days.col('unitId'),
			name: days.col('unitId')
		}),
		date: d.timeBucket('day', 'day'),
		week: d.timeBucket('day', 'week'),
		month: d.timeBucket('day', 'month'),
		weekday: d.timePart('day', 'isodow')
	}),
	rows: {
		key: days.col('id'),
		columns: {
			id: rowColumn(days.col('id'), { label: 'ID' }),
			sprays: rowColumn(days.col('sprays'), { label: 'Sprays' })
		},
		defaultSort: [{ by: 'id', direction: 'asc' }]
	}
})

export const usageDates = defineDataset({
	key: 'usageDates',
	label: 'Daily usage (dates)',
	description: 'One row per unit per UTC day, with the day as a DATE.',
	from: dates,
	tenantColumn: dates.col('tenantId'),
	time: {
		day: {
			column: dates.col('day'),
			label: 'Day',
			grain: 'day',
			timezone: 'UTC',
			columnType: 'date'
		}
	},
	measures: {
		sprays: measure.sum(dates.col('sprays'), { label: 'Sprays' }),
		rows: measure.count({ label: 'Unit days' }),
		units: measure.countDistinct(dates.col('unitId'), { label: 'Units' }),
		employees: measure.sum(dates.col('employees'), { label: 'Employees' }),
		spraysPerDay: measure.perDay('sprays', { label: 'Sprays per day' }),
		spraysPerUnitPerDay: measure.perDay('sprays', {
			per: 'units',
			label: 'Sprays per unit per day'
		}),
		spraysPerEmployeePerDay: measure.perDay('sprays', {
			per: 'employees',
			label: 'Sprays per employee per day'
		})
	},
	dimensions: (d) => ({
		unit: d.relation({
			label: 'Unit',
			key: dates.col('unitId'),
			name: dates.col('unitId')
		}),
		date: d.timeBucket('day', 'day'),
		week: d.timeBucket('day', 'week'),
		month: d.timeBucket('day', 'month'),
		weekday: d.timePart('day', 'isodow')
	})
})

/** The first and last seeded day; `NOW` is 7 October 2026. */
export const USAGE_FIRST_DAY = '2026-08-25'
export const USAGE_LAST_DAY = '2026-10-06'

/**
 * Every day from 25 August to 6 October 2026: u1 (tenant A) reports daily, u2 (A) on even days
 * of the month, u3 (B) on days divisible by 3. Sprays are distinct per unit and day, so a row
 * filed on the wrong day changes a sum.
 */
function seedUsage(): UsageDay[] {
	const rows: UsageDay[] = []
	const first = Date.parse(`${USAGE_FIRST_DAY}T00:00:00Z`)
	const last = Date.parse(`${USAGE_LAST_DAY}T00:00:00Z`)
	for (let ms = first; ms <= last; ms += 86_400_000) {
		const day = new Date(ms)
		const date = day.getUTCDate()
		const month = day.getUTCMonth() + 1
		const base = month * 100 + date
		rows.push({
			id: `u1:${day.toISOString().slice(0, 10)}`,
			unitId: 'u1',
			tenantId: 'A',
			day,
			sprays: base,
			employees: 4
		})
		if (date % 2 === 0)
			rows.push({
				id: `u2:${day.toISOString().slice(0, 10)}`,
				unitId: 'u2',
				tenantId: 'A',
				day,
				sprays: base * 2 + 1,
				employees: 6
			})
		if (date % 3 === 0)
			rows.push({
				id: `u3:${day.toISOString().slice(0, 10)}`,
				unitId: 'u3',
				tenantId: 'B',
				day,
				sprays: base * 3,
				employees: 2
			})
	}
	return rows
}

const usageRows = seedUsage()
if (usageRows.some((row) => row.day.getTime() >= NOW.getTime())) {
	throw new Error('usage fixture: a seeded day is not before NOW')
}

export const usageTables = {
	usage_daily: usageRows,
	usage_dates: usageRows.map(
		(row): UsageDate => ({ ...row, day: row.day.toISOString().slice(0, 10) })
	)
}
