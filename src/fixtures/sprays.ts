import { defineDataset, dimension, eq, measure, table } from '../index.js'
import { NOW, seededRandom } from './orders.js'

/** Device status reports in ClickHouse, joined to the units they came from. */
export type Status = {
	unitId: string
	createdAt: Date
	sprays: number
	batteryLevel: number
	liquidLow: number
}

export type Unit = {
	unitId: string
	organizationId: string | null
	placementType: 'OFFICE' | 'TOILET' | null
	name: string
}

const status = table<Status>('statuses')
const unit = status.leftJoin(table<Unit>('units'), (u) =>
	eq(u.col('unitId'), status.col('unitId'))
)

export const sprays = defineDataset({
	key: 'sprays',
	label: 'Sprays',
	description: 'One row per status report a unit sent.',
	from: status,
	tenantColumn: unit.col('organizationId'),
	time: { reported: { column: status.col('createdAt'), label: 'Reported' } },
	measures: {
		sprays: measure.sum(status.col('sprays'), { label: 'Sprays' }),
		reports: measure.count({ label: 'Reports' }),
		units: measure.countDistinct(status.col('unitId'), { label: 'Units' }),
		averageBattery: measure.avg(status.col('batteryLevel'), {
			label: 'Average battery'
		}),
		medianBattery: measure.median(status.col('batteryLevel'), {
			label: 'Median battery'
		}),
		lowLiquidShare: measure.share({
			label: 'Reports with low liquid',
			numerator: eq(status.col('liquidLow'), 1)
		}),
		spraysPerUnit: measure.ratio('sprays', 'units', {
			label: 'Sprays per unit'
		}),
		spraysPerDay: measure.resolved({
			label: 'Sprays per day',
			result: 'number',
			uses: ['sprays']
		})
	},
	dimensions: {
		placement: dimension.enum(unit.col('placementType'), {
			label: 'Placement',
			labels: { OFFICE: 'Office', TOILET: 'Toilet' },
			empty: 'No placement'
		}),
		unit: dimension.relation({
			label: 'Unit',
			key: unit.col('unitId'),
			name: unit.col('name')
		}),
		battery: dimension.number(status.col('batteryLevel'), {
			label: 'Battery'
		}),
		day: dimension.timeBucket('reported', 'day'),
		week: dimension.timeBucket('reported', 'week'),
		month: dimension.timeBucket('reported', 'month'),
		weekday: dimension.timePart('reported', 'isodow'),
		hour: dimension.timePart('reported', 'hour')
	}
})

export type SprayTables = { statuses: Status[]; units: Unit[] }

/**
 * Status reports over the 60 days before 7 October 2026, the same on every run. u5 belongs to no
 * organization and u9 has no unit row, so neither counts for a tenant.
 */
function seedSprays(): SprayTables {
	const random = seededRandom(11)
	const below = (max: number) => Math.floor(random() * max)
	const units: Unit[] = [
		{
			unitId: 'u1',
			organizationId: 'A',
			placementType: 'OFFICE',
			name: 'Front desk'
		},
		{
			unitId: 'u2',
			organizationId: 'A',
			placementType: null,
			name: 'Back room'
		},
		{
			unitId: 'u3',
			organizationId: 'B',
			placementType: 'TOILET',
			name: 'Toilet'
		},
		{
			unitId: 'u4',
			organizationId: 'A',
			placementType: 'TOILET',
			name: 'Staff toilet'
		},
		{
			unitId: 'u5',
			organizationId: null,
			placementType: 'OFFICE',
			name: 'Spare'
		}
	]
	const statuses: Status[] = []
	for (let n = 0; n < 240; n++) {
		statuses.push({
			unitId: ['u1', 'u2', 'u3', 'u4', 'u5', 'u9'][below(6)] as string,
			createdAt: new Date(NOW.getTime() - below(60 * 86_400) * 1000),
			sprays: below(40),
			batteryLevel: below(101),
			liquidLow: random() < 0.2 ? 1 : 0
		})
	}
	return { statuses, units }
}

export const sprayTables = seedSprays()
