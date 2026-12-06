/**
 * The BigQuery dialect and source: compiled statements, the source over a fake client, and the
 * sprays fixture against the BigQuery emulator when ANALYTICS_TEST_BIGQUERY_URL is set (it
 * creates its own tables in dataset `measurr`):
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
	type CompiledStatement,
	contains,
	createAnalytics,
	defineDataset,
	dimension,
	duration,
	eq,
	hierarchySets,
	measure,
	table
} from './index.js'
import { assertDatasetContract } from './testing.js'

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

const render = (statements: CompiledStatement[]) =>
	statements
		.map(
			(statement) =>
				`${statement.text}\n-- values: ${JSON.stringify(statement.values)}`
		)
		.join('\n\n')

const ctx = { tenantId: 'A' }

describe('bigquery compiler', () => {
	const analytics = analyticsOn(
		{ dialect: bigqueryDialect(), execute: async () => [] },
		'Europe/Copenhagen'
	)

	test('measures over a period', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays', 'units', 'medianBattery', 'lowLiquidShare'],
						period: { last: { days: 30 } }
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('grouped by placement and week, filtered by unit and battery', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays', 'spraysPerUnit', 'averageBattery'],
						groupBy: ['week', 'placement'],
						filters: [
							{ dimension: 'unit', op: 'notIn', values: ['u9'] },
							{ dimension: 'battery', op: 'between', from: 10, to: 90 }
						],
						period: { preset: 'lastMonth' }
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('weekday and hour', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'sprays',
						measures: ['sprays'],
						groupBy: ['weekday', 'hour'],
						filters: [{ dimension: 'placement', op: 'in', values: ['OFFICE'] }]
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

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

	test('a limit on grouping sets caps each set with row_number() over its mask', async () => {
		const [statement] = await analytics.explain(
			{
				dataset: 'sprays',
				measures: ['sprays'],
				groupBy: ['placement', 'day'],
				groupingSets: hierarchySets(['placement', 'day']),
				limit: 2,
				sort: { by: 'sprays', direction: 'desc' }
			},
			ctx
		)

		expect(statement?.text).toMatchSnapshot()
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
			'(LOWER(`tickets`.`subject`) LIKE LOWER(@p'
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

describe.skipIf(!url)('bigquery integration', () => {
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
	const analytics = analyticsOn(source)
	const tenantA = { tenantId: 'A' }
	// The emulator answers in tens of milliseconds a query; the comparison and the contract run
	// dozens. Its tables live in memory and go with the container, so nothing drops them after.
	const SLOW = 60_000
	const run = (query: string) =>
		bigquery.query({ query, defaultDataset: { datasetId: 'measurr' } })

	beforeAll(async () => {
		await run('DROP TABLE IF EXISTS statuses')
		await run('DROP TABLE IF EXISTS units')
		await run(
			'CREATE TABLE statuses (unitId STRING, createdAt TIMESTAMP, reportedOn DATE, sprays INT64, batteryLevel INT64, liquidLow INT64)'
		)
		await run(
			'CREATE TABLE units (unitId STRING, organizationId STRING, placementType STRING, name STRING)'
		)
		await run(
			"INSERT INTO units (unitId, organizationId, placementType, name) VALUES ('u1', 'A', 'OFFICE', 'Front desk'), ('u2', 'A', NULL, 'Back room'), ('u3', 'B', 'TOILET', 'Toilet')"
		)
		// UTC. 11:30 on 1 October is 00:30 on 2 October in Auckland. `reportedOn` is the
		// Copenhagen day, as a table partitioned by a local day holds it.
		await run(`INSERT INTO statuses (unitId, createdAt, reportedOn, sprays, batteryLevel, liquidLow) VALUES
			('u1', TIMESTAMP '2026-10-01 11:30:00+00', DATE '2026-10-01', 10, 80, 0),
			('u1', TIMESTAMP '2026-10-02 08:00:00+00', DATE '2026-10-02', 5, 70, 1),
			('u2', TIMESTAMP '2026-10-03 23:30:00+00', DATE '2026-10-04', 7, 50, 0),
			('u2', TIMESTAMP '2026-09-20 12:00:00+00', DATE '2026-09-20', 3, 40, 1),
			('u3', TIMESTAMP '2026-10-02 08:00:00+00', DATE '2026-10-02', 100, 90, 0),
			('u9', TIMESTAMP '2026-10-02 08:00:00+00', DATE '2026-10-02', 1, 10, 0)`)
	}, SLOW)

	test(
		'totals are the tenant’s rows only',
		async () => {
			const result = await analytics.query(
				{
					dataset: 'sprays',
					measures: ['sprays', 'units', 'medianBattery', 'lowLiquidShare']
				},
				tenantA
			)

			expect(result.totals as Record<string, unknown>).toEqual({
				sprays: 25,
				units: 2,
				medianBattery: 60,
				lowLiquidShare: 0.5
			})
		},
		SLOW
	)

	test(
		'a median interpolates within each group, as in Postgres',
		async () => {
			const result = await analytics.query(
				{
					dataset: 'sprays',
					measures: ['sprays', 'medianBattery'],
					groupBy: ['placement']
				},
				tenantA
			)

			expect(result.rows).toEqual([
				{
					placement: { key: 'OFFICE', label: 'Office' },
					sprays: 15,
					medianBattery: 75
				},
				{
					placement: { key: null, label: 'No placement' },
					sprays: 10,
					medianBattery: 45
				}
			])
		},
		SLOW
	)

	test(
		'an empty group is null, not zero or NaN',
		async () => {
			const result = await analytics.query(
				{
					dataset: 'sprays',
					measures: ['sprays', 'averageBattery', 'medianBattery', 'reports'],
					period: { from: '2026-01-01', to: '2026-01-31' }
				},
				tenantA
			)

			expect(result.totals).toEqual({
				sprays: null,
				averageBattery: null,
				medianBattery: null,
				reports: 0
			})
		},
		SLOW
	)

	test(
		'day buckets, weekdays and hours follow the tenant timezone',
		async () => {
			const auckland = analyticsOn(source, 'Pacific/Auckland')
			const period = { from: '2026-10-01', to: '2026-10-05' } as const
			const days = await auckland.query(
				{ dataset: 'sprays', measures: ['sprays'], groupBy: ['day'], period },
				tenantA
			)
			const parts = await auckland.query(
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['weekday', 'hour'],
					period
				},
				tenantA
			)

			expect(days.rows.map((row) => [row.day.key, row.sprays])).toEqual([
				['2026-10-02', 15],
				['2026-10-04', 7]
			])
			// 1 October 2026 is a Thursday: 00:30 on Friday 2 October in Auckland (UTC+13).
			expect(
				parts.rows.map((row) => [row.weekday.key, row.hour.key, row.sprays])
			).toEqual([
				[5, 0, 10],
				[5, 21, 5],
				[7, 12, 7]
			])
		},
		SLOW
	)

	test(
		'a comparison counts what each period counts on its own',
		async () => {
			const period = { from: '2026-09-25', to: '2026-10-07' } as const
			const before = { from: '2026-09-12', to: '2026-09-24' } as const

			for (const measures of [
				['sprays', 'reports', 'units', 'averageBattery'],
				['medianBattery', 'lowLiquidShare', 'spraysPerUnit']
			] as const) {
				for (const groupBy of [[], ['placement']] as const) {
					const query = { dataset: 'sprays', measures, groupBy } as const
					const [compared, current, previous] = await Promise.all([
						analytics.query(
							{ ...query, period, compareToPrevious: true },
							tenantA
						),
						analytics.query({ ...query, period }, tenantA),
						analytics.query({ ...query, period: before }, tenantA)
					])

					expect(compared.rows).toEqual(current.rows)
					expect(compared.totals).toEqual(current.totals)
					expect(compared.previous.rows).toEqual(previous.rows)
					expect(compared.previous.totals).toEqual(previous.totals)
				}
			}
		},
		SLOW
	)

	test(
		'a limit on grouping sets caps each set',
		async () => {
			const result = await analytics.query(
				{
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['placement', 'day'],
					groupingSets: hierarchySets(['placement', 'day']),
					limit: 1,
					sort: { by: 'sprays', direction: 'desc' },
					period: { from: '2026-09-20', to: '2026-10-07' }
				},
				tenantA
			)

			expect(
				result.groupingSets.map((set) => ({
					groupBy: set.groupBy,
					rows: set.rows.map((row) => row.sprays)
				}))
			).toEqual([
				{ groupBy: ['placement', 'day'], rows: [10] },
				{ groupBy: ['placement'], rows: [15] },
				{ groupBy: [], rows: [25] }
			])
		},
		SLOW
	)

	test(
		'queries of a batch share one GROUPING SETS scan and count what they count alone',
		async () => {
			const texts: string[] = []
			const counting = analyticsOn({
				dialect: source.dialect,
				execute: (statement, options) => {
					texts.push(statement.text)
					return source.execute(statement, options)
				}
			})
			const period = { from: '2026-09-25', to: '2026-10-07' } as const
			const queries = {
				volume: { dataset: 'sprays', measures: ['sprays', 'reports'], period },
				median: { dataset: 'sprays', measures: ['medianBattery'], period },
				byPlacement: {
					dataset: 'sprays',
					measures: ['sprays'],
					groupBy: ['placement'],
					period
				},
				byDay: {
					dataset: 'sprays',
					measures: ['sprays', 'units'],
					groupBy: ['day'],
					period
				}
			} as const

			const { results, errors } = await queryBatch(counting, queries, tenantA)

			expect(errors).toEqual({})
			expect(texts.some((text) => text.includes('GROUPING SETS'))).toBe(true)
			expect(texts.length).toBeLessThan(Object.keys(queries).length)
			for (const [key, query] of Object.entries(queries)) {
				expect(results[key as keyof typeof queries]).toEqual(
					await analytics.query(query, tenantA)
				)
			}
		},
		SLOW
	)

	test(
		'a partition column bounds the scan, and the lookup period bounds name lookups',
		async () => {
			const status = table<Status & { reportedOn: string }>('statuses')
			const unit = status.leftJoin(table<Unit>('units'), (u) =>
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
			expect(statement?.text).toContain('`statuses`.`reportedOn` >= @p4')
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

	test(
		'the dataset contract holds',
		async () => {
			await assertDatasetContract({
				dataset: sprays,
				source,
				tenant: 'A',
				now: () => NOW
			})
		},
		SLOW
	)
})
