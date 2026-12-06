/**
 * The BigQuery dialect and source: compiled statements, the source over a fake client, and
 * partition bounds against the BigQuery emulator when ANALYTICS_TEST_BIGQUERY_URL is set (it
 * creates its own tables in dataset `measurr`; engines.integration.test.ts runs the rest):
 *
 *   docker run -p 9050:9050 ghcr.io/goccy/bigquery-emulator:0.8.1 --project=test --dataset=measurr
 *   ANALYTICS_TEST_BIGQUERY_URL=http://localhost:9050 bun test
 *
 * The emulator runs BigQuery's own SQL analyzer over SQLite, so it rejects what BigQuery
 * rejects, but some functions differ: its LIKE ignores backslash escapes.
 */
import { beforeAll, describe, expect, test } from 'bun:test'
import { BigQuery } from '@google-cloud/bigquery'
import {
	type BigQueryClientLike,
	type BigQueryQueryOptions,
	bigqueryDialect,
	bigquerySource,
	toQueryParams
} from './dialects/bigquery.js'
import { type Status, type Unit, sprays } from './fixtures/sprays.js'
import { queryBatch } from './handler.js'
import {
	type AnalyticsSource,
	type AnalyticsStatementEvent,
	contains,
	createAnalytics,
	defineDataset,
	dimension,
	duration,
	eq,
	measure,
	table
} from './index.js'

const NOW = new Date('2026-10-07T10:00:00Z')

function analyticsOn(source: AnalyticsSource, timezone = 'UTC') {
	return createAnalytics({
		datasets: [sprays],
		sources: { main: source },
		tenant: (ctx: { tenantId: string }) => ctx.tenantId,
		timezone: () => timezone,
		now: () => NOW,
		resolvers: {
			sprays: {
				spraysPerDay: ({ rows, totals }) => ({
					rows: rows.map(({ values }) => values.sprays),
					totals: totals.sprays
				})
			}
		}
	})
}

const ctx = { tenantId: 'A' }

describe('bigquery compiler', () => {
	const analytics = analyticsOn(
		{ dialect: bigqueryDialect(), execute: async () => [] },
		'Europe/Copenhagen'
	)

	test('parameters are named and typed for the client, and a null is inline', async () => {
		const [statement] = await analytics.explain(
			{
				dataset: 'sprays',
				measures: ['reports'],
				filters: [{ dimension: 'battery', op: 'gte', value: 2.5 }],
				period: { last: { days: 1 } }
			},
			ctx
		)
		if (!statement) throw new Error('No statement')

		expect(statement.text).toContain('`units`.`organizationId` = @p1')
		expect(statement.text).toContain('`statuses`.`createdAt` >= @p2')
		expect(toQueryParams(statement)).toEqual({
			params: {
				p1: 'A',
				p2: new Date('2026-10-06T22:00:00.000Z'),
				p3: new Date('2026-10-07T22:00:00.000Z'),
				p4: 2.5
			},
			types: { p1: 'STRING', p2: 'TIMESTAMP', p3: 'TIMESTAMP', p4: 'FLOAT64' }
		})
		expect(
			toQueryParams({ text: 'SELECT @p1, @p2', values: [3, true] })
		).toEqual({
			params: { p1: 3, p2: true },
			types: { p1: 'INT64', p2: 'BOOL' }
		})

		const column = table<{ a: string | null }>('t').col('a').node
		if (column.kind !== 'column') throw new Error('Not a column')
		const compiled = bigqueryDialect().compile({
			from: column.table,
			virtualJoins: [],
			where: [
				{
					kind: 'compare',
					op: '<>',
					left: column,
					right: { kind: 'param', value: null }
				},
				{
					kind: 'compare',
					op: '<>',
					left: column,
					right: { kind: 'param', value: 'x' }
				}
			],
			select: [{ alias: 'n', node: column }],
			groupBy: [],
			orderBy: [],
			limit: null,
			now: NOW
		})
		// The null takes no parameter, so the next value is @p1.
		expect(compiled.text).toContain(
			'WHERE (`t`.`a` <> NULL) AND (`t`.`a` <> @p1)'
		)
		expect(compiled.values).toEqual(['x'])
	})

	test('a batch shares one GROUPING SETS scan, its mask a sum of one-column GROUPINGs', async () => {
		const texts: string[] = []
		const counting = analyticsOn({
			dialect: bigqueryDialect(),
			execute: async (statement) => {
				texts.push(statement.text)
				return []
			}
		})
		await queryBatch(
			counting,
			{
				byWeek: { dataset: 'sprays', measures: ['sprays'], groupBy: ['week'] },
				byPlacement: {
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['placement']
				}
			},
			ctx
		)

		expect(texts).toHaveLength(1)
		expect(texts[0]).toContain(
			"SELECT (GROUPING(CAST(DATE_TRUNC(DATE(`statuses`.`createdAt`, 'UTC'), ISOWEEK) AS STRING)) * 2 + GROUPING(`units`.`placementType`)) AS `__gid`"
		)
		expect(texts[0]).toContain('GROUP BY GROUPING SETS (')
	})

	test('text matching, durations, percentiles and buckets', async () => {
		type Ticket = {
			id: string
			orgId: string
			subject: string
			openedAt: Date
			resolvedAt: Date | null
			meta: { plan: { seats: number; tier: string } }
			tags: string[]
		}
		const ticket = table<Ticket>('tickets', { schema: 'my-project.support' })
		const tickets = defineDataset({
			key: 'tickets',
			label: 'Tickets',
			description: 'Support tickets.',
			from: ticket,
			tenantColumn: ticket.col('orgId'),
			time: { opened: { column: ticket.col('openedAt'), label: 'Opened' } },
			measures: {
				billing: measure.countWhere(contains(ticket.col('subject'), 'bill'), {
					label: 'Billing'
				}),
				hours: measure.avg(
					duration(ticket.col('resolvedAt'), ticket.col('openedAt'), 'hours'),
					{ label: 'Hours' }
				),
				p95: measure.approxPercentile(
					duration(ticket.col('resolvedAt'), ticket.col('openedAt'), 'hours'),
					0.95,
					{ label: 'P95' }
				),
				seats: measure.sum(ticket.json('meta').path('plan').number('seats'), {
					label: 'Seats'
				})
			},
			dimensions: (dim) => ({
				hour: dim.timeBucket('opened', 'hour'),
				quarter: dim.timeBucket('opened', 'quarter'),
				pro: dim.boolean(
					eq(ticket.json('meta').path('plan').string('tier'), 'pro'),
					{ label: 'Pro' }
				)
			})
		})
		const analytics = createAnalytics({
			datasets: [tickets],
			sources: {
				main: { dialect: bigqueryDialect(), execute: async () => [] }
			},
			tenant: () => 'A',
			now: () => NOW
		})

		const [statement] = await analytics.explain(
			{
				dataset: 'tickets',
				measures: ['billing', 'hours', 'p95', 'seats'],
				groupBy: ['hour', 'pro']
			},
			{}
		)
		const [byQuarter] = await analytics.explain(
			{ dataset: 'tickets', measures: ['billing'], groupBy: ['quarter'] },
			{}
		)

		expect(statement?.text).toContain('FROM `my-project.support`.`tickets`')
		expect(statement?.text).toContain(
			'(lower(`tickets`.`subject`) LIKE lower(@p'
		)
		expect(statement?.values).toContain('%bill%')
		expect(statement?.text).toContain(
			'(TIMESTAMP_DIFF(`tickets`.`resolvedAt`, `tickets`.`openedAt`, MICROSECOND) / 3600000000)'
		)
		expect(statement?.text).toContain('APPROX_QUANTILES(')
		expect(statement?.text).toContain('[SAFE_OFFSET(950)]')
		expect(statement?.text).toContain(
			`JSON_VALUE(\`tickets\`.\`meta\`, '$."plan"."seats"')`
		)
		expect(statement?.text).toContain(
			"FORMAT_DATETIME('%Y-%m-%dT%H:00', DATETIME(`tickets`.`openedAt`, 'UTC'))"
		)
		expect(byQuarter?.text).toContain(
			"DATE_TRUNC(DATE(`tickets`.`openedAt`, 'UTC'), QUARTER)"
		)
	})
})

type FakeJob = {
	options: BigQueryQueryOptions
	cancelled: boolean
	finish(rows: Record<string, unknown>[]): void
}

/** A client whose jobs finish when the test says so. */
function fakeClient() {
	const jobs: FakeJob[] = []
	const client: BigQueryClientLike = {
		async createQueryJob(options) {
			let finish: (rows: Record<string, unknown>[]) => void = () => {}
			const results = new Promise<[Record<string, unknown>[]]>((resolve) => {
				finish = (rows) => resolve([rows])
			})
			const job: FakeJob = { options, cancelled: false, finish }
			jobs.push(job)
			return [
				{
					getQueryResults: () => results,
					cancel: async () => {
						job.cancelled = true
					}
				}
			]
		}
	}
	return { client, jobs }
}

describe('bigquerySource', () => {
	test('the real client fits', () => {
		const client: BigQueryClientLike = new BigQuery({ projectId: 'test' })
		expect(typeof client.createQueryJob).toBe('function')
	})

	test('runs each statement as a job with its parameters and settings', async () => {
		const { client, jobs } = fakeClient()
		const source = bigquerySource(client, {
			defaultDataset: 'analytics',
			location: 'EU',
			maximumBytesBilled: 1e9,
			labels: { app: 'dashboard' }
		})
		const running = source.execute({
			text: 'SELECT @p1, @p2',
			values: ['A', NOW]
		})
		await Bun.sleep(0)
		jobs[0]?.finish([{ day: { value: '2026-10-01' }, sprays: 3 }])

		expect(await running).toEqual([{ day: '2026-10-01', sprays: 3 }])
		expect(jobs[0]?.options).toEqual({
			query: 'SELECT @p1, @p2',
			params: { p1: 'A', p2: NOW },
			types: { p1: 'STRING', p2: 'TIMESTAMP' },
			useLegacySql: false,
			defaultDataset: { datasetId: 'analytics' },
			location: 'EU',
			maximumBytesBilled: '1000000000',
			jobTimeoutMs: 30_000,
			labels: { app: 'dashboard' }
		})
	})

	test('aborting the query cancels its job', async () => {
		const { client, jobs } = fakeClient()
		const controller = new AbortController()
		const running = bigquerySource(client, { jobTimeoutMs: null }).execute(
			{ text: 'SELECT 1', values: [] },
			{ signal: controller.signal }
		)
		await Bun.sleep(0)
		const outcome = running.then(
			() => 'resolved',
			(error: Error) => error.message
		)
		controller.abort(new Error('closed'))

		expect(await outcome).toBe('closed')
		expect(jobs[0]?.cancelled).toBe(true)
		expect(jobs[0]?.options).not.toHaveProperty('jobTimeoutMs')
	})

	test('a getter reads the client on each query, and a missing one fails then', async () => {
		let current: BigQueryClientLike | null = null
		const source = bigquerySource(() => current as BigQueryClientLike)

		await expect(
			source.execute({ text: 'SELECT 1', values: [] })
		).rejects.toThrow('bigquerySource has no BigQuery client')
		const { client, jobs } = fakeClient()
		current = client
		const running = source.execute({ text: 'SELECT 1', values: [] })
		await Bun.sleep(0)
		jobs[0]?.finish([])
		expect(await running).toEqual([])
	})

	test('rejects a job timeout that is not a positive integer', () => {
		expect(() =>
			bigquerySource(fakeClient().client, { jobTimeoutMs: 0 })
		).toThrow('jobTimeoutMs must be a positive integer or null')
	})
})

const url = process.env.ANALYTICS_TEST_BIGQUERY_URL

describe.skipIf(!url)('bigquery partitions', () => {
	const bigquery = new BigQuery({
		projectId: 'test',
		apiEndpoint: url ?? 'http://localhost:9050'
	})
	// The emulator reads parameter values as strings; BigQuery also takes JSON numbers and
	// booleans, which is what the client sends.
	const emulated: BigQueryClientLike = {
		createQueryJob: (options) =>
			bigquery.createQueryJob({
				...options,
				params: Object.fromEntries(
					Object.entries(options.params).map(([key, value]) => [
						key,
						typeof value === 'number' || typeof value === 'boolean'
							? String(value)
							: value
					])
				)
			})
	}
	const source = bigquerySource(emulated, { defaultDataset: 'measurr' })
	const tenantA = { tenantId: 'A' }
	const SLOW = 60_000
	const run = (query: string) =>
		bigquery.query({ query, defaultDataset: { datasetId: 'measurr' } })

	// The emulator panics dropping a table once it holds several, and its tables go with the
	// container: so empty them instead, and leave them after.
	beforeAll(async () => {
		await run(
			'CREATE TABLE IF NOT EXISTS partitioned_statuses (unitId STRING, createdAt TIMESTAMP, reportedOn DATE, sprays INT64)'
		)
		await run(
			'CREATE TABLE IF NOT EXISTS partitioned_units (unitId STRING, organizationId STRING, name STRING)'
		)
		await run('DELETE FROM partitioned_statuses WHERE TRUE')
		await run('DELETE FROM partitioned_units WHERE TRUE')
		await run(
			"INSERT INTO partitioned_units (unitId, organizationId, name) VALUES ('u1', 'A', 'Front desk'), ('u2', 'A', 'Back room'), ('u3', 'B', 'Toilet')"
		)
		// `reportedOn` is the Copenhagen day, as a table partitioned by a local day holds it.
		await run(`INSERT INTO partitioned_statuses (unitId, createdAt, reportedOn, sprays) VALUES
			('u1', TIMESTAMP '2026-10-01 11:30:00+00', DATE '2026-10-01', 10),
			('u1', TIMESTAMP '2026-10-02 08:00:00+00', DATE '2026-10-02', 5),
			('u2', TIMESTAMP '2026-10-03 23:30:00+00', DATE '2026-10-04', 7),
			('u2', TIMESTAMP '2026-09-20 12:00:00+00', DATE '2026-09-20', 3),
			('u3', TIMESTAMP '2026-10-02 08:00:00+00', DATE '2026-10-02', 100)`)
	}, SLOW)

	test(
		'a partition column bounds the scan, and the lookup period bounds name lookups',
		async () => {
			const status = table<Status & { reportedOn: string }>(
				'partitioned_statuses'
			)
			const unit = status.leftJoin(table<Unit>('partitioned_units'), (u) =>
				eq(u.col('unitId'), status.col('unitId'))
			)
			const partitioned = defineDataset({
				key: 'partitioned',
				label: 'Sprays',
				description: 'Status reports in a table partitioned by day.',
				from: status,
				tenantColumn: unit.col('organizationId'),
				time: {
					reported: {
						column: status.col('createdAt'),
						label: 'Reported',
						partitionDate: status.col('reportedOn')
					}
				},
				lookupPeriod: { last: { days: 7 } },
				measures: {
					sprays: measure.sum(status.col('sprays'), { label: 'Sprays' })
				},
				dimensions: {
					unit: dimension.relation({
						label: 'Unit',
						key: unit.col('unitId'),
						name: unit.col('name')
					})
				}
			})
			const events: AnalyticsStatementEvent[] = []
			const warehouse = createAnalytics({
				datasets: [partitioned],
				sources: { main: source },
				tenant: (ctx: { tenantId: string }) => ctx.tenantId,
				now: () => NOW,
				onStatement: (event) => {
					events.push(event)
				}
			})

			const [statement] = await warehouse.explain(
				{
					dataset: 'partitioned',
					measures: ['sprays'],
					period: { from: '2026-10-01', to: '2026-10-03' }
				},
				tenantA
			)
			expect(statement?.text).toContain(
				'`partitioned_statuses`.`reportedOn` >= @p4'
			)
			const period = await warehouse.query(
				{
					dataset: 'partitioned',
					measures: ['sprays'],
					period: { from: '2026-10-01', to: '2026-10-03' }
				},
				tenantA
			)
			// u2's report at 23:30 UTC on 3 October is on 4 October in its partition.
			expect(period.totals).toEqual({ sprays: 22 })

			const byName = await warehouse.query(
				{
					dataset: 'partitioned',
					measures: ['sprays'],
					filters: [{ dimension: 'unit', op: 'in', values: ['Back room'] }],
					period: { from: '2026-09-01', to: '2026-10-07' }
				},
				tenantA
			)
			expect(byName.totals).toEqual({ sprays: 10 })
			expect(events.at(-1)).toMatchObject({
				dataset: 'partitioned',
				source: 'main',
				outcome: 'success',
				stats: { id: expect.any(String) }
			})
		},
		SLOW
	)
})
