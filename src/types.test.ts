import { describe, expectTypeOf, test } from 'bun:test'
import {
	type AccessKey,
	type AggregateFn,
	allTenants,
	type AnalyticsContext,
	type AnalyticsDataset,
	type AnalyticsDatasetKey,
	type AnalyticsFilterFor,
	type AnalyticsQuery,
	type AnalyticsQueryEvent,
	type AnalyticsQueryFor,
	type AnalyticsResult,
	type DatasetDimensionKey,
	type DatasetFilterableKey,
	type DatasetGroupableKey,
	type DatasetMeasureKey,
	type DatasetTimeKey,
	type Ratio,
	type ResultPeriod,
	type RestrictedFieldKey,
	type RollupMeasureMappingFor,
	contains,
	createAnalytics,
	crossGroupingSets,
	defineDataset,
	defineRollup,
	dimension,
	duration,
	endsWith,
	eq,
	type Expr,
	hierarchySets,
	caseWhen,
	coalesce,
	type DatasetQuery,
	type DimensionValue,
	ilike,
	inList,
	isAnalyticsError,
	type IsoDate,
	type IsoHour,
	literal,
	lower,
	measure,
	type MinorUnits,
	mixedCurrency,
	notExists,
	queryDefiner,
	rowColumn,
	startsWith,
	table,
	toText,
	withRollups
} from './index.js'
import { postgresDialect } from './dialects/postgres.js'
import { queryBatch, streamBatch, toHttpError } from './handler.js'
import {
	createMetricRegistry,
	type MetricRequestOf,
	type MetricResult,
	type MetricResultOf,
	metricDefiner
} from './metrics.js'
import {
	type ActionCacheLike,
	type ApiResponseLike,
	type RowRangeFilter,
	type SafeResultLike,
	type TableLoaderConfig,
	collectPages,
	rowSource,
	unwrap
} from './rows.js'
import {
	presentDistribution,
	presentKpi,
	presentLeaderboard,
	presentPivot,
	presentTable,
	presentTimeseries,
	renderOutput,
	toDistribution,
	toKpi,
	toPivot,
	toTimeseries
} from './shapes.js'
import { z } from 'zod'
import {
	type Order,
	type Region,
	type RegionId,
	STATUS_LABELS,
	orderBook,
	orders,
	sales
} from './fixtures/orders.js'

const source = { dialect: postgresDialect(), execute: async () => [] }
const analytics = createAnalytics({
	datasets: [orders],
	sources: { main: source },
	tenant: (ctx: { tenantId: string }) => ctx.tenantId
})

const order = table<Order>('orders')

// These run only through the typechecker; the bodies are never called.
const typeOnly = (_body: () => unknown) => undefined

describe('tenant hook', () => {
	test('only allTenants widens a query beyond one tenant', () => {
		typeOnly(() => {
			createAnalytics({
				datasets: [orders],
				sources: { main: source },
				tenant: (ctx: { organizationId?: string }) =>
					ctx.organizationId ?? allTenants
			})
			createAnalytics({
				datasets: [orders],
				sources: { main: source },
				// @ts-expect-error any other symbol is not a tenant
				tenant: () => Symbol('all')
			})
			createAnalytics({
				datasets: [orders],
				sources: { main: source },
				tenant: (ctx: { organizationIds: readonly string[] }) =>
					ctx.organizationIds
			})
			createAnalytics({
				datasets: [orders],
				sources: { main: source },
				// @ts-expect-error allTenants is never part of a list
				tenant: () => [allTenants]
			})
		})
	})
})

describe('datasets without a tenant column', () => {
	test('take tenantColumn: null; leaving it out fails', () => {
		typeOnly(() => {
			// @ts-expect-error tenantColumn is required: a column, or null
			defineDataset({
				key: 'loose',
				label: 'Loose',
				description: 'No tenant column given.',
				from: order,
				time: { created: { column: order.col('createdAt'), label: 'Created' } },
				measures: { orders: measure.count({ label: 'Orders' }) },
				dimensions: {}
			})
		})
	})
})

describe('field access', () => {
	const marked = createAnalytics({
		datasets: [orders, sales],
		sources: { main: source },
		tenant: () => 't',
		authorizeField: (dataset, key, access, ctx: { roles: string[] }) => {
			expectTypeOf(dataset.key).toEqualTypeOf<'orders' | 'sales'>()
			expectTypeOf(key).toEqualTypeOf<'margin' | 'marginRate' | 'customer'>()
			expectTypeOf(access).toEqualTypeOf<'staff'>()
			// @ts-expect-error not a measure or dimension of either dataset
			if (key === 'margn') return false
			// @ts-expect-error unmarked fields are never passed to authorizeField
			if (key === 'revenue') return false
			return ctx.roles.includes(access)
		}
	})

	test('access keys stay literal, and unmarked fields add none', () => {
		expectTypeOf<AccessKey<typeof sales>>().toEqualTypeOf<'staff'>()
		expectTypeOf<AccessKey<typeof orders>>().toEqualTypeOf<never>()
		expectTypeOf(
			dimension.number(order.col('amount'), { label: 'x', access: 'finance' })
				.access
		).toEqualTypeOf<'finance' | undefined>()
	})

	test('marked fields keep their query and result types', () => {
		type Row = AnalyticsResult<
			typeof marked,
			{
				dataset: 'sales'
				measures: ['margin', 'marginRate']
				groupBy: ['customer']
			}
		>['rows'][number]
		expectTypeOf<Row['margin']>().toEqualTypeOf<number | null>()
		expectTypeOf<Row['marginRate']>().toEqualTypeOf<Ratio | null>()
		expectTypeOf<Row['customer']['key']>().toEqualTypeOf<string | null>()

		const schema = marked.querySchema({ datasets: ['sales'] })
		expectTypeOf<z.infer<typeof schema>['dataset']>().toEqualTypeOf<'sales'>()
		expectTypeOf<z.infer<typeof schema>['measures'][number]>().toEqualTypeOf<
			'orders' | 'revenue' | 'margin' | 'marginRate'
		>()
	})
})

describe('typed tables and expressions', () => {
	test('columns are checked against the row type', () => {
		expectTypeOf(order.col('amount').sqlType).toEqualTypeOf<'number'>()
		expectTypeOf(order.col('createdAt').sqlType).toEqualTypeOf<'timestamp'>()
		expectTypeOf(order.col('status').sqlType).toEqualTypeOf<'string'>()
		expectTypeOf(order.col('isTest').sqlType).toEqualTypeOf<'boolean'>()

		typeOnly(() => {
			// @ts-expect-error a misspelled column
			order.col('amout')
			// @ts-expect-error JSON columns have no SQL type here
			order.col('metadata')
		})
	})

	test('operands must match the column type', () => {
		typeOnly(() => {
			eq(order.col('isTest'), false)
			// @ts-expect-error a string compared to a boolean column
			eq(order.col('isTest'), 'no')
			// @ts-expect-error a number column compared to a string column
			eq(order.col('amount'), order.col('status'))
			// @ts-expect-error arithmetic on a string
			order.col('status').div(2)
		})
	})

	test('measures and dimensions only accept expressions of the right type', () => {
		typeOnly(() => {
			// @ts-expect-error avg over a string
			measure.avg(order.col('status'), { label: 'x' })
			// @ts-expect-error share over a number
			measure.share({ label: 'x', numerator: order.col('amount') })
			dimension.enum(order.col('status'), {
				label: 'x',
				// @ts-expect-error labels must name every value the column can hold
				labels: { OPEN: 'Open' }
			})
			// A column typed only as text takes its values from the labels.
			dimension.enum(toText(order.col('status')), {
				label: 'x',
				labels: { A: 'A' }
			})
			dimension.computed({
				label: 'x',
				// @ts-expect-error values must cover every value the expression produces
				expr: caseWhen([[order.col('isTest'), 'test']], 'live'),
				values: { test: 'Test' }
			})
			// @ts-expect-error a typo in an enum value
			eq(order.col('status'), 'PAD')
			// @ts-expect-error inList values are checked against the column too
			inList(order.col('status'), ['OPEN', 'CLOSED'])
			dimension.relation<number>({
				label: 'x',
				// @ts-expect-error the key type must match the key column
				key: order.col('customerId'),
				name: order.col('customerId')
			})
		})
	})
})

describe('defineDataset', () => {
	const base = {
		key: 'checked',
		label: 'Checked',
		description: 'Type checks.',
		from: order,
		tenantColumn: order.col('tenantId'),
		time: { created: { column: order.col('createdAt'), label: 'Created' } }
	} as const

	test('a ratio may only name measures of the same dataset', () => {
		typeOnly(() => {
			defineDataset({
				...base,
				measures: {
					orders: measure.count({ label: 'Orders' }),
					// @ts-expect-error "order" is not a measure of this dataset
					rate: measure.ratio('order', 'orders', { label: 'Rate' })
				},
				dimensions: {}
			})
		})
	})

	test('time dimensions may only name declared time fields', () => {
		typeOnly(() => {
			defineDataset({
				...base,
				measures: { orders: measure.count({ label: 'Orders' }) },
				dimensions: {
					// @ts-expect-error "shipped" is not a time field of this dataset
					week: dimension.timeBucket('shipped', 'week')
				}
			})
		})
	})

	test('time fields only accept timestamp columns', () => {
		typeOnly(() => {
			defineDataset({
				...base,
				// @ts-expect-error amount is not a timestamp
				time: { created: { column: order.col('amount'), label: 'Created' } },
				measures: { orders: measure.count({ label: 'Orders' }) },
				dimensions: {}
			})
		})
	})
})

describe('queries and results', () => {
	type Query = AnalyticsQuery<typeof analytics>

	test('queries only name what the dataset has', () => {
		typeOnly(() => {
			const ok: Query = {
				dataset: 'orders',
				measures: ['orders', 'paidShare'],
				groupBy: ['status'],
				filters: [
					{ dimension: 'status', op: 'in', values: ['PAID'] },
					{ dimension: 'tag', op: 'in', values: ['Complaint'] },
					{ dimension: 'rating', op: 'between', from: 1, to: 3 },
					{
						dimension: 'week',
						op: 'between',
						from: '2026-01-05',
						to: '2026-02-02'
					}
				],
				period: { preset: 'lastMonth' }
			}
			const wrongMeasure: Query = {
				dataset: 'orders',
				// @ts-expect-error unknown measure
				measures: ['order']
			}
			const betweenOnEnum: Query = {
				dataset: 'orders',
				measures: ['orders'],
				// @ts-expect-error between is not an operator of a closed dimension
				filters: [{ dimension: 'status', op: 'between', from: 1, to: 2 }]
			}
			const inOnNumber: Query = {
				dataset: 'orders',
				measures: ['orders'],
				// @ts-expect-error in is not an operator of a numeric dimension
				filters: [{ dimension: 'rating', op: 'in', values: ['1'] }]
			}
			const unknownEnumValue: Query = {
				dataset: 'orders',
				measures: ['orders'],
				// @ts-expect-error not a status
				filters: [{ dimension: 'status', op: 'in', values: ['LOST'] }]
			}
			return [ok, wrongMeasure, betweenOnEnum, inOnNumber, unknownEnumValue]
		})
	})

	test('rows only have the grouped dimensions and the asked measures', async () => {
		typeOnly(async () => {
			const result = await analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'paidShare', 'revenue'],
					groupBy: ['status', 'region']
				},
				{ tenantId: 't' }
			)
			const row = result.rows[0]
			if (!row) return

			expectTypeOf(row.status.key).toEqualTypeOf<'OPEN' | 'PAID' | 'REFUNDED'>()
			expectTypeOf(row.region.key).toEqualTypeOf<RegionId | null>()
			expectTypeOf(row.orders).toEqualTypeOf<number>()
			expectTypeOf(row.paidShare).toEqualTypeOf<Ratio | null>()
			expectTypeOf(row.revenue).toEqualTypeOf<number | null>()
			expectTypeOf(result.totals.orders).toEqualTypeOf<number>()

			// @ts-expect-error not grouped by week
			row.week
			// @ts-expect-error not asked for
			row.customers
		})
	})

	test('a query built at runtime gives rows whose keys may be absent', () => {
		typeOnly(async () => {
			const ctx = { tenantId: 't' }
			const staff = Math.random() > 0.5
			const parsed = analytics.querySchema().parse({})
			const measures: ('orders' | 'revenue')[] = staff
				? ['orders', 'revenue']
				: ['orders']
			const built = await analytics.query(
				{
					dataset: 'orders',
					measures,
					groupBy: staff ? ['status'] : undefined
				},
				ctx
			)
			expectTypeOf(built.rows[0]?.orders).toEqualTypeOf<number | undefined>()
			expectTypeOf(built.totals.revenue).toEqualTypeOf<
				number | null | undefined
			>()
			expectTypeOf(built.rows[0]?.status?.key).toEqualTypeOf<
				'OPEN' | 'PAID' | 'REFUNDED' | undefined
			>()
			// @ts-expect-error never asked for
			built.totals.customers

			// One literal measure and one of two: only the literal one is surely there.
			const which = staff ? 'revenue' : 'customers'
			const mixed = await analytics.query(
				{ dataset: 'orders', measures: ['orders', which] },
				ctx
			)
			expectTypeOf(mixed.totals.orders).toEqualTypeOf<number>()
			expectTypeOf(mixed.totals.revenue).toEqualTypeOf<
				number | null | undefined
			>()

			// A parsed request may ask for anything the dataset has.
			const row = (await analytics.query(parsed, ctx)).rows[0]
			expectTypeOf(row?.paidShare).toEqualTypeOf<Ratio | null | undefined>()
			expectTypeOf(row?.week?.key).toEqualTypeOf<IsoDate | null | undefined>()
		})
	})

	test('a query written in place cannot break the rules query checks', () => {
		typeOnly(() => {
			const ctx = { tenantId: 't' }
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['status'],
					sort: { by: 'status' },
					compareToPrevious: true
				},
				ctx
			)
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error revenue is not one of the query's measures
					sort: { by: 'revenue' }
				},
				ctx
			)
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					period: { all: true },
					// @ts-expect-error all time has no previous period
					compareToPrevious: true
				},
				ctx
			)
		})
	})

	test('a function passes its generic query on with AnalyticsQuery<A, Q>', () => {
		typeOnly(async () => {
			const run = <const Q extends AnalyticsQuery<typeof analytics, Q>>(
				input: Q
			) => analytics.query(input, { tenantId: 't' })

			const result = await run({
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['status']
			})
			expectTypeOf(result.rows[0]?.status.label).toEqualTypeOf<
				string | undefined
			>()
			// @ts-expect-error the rules hold through the function
			run({ dataset: 'orders', measures: ['orders'], sort: { by: 'revenue' } })
		})
	})

	test('time buckets are keyed by date and parts by number', () => {
		type Result = AnalyticsResult<
			typeof analytics,
			{ dataset: 'orders'; measures: ['orders']; groupBy: ['week', 'hour'] }
		>
		expectTypeOf<
			Result['rows'][number]['week']['key']
		>().toEqualTypeOf<IsoDate | null>()
		expectTypeOf<Result['rows'][number]['hour']['key']>().toEqualTypeOf<
			number | null
		>()
	})
})

describe('stricter definitions', () => {
	test('relation keys come from the key column', () => {
		const region = table<Region>('regions')
		const byRegion = dimension.relation({
			label: 'Region',
			key: region.col('id'),
			name: region.col('name')
		})
		expectTypeOf<
			DimensionValue<typeof byRegion>['key']
		>().toEqualTypeOf<RegionId | null>()
	})

	test('groupOnly and filterOnly limit what queries may name', () => {
		const limited = defineDataset({
			key: 'limited',
			label: 'Limited',
			description: 'Access checks.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {
				status: dimension.enum(order.col('status'), {
					label: 'Status',
					labels: STATUS_LABELS,
					groupOnly: true
				}),
				amount: dimension.number(order.col('amount'), {
					label: 'Amount',
					filterOnly: true
				})
			}
		})
		type Query = DatasetQuery<typeof limited>

		expectTypeOf<{
			dataset: 'limited'
			measures: ['orders']
			groupBy: ['status']
			filters: [{ dimension: 'amount'; op: 'between'; from: 1; to: 2 }]
		}>().toExtend<Query>()
		expectTypeOf<{
			dataset: 'limited'
			measures: ['orders']
			groupBy: ['amount']
		}>().not.toExtend<Query>()
		expectTypeOf<{
			dataset: 'limited'
			measures: ['orders']
			filters: [{ dimension: 'status'; op: 'in'; values: ['OPEN'] }]
		}>().not.toExtend<Query>()
	})

	test('querySchema is typed for the datasets it was built for', () => {
		const schema = analytics.querySchema({ datasets: ['orders'] })
		expectTypeOf<z.infer<typeof schema>['dataset']>().toEqualTypeOf<'orders'>()
	})

	test('error details narrow by code', () => {
		typeOnly(() => {
			const error: unknown = null
			if (isAnalyticsError(error, 'unknown_value')) {
				expectTypeOf(error.details.valid).toEqualTypeOf<
					{ key: string; label: string }[]
				>()
			}
			if (isAnalyticsError(error) && error.code === 'forbidden') {
				expectTypeOf(error.details).toEqualTypeOf<undefined>()
			}
		})
	})

	test('a plain number is not a Ratio', () => {
		expectTypeOf<number>().not.toExtend<Ratio>()
		expectTypeOf<Ratio>().toExtend<number>()
	})
})

describe('nullability', () => {
	type Ticket = {
		id: string
		tenantId: string
		priority: 'LOW' | 'HIGH' | null
		kind: 'BUG' | 'IDEA'
		createdAt: Date
	}
	const ticket = table<Ticket>('tickets')
	const LABELS = { LOW: 'Low', HIGH: 'High' }

	test('columns keep their nullability', () => {
		expectTypeOf(ticket.col('priority').valueType).toEqualTypeOf<
			'LOW' | 'HIGH' | null
		>()
		expectTypeOf(ticket.col('kind').valueType).toEqualTypeOf<'BUG' | 'IDEA'>()
		typeOnly(() => {
			// @ts-expect-error compare with isNull, never with a null value
			eq(ticket.col('priority'), null)
		})
	})

	test('enum and computed keys are null only when their expression can be', () => {
		const tickets = defineDataset({
			key: 'tickets',
			label: 'Tickets',
			description: 'One row per ticket.',
			from: ticket,
			tenantColumn: ticket.col('tenantId'),
			time: { created: { column: ticket.col('createdAt'), label: 'Created' } },
			measures: { tickets: measure.count({ label: 'Tickets' }) },
			dimensions: {
				priority: dimension.enum(ticket.col('priority'), {
					label: 'Priority',
					labels: LABELS,
					empty: 'No priority'
				}),
				kind: dimension.enum(ticket.col('kind'), {
					label: 'Kind',
					labels: { BUG: 'Bug', IDEA: 'Idea' }
				}),
				urgent: dimension.computed({
					label: 'Urgent',
					expr: caseWhen([[eq(ticket.col('priority'), 'HIGH'), 'yes']]),
					values: { yes: 'Yes' }
				}),
				filled: dimension.computed({
					label: 'Priority set',
					expr: coalesce(ticket.col('priority'), 'LOW'),
					values: { LOW: 'Low', HIGH: 'High' }
				})
			}
		})
		const analytics = createAnalytics({
			datasets: [tickets],
			sources: { main: source },
			tenant: () => 't'
		})
		type Row = AnalyticsResult<
			typeof analytics,
			{
				dataset: 'tickets'
				measures: ['tickets']
				groupBy: ['priority', 'kind']
			}
		>['rows'][number]
		type Computed = AnalyticsResult<
			typeof analytics,
			{
				dataset: 'tickets'
				measures: ['tickets']
				groupBy: ['urgent', 'filled']
			}
		>['rows'][number]

		expectTypeOf<Row['priority']['key']>().toEqualTypeOf<
			'LOW' | 'HIGH' | null
		>()
		expectTypeOf<Row['kind']['key']>().toEqualTypeOf<'BUG' | 'IDEA'>()
		expectTypeOf<Computed['urgent']['key']>().toEqualTypeOf<'yes' | null>()
		expectTypeOf<Computed['filled']['key']>().toEqualTypeOf<'LOW' | 'HIGH'>()
	})
})

describe('result periods', () => {
	type Range = { from: IsoDate; to: IsoDate; timezone: string }
	type AllTime = { all: true; timezone: string }
	const both = createAnalytics({
		datasets: [orders, orderBook],
		sources: { main: source },
		tenant: () => 't'
	})
	type PeriodOf<Q> = AnalyticsResult<typeof both, Q>['period']

	test('follow the query, or the dataset default when it names none', () => {
		expectTypeOf(orderBook.defaultPeriod).toEqualTypeOf<{
			readonly all: true
		}>()
		expectTypeOf<
			PeriodOf<{ dataset: 'orders'; measures: ['orders'] }>
		>().toEqualTypeOf<Range>()
		expectTypeOf<
			PeriodOf<{
				dataset: 'orders'
				measures: ['orders']
				period: { all: true }
			}>
		>().toEqualTypeOf<AllTime>()
		expectTypeOf<
			PeriodOf<{ dataset: 'orderBook'; measures: ['orders']; period: null }>
		>().toEqualTypeOf<AllTime>()
		expectTypeOf<
			PeriodOf<{
				dataset: 'orderBook'
				measures: ['orders']
				period: { preset: 'today' }
			}>
		>().toEqualTypeOf<Range>()
	})

	test('a dataset of all time compares only when the query names a range', () => {
		typeOnly(() => {
			both.query(
				{
					dataset: 'orderBook',
					measures: ['orders'],
					period: { last: { days: 7 } },
					compareToPrevious: true
				},
				{}
			)
			both.query(
				// @ts-expect-error orderBook counts all time unless the query names a period
				{ dataset: 'orderBook', measures: ['orders'], compareToPrevious: true },
				{}
			)
		})
	})

	test('a query typed only as the schema gives either', () => {
		expectTypeOf<
			PeriodOf<AnalyticsQuery<typeof both>>
		>().toEqualTypeOf<ResultPeriod>()
	})

	test('a literal query needs no narrowing', () => {
		typeOnly(async () => {
			const result = await both.query(
				{ dataset: 'orders', measures: ['orders'] },
				{}
			)
			expectTypeOf(result.period.from).toEqualTypeOf<IsoDate>()
		})
	})
})

describe('integrations', () => {
	test('schema output can be passed straight to query', () => {
		typeOnly(async () => {
			const input = analytics.querySchema().parse({})
			const result = await analytics.query(input, { tenantId: 't' })
			expectTypeOf(result.period).toEqualTypeOf<ResultPeriod>()
			if ('from' in result.period)
				expectTypeOf(result.period.from).toEqualTypeOf<IsoDate>()
			// Only a range has a previous period.
			expectTypeOf(result.previous?.period.from).toEqualTypeOf<
				IsoDate | undefined
			>()
		})
	})

	test('caseWhen enforces matching SQL types and supports dates', () => {
		const dateCase = caseWhen(
			[[eq(order.col('status'), 'PAID'), order.col('createdAt')]],
			new Date(0)
		)
		expectTypeOf(dateCase.sqlType).toEqualTypeOf<'timestamp'>()
		expectTypeOf(dateCase.valueType).toEqualTypeOf<Date>()

		typeOnly(() => {
			caseWhen([
				[eq(order.col('status'), 'PAID'), 'yes'],
				// @ts-expect-error branches cannot mix string and number results
				[eq(order.col('status'), 'OPEN'), 1]
			])
			caseWhen(
				[[eq(order.col('status'), 'PAID'), 'yes']],
				// @ts-expect-error otherwise must share the branch SQL type
				42
			)
		})
	})

	test('coalesce strips null when any later argument is non-null', () => {
		type Item = {
			a: 'X' | null
			b: 'Y' | null
		}
		const item = table<Item>('items')
		const filled = coalesce(item.col('a'), item.col('b'), 'Z')
		const stillNullable = coalesce(item.col('a'), item.col('b'))

		expectTypeOf(filled.valueType).toEqualTypeOf<'X' | 'Y' | 'Z'>()
		expectTypeOf(stillNullable.valueType).toEqualTypeOf<'X' | 'Y' | null>()
	})

	test('manyToMany preserves branded and numeric key types', () => {
		type TagId = number & { readonly __brand: 'Tag' }
		type NumTag = { id: TagId; name: string }
		type Link = { orderId: string; tagId: TagId }
		const link = table<Link>('order_tags')
		const numTag = link.leftJoin(table<NumTag>('tags'), (t) =>
			eq(t.col('id'), link.col('tagId'))
		)
		const dim = dimension.manyToMany({
			label: 'Tag',
			through: {
				table: link,
				on: eq(link.col('orderId'), order.col('id')),
				key: numTag.col('id'),
				name: numTag.col('name')
			}
		})
		expectTypeOf<
			DimensionValue<typeof dim>['key']
		>().toEqualTypeOf<TagId | null>()
	})

	test('nullable closed dimensions reject null in in/notIn filters', () => {
		type Ticket = {
			id: string
			tenantId: string
			priority: 'LOW' | 'HIGH' | null
			createdAt: Date
		}
		const ticket = table<Ticket>('tickets')
		const tickets = defineDataset({
			key: 'tickets',
			label: 'Tickets',
			description: 'Tickets.',
			from: ticket,
			tenantColumn: ticket.col('tenantId'),
			time: { created: { column: ticket.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {
				priority: dimension.enum(ticket.col('priority'), {
					label: 'Priority',
					labels: { LOW: 'Low', HIGH: 'High' }
				})
			}
		})
		type TicketQuery = DatasetQuery<typeof tickets>
		typeOnly(() => {
			const ok: TicketQuery = {
				dataset: 'tickets',
				measures: ['count'],
				filters: [{ dimension: 'priority', op: 'in', values: ['LOW'] }]
			}
			const bad: TicketQuery = {
				dataset: 'tickets',
				measures: ['count'],
				// @ts-expect-error filter null with isEmpty, never in/notIn
				filters: [{ dimension: 'priority', op: 'in', values: [null] }]
			}
			return [ok, bad]
		})
	})

	test('queryBatch enforces QueryRules and toHttpError narrows by status', () => {
		typeOnly(() => {
			const ctx = { tenantId: 't' }
			queryBatch(
				analytics,
				{
					good: { dataset: 'orders', measures: ['orders'] },
					badSort: {
						dataset: 'orders',
						measures: ['orders'],
						// @ts-expect-error revenue is not one of the query's measures
						sort: { by: 'revenue' }
					},
					badCompare: {
						dataset: 'orders',
						measures: ['orders'],
						period: { all: true },
						// @ts-expect-error all time has no previous period
						compareToPrevious: true
					}
				},
				ctx
			)

			const http = toHttpError({} as never)
			if (http.status === 400) {
				expectTypeOf(http.code).toEqualTypeOf<'BAD_REQUEST'>()
				if (http.data.code === 'unknown_value') {
					expectTypeOf(http.data.details.valid).toEqualTypeOf<
						{ key: string; label: string }[]
					>()
				}
			}
		})
	})

	test('shapes check seriesKeys, segmentKeys and leaderboard meta keys', () => {
		typeOnly(async () => {
			const result = await analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['day', 'status']
				},
				{ tenantId: 't' }
			)
			presentTimeseries(result, {
				bucket: 'day',
				measure: 'orders',
				series: 'status',
				seriesKeys: ['OPEN', 'PAID']
			})
			presentTimeseries(result, {
				bucket: 'day',
				measure: 'orders',
				series: 'status',
				// @ts-expect-error LOST is not a valid status key
				seriesKeys: ['LOST']
			})
			presentDistribution(result, {
				by: 'status',
				measure: 'orders',
				// @ts-expect-error LOST is not a valid status key
				segmentKeys: ['LOST']
			})
			presentLeaderboard(result, {
				by: 'status',
				measure: 'orders',
				meta: (values) => ({
					rev: values.revenue ?? 0,
					// @ts-expect-error revnue is not an asked measure
					typo: values.revnue
				})
			})
		})
	})

	test('leftJoin makes columns nullable while innerJoin preserves non-nullability', () => {
		type TieredRegion = {
			id: RegionId
			name: string
			tier: 'GOLD' | 'SILVER'
		}
		const leftRegion = order.leftJoin(table<TieredRegion>('regions'), (r) =>
			eq(r.col('id'), order.col('regionId'))
		)
		const innerRegion = order.innerJoin(table<TieredRegion>('regions'), (r) =>
			eq(r.col('id'), order.col('regionId'))
		)

		expectTypeOf(leftRegion.col('tier').valueType).toEqualTypeOf<
			'GOLD' | 'SILVER' | null
		>()
		expectTypeOf(innerRegion.col('tier').valueType).toEqualTypeOf<
			'GOLD' | 'SILVER'
		>()
		expectTypeOf(
			coalesce(leftRegion.col('name'), 'Unknown').valueType
		).toEqualTypeOf<string>()

		const leftEnum = dimension.enum(leftRegion.col('tier'), {
			label: 'Tier',
			labels: { GOLD: 'Gold', SILVER: 'Silver' }
		})
		const innerEnum = dimension.enum(innerRegion.col('tier'), {
			label: 'Tier',
			labels: { GOLD: 'Gold', SILVER: 'Silver' }
		})
		expectTypeOf<DimensionValue<typeof leftEnum>['key']>().toEqualTypeOf<
			'GOLD' | 'SILVER' | null
		>()
		expectTypeOf<DimensionValue<typeof innerEnum>['key']>().toEqualTypeOf<
			'GOLD' | 'SILVER'
		>()
	})

	test('comparisons reject mismatched branded IDs and enums on both sides', () => {
		type OrderId = string & { readonly __brand: 'Order' }
		type BrandedOrder = Omit<Order, 'id'> & { id: OrderId }
		type Invoice = { id: string; kind: 'CHARGE' | 'CREDIT' }
		const brandedOrder = table<BrandedOrder>('orders')
		const region = table<Region>('regions')
		const invoice = table<Invoice>('invoices')

		typeOnly(() => {
			// Matching branded ID (with nullability on either side) passes.
			eq(brandedOrder.col('regionId'), region.col('id'))
			eq(region.col('id'), brandedOrder.col('regionId'))
			eq(brandedOrder.col('status'), literal('PAID'))
			// Explicit toText escape hatch still works.
			eq(toText(brandedOrder.col('status')), invoice.col('kind'))

			// @ts-expect-error OrderId cannot be compared to RegionId
			eq(brandedOrder.col('id'), region.col('id'))
			// @ts-expect-error incompatible enum columns cannot be compared directly
			eq(brandedOrder.col('status'), invoice.col('kind'))
			// @ts-expect-error literal value outside enum fails
			eq(brandedOrder.col('status'), literal('BOGUS'))
		})
	})

	test('arithmetic keeps non-nullability for add/sub/mul and nullable for div', () => {
		expectTypeOf(
			order.col('amount').sub(order.col('cost')).valueType
		).toEqualTypeOf<number>()
		expectTypeOf(order.col('amount').mul(2).valueType).toEqualTypeOf<number>()
		expectTypeOf(order.col('rating').add(1).valueType).toEqualTypeOf<
			number | null
		>()
		expectTypeOf(
			order.col('amount').add(order.col('rating')).valueType
		).toEqualTypeOf<number | null>()
		expectTypeOf(order.col('amount').div(2).valueType).toEqualTypeOf<
			number | null
		>()
	})

	test('sources, duplicate keys, empty datasets and groupOnly/filterOnly are checked', () => {
		const warehouseOrders = defineDataset({
			key: 'warehouseOrders',
			label: 'Warehouse orders',
			description: 'Warehouse copy.',
			from: order,
			source: 'warehouse',
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {}
		})

		typeOnly(() => {
			createAnalytics({
				datasets: [warehouseOrders],
				sources: { warehouse: source },
				tenant: () => 't'
			})
			createAnalytics({
				datasets: [warehouseOrders],
				// @ts-expect-error source "warehouse" is missing from sources
				sources: { main: source },
				tenant: () => 't'
			})
			createAnalytics({
				// @ts-expect-error orders names no source while multiple sources exist
				datasets: [orders, warehouseOrders],
				sources: { main: source, warehouse: source },
				tenant: () => 't'
			})
			createAnalytics({
				// @ts-expect-error at least one dataset is required
				datasets: [],
				sources: { main: source },
				tenant: () => 't'
			})
			// @ts-expect-error duplicate dataset keys fail typecheck
			createAnalytics({
				datasets: [orders, orders],
				sources: { main: source },
				tenant: () => 't'
			})
			dimension.enum(
				order.col('status'),
				// @ts-expect-error cannot be both groupOnly and filterOnly
				{
					label: 'Status',
					labels: STATUS_LABELS,
					groupOnly: true,
					filterOnly: true
				}
			)
		})
	})

	test('query bounds, IsoDate, numeric open filters and explain QueryRules', () => {
		type NumRegion = { id: number; name: string }
		type NumOrder = Omit<Order, 'regionId'> & { regionId: number | null }
		const numOrder = table<NumOrder>('orders')
		const numRegion = numOrder.leftJoin(table<NumRegion>('regions'), (r) =>
			eq(r.col('id'), numOrder.col('regionId'))
		)
		const numOrders = defineDataset({
			key: 'numOrders',
			label: 'Numeric orders',
			description: 'Orders with numeric region keys.',
			from: numOrder,
			tenantColumn: numOrder.col('tenantId'),
			time: {
				created: { column: numOrder.col('createdAt'), label: 'Created' }
			},
			measures: { orders: measure.count({ label: 'Orders' }) },
			dimensions: {
				region: dimension.relation({
					label: 'Region',
					key: numRegion.col('id'),
					name: numRegion.col('name')
				})
			}
		})
		const numAnalytics = createAnalytics({
			datasets: [numOrders],
			sources: { main: source },
			tenant: () => 't'
		})

		typeOnly(() => {
			const ctx = { tenantId: 't' }
			// Numeric open dimension accepts both numeric IDs and label strings.
			numAnalytics.query(
				{
					dataset: 'numOrders',
					measures: ['orders'],
					filters: [{ dimension: 'region', op: 'in', values: [1, 2, 'North'] }]
				},
				{}
			)
			// String open dimension rejects numbers.
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error region has string keys
					filters: [{ dimension: 'region', op: 'in', values: [1] }]
				},
				ctx
			)
			// Empty measures, >4 measures, and >2 groupBy fail on literal tuples.
			analytics.query(
				{
					dataset: 'orders',
					// @ts-expect-error at least one measure required
					measures: []
				},
				ctx
			)
			analytics.query(
				{
					dataset: 'orders',
					// @ts-expect-error at most 4 measures per query
					measures: [
						'orders',
						'customers',
						'revenue',
						'averageAmount',
						'medianAmount'
					]
				},
				ctx
			)
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error at most 2 groupBy dimensions per query
					groupBy: ['status', 'region', 'tag']
				},
				ctx
			)
			// IsoDate rejects malformed date literals.
			analytics.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error invalid ISO date literal
					period: { from: '2026/01/01', to: '2026-01-31' }
				},
				ctx
			)
			// explain enforces QueryRules.
			analytics.explain(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error revenue is not asked
					sort: { by: 'revenue' }
				},
				ctx
			)
			analytics.explain(
				{
					dataset: 'orders',
					measures: ['orders'],
					period: { all: true },
					// @ts-expect-error all time has no previous period
					compareToPrevious: true
				},
				ctx
			)
		})
	})

	test('defineDataset derivedMeasures and callback dimensions typecheck and merge', () => {
		const built = defineDataset({
			key: 'built',
			label: 'Built',
			description: 'Autocomplete builder test.',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: {
				created: { column: order.col('createdAt'), label: 'Created' },
				shipped: { column: order.col('shippedAt'), label: 'Shipped' }
			},
			measures: {
				orders: measure.count({ label: 'Orders' }),
				revenue: measure.sum(order.col('amount'), { label: 'Revenue' })
			},
			derivedMeasures: ({ ratio, resolved }) => ({
				revPerOrder: ratio('revenue', 'orders', { label: 'Revenue / order' }),
				forecast: resolved({
					label: 'Forecast',
					result: 'count',
					uses: ['orders']
				})
			}),
			dimensions: (dim) => ({
				status: dim.enum(order.col('status'), {
					label: 'Status',
					labels: STATUS_LABELS
				}),
				createdDay: dim.timeBucket('created', 'day'),
				shippedHour: dim.timePart('shipped', 'hour')
			})
		})

		const builtAnalytics = createAnalytics({
			datasets: [built],
			sources: { main: source },
			tenant: () => 't',
			resolvers: {
				built: {
					forecast: (input) => {
						// Filters and groupBy are typed for this dataset.
						for (const f of input.filters) {
							if (f.dimension === 'status' && f.op === 'in') {
								expectTypeOf(f.values).toEqualTypeOf<
									('OPEN' | 'PAID' | 'REFUNDED')[]
								>()
							}
						}
						expectTypeOf(input.groupBy).toEqualTypeOf<
							readonly ('status' | 'createdDay' | 'shippedHour')[]
						>()
						return { rows: input.rows.map(() => 1), totals: 1 }
					}
				}
			}
		})

		expectTypeOf<
			AnalyticsDatasetKey<typeof builtAnalytics>
		>().toEqualTypeOf<'built'>()
		expectTypeOf<
			AnalyticsDataset<typeof builtAnalytics, 'built'>
		>().toEqualTypeOf<typeof built>()
		expectTypeOf<AnalyticsContext<typeof analytics>>().toEqualTypeOf<{
			tenantId: string
		}>()
		expectTypeOf<RestrictedFieldKey<typeof sales>>().toEqualTypeOf<
			'margin' | 'marginRate' | 'customer'
		>()

		const parsedSchema = analytics.resultSchema('orders')
		type Parsed = z.infer<typeof parsedSchema>
		expectTypeOf<Parsed['totals']>().toEqualTypeOf<
			| {
					orders?: number
					customers?: number
					revenue?: number | null
					averageAmount?: number | null
					medianAmount?: number | null
					averageRating?: number | null
					refunded?: number
					paidShare?: Ratio | null
					refundRate?: Ratio | null
			  }
			| undefined
		>()
	})

	test('shapes, presenters, renderOutput, BatchChunk and rowSource types', () => {
		typeOnly(async () => {
			const ctx = { tenantId: 't' }
			const compared = await analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['day', 'status'],
					compareToPrevious: true
				},
				ctx
			)
			const kpi = toKpi(compared, 'orders')
			expectTypeOf(kpi.previous).toEqualTypeOf<number | null>()
			expectTypeOf(kpi.change).toEqualTypeOf<number | null>()

			const ts = toTimeseries(compared, {
				bucket: 'day',
				measure: 'orders',
				series: 'status'
			})
			expectTypeOf(ts.series[0]?.previous).toEqualTypeOf<
				{ bucket: string; value: number | null }[] | undefined
			>()

			const dist = toDistribution(compared, { by: 'status', measure: 'orders' })
			expectTypeOf(dist.segments[0]?.previous).toEqualTypeOf<
				number | null | undefined
			>()

			// Non-time-bucket rejected as bucket; duplicate axes rejected.
			toTimeseries(compared, {
				// @ts-expect-error status is not a time-bucket dimension
				bucket: 'status',
				measure: 'orders'
			})
			toTimeseries(compared, {
				bucket: 'day',
				// @ts-expect-error series cannot equal bucket
				series: 'day',
				measure: 'orders'
			})
			toPivot(compared, {
				rows: 'status',
				// @ts-expect-error columns cannot equal rows
				columns: 'status',
				measure: 'orders'
			})
			presentPivot(compared, {
				rows: 'day',
				// @ts-expect-error columns cannot equal rows
				columns: 'day',
				measure: 'orders'
			})

			// Typed keys, labels and order on presenters.
			presentDistribution(compared, {
				by: 'status',
				measure: 'orders',
				keys: { PAID: 'paid' },
				labels: { paid: 'Settled', OPEN: 'Open' },
				order: ['paid', 'OPEN', 'REFUNDED']
			})
			presentDistribution(compared, {
				by: 'status',
				measure: 'orders',
				keys: { PAID: 'paid' },
				// @ts-expect-error PAID was renamed to paid
				labels: { PAID: 'Settled' }
			})
			presentTimeseries(compared, {
				bucket: 'day',
				measure: 'orders',
				keys: { orders: 'volume' },
				// @ts-expect-error volme is not a wire key
				labels: { volme: 'Orders' }
			})

			// Typed presentTable rows and labels.
			const tbl = presentTable(compared, {
				columns: ['day', 'status', 'orders'],
				labels: { orders: 'Count' }
			})
			expectTypeOf(tbl.columns[0]?.key).toEqualTypeOf<
				'day' | 'status' | 'orders' | undefined
			>()
			expectTypeOf(tbl.rows[0]?.day).toEqualTypeOf<IsoDate | null | undefined>()
			expectTypeOf(tbl.rows[0]?.status).toEqualTypeOf<string | undefined>()
			expectTypeOf(tbl.rows[0]?.orders).toEqualTypeOf<number | undefined>()
			presentTable(compared, {
				columns: ['status', 'orders'],
				// @ts-expect-error ordrs is not a selected column
				labels: { ordrs: 'Count' }
			})

			// renderOutput gives narrowed output per kind without casts.
			const kpiOut = presentKpi(compared, 'orders')
			const label = renderOutput(
				kpiOut,
				{
					kpi: (o) => String(o.value),
					timeseries: (o) => o.granularity,
					distribution: (o) => String(o.total),
					table: (o) => String(o.columns.length),
					leaderboard: (o) => String(o.items.length),
					pivot: (o) => o.rowDimension.key
				},
				(o) => o.kind
			)
			expectTypeOf(label).toEqualTypeOf<string>()

			// BatchChunk narrows with chunk.error / chunk.result.
			for await (const chunk of streamBatch(
				analytics,
				{ total: { dataset: 'orders', measures: ['orders'] } },
				ctx
			)) {
				if (chunk.error) {
					expectTypeOf(chunk.error.message).toEqualTypeOf<string>()
				} else {
					expectTypeOf(chunk.result.totals.orders).toEqualTypeOf<number>()
				}
			}

			// Typed rowSource (both per-table and single-loader).
			rowSource<{ orders: Order; regions: Region }>({
				tables: {
					orders: ({ columns, filters }) => {
						expectTypeOf(columns[0]).toEqualTypeOf<
							| 'id'
							| 'tenantId'
							| 'customerId'
							| 'status'
							| 'amount'
							| 'cost'
							| 'rating'
							| 'regionId'
							| 'isTest'
							| 'createdAt'
							| 'shippedAt'
							| undefined
						>()
						for (const f of filters) {
							if (f.column === 'status' && f.op === 'in') {
								expectTypeOf(f.values).toEqualTypeOf<
									readonly ('OPEN' | 'PAID' | 'REFUNDED')[]
								>()
							}
							if (f.column === 'createdAt' && f.op === '>=') {
								expectTypeOf(f.value).toEqualTypeOf<Date>()
							}
						}
						return [{ id: '1', amount: 10 }]
					},
					regions: () => [{ id: 'r1' as RegionId, name: 'North' }]
				}
			})
			rowSource<{ orders: Order; regions: Region }>({
				load: (req) => {
					if (req.table === 'regions') {
						expectTypeOf(req.columns[0]).toEqualTypeOf<
							'id' | 'tenantId' | 'name' | undefined
						>()
					}
					return []
				}
			})

			// Multi-endpoint rowSource infers schema, per-tenant client, resources, filters and hanzio interop.
			type ApiUser = { id: string; team: 'a' | 'b' }
			type FakeApi = {
				cache: ActionCacheLike &
					(<T>(key: string, fn: () => Promise<T> | T) => Promise<T>)
				listUsers: () => Promise<ApiResponseLike<ApiUser[]>>
				safe: {
					listOrders: () => Promise<
						SafeResultLike<ApiResponseLike<{ items: Order[] }>>
					>
				}
			}
			const makeApi = (_tenant: string): FakeApi => ({}) as FakeApi
			const ordersRef = table<Order>('orders')
			const regionsRef = table<Region>('regions')

			const apiSource = rowSource({
				schema: { orders: ordersRef, regions: regionsRef },
				client: ({ tenant }) => makeApi(String(tenant)),
				cache: ({ client }) => client.cache,
				resources: {
					users: ({ client }) => client.listUsers(),
					regionMap: () => new Map<RegionId, Region>(),
					usersOfTeam: async ({ client }, team: ApiUser['team']) =>
						(await client.listUsers()).data.filter((u) => u.team === team),
					page: {
						ttlMs: 1000,
						load: (_ctx, page?: number) => [page ?? 0]
					}
				},
				tables: {
					orders: {
						rangeColumn: 'createdAt',
						key: 'all',
						load: async ({ client, filter, resource }) => {
							expectTypeOf(client).toEqualTypeOf<FakeApi>()
							expectTypeOf(filter.eq('status')).toEqualTypeOf<
								'OPEN' | 'PAID' | 'REFUNDED' | undefined
							>()
							expectTypeOf(filter.range('createdAt')).toEqualTypeOf<
								RowRangeFilter<Date> | undefined
							>()
							const users = await resource('users')
							expectTypeOf(users).toEqualTypeOf<ApiUser[]>()
							const regions = await resource('regionMap')
							expectTypeOf(regions).toEqualTypeOf<Map<RegionId, Region>>()
							// @ts-expect-error unknown resource name
							await resource('typo')
							// A loader's params are the params `resource` takes.
							expectTypeOf(await resource('usersOfTeam', 'a')).toEqualTypeOf<
								ApiUser[]
							>()
							// @ts-expect-error not a team
							await resource('usersOfTeam', 'c')
							// @ts-expect-error the team is required
							await resource('usersOfTeam')
							// @ts-expect-error users takes no params
							await resource('users', 'a')
							expectTypeOf(await resource('page')).toEqualTypeOf<number[]>()
							expectTypeOf(await resource('page', 2)).toEqualTypeOf<number[]>()
							return unwrap(client.safe.listOrders(), (body) => body.items)
						}
					},
					regions: () => []
				}
			})
			apiSource.invalidate({ resource: 'users', tenant: 't1' })
			apiSource.clear()

			// An async client factory types the client, with or without a schema.
			rowSource({
				client: async ({ tenant }) => makeApi(String(tenant)),
				cache: ({ client }) => client.cache,
				resources: { users: ({ client }) => client.listUsers() },
				tables: {
					orders: async ({ client, resource }) => {
						expectTypeOf(client).toEqualTypeOf<FakeApi>()
						expectTypeOf(await resource('users')).toEqualTypeOf<ApiUser[]>()
						// @ts-expect-error not a method of the client
						client.listUserz
						return []
					}
				}
			})
			rowSource({
				schema: { regions: regionsRef },
				client: async ({ tenant }) => makeApi(String(tenant)),
				tables: {
					regions: ({ client }) => {
						expectTypeOf(client).toEqualTypeOf<FakeApi>()
						return []
					}
				}
			})

			const badRangeConfig: TableLoaderConfig<'orders', Order> = {
				// @ts-expect-error invalid rangeColumn
				rangeColumn: 'nonExistent',
				load: () => []
			}
			void badRangeConfig

			// Direct callable ActionCache passes cleanly without factory ambiguity.
			const staticApi = makeApi('t1')
			rowSource({
				client: staticApi,
				cache: staticApi.cache,
				tables: { orders: () => [] }
			})

			// unwrap & collectPages narrow return types.
			const unwrappedItems = await unwrap(
				staticApi.safe.listOrders(),
				(body) => body.items
			)
			expectTypeOf(unwrappedItems).toEqualTypeOf<Order[]>()
			const response = {} as ApiResponseLike<ApiUser[]>
			const result = {} as SafeResultLike<ApiUser[], Error>
			expectTypeOf(await unwrap(response)).toEqualTypeOf<ApiUser[]>()
			expectTypeOf(await unwrap(Promise.resolve(result))).toEqualTypeOf<
				ApiUser[]
			>()
			expectTypeOf(await unwrap({ data: 1 })).toEqualTypeOf<number>()
			expectTypeOf(
				await unwrap(staticApi.listUsers(), (users) => users[0]?.team)
			).toEqualTypeOf<'a' | 'b' | undefined>()
			// @ts-expect-error not a response or a result
			await unwrap([1])
			const collected = await collectPages([] as ApiResponseLike<ApiUser[]>[])
			expectTypeOf(collected).toEqualTypeOf<ApiUser[]>()
		})
	})

	test('metrics registry narrows filters, custom requestKeys and MetricResult', () => {
		const defineMetric = metricDefiner<typeof analytics>()
		const countMetric = defineMetric({
			key: 'orders.count',
			kind: 'kpi',
			description: 'Count',
			filterSchema: z.object({
				status: z.enum(['OPEN', 'PAID', 'REFUNDED']).optional()
			}),
			query: ({ filters }) => ({
				dataset: 'orders',
				measures: ['orders'],
				filters: filters.status
					? [{ dimension: 'status', op: 'in', values: [filters.status] }]
					: []
			}),
			shape: (result) => presentKpi(result, 'orders')
		})
		const snapshotMetric = defineMetric({
			key: 'orders.snapshot',
			kind: 'kpi',
			description: 'Snapshot',
			supportsTimeRange: false,
			query: () => ({ dataset: 'orders', measures: ['orders'] }),
			shape: (result) => presentKpi(result, 'orders')
		})
		const reg = createMetricRegistry({
			analytics,
			metrics: [countMetric, snapshotMetric]
		})

		typeOnly(async () => {
			const ctx = { tenantId: 't' }
			// Custom requestKeys carry the exact metric output & narrowed previous/period.
			const collected = await reg.collect(
				{
					metrics: [
						{
							key: 'orders.count',
							requestKey: 'paidCount',
							filters: { status: 'PAID' }
						},
						{ key: 'orders.snapshot' }
					],
					period: { last: { days: 7 } },
					compareToPrevious: true
				},
				ctx
			)
			expectTypeOf(collected.results.paidCount?.previous).toEqualTypeOf<
				| {
						kind: 'kpi'
						value: number
						label?: string | undefined
						unit?: string | undefined
						prefix?: string | undefined
						suffix?: string | undefined
						trend?: 'up' | 'down' | 'flat' | undefined
						money?:
							| {
									currency: string | null
									minorUnits: number | null
									unit: 'minor' | 'major'
							  }
							| undefined
				  }
				| undefined
			>()
			expectTypeOf(
				collected.results['orders.snapshot']?.previous
			).toEqualTypeOf<undefined>()
			expectTypeOf(collected.results['orders.snapshot']?.period).toEqualTypeOf<
				{ all: true; timezone: string } | undefined
			>()

			// registry.one narrows previous to non-optional for ranged compareToPrevious: true.
			const oneCompared = await reg.one(
				'orders.count',
				{ period: { last: { days: 7 } }, compareToPrevious: true },
				ctx
			)
			expectTypeOf(oneCompared.previous.kind).toEqualTypeOf<'kpi'>()
			expectTypeOf(oneCompared.period.from).toEqualTypeOf<IsoDate>()

			const oneSnap = await reg.one(
				'orders.snapshot',
				{ period: { last: { days: 7 } }, compareToPrevious: true },
				ctx
			)
			expectTypeOf(oneSnap.previous).toEqualTypeOf<undefined>()
			expectTypeOf(oneSnap.period.all).toEqualTypeOf<true>()

			// requestSchema output still passes straight to run/collect.
			const parsed = reg.requestSchema.parse({})
			const dyn = await reg.collect(parsed, ctx)
			expectTypeOf(dyn.results['orders.count']).toEqualTypeOf<
				MetricResult<ReturnType<typeof presentKpi>> | undefined
			>()

			// Bad filter caught in collect.
			reg.collect(
				{
					metrics: [
						// @ts-expect-error LOST is not a valid status filter
						{ key: 'orders.count', filters: { status: 'LOST' } }
					]
				},
				ctx
			)
		})
	})

	test('table mapping, new expressions, formula, boolean, extended buckets, open filters, YoY, listValues and rowScope types', () => {
		type Ticket = {
			id: string
			orgId: string
			subject: string
			priority: number
			isUrgent: boolean
			openedAt: Date
			resolvedAt: Date | null
			revenue: number
			cost: number
		}
		const t = table<Ticket>('tickets', {
			schema: 'support',
			naming: 'snake_case',
			columns: { orgId: 'organization_id' }
		})

		typeOnly(() => {
			// Unknown column override is rejected at compile time.
			table<Ticket>('tickets', {
				columns: {
					// @ts-expect-error nope is not a column on Ticket
					nope: 'nope'
				}
			})
			// duration requires timestamps; ilike/contains require strings.
			const hrs = duration(t.col('resolvedAt'), t.col('openedAt'), 'hours')
			expectTypeOf(hrs).toEqualTypeOf<Expr<'number', number | null>>()
			// @ts-expect-error priority is a number, not a timestamp
			duration(t.col('priority'), t.col('openedAt'), 'hours')
			// @ts-expect-error priority is a number, not a string
			contains(t.col('priority'), 'x')
			ilike(lower(t.col('subject')), 'inv%')
			startsWith(t.col('subject'), 'VIP')
			endsWith(t.col('subject'), '!')
		})

		const ds = defineDataset({
			key: 'tickets',
			label: 'Tickets',
			description: 'Tickets',
			from: t,
			tenantColumn: t.col('orgId'),
			time: { opened: { column: t.col('openedAt'), label: 'Opened' } },
			measures: {
				count: measure.count({ label: 'Count' }),
				minP: measure.min(t.col('priority'), { label: 'Min' }),
				maxP: measure.max(t.col('priority'), { label: 'Max' }),
				p95: measure.percentile(
					duration(t.col('resolvedAt'), t.col('openedAt'), 'hours'),
					0.95,
					{ label: 'P95' }
				),
				revenue: measure.sum(t.col('revenue'), { label: 'Revenue' }),
				cost: measure.sum(t.col('cost'), { label: 'Cost' })
			},
			derivedMeasures: ({ formula }) => ({
				profit: formula((m) => m('revenue').sub(m('cost')), {
					label: 'Profit'
				}),
				margin: formula((m) => m('revenue').sub(m('cost')).div(m('revenue')), {
					label: 'Margin',
					result: 'ratio'
				})
			}),
			dimensions: (dim) => ({
				urgent: dim.boolean(t.col('isUrgent'), { label: 'Urgent' }),
				priority: dim.number(t.col('priority'), { label: 'Priority' }),
				hour: dim.timeBucket('opened', 'hour', {
					labelFor: (h) => {
						expectTypeOf(h).toEqualTypeOf<IsoHour>()
						return h
					}
				}),
				quarter: dim.timeBucket('opened', 'quarter', {
					labelFor: (q) => {
						expectTypeOf(q).toEqualTypeOf<IsoDate>()
						return q
					}
				}),
				year: dim.timeBucket('opened', 'year')
			})
		})

		const instance = createAnalytics({
			datasets: [ds],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: () => 'org-1',
			rowScope: () => eq(t.col('isUrgent'), true)
		})

		typeOnly(async () => {
			const res = await instance.query(
				{
					dataset: 'tickets',
					measures: ['profit', 'margin', 'p95'],
					groupBy: ['hour', 'urgent'],
					filters: [
						{ dimension: 'priority', op: 'gte', value: 2 },
						{ dimension: 'priority', op: 'between', from: 1 },
						{ dimension: 'hour', op: 'between', to: '2026-10-07T12:00' },
						{ dimension: 'quarter', op: 'lt', value: '2026-10-01' }
					],
					period: { preset: 'lastQuarter' },
					compare: 'previousYear'
				},
				{},
				{ bypassCache: true, timeoutMs: 5000 }
			)
			expectTypeOf(res.totals.profit).toEqualTypeOf<number | null>()
			expectTypeOf(res.totals.margin).toEqualTypeOf<Ratio | null>()
			expectTypeOf(res.rows[0]?.hour.key).toEqualTypeOf<
				IsoHour | null | undefined
			>()
			expectTypeOf(res.rows[0]?.urgent.key).toEqualTypeOf<
				'true' | 'false' | undefined
			>()
			expectTypeOf(res.previous.totals.profit).toEqualTypeOf<number | null>()

			// listValues narrows to discrete dimensions and key types
			const urgentValues = await instance.listValues('tickets', 'urgent', {})
			expectTypeOf(urgentValues[0]?.key).toEqualTypeOf<
				'true' | 'false' | undefined
			>()
			// @ts-expect-error priority is numeric, not a discrete listable dimension
			await instance.listValues('tickets', 'priority', {})
			// @ts-expect-error hour is a time bucket, not a discrete listable dimension
			await instance.listValues('tickets', 'hour', {})

			// compare on all-time period is rejected
			await instance.query(
				{
					dataset: 'tickets',
					measures: ['count'],
					period: { all: true },
					// @ts-expect-error all-time has no previous year to compare against
					compare: 'previousYear'
				},
				{}
			)

			// hourly filter rejects plain IsoDate; quarter filter rejects IsoHour
			await instance.query(
				{
					dataset: 'tickets',
					measures: ['count'],
					filters: [
						// @ts-expect-error hourly bucket requires IsoHour
						{ dimension: 'hour', op: 'gte', value: '2026-10-07' }
					]
				},
				{}
			)
			await instance.query(
				{
					dataset: 'tickets',
					measures: ['count'],
					filters: [
						// @ts-expect-error between requires at least one of from or to
						{ dimension: 'priority', op: 'between' }
					]
				},
				{}
			)

			// Unknown measure in derivedMeasures.formula is rejected
			defineDataset({
				key: 'badFormula',
				label: 'Bad',
				description: 'Bad',
				from: t,
				tenantColumn: t.col('orgId'),
				time: { opened: { column: t.col('openedAt'), label: 'Opened' } },
				measures: {
					revenue: measure.sum(t.col('revenue'), { label: 'Revenue' })
				},
				derivedMeasures: ({ formula }) => ({
					// @ts-expect-error missingMeasure is not a measure on this dataset
					broken: formula((m) => m('missingMeasure'), { label: 'Broken' })
				}),
				dimensions: {}
			})
		})
	})
})

describe('developer experience', () => {
	test('a measure and a dimension, or two measures, may not share a key', () => {
		typeOnly(() => {
			const base = {
				label: 'X',
				description: 'X',
				from: order,
				tenantColumn: order.col('tenantId'),
				time: { created: { column: order.col('createdAt'), label: 'Created' } }
			}
			// @ts-expect-error status is a measure and a dimension
			defineDataset({
				...base,
				key: 'clash',
				measures: { status: measure.count({ label: 'Status' }) },
				dimensions: {
					status: dimension.enum(order.col('status'), {
						label: 'Status',
						labels: STATUS_LABELS
					})
				}
			})
			// @ts-expect-error orders is a measure and a derived measure
			defineDataset({
				...base,
				key: 'twice',
				measures: { orders: measure.count({ label: 'Orders' }) },
				derivedMeasures: ({ resolved }) => ({
					orders: resolved({ label: 'Orders', result: 'count' })
				}),
				dimensions: {}
			})
		})
	})

	test('enum labels must name every member, and only members', () => {
		typeOnly(() => {
			dimension.enum(order.col('status'), {
				label: 'Status',
				labels: {
					OPEN: 'Open',
					PAID: 'Paid',
					REFUNDED: 'Refunded',
					// @ts-expect-error LOST is not a status
					LOST: 'Lost'
				}
			})
		})
	})

	test('a timeless dataset takes no period comparison', () => {
		typeOnly(async () => {
			const region = table<{ id: string; tenantId: string }>('regions')
			const regions = defineDataset({
				key: 'regions',
				label: 'Regions',
				description: 'Regions now.',
				from: region,
				tenantColumn: region.col('tenantId'),
				time: null,
				measures: { regions: measure.count({ label: 'Regions' }) },
				dimensions: {}
			})
			expectTypeOf<DatasetTimeKey<typeof regions>>().toEqualTypeOf<never>()
			const timeless = createAnalytics({
				datasets: [regions],
				sources: { main: source },
				tenant: (ctx: { tenantId: string }) => ctx.tenantId
			})
			const result = await timeless.query(
				{ dataset: 'regions', measures: ['regions'] },
				{ tenantId: 't' }
			)
			expectTypeOf(result.period).toEqualTypeOf<{
				all: true
				timezone: string
			}>()
			await timeless.query(
				{
					dataset: 'regions',
					measures: ['regions'],
					// @ts-expect-error nothing to compare with
					compareToPrevious: true
				},
				{ tenantId: 't' }
			)
		})
	})

	test('defineQuery keeps a query literal for reuse', () => {
		typeOnly(async () => {
			const revenueByStatus = analytics.defineQuery({
				dataset: 'orders',
				measures: ['revenue'],
				groupBy: ['status']
			})
			expectTypeOf(revenueByStatus.measures).toEqualTypeOf<
				readonly ['revenue']
			>()
			const result = await analytics.query(revenueByStatus, { tenantId: 't' })
			expectTypeOf(result.rows[0]?.revenue).toEqualTypeOf<
				number | null | undefined
			>()
			// @ts-expect-error not asked for
			result.rows[0]?.orders

			const defineQuery = queryDefiner<typeof analytics>()
			defineQuery({
				dataset: 'orders',
				measures: ['orders'],
				// @ts-expect-error sort by what the query returns
				sort: { by: 'revenue' }
			})
			analytics.defineQuery({
				dataset: 'orders',
				measures: ['orders'],
				// @ts-expect-error not a measure of orders
				groupBy: ['nope']
			})
		})
	})

	test('explainBatch holds each query to the rules of query', () => {
		typeOnly(() =>
			analytics.explainBatch(
				[
					{ dataset: 'orders', measures: ['orders'] },
					{
						dataset: 'orders',
						measures: ['orders'],
						// @ts-expect-error sort by what the query returns
						sort: { by: 'revenue' }
					}
				],
				{ tenantId: 't' }
			)
		)
	})

	test('onQuery events narrow on outcome and name known datasets', () => {
		typeOnly(() => {
			const onQuery = (event: AnalyticsQueryEvent<'orders'>) => {
				expectTypeOf(event.dataset).toEqualTypeOf<'orders' | null>()
				if (event.outcome === 'error') {
					expectTypeOf(event.error).toEqualTypeOf<unknown>()
				} else {
					expectTypeOf(event.error).toEqualTypeOf<undefined>()
				}
			}
			return onQuery
		})
	})

	test('key and query helpers for one dataset', () => {
		type O = typeof orders
		expectTypeOf<'orders' | 'revenue'>().toMatchTypeOf<DatasetMeasureKey<O>>()
		expectTypeOf<'status'>().toMatchTypeOf<DatasetDimensionKey<O>>()
		expectTypeOf<'status'>().toMatchTypeOf<DatasetGroupableKey<O>>()
		expectTypeOf<'status'>().toMatchTypeOf<DatasetFilterableKey<O>>()
		expectTypeOf<DatasetTimeKey<O>>().toEqualTypeOf<'created' | 'shipped'>()
		expectTypeOf<AnalyticsQueryFor<typeof analytics, 'orders'>>().toEqualTypeOf<
			DatasetQuery<O>
		>()
		const filter: AnalyticsFilterFor<typeof analytics, 'orders'> = {
			dimension: 'status',
			op: 'in',
			values: ['PAID']
		}
		void filter
	})

	test('metric request and result types for an API boundary', () => {
		typeOnly(() => {
			const defineMetric = metricDefiner<typeof analytics>()
			const registry = createMetricRegistry({
				analytics,
				metrics: [
					defineMetric({
						key: 'orders.count',
						kind: 'kpi',
						description: 'Orders',
						filterSchema: z.object({
							status: z.enum(['OPEN', 'PAID']).optional()
						}),
						query: () => ({ dataset: 'orders', measures: ['orders'] }),
						shape: (result) => presentKpi(result)
					})
				]
			})
			type Request = MetricRequestOf<typeof registry>
			const request: Request = {
				metrics: [{ key: 'orders.count', filters: { status: 'PAID' } }]
			}
			const wrong: Request = {
				// @ts-expect-error not a status
				metrics: [{ key: 'orders.count', filters: { status: 'LOST' } }]
			}
			expectTypeOf<
				MetricResultOf<typeof registry, 'orders.count'>['current']['kind']
			>().toEqualTypeOf<'kpi'>()
			const kept = registry.defineRequest({
				metrics: [{ key: 'orders.count' }]
			})
			expectTypeOf(kept.metrics[0].key).toEqualTypeOf<'orders.count'>()
			return [request, wrong]
		})
	})

	test('presenters need a measure only when the result has several', () => {
		typeOnly(async () => {
			const one = await analytics.query(
				{ dataset: 'orders', measures: ['orders'], groupBy: ['status'] },
				{ tenantId: 't' }
			)
			presentKpi(one)
			presentLeaderboard(one, {})
			presentDistribution(one, {})
			const two = await analytics.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['status']
				},
				{ tenantId: 't' }
			)
			// @ts-expect-error name the measure
			presentKpi(two)
			// @ts-expect-error name the measure
			presentLeaderboard(two, { by: 'status' })
			presentLeaderboard(two, { measure: 'revenue' })
		})
	})

	test('fluent expressions keep value types', () => {
		typeOnly(() => {
			order.col('status').eq('PAID')
			// @ts-expect-error not a status
			order.col('status').eq('LOST')
			// @ts-expect-error not a status
			order.col('status').in(['LOST'])
			// @ts-expect-error a number column takes numbers
			order.col('amount').between('a', 'b')
			expectTypeOf(
				order.col('rating').coalesce(0).valueType
			).toEqualTypeOf<number>()
			// @ts-expect-error and is for boolean expressions
			order.col('amount').and(order.col('isTest'))
			notExists(table<{ orderId: string }>('refunds'), (r) =>
				r.col('orderId').eq(order.col('id'))
			)
		})
	})

	test('custom QueryCaps, utility types, and groupingSets typing', () => {
		typeOnly(async () => {
			type WideCtx = { tenantId: string }
			const c: WideCtx = { tenantId: 't1' }
			const wide = createAnalytics({
				datasets: [orders],
				sources: { db: source },
				tenant: (caller: WideCtx) => caller.tenantId,
				maxMeasures: 6,
				maxGroupBy: 3
			})
			const narrow = createAnalytics({
				datasets: [orders],
				sources: { db: source },
				tenant: (caller: WideCtx) => caller.tenantId,
				maxMeasures: 2,
				maxGroupBy: 1
			})

			// Wide caps accept 6 measures & 3 groupBy, reject 7 measures & 4 groupBy.
			await wide.query(
				{
					dataset: 'orders',
					measures: [
						'orders',
						'revenue',
						'averageAmount',
						'averageRating',
						'customers',
						'refunded'
					],
					groupBy: ['status', 'region', 'day']
				},
				c
			)
			await wide.query(
				{
					dataset: 'orders',
					// @ts-expect-error exceeds maxMeasures: 6
					measures: [
						'orders',
						'revenue',
						'averageAmount',
						'averageRating',
						'customers',
						'refunded',
						'paidShare'
					]
				},
				c
			)
			await wide.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error exceeds maxGroupBy: 3
					groupBy: ['status', 'region', 'day', 'month']
				},
				c
			)

			// Narrow caps reject 3 measures & 2 groupBy.
			await narrow.query(
				{
					dataset: 'orders',
					// @ts-expect-error exceeds maxMeasures: 2
					measures: ['orders', 'revenue', 'refunded']
				},
				c
			)
			await narrow.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					// @ts-expect-error exceeds maxGroupBy: 1
					groupBy: ['status', 'region']
				},
				c
			)

			// Utility types & helpers preserve raised caps on `wide`.
			type WideKey = AnalyticsDatasetKey<typeof wide>
			expectTypeOf<WideKey>().toEqualTypeOf<'orders'>()
			type WideDs = AnalyticsDataset<typeof wide, 'orders'>
			expectTypeOf<WideDs['key']>().toEqualTypeOf<'orders'>()

			const defineWideQuery = queryDefiner<typeof wide>()
			const savedWide = defineWideQuery({
				dataset: 'orders',
				measures: [
					'orders',
					'revenue',
					'averageAmount',
					'averageRating',
					'customers',
					'refunded'
				],
				groupBy: ['status', 'region', 'day']
			})
			type SavedWideRes = AnalyticsResult<typeof wide, typeof savedWide>
			expectTypeOf<SavedWideRes['totals']['orders']>().toEqualTypeOf<number>()

			const runWide = <const Q extends AnalyticsQuery<typeof wide, Q>>(q: Q) =>
				wide.query(q, c)
			await runWide(savedWide)
			await queryBatch(wide, { w: savedWide }, c)

			// Grouping sets preserve literal tuples and per-set row types.
			const hSets = hierarchySets(['status', 'region'])
			expectTypeOf(hSets).toEqualTypeOf<
				readonly [
					readonly ['status', 'region'],
					readonly ['status'],
					readonly []
				]
			>()
			const cSets = crossGroupingSets([['status'], []], [['region'], []])
			expectTypeOf(cSets).toEqualTypeOf<
				readonly [
					readonly ['status', 'region'],
					readonly ['status'],
					readonly ['region'],
					readonly []
				]
			>()

			const gsRes = await wide.query(
				{
					dataset: 'orders',
					measures: ['orders', 'revenue'],
					groupBy: ['status', 'region'],
					groupingSets: hSets,
					compare: 'previousPeriod'
				},
				c
			)
			expectTypeOf(gsRes.groupingSets[0].groupBy).toEqualTypeOf<
				readonly ['status', 'region']
			>()
			expectTypeOf(gsRes.groupingSets[0].rows[0]?.status).toEqualTypeOf<
				{ key: 'OPEN' | 'PAID' | 'REFUNDED'; label: string } | undefined
			>()
			expectTypeOf(gsRes.groupingSets[1].groupBy).toEqualTypeOf<
				readonly ['status']
			>()
			expectTypeOf(gsRes.groupingSets[2].groupBy).toEqualTypeOf<readonly []>()
			expectTypeOf(gsRes.previous.groupingSets[0].groupBy).toEqualTypeOf<
				readonly ['status', 'region']
			>()

			// groupingSets rejects dimensions outside groupBy and rejects manyToMany.
			await wide.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['status'],
					// @ts-expect-error region is not in groupBy
					groupingSets: [['region']]
				},
				c
			)
			await wide.query(
				{
					dataset: 'orders',
					measures: ['orders'],
					groupBy: ['tag'],
					// @ts-expect-error manyToMany disallowed in groupingSets
					groupingSets: [['tag']]
				},
				c
			)
		})
	})

	test('money measures, MinorUnits brand, and compile-time currency requirement', () => {
		typeOnly(async () => {
			type Pay = {
				id: string
				tenantId: string
				currency: string
				amountMinor: number
				amountMajor: number
				createdAt: Date
			}
			const pay = table<Pay>('pay')
			const noCol = defineDataset({
				key: 'pay_no_col',
				label: 'Pay',
				description: 'No currency column.',
				from: pay,
				tenantColumn: pay.col('tenantId'),
				time: { created: { column: pay.col('createdAt'), label: 'Created' } },
				measures: {
					minor: measure.sum(pay.col('amountMinor'), {
						label: 'Minor',
						money: { unit: 'minor' }
					}),
					major: measure.sum(pay.col('amountMajor'), {
						label: 'Major',
						money: { unit: 'major' }
					})
				},
				dimensions: {}
			})
			const withCol = defineDataset({
				key: 'pay_with_col',
				label: 'Pay with col',
				description: 'Has currency column.',
				from: pay,
				tenantColumn: pay.col('tenantId'),
				currencyColumn: pay.col('currency'),
				time: { created: { column: pay.col('createdAt'), label: 'Created' } },
				measures: {
					minor: measure.sum(pay.col('amountMinor'), {
						label: 'Minor',
						money: { unit: 'minor' }
					})
				},
				dimensions: {}
			})

			// Dataset with currencyColumn does NOT require currency hook.
			createAnalytics({
				datasets: [withCol],
				sources: { db: source },
				tenant: () => 't1'
			})

			// Dataset with money measure and NO currencyColumn REQUIRES currency hook.
			// @ts-expect-error currency hook is required
			createAnalytics({
				datasets: [noCol],
				sources: { db: source },
				tenant: () => 't1'
			})

			// Fail-closed CurrencyScope rejects null / undefined at compile time.
			createAnalytics({
				datasets: [noCol],
				sources: { db: source },
				tenant: () => 't1',
				// @ts-expect-error null is not a valid CurrencyScope
				currency: () => null
			})

			const moneyApp = createAnalytics({
				datasets: [noCol],
				sources: { db: source },
				tenant: () => 't1',
				currency: (ctx: { multi: boolean }) =>
					ctx.multi ? mixedCurrency : 'EUR'
			})
			const res = await moneyApp.query(
				{ dataset: 'pay_no_col', measures: ['minor', 'major'] },
				{ multi: false }
			)
			expectTypeOf(res.totals.minor).toEqualTypeOf<MinorUnits | null>()
			expectTypeOf(res.totals.major).toEqualTypeOf<number | null>()
			// MinorUnits is assignable to number, but plain number is not MinorUnits.
			const asNum: number | null = res.totals.minor
			void asNum
			// @ts-expect-error plain number is not MinorUnits
			const notMinor: MinorUnits = 100
			void notMinor
		})
	})

	test('rowColumn overloads, drill-down projection, search gating, and access folding', () => {
		typeOnly(async () => {
			type Inv = {
				id: string
				tenantId: string
				currency: string
				reference: string | null
				amountMinor: number
				amountMajor: number
				internalNote: string | null
				createdAt: Date
			}
			const inv = table<Inv>('inv')

			// searchable is rejected on non-string columns
			rowColumn(inv.col('amountMinor'), {
				label: 'Amount',
				// @ts-expect-error searchable is only valid for string columns
				searchable: true
			})

			const dsWithRows = defineDataset({
				key: 'inv_rows',
				label: 'Invoices',
				description: 'With rows.',
				from: inv,
				tenantColumn: inv.col('tenantId'),
				currencyColumn: inv.col('currency'),
				time: { created: { column: inv.col('createdAt'), label: 'Created' } },
				measures: { count: measure.count({ label: 'Count' }) },
				dimensions: {},
				rows: {
					key: inv.col('id'),
					columns: {
						id: rowColumn(inv.col('id'), { label: 'ID' }),
						reference: rowColumn(inv.col('reference'), {
							label: 'Ref',
							searchable: true
						}),
						amountMinor: rowColumn(inv.col('amountMinor'), {
							label: 'Minor',
							money: { unit: 'minor' }
						}),
						amountMajor: rowColumn(inv.col('amountMajor'), {
							label: 'Major',
							money: { unit: 'major' }
						}),
						secret: rowColumn(inv.col('internalNote'), {
							label: 'Secret',
							access: 'row_secret'
						})
					},
					defaultSort: [{ by: 'id', direction: 'asc' }]
				}
			})

			const dsNoSearch = defineDataset({
				key: 'inv_no_search',
				label: 'No search',
				description: 'Rows without searchable cols.',
				from: inv,
				tenantColumn: inv.col('tenantId'),
				time: { created: { column: inv.col('createdAt'), label: 'Created' } },
				measures: { count: measure.count({ label: 'Count' }) },
				dimensions: {},
				rows: {
					key: inv.col('id'),
					columns: {
						id: rowColumn(inv.col('id'), { label: 'ID' })
					},
					defaultSort: [{ by: 'id', direction: 'asc' }]
				}
			})

			const dsNoRows = defineDataset({
				key: 'inv_no_rows',
				label: 'No rows',
				description: 'No rows config.',
				from: inv,
				tenantColumn: inv.col('tenantId'),
				time: { created: { column: inv.col('createdAt'), label: 'Created' } },
				measures: { count: measure.count({ label: 'Count' }) },
				dimensions: {}
			})

			// Restricted rowColumn folds into AccessKey and RestrictedFieldKey
			expectTypeOf<AccessKey<typeof dsWithRows>>().toEqualTypeOf<'row_secret'>()
			expectTypeOf<
				RestrictedFieldKey<typeof dsWithRows>
			>().toEqualTypeOf<'secret'>()

			const app = createAnalytics({
				datasets: [dsWithRows, dsNoSearch, dsNoRows],
				sources: { db: source },
				tenant: () => 't1',
				authorizeField: () => true
			})

			// Projected columns infer MinorUnits vs number vs string | null
			const projected = await app.rows(
				{ dataset: 'inv_rows' },
				{},
				{
					columns: ['id', 'amountMinor', 'amountMajor', 'reference'],
					search: 'abc'
				}
			)
			expectTypeOf(projected.rows[0]?.id).toEqualTypeOf<string | undefined>()
			expectTypeOf(projected.rows[0]?.amountMinor).toEqualTypeOf<
				MinorUnits | undefined
			>()
			expectTypeOf(projected.rows[0]?.amountMajor).toEqualTypeOf<
				number | undefined
			>()
			expectTypeOf(projected.rows[0]?.reference).toEqualTypeOf<
				string | null | undefined
			>()
			// Omitted includeTotal narrows totalCount to undefined; includeTotal: true narrows to number
			expectTypeOf(projected.totalCount).toEqualTypeOf<undefined>()
			const withTotal = await app.rows(
				{ dataset: 'inv_rows' },
				{},
				{ columns: ['id'], includeTotal: true }
			)
			expectTypeOf(withTotal.totalCount).toEqualTypeOf<number>()
			const dynamicTotal = await app.rows(
				{ dataset: 'inv_rows' },
				{},
				{ columns: ['id'], includeTotal: Math.random() > 0.5 }
			)
			expectTypeOf(dynamicTotal.totalCount).toEqualTypeOf<number | undefined>()

			// Search disallowed when dataset has no searchable column
			await app.rows(
				{ dataset: 'inv_no_search' },
				{},
				{
					// @ts-expect-error no searchable columns on inv_no_search
					search: 'abc'
				}
			)

			// Dataset without rows config disallowed in analytics.rows
			await app.rows(
				{
					// @ts-expect-error inv_no_rows has no rows config
					dataset: 'inv_no_rows'
				},
				{}
			)
		})
	})

	test('defineRollup and withRollups type safety', () => {
		typeOnly(() => {
			// Non-distributive RollupMeasureMappingFor resolves wide AggregateFn to never
			type WideMeasure = {
				readonly kind: 'aggregate'
				readonly result: 'number'
				readonly fn: AggregateFn
				readonly moneyUnit: undefined
				readonly label: string
				readonly description: string | undefined
				readonly access: string | undefined
				readonly node: never
			}
			expectTypeOf<
				RollupMeasureMappingFor<WideMeasure>
			>().toEqualTypeOf<never>()

			type Ev = {
				id: string
				tenantId: string
				status: 'paid' | 'open'
				amount: number
				createdAt: Date
			}
			type EvRollup = {
				tenantId: string
				bucket: Date
				bucketDate: string
				status: 'paid' | 'open'
				cnt: number
				amtSum: number
				amtAvg: number
			}
			const ev = table<Ev>('ev')
			const ru = table<EvRollup>('ev_ru')

			const ds = defineDataset({
				key: 'ev',
				label: 'Events',
				description: 'Events.',
				from: ev,
				tenantColumn: ev.col('tenantId'),
				time: { created: { column: ev.col('createdAt'), label: 'Created' } },
				measures: {
					count: measure.count({ label: 'Count' }),
					avgAmt: measure.avg(ev.col('amount'), { label: 'Avg' }),
					distinct: measure.countDistinct(ev.col('id'), { label: 'Distinct' })
				},
				dimensions: (d) => ({
					status: d.enum(ev.col('status'), {
						label: 'Status',
						labels: { paid: 'Paid', open: 'Open' }
					})
				})
			})

			const tenantless = defineDataset({
				key: 'global_ev',
				label: 'Global',
				description: 'No tenant.',
				from: ev,
				tenantColumn: null,
				time: { created: { column: ev.col('createdAt'), label: 'Created' } },
				measures: { count: measure.count({ label: 'Count' }) },
				dimensions: {}
			})

			// Valid rollup preserves exact dataset type via withRollups
			const okRollup = defineRollup(ds, {
				key: 'daily',
				from: ru,
				tenantColumn: ru.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ru.col('bucket'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: { status: ru.col('status') },
				measures: {
					count: ru.col('cnt'),
					avgAmt: { sum: ru.col('amtSum'), count: ru.col('cnt') }
				}
			})
			const wrapped = withRollups(ds, [okRollup])
			expectTypeOf(wrapped).toEqualTypeOf<typeof ds>()

			// Rejects pre-averaged Expr for avg measure
			defineRollup(ds, {
				key: 'bad_avg',
				from: ru,
				tenantColumn: ru.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ru.col('bucket'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {},
				measures: {
					// @ts-expect-error avg requires { sum, count }, not a single Expr
					avgAmt: ru.col('amtAvg')
				}
			})

			// Rejects countDistinct in rollup measures
			defineRollup(ds, {
				key: 'bad_distinct',
				from: ru,
				tenantColumn: ru.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ru.col('bucket'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {},
				measures: {
					// @ts-expect-error countDistinct cannot be mapped on a rollup
					distinct: ru.col('cnt')
				}
			})

			// Rejects missing preScoped
			// @ts-expect-error preScoped is required
			defineRollup(ds, {
				key: 'no_prescoped',
				from: ru,
				tenantColumn: ru.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ru.col('bucket'),
					timezone: 'UTC'
				},
				dimensions: {},
				measures: { count: ru.col('cnt') }
			})

			// Rejects columnType: 'date' with grain: 'hour'
			defineRollup(ds, {
				key: 'bad_date_hour',
				from: ru,
				tenantColumn: ru.col('tenantId'),
				// @ts-expect-error columnType 'date' cannot use grain 'hour'
				time: {
					field: 'created',
					grain: 'hour',
					column: ru.col('bucketDate'),
					columnType: 'date',
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {},
				measures: { count: ru.col('cnt') }
			})

			// Tenantless dataset requires tenantColumn: null on rollup
			defineRollup(tenantless, {
				key: 'bad_tenant',
				from: ru,
				// @ts-expect-error tenantless dataset requires tenantColumn: null
				tenantColumn: ru.col('tenantId'),
				time: {
					field: 'created',
					grain: 'day',
					column: ru.col('bucket'),
					timezone: 'UTC'
				},
				preScoped: true,
				dimensions: {},
				measures: { count: ru.col('cnt') }
			})
		})
	})
})
