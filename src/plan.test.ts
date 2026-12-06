import { expect, test } from 'bun:test'
import { postgresDialect } from './dialects/postgres.js'
import {
	createAnalytics,
	defineDataset,
	dimension,
	gte,
	measure,
	table
} from './index.js'

type Event = { id: string; orgId: string; at: Date; day: string }
const event = table<Event>('events')
const events = defineDataset({
	key: 'events',
	label: 'Events',
	description: 'One row per event, in a table partitioned by day.',
	from: event,
	tenantColumn: event.col('orgId'),
	time: {
		at: {
			column: event.col('at'),
			label: 'At',
			partitionDate: event.col('day')
		}
	},
	measures: { events: measure.count({ label: 'Events' }) },
	dimensions: { day: dimension.timeBucket('at', 'day') }
})

test('a rowScope on the time column keeps the period and its partition bounds', async () => {
	const texts: string[] = []
	const analytics = createAnalytics({
		datasets: [events],
		sources: {
			main: {
				dialect: postgresDialect(),
				execute: async ({ text }) => {
					texts.push(text)
					return []
				}
			}
		},
		tenant: () => 't1',
		rowScope: () => gte(event.col('at'), new Date('2026-09-01T00:00:00Z')),
		now: () => new Date('2026-10-07T10:00:00Z')
	})

	await analytics.query(
		{
			dataset: 'events',
			measures: ['events'],
			period: { from: '2026-10-01', to: '2026-10-03' }
		},
		{}
	)

	expect(texts[0]).toContain('"events"."day" >=')
	expect(texts[0]).toContain('"events"."day" <=')
})
