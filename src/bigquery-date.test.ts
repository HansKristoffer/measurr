/**
 * Time buckets and parts over a BigQuery `DATE` column, as a daily rollup table has: the column
 * already holds the local day, so it takes no timezone. Runs against the emulator when
 * ANALYTICS_TEST_BIGQUERY_URL is set (see bigquery.test.ts).
 */
import { describe, expect, test } from 'bun:test'
import { BigQuery } from '@google-cloud/bigquery'
import type { ExprNode, SelectStatement } from './index.js'
import { bigqueryDialect, bigquerySource } from './dialects/bigquery.js'
import { table } from './expr.js'

const days = table<{ day: Date }>('day_rows')
const day = days.col('day').node
const bucket = (unit: 'day' | 'week' | 'month' | 'hour'): ExprNode => ({
	kind: 'timeBucket',
	unit,
	item: day,
	timezone: 'Pacific/Auckland',
	dateOnly: true
})
const statement: SelectStatement = {
	from: days.ref,
	virtualJoins: [],
	where: [],
	select: [
		{ alias: 'day', node: bucket('day') },
		{ alias: 'week', node: bucket('week') },
		{ alias: 'month', node: bucket('month') },
		{ alias: 'hour', node: bucket('hour') },
		{
			alias: 'isodow',
			node: {
				kind: 'timePart',
				part: 'isodow',
				item: day,
				timezone: 'Pacific/Auckland',
				dateOnly: true
			}
		}
	],
	groupBy: [],
	orderBy: [{ index: 0, direction: 'asc' }],
	limit: null,
	now: new Date()
}

test('a DATE column is bucketed without a timezone', () => {
	const { text } = bigqueryDialect().compile(statement)
	expect(text).toContain('CAST(`day_rows`.`day` AS STRING) AS `day`')
	expect(text).not.toContain('Pacific/Auckland')
})

const url = process.env.ANALYTICS_TEST_BIGQUERY_URL

describe.skipIf(!url)('bigquery DATE columns', () => {
	const bigquery = new BigQuery({ projectId: 'test', apiEndpoint: url ?? '' })
	const run = (query: string) =>
		bigquery.query({ query, defaultDataset: { datasetId: 'measurr' } })

	test('run on the emulator', async () => {
		await run('CREATE OR REPLACE TABLE day_rows (day DATE)')
		await run("INSERT INTO day_rows (day) VALUES (DATE '2026-10-01')")
		const source = bigquerySource(bigquery, { defaultDataset: 'measurr' })

		expect(await source.execute(bigqueryDialect().compile(statement))).toEqual([
			{
				day: '2026-10-01',
				week: '2026-09-28',
				month: '2026-10-01',
				hour: '2026-10-01T00:00',
				isodow: 4
			}
		])
	}, 60_000)
})
