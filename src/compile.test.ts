import { describe, expect, test } from 'bun:test'
import {
	allTenants,
	type AnyDataset,
	caseWhen,
	type CompiledStatement,
	contains,
	createAnalytics,
	defineDataset,
	type Dialect,
	dimension,
	duration,
	endsWith,
	eq,
	gt,
	hierarchySets,
	ilike,
	lower,
	measure,
	minutesAgo,
	startsWith,
	type Tenant,
	table
} from './index.js'
import { bigqueryDialect } from './dialects/bigquery.js'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type Order,
	type Refund,
	maintenance,
	orderBook,
	orders
} from './fixtures/orders.js'
import { sprays } from './fixtures/sprays.js'

const NOW = new Date('2026-10-07T10:00:00Z')

function analyticsFor(
	dialect: Dialect,
	datasets: readonly AnyDataset[] = [orders, orderBook]
) {
	return createAnalytics({
		datasets,
		sources: { main: { dialect, execute: async () => [] } },
		tenant: (ctx: { tenantId: string | readonly string[] }) => ctx.tenantId,
		timezone: () => 'Europe/Copenhagen',
		now: () => NOW
	})
}

const ctx = { tenantId: 'tenant-1' }

/** Queries the planner rules compile. */
const QUERIES = {
	ungrouped: {
		dataset: 'orders',
		measures: ['orders', 'revenue', 'medianAmount']
	},
	byStatusAndRegion: {
		dataset: 'orders',
		measures: ['orders', 'customers'],
		groupBy: ['status', 'region'],
		filters: [
			{ dimension: 'status', op: 'notIn', values: ['OPEN'] },
			{ dimension: 'region', op: 'isNotEmpty' }
		],
		period: { last: { days: 30 } },
		sort: { by: 'customers', direction: 'desc' },
		limit: 10
	},
	weeklyComputed: {
		dataset: 'orders',
		measures: ['orders', 'averageAmount'],
		groupBy: ['week', 'size'],
		filters: [{ dimension: 'rating', op: 'between', from: 1, to: 3 }],
		period: { preset: 'thisYear' },
		compareToPrevious: true
	}
} as const

const render = (statements: CompiledStatement[]) =>
	statements
		.map(
			(statement) =>
				`${statement.text}\n-- values: ${JSON.stringify(statement.values)}`
		)
		.join('\n\n')

/**
 * Queries whose statements every dialect snapshots: a tenant through a joined table, a median
 * and a share; a grouping with filters; and grouping sets capped set by set.
 */
const DIALECT_QUERIES = {
	measuresOverAPeriod: {
		dataset: 'sprays',
		measures: ['sprays', 'units', 'medianBattery', 'lowLiquidShare'],
		period: { last: { days: 30 } }
	},
	groupedAndFiltered: {
		dataset: 'sprays',
		measures: ['sprays', 'spraysPerUnit', 'averageBattery'],
		groupBy: ['week', 'placement'],
		filters: [
			{ dimension: 'unit', op: 'notIn', values: ['u9'] },
			{ dimension: 'battery', op: 'between', from: 10, to: 90 }
		],
		period: { preset: 'lastMonth' }
	},
	cappedGroupingSets: {
		dataset: 'sprays',
		measures: ['sprays'],
		groupBy: ['placement', 'day'],
		groupingSets: hierarchySets(['placement', 'day']),
		limit: 2,
		sort: { by: 'sprays', direction: 'desc' }
	}
} as const

describe('the statements each dialect compiles', () => {
	const dialects = {
		postgres: postgresDialect({ timestamps: 'utc' }),
		clickhouse: clickhouseDialect(),
		bigquery: bigqueryDialect()
	}
	for (const [name, dialect] of Object.entries(dialects)) {
		const analytics = createAnalytics({
			datasets: [sprays],
			sources: { main: { dialect, execute: async () => [] } },
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'Europe/Copenhagen',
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
		for (const [queryName, query] of Object.entries(DIALECT_QUERIES)) {
			test(`${name}: ${queryName}`, async () => {
				expect(render(await analytics.explain(query, ctx))).toMatchSnapshot()
			})
		}
	}
})

describe('postgres compiler', () => {
	const analytics = analyticsFor(postgresDialect({ timestamps: 'utc' }))

	test('a comparison reads both periods in one pass, filtered per measure', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'orders',
						measures: ['orders', 'paidShare', 'refundRate'],
						filters: [{ dimension: 'status', op: 'notIn', values: ['OPEN'] }],
						period: { last: { days: 7 } },
						compareToPrevious: true
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('a many-to-many filter is a correlated subquery; its totals skip the link', async () => {
		expect(
			render(
				await analytics.explain(
					{
						dataset: 'orders',
						measures: ['orders'],
						groupBy: ['tag'],
						filters: [{ dimension: 'tag', op: 'in', values: ['tag-complaint'] }]
					},
					ctx
				)
			)
		).toMatchSnapshot()
	})

	test('a tenant list scopes every statement', async () => {
		expect(
			render(
				await analytics.explain(QUERIES.byStatusAndRegion, {
					tenantId: ['tenant-1', 'tenant-2']
				})
			)
		).toMatchSnapshot()
	})

	test('a dataset without a tenant column has no tenant predicate', async () => {
		const everyTenant = createAnalytics({
			datasets: [maintenance],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: () => allTenants,
			now: () => NOW
		})

		expect(
			render(
				await everyTenant.explain(
					{
						dataset: 'maintenance',
						measures: ['cases', 'cost'],
						groupBy: ['kind'],
						filters: [{ dimension: 'technician', op: 'isNotEmpty' }]
					},
					{}
				)
			)
		).toMatchSnapshot()
	})
})

describe('planner rules', () => {
	const analytics = analyticsFor(postgresDialect())

	test('every statement filters by the tenant from the hook', async () => {
		const weekly = await analytics.explain(QUERIES.weeklyComputed, ctx)
		const multi = await analytics.explain(QUERIES.byStatusAndRegion, ctx)

		// Adjacent grouped comparison collapses into one CTE statement; non-additive grouped queries stay 2 statements.
		expect(weekly).toHaveLength(1)
		expect(multi).toHaveLength(2)
		for (const statement of [...weekly, ...multi]) {
			const placeholder = /\("orders"\."tenantId" = \$(\d+)\)/.exec(
				statement.text
			)
			expect(placeholder).not.toBeNull()
			expect(statement.values[Number(placeholder?.[1]) - 1]).toBe('tenant-1')
		}
	})

	test('a query without a tenant is refused', async () => {
		await expect(
			analytics.explain(QUERIES.ungrouped, { tenantId: '' })
		).rejects.toMatchObject({
			code: 'missing_tenant'
		})
	})

	describe('platform admins', () => {
		type Viewer =
			| { role: 'admin'; organizationId?: string }
			| { role: 'member'; organizationId: string }
		const sql: string[] = []
		const scoped = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						sql.push(text)
						return []
					}
				}
			},
			tenant: (viewer: Viewer) =>
				viewer.role === 'admin'
					? (viewer.organizationId ?? allTenants)
					: viewer.organizationId,
			now: () => NOW
		})
		const tenantFilter = '"orders"."tenantId" ='

		test('an admin without an organization queries every tenant', async () => {
			sql.length = 0
			// The tag filter runs the label lookup first; it finds nothing and fails.
			await expect(
				scoped.query(
					{
						dataset: 'orders',
						measures: ['orders'],
						filters: [{ dimension: 'tag', op: 'in', values: ['Complaint'] }]
					},
					{ role: 'admin' }
				)
			).rejects.toMatchObject({ code: 'unknown_value' })
			const statements = await scoped.explain(QUERIES.weeklyComputed, {
				role: 'admin'
			})

			expect(sql).toHaveLength(2)
			for (const text of [...sql, ...statements.map((s) => s.text)]) {
				expect(text).not.toContain(tenantFilter)
			}
		})

		test('an admin with an organization and a member are scoped to it', async () => {
			for (const viewer of [
				{ role: 'admin', organizationId: 'org-1' },
				{ role: 'member', organizationId: 'org-1' }
			] as const) {
				const [statement] = await scoped.explain(QUERIES.ungrouped, viewer)
				expect(statement?.text).toContain(tenantFilter)
				expect(statement?.values).toContain('org-1')
			}
		})

		test('a member without an organization is refused', async () => {
			await expect(
				scoped.explain(QUERIES.ungrouped, {
					role: 'member',
					organizationId: ''
				})
			).rejects.toMatchObject({ code: 'missing_tenant' })
		})
	})

	describe('tenant lists', () => {
		const sql: string[] = []
		const listed = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						sql.push(text)
						return []
					}
				}
			},
			tenant: (ctx: { tenants: unknown }) => ctx.tenants as Tenant,
			now: () => NOW
		})

		test('every statement and lookup filters by the list', async () => {
			sql.length = 0
			await expect(
				listed.query(
					{
						dataset: 'orders',
						measures: ['orders'],
						filters: [{ dimension: 'tag', op: 'in', values: ['Complaint'] }]
					},
					{ tenants: ['org-1', 'org-2'] }
				)
			).rejects.toMatchObject({ code: 'unknown_value' })
			const statements = await listed.explain(QUERIES.weeklyComputed, {
				tenants: ['org-1', 'org-2', 'org-1']
			})

			expect(sql).toHaveLength(2)
			for (const text of [...sql, ...statements.map((s) => s.text)]) {
				expect(text).toMatch(/\("orders"\."tenantId" IN \(\$\d+, \$\d+\)\)/)
			}
			// Duplicates are dropped.
			expect(
				statements[0]?.values.filter((value) => String(value).startsWith('org'))
			).toEqual(['org-1', 'org-2'])
		})

		test('one id compiles exactly like the scalar', async () => {
			expect(
				await listed.explain(QUERIES.byStatusAndRegion, { tenants: ['org-1'] })
			).toEqual(
				await listed.explain(QUERIES.byStatusAndRegion, { tenants: 'org-1' })
			)
		})

		test('an empty list matches no rows instead of every tenant', async () => {
			for (const statement of await listed.explain(QUERIES.weeklyComputed, {
				tenants: []
			})) {
				expect(statement.text).toStartWith('SELECT')
				expect(statement.text).toContain('WHERE (1 = 0) AND')
			}
		})

		test('a list with anything but tenant ids is refused', async () => {
			for (const tenants of [
				['org-1', ''],
				['org-1', null],
				[Number.NaN],
				[allTenants],
				[['org-1']]
			]) {
				await expect(
					listed.explain(QUERIES.ungrouped, { tenants })
				).rejects.toMatchObject({ code: 'missing_tenant' })
			}
		})
	})

	test('a named period overrides an all-time dataset default', async () => {
		const timeFilter = '"orders"."createdAt" >='
		const [byDefault] = await analytics.explain(
			{ dataset: 'orderBook', measures: ['orders'], period: null },
			ctx
		)
		const [named] = await analytics.explain(
			{
				dataset: 'orderBook',
				measures: ['orders'],
				period: { last: { days: 7 } }
			},
			ctx
		)

		expect(byDefault?.text).not.toContain(timeFilter)
		expect(named?.text).toContain(timeFilter)
	})

	test('a filter on a time bucket bounds the raw timestamp, intersected with the period', async () => {
		const [statement] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				filters: [
					{
						dimension: 'day',
						op: 'between',
						from: '2026-10-03',
						to: '2026-10-10'
					}
				]
			},
			ctx
		)

		// No date_trunc in WHERE, which no index could serve.
		expect(statement?.text).not.toContain('date_trunc')
		// max(1 Oct, 3 Oct) .. min(8 Oct, 11 Oct), in Copenhagen (UTC+2).
		expect(statement?.text).toContain("'2026-10-02T22:00:00.000Z'")
		expect(statement?.text).toContain("'2026-10-07T22:00:00.000Z'")
	})

	test('totals of a many-to-many grouping do not join the link table', async () => {
		const [rows, totals] = await analytics.explain(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['tag'] },
			ctx
		)

		expect(rows?.text).toContain('LEFT JOIN "order_tags"')
		expect(totals?.text).not.toContain('order_tags')
		expect(totals?.text).not.toContain('GROUP BY')
	})

	test('only the joins a query uses are added', async () => {
		const [plain] = await analytics.explain(
			{ dataset: 'orders', measures: ['orders'] },
			ctx
		)
		const [byRegion] = await analytics.explain(
			{ dataset: 'orders', measures: ['orders'], groupBy: ['region'] },
			ctx
		)

		expect(plain?.text).not.toContain('JOIN')
		expect(byRegion?.text).toContain('LEFT JOIN "regions" AS "regions"')
	})

	test('periods resolve in the timezone and reject more than two years', async () => {
		const [statement] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				period: { preset: 'yesterday' }
			},
			ctx
		)
		// 2026-10-06 in Copenhagen (UTC+2) starts at 22:00 UTC the day before.
		expect(statement?.text).toContain("'2026-10-05T22:00:00.000Z'")
		expect(statement?.text).toContain("'2026-10-06T22:00:00.000Z'")

		await expect(
			analytics.explain(
				{
					dataset: 'orders',
					measures: ['orders'],
					period: { from: '2023-01-01', to: '2026-01-01' }
				},
				ctx
			)
		).rejects.toMatchObject({ code: 'invalid_period' })
	})

	test('an invalid query fails with the schema error', async () => {
		await expect(
			analytics.explain({ dataset: 'orders', measures: ['nope'] } as never, ctx)
		).rejects.toMatchObject({ code: 'invalid_query' })
	})

	test('minutesAgo counts back from the query clock', async () => {
		const order = table<Order>('orders')
		const recent = defineDataset({
			key: 'recent',
			label: 'Recent',
			description: 'Recent',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: {
				lastQuarterHour: measure.countWhere(
					gt(order.col('createdAt'), minutesAgo(15)),
					{ label: 'Last 15 minutes' }
				)
			},
			dimensions: {}
		})

		const [statement] = await analyticsFor(postgresDialect(), [recent]).explain(
			{ dataset: 'recent', measures: ['lastQuarterHour'] },
			ctx
		)

		expect(statement?.values).toContain('2026-10-07T09:45:00.000Z')
	})
})

describe('startup validation', () => {
	const order = table<Order>('orders')
	const base = {
		label: 'X',
		description: 'X',
		from: order,
		tenantColumn: order.col('tenantId'),
		time: { created: { column: order.col('createdAt'), label: 'Created' } },
		dimensions: {}
	} as const

	test('a column that is not joined to the dataset fails at defineDataset', () => {
		const stray = table<Refund>('refunds')
		expect(() =>
			defineDataset({
				...base,
				key: 'stray',
				measures: {
					refunds: measure.countDistinct(stray.col('id'), { label: 'Refunds' })
				}
			})
		).toThrow(/not joined to orders/)
	})

	test('a computed value missing from its values fails at defineDataset', () => {
		expect(() =>
			defineDataset({
				...base,
				key: 'computed',
				measures: { orders: measure.count({ label: 'Orders' }) },
				dimensions: {
					paid: dimension.computed({
						label: 'Paid',
						// @ts-expect-error typecheck catches this; the runtime check covers untyped expressions
						expr: caseWhen([[eq(order.col('status'), 'PAID'), 'yes']], 'no'),
						values: { yes: 'Yes' }
					})
				}
			})
		).toThrow(/can produce "no"/)
	})
})

describe('filter and lookup statements', () => {
	test('notIn on a value that cannot be null does not repeat it for null', async () => {
		const [statement] = await analyticsFor(postgresDialect()).explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'size', op: 'notIn', values: ['large'] }]
			},
			ctx
		)

		expect(statement?.text.match(/CASE WHEN/g)).toHaveLength(1)
		expect(statement?.text).not.toContain('IS NULL')
	})

	type Region = { id: string; tenantId: string; name: string }
	type OrderTag = { orderId: string; tagId: string }
	type Tag = { id: string; tenantId: string; name: string }

	const order = table<Order>('orders')
	const region = order.leftJoin(table<Region>('regions'), (r) =>
		eq(r.col('id'), order.col('regionId'))
	)
	const orderTag = table<OrderTag>('order_tags')
	const tag = orderTag.leftJoin(table<Tag>('tags'), (t) =>
		eq(t.col('id'), orderTag.col('tagId'))
	)
	const lookedUp = defineDataset({
		key: 'orders',
		label: 'Orders',
		description: 'One row per order.',
		from: order,
		tenantColumn: order.col('tenantId'),
		time: { created: { column: order.col('createdAt'), label: 'Created' } },
		measures: { orders: measure.count({ label: 'Orders' }) },
		dimensions: {
			region: dimension.relation({
				label: 'Region',
				key: region.col('id'),
				name: region.col('name'),
				lookup: { tenantColumn: region.col('tenantId') }
			}),
			tag: dimension.manyToMany({
				label: 'Tag',
				through: {
					table: orderTag,
					on: eq(orderTag.col('orderId'), order.col('id')),
					key: tag.col('id'),
					name: tag.col('name')
				},
				lookup: { tenantColumn: null }
			})
		}
	})

	test('a lookup reads names from the dimension table, scoped by its own column', async () => {
		const sql: CompiledStatement[] = []
		const analytics = createAnalytics({
			datasets: [lookedUp],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (statement) => {
						sql.push(statement)
						return statement.text.includes('"label"')
							? [{ key: 'r1', label: 'North' }]
							: []
					}
				}
			},
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'in', values: ['north'] }]
			},
			ctx
		)

		const [lookup, query] = sql
		expect(lookup?.text).toContain('FROM "regions"')
		expect(lookup?.text).not.toContain('"orders"')
		expect(lookup?.text).toContain('"regions"."tenantId" = $1')
		expect(lookup?.values[0]).toBe('tenant-1')
		expect(query?.values).toContain('r1')
	})

	test('a shared dimension table is looked up without a tenant', async () => {
		const sql: string[] = []
		const analytics = createAnalytics({
			datasets: [lookedUp],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async ({ text }) => {
						sql.push(text)
						return [{ key: 't1', label: 'Complaint' }]
					}
				}
			},
			tenant: (ctx: { tenantId: string }) => ctx.tenantId,
			now: () => NOW
		})

		await analytics.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'tag', op: 'in', values: ['complaint'] }]
			},
			ctx
		)

		expect(sql[0]).toContain('FROM "tags"')
		expect(sql[0]).not.toContain('order_tags')
		expect(sql[0]).not.toContain('tenantId')
	})

	test('a lookup needs the key, the name and the tenant column on one table', () => {
		expect(() =>
			dimension.relation({
				label: 'Region',
				key: region.col('id'),
				name: region.col('name'),
				lookup: { tenantColumn: order.col('tenantId') }
			})
		).toThrow('columns of one table')
	})
})

describe('tables with their own naming, and text matching', () => {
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

	const ticket = table<Ticket>('tickets', {
		schema: 'support',
		naming: 'snake_case',
		columns: { orgId: 'organization_id' }
	})

	const tickets = defineDataset({
		key: 'tickets',
		label: 'Tickets',
		description: 'Support tickets.',
		from: ticket,
		tenantColumn: ticket.col('orgId'),
		time: { opened: { column: ticket.col('openedAt'), label: 'Opened' } },
		measures: {
			total: measure.count({ label: 'Total' }),
			minPriority: measure.min(ticket.col('priority'), { label: 'Min' }),
			maxPriority: measure.max(ticket.col('priority'), { label: 'Max' }),
			p95ResolutionHours: measure.percentile(
				duration(ticket.col('resolvedAt'), ticket.col('openedAt'), 'hours'),
				0.95,
				{ label: 'P95 hours' }
			),
			revenue: measure.sum(ticket.col('revenue'), { label: 'Revenue' }),
			cost: measure.sum(ticket.col('cost'), { label: 'Cost' }),
			billingTickets: measure.countWhere(
				contains(ticket.col('subject'), 'billing'),
				{ label: 'Billing' }
			),
			prefixMatch: measure.countWhere(
				startsWith(ticket.col('subject'), 'VIP_'),
				{ label: 'VIP prefix' }
			),
			suffixMatch: measure.countWhere(
				endsWith(ticket.col('subject'), '%urgent'),
				{ label: 'Urgent suffix' }
			),
			patternMatch: measure.countWhere(
				ilike(lower(ticket.col('subject')), 'inv%'),
				{ label: 'Invoice pattern' }
			)
		},
		derivedMeasures: ({ formula }) => ({
			netProfit: formula((m) => m('revenue').sub(m('cost')), {
				label: 'Net profit'
			}),
			margin: formula((m) => m('revenue').sub(m('cost')).div(m('revenue')), {
				label: 'Margin',
				result: 'ratio'
			})
		}),
		dimensions: (dim) => ({
			urgent: dim.boolean(ticket.col('isUrgent'), {
				label: 'Urgent',
				labels: { true: 'Urgent', false: 'Normal' }
			}),
			priority: dim.number(ticket.col('priority'), { label: 'Priority' }),
			hour: dim.timeBucket('opened', 'hour'),
			quarter: dim.timeBucket('opened', 'quarter'),
			year: dim.timeBucket('opened', 'year')
		})
	})

	test('schema prefix, column overrides and snake_case name the columns; text matching escapes wildcards', async () => {
		const pg = analyticsFor(postgresDialect(), [tickets])
		const ch = analyticsFor(clickhouseDialect(), [tickets])

		const [pgStmt] = await pg.explain(
			{
				dataset: 'tickets',
				measures: [
					'minPriority',
					'maxPriority',
					'p95ResolutionHours',
					'margin'
				],
				groupBy: ['hour', 'urgent'],
				filters: [
					{ dimension: 'priority', op: 'gte', value: 2 },
					{ dimension: 'hour', op: 'between', from: '2026-10-01T00:00' }
				]
			},
			ctx
		)
		expect(pgStmt?.text).toContain('FROM "support"."tickets"')
		expect(pgStmt?.text).toContain('"tickets"."organization_id" = $')
		expect(pgStmt?.text).toContain('"tickets"."opened_at"')
		expect(pgStmt?.text).toContain('"tickets"."resolved_at"')
		expect(pgStmt?.text).toContain('"tickets"."is_urgent"')

		const [chStmt] = await ch.explain(
			{
				dataset: 'tickets',
				measures: [
					'minPriority',
					'maxPriority',
					'p95ResolutionHours',
					'billingTickets'
				],
				groupBy: ['quarter', 'year'],
				filters: [{ dimension: 'priority', op: 'lt', value: 5 }]
			},
			ctx
		)
		expect(chStmt?.text).toContain('FROM `support`.`tickets`')
		expect(chStmt?.text).toContain('`tickets`.`organization_id` = {p')
		// The OrNull forms: an empty group is null, not zero.
		expect(chStmt?.text).toContain('minOrNull(')
		expect(chStmt?.text).toContain('maxOrNull(')
		expect(chStmt?.text).toContain('quantileExactInclusiveOrNull(0.95)')
		expect(chStmt?.text).toContain('ilike(')

		const [pgTextStmt] = await pg.explain(
			{
				dataset: 'tickets',
				measures: [
					'billingTickets',
					'prefixMatch',
					'suffixMatch',
					'patternMatch'
				]
			},
			ctx
		)
		expect(pgTextStmt?.text).toContain('ILIKE $')
		expect(pgTextStmt?.text).toContain("ESCAPE '\\'")
		// contains/startsWith/endsWith escape wildcards % and _
		expect(pgTextStmt?.values).toContain('%billing%')
		expect(pgTextStmt?.values).toContain('VIP\\_%')
		expect(pgTextStmt?.values).toContain('%\\%urgent')
		expect(pgTextStmt?.values).toContain('inv%')
	})

	test('compare previousYear plans two separate period statements and rowScope injects WHERE', async () => {
		const analytics = createAnalytics({
			datasets: [tickets],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: () => 't-1',
			rowScope: () => gt(ticket.col('priority'), 1),
			now: () => NOW
		})
		const stmts = await analytics.explain(
			{
				dataset: 'tickets',
				measures: ['total', 'netProfit'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYear'
			},
			{}
		)
		expect(stmts).toHaveLength(2)
		expect(stmts[0]?.text).toContain('"tickets"."priority" > $')
		expect(stmts[1]?.text).toContain('"tickets"."priority" > $')
		expect(stmts[0]?.text).toContain("'2026-10-01T00:00:00.000Z'")
		expect(stmts[1]?.text).toContain("'2025-10-01T00:00:00.000Z'")
	})
})

describe('SQL engine compiler optimizations', () => {
	test('promotes LEFT JOIN to INNER JOIN when WHERE strictly rejects NULL, and keeps LEFT JOIN otherwise', async () => {
		const analytics = analyticsFor(postgresDialect())

		// Filtered by region isNotEmpty -> promotes LEFT JOIN regions to INNER JOIN regions
		const [promoted] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				filters: [{ dimension: 'region', op: 'isNotEmpty' }]
			},
			ctx
		)
		expect(promoted?.text).toContain('INNER JOIN "regions"')
		expect(promoted?.text).not.toContain('LEFT JOIN "regions"')

		// Grouped by region with no non-null filter -> keeps LEFT JOIN so orders without a region stay
		const [preserved] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region']
			},
			ctx
		)
		expect(preserved?.text).toContain('LEFT JOIN "regions"')
		expect(preserved?.text).not.toContain('INNER JOIN "regions"')
	})

	test('prunes FK join when filtering by relation IN without selecting the dimension table', async () => {
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async () => [{ key: 'eu', label: 'Europe' }]
				}
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'Europe/Copenhagen',
			now: () => NOW
		})

		const [pruned] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			ctx
		)
		expect(pruned?.text).not.toContain('JOIN "regions"')
		expect(pruned?.text).toContain('"orders"."regionId" = $')

		// Grouping by region still needs regions.name, so the join stays while the filter stays pushed to orders.regionId
		const [grouped] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				filters: [{ dimension: 'region', op: 'in', values: ['Europe'] }]
			},
			ctx
		)
		expect(grouped?.text).toContain('JOIN "regions"')
		expect(grouped?.text).toContain('"orders"."regionId" = $')
	})

	test('deduplicates repeated parameters while keeping cross-column string bindings separate for Postgres enum safety', async () => {
		const parameterized = analyticsFor(
			postgresDialect({ inlineTimeBounds: false })
		)

		// Same column + same value + repeated Date boundary (when inlineTimeBounds is false) -> deduplicated cleanly
		const [compared] = await parameterized.explain(
			{
				dataset: 'orders',
				measures: ['orders', 'paidShare', 'refundRate'],
				period: { last: { days: 7 } },
				compareToPrevious: true
			},
			ctx
		)
		// Previously bound the boundary timestamp 10+ times; now only once!
		const boundaryCount = compared?.values.filter(
			(v) => v === '2026-09-30T22:00:00.000Z'
		).length
		expect(boundaryCount).toBe(1)

		const analytics = analyticsFor(postgresDialect())
		// Identical string value compared against two different columns (tenantId vs status)
		// MUST get distinct $n placeholders so Postgres does not unify text with an enum type.
		const [crossCol] = await analytics.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
			},
			{ tenantId: 'PAID' }
		)
		const paidBindings = crossCol?.values.filter((v) => v === 'PAID').length
		expect(paidBindings).toBe(2)
	})

	test('compiles Postgres GROUP BY GROUPING SETS with explicit matching expressions and __gid bitmask', async () => {
		const executed: { text: string; values: readonly unknown[] }[] = []
		const analytics = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						executed.push({ text: stmt.text, values: stmt.values })
						return [{ __gid: 3, m_orders: 5, m_revenue: 100 }]
					}
				}
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})

		const batch = analytics.batch()
		await Promise.all([
			analytics.query(
				{ dataset: 'orders', measures: ['orders', 'revenue'] },
				ctx,
				{ batch }
			),
			analytics.query(
				{ dataset: 'orders', measures: ['orders'], groupBy: ['status'] },
				ctx,
				{ batch }
			),
			analytics.query(
				{ dataset: 'orders', measures: ['revenue'], groupBy: ['size'] },
				ctx,
				{ batch }
			)
		])

		expect(executed).toHaveLength(1)
		const sql = executed[0]?.text ?? ''
		expect(sql).toContain('GROUPING(')
		expect(sql).toContain('AS "__gid"')
		expect(sql).toContain('GROUP BY GROUPING SETS (')
		expect(sql).toContain('()')
		// Postgres forbids positional ordinals in GROUPING SETS
		expect(sql).not.toMatch(/GROUPING SETS \([^)]*\(\d+\)/)
	})

	test('compiles Postgres 2-stage hash count(DISTINCT) and keeps count(DISTINCT) on other dialects', async () => {
		const forSprays = (dialect: Dialect) =>
			createAnalytics({
				datasets: [sprays],
				sources: { main: { dialect, execute: async () => [] } },
				tenant: (c: { tenantId: string }) => c.tenantId,
				timezone: () => 'Europe/Copenhagen',
				now: () => NOW,
				resolvers: {
					sprays: {
						spraysPerDay: ({ rows, totals }) => ({
							rows: rows.map((r) => r.values.sprays),
							totals: totals.sprays
						})
					}
				}
			})
		const pg = forSprays(postgresDialect())
		const ch = forSprays(clickhouseDialect())
		const query = {
			dataset: 'sprays' as const,
			measures: ['units', 'sprays', 'averageBattery'] as const,
			groupBy: ['placement'] as const,
			period: { last: { days: 30 } }
		}

		const [pgGrouped, pgTotals] = await pg.explain(query, ctx)
		expect(pgGrouped?.text).not.toContain('count(DISTINCT')
		expect(pgGrouped?.text).toContain('AS "__dk"')
		expect(pgGrouped?.text).toContain(
			'count(*) FILTER (WHERE "_cd"."__dk" IS NOT NULL)'
		)
		expect(pgTotals?.text).not.toContain('count(DISTINCT')
		expect(pgTotals?.text).toContain('AS "__dk"')

		const [chGrouped] = await ch.explain(query, ctx)
		expect(chGrouped?.text).toContain('uniqExact(')
	})

	test('a self-join keeps distinct keys, time bounds and deferred foreign keys separate', async () => {
		const revision = table<{
			id: string
			parentId: string | null
			authorId: string
			createdAt: Date
			tenantId: string
		}>('revisions')
		const parent = revision.leftJoin(revision, (p) =>
			eq(p.col('id'), revision.col('parentId'))
		)
		const people = table<{ id: string; name: string }>('people')
		const author = revision.leftJoin(people, (p) =>
			eq(p.col('id'), revision.col('authorId'))
		)
		const parentAuthor = parent.leftJoin(people, (p) =>
			eq(p.col('id'), parent.col('authorId'))
		)
		const revisions = defineDataset({
			key: 'revisions',
			label: 'Revisions',
			description: 'A revision with an optional parent',
			from: revision,
			tenantColumn: revision.col('tenantId'),
			time: {
				created: { column: revision.col('createdAt'), label: 'Created' },
				parentCreated: {
					column: parent.col('createdAt'),
					label: 'Parent created'
				}
			},
			measures: {
				count: measure.count({ label: 'Count' }),
				revisions: measure.countDistinct(revision.col('id'), {
					label: 'Revisions'
				}),
				originals: measure.countDistinct(revision.col('id'), {
					label: 'Original revisions',
					where: revision.col('parentId').isNull()
				}),
				parents: measure.countDistinct(parent.col('id'), { label: 'Parents' })
			},
			dimensions: {
				month: dimension.timeBucket('created', 'month'),
				parentMonth: dimension.timeBucket('parentCreated', 'month'),
				author: dimension.relation({
					key: author.col('id'),
					name: author.col('name'),
					label: 'Author'
				}),
				parentAuthor: dimension.relation({
					key: parentAuthor.col('id'),
					name: parentAuthor.col('name'),
					label: 'Parent author'
				})
			}
		})
		const pg = analyticsFor(postgresDialect(), [revisions])
		const query = {
			dataset: 'revisions',
			time: 'created',
			period: { from: '2026-10-01', to: '2026-10-31' },
			measures: ['count'],
			totals: false
		} as const
		const [distinct] = await pg.explain(
			{ ...query, measures: ['revisions', 'parents'] },
			ctx
		)
		expect(distinct?.text).toContain('count(DISTINCT "revisions"."id")')
		expect(distinct?.text).toContain('count(DISTINCT "revisions_2"."id")')
		const [shared] = await pg.explain(
			{ ...query, measures: ['revisions', 'originals'] },
			ctx
		)
		expect(shared?.text).toContain('"revisions"."id" AS "__dk"')
		expect(shared?.text).toContain('bool_or(("revisions"."parentId" IS NULL))')
		// A parent's date may be outside the period, or null when there's no parent.
		const [months] = await pg.explain(
			{ ...query, groupBy: ['month', 'parentMonth'] },
			ctx
		)
		expect(months?.text).toContain(`DATE '2026-10-01' AS "g_month"`)
		expect(months?.text).toContain(
			`date_trunc('month', (("revisions_2"."createdAt") AT TIME ZONE`
		)
		const [authors] = await pg.explain(
			{ ...query, groupBy: ['author', 'parentAuthor'] },
			ctx
		)
		expect(authors?.text).toContain('"revisions"."authorId" AS "__fk0"')
		expect(authors?.text).toContain('"revisions_2"."authorId" AS "__fk1"')
	})

	test('compiles Postgres compact inList: scalar =/<>, small IN, and = ANY($n) / <> ALL($n) for 6+ values', async () => {
		const pg = analyticsFor(postgresDialect())

		const [one] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
			},
			ctx
		)
		expect(one?.text).toContain('"orders"."status" = $')
		expect(one?.text).not.toContain(' IN (')

		const [two] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'status', op: 'in', values: ['PAID', 'OPEN'] }]
			},
			ctx
		)
		expect(two?.text).toContain('"orders"."status" IN ($')

		const manyIds = [
			'org-1',
			'org-2',
			'org-3',
			'org-4',
			'org-5',
			'org "6", \\NULL\\'
		]
		const [many] = await pg.explain(
			{ dataset: 'orders', measures: ['orders'] },
			{ tenantId: manyIds }
		)
		expect(many?.text).toContain('"orders"."tenantId" = ANY($')
		expect(many?.values[0]).toBe(
			'{"org-1","org-2","org-3","org-4","org-5","org \\"6\\", \\\\NULL\\\\"}'
		)

		const [manyNotIn] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [
					{
						dimension: 'region',
						op: 'notIn',
						values: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']
					}
				]
			},
			ctx
		)
		expect(manyNotIn?.text).toContain('<> ALL($')
	})

	test('defers Postgres to_char past native date grouping and skips redundant UTC conversions', async () => {
		const utc = createAnalytics({
			datasets: [orders],
			sources: {
				main: { dialect: postgresDialect(), execute: async () => [] }
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			timezone: () => 'UTC',
			now: () => NOW
		})
		const [stmt] = await utc.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['day'],
				period: { last: { days: 7 } }
			},
			ctx
		)
		const sql = stmt?.text ?? ''
		expect(sql).not.toContain("AT TIME ZONE 'UTC' AT TIME ZONE 'UTC'")
		expect(sql).toContain("AT TIME ZONE INTERVAL '0 minutes'")
		expect(sql).toContain('::date AS "g_day"')
		expect(sql).toContain('to_char("_b"."g_day", \'YYYY-MM-DD\') AS "g_day"')
	})

	test('compiles Postgres parallel 2-stage GROUPING SETS, defers leaf LEFT JOINs, and skips bounded window caps', async () => {
		const pg = analyticsFor(postgresDialect())

		// Bounded grouping sets (status x size <= 9 rows < limit 20) skip row_number() window
		const [boundedGs] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['revenue'],
				groupBy: ['status', 'size'],
				groupingSets: hierarchySets(['status', 'size']),
				limit: 20,
				period: { last: { days: 7 } }
			},
			ctx
		)
		expect(boundedGs?.text).toContain('FROM (\nSELECT ')
		expect(boundedGs?.text).toContain(') AS "_gs_in"')
		expect(boundedGs?.text).toContain('GROUP BY GROUPING SETS (')
		expect(boundedGs?.text).not.toContain('row_number()')

		// Leaf to-one relation LEFT JOIN is deferred past inner aggregation
		const [deferred] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['region'],
				period: { last: { days: 7 } },
				totals: false
			},
			ctx
		)
		expect(deferred?.text).toContain(') AS "_pre" LEFT JOIN "regions"')
		expect(deferred?.text).toContain('"orders"."regionId" AS "__fk0"')
	})

	test('compiles unbounded adjacent grouped comparisons as 1 CTE+UNION ALL and rolls up bounded avg/share totals in JS', async () => {
		const pg = analyticsFor(postgresDialect())

		// Unbounded adjacent grouped comparison: 1 CTE + UNION ALL statement covering both periods and totals
		const cmpStmts = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders', 'averageAmount', 'paidShare'],
				groupBy: ['region'],
				period: { last: { days: 7 } },
				compareToPrevious: true
			},
			ctx
		)
		expect(cmpStmts).toHaveLength(1)
		expect(cmpStmts[0]?.text).toContain('"_cmp" AS MATERIALIZED (')
		expect(cmpStmts[0]?.text).toContain('SELECT 0 AS "__part"')
		expect(cmpStmts[0]?.text).toContain('SELECT 1 AS "__part"')
		expect(cmpStmts[0]?.text).toContain('SELECT 2 AS "__part"')
		expect(cmpStmts[0]?.text).toContain('SELECT 3 AS "__part"')

		// Bounded avg + share grouped query: 1 statement (rolls up totals via hidden sum/count helpers)
		const boundedAvg = await pg.explain(
			{
				dataset: 'orders',
				measures: ['averageAmount', 'paidShare'],
				groupBy: ['status'],
				period: { last: { days: 7 } }
			},
			ctx
		)
		expect(boundedAvg).toHaveLength(1)
		expect(boundedAvg[0]?.text).toContain('AS "__rs_')
		expect(boundedAvg[0]?.text).toContain('AS "__rc_')
	})

	test('deduplicates identical currency min/max carrier aggregates across sibling money measures', async () => {
		const row = table<{
			id: string
			tenantId: string
			currency: string
			gross: number
			net: number
			tax: number
			createdAt: Date
		}>('invoices')
		const invoices = defineDataset({
			key: 'invoices',
			label: 'Invoices',
			description: 'Invoices with several money measures.',
			from: row,
			tenantColumn: row.col('tenantId'),
			currencyColumn: row.col('currency'),
			time: { created: { column: row.col('createdAt'), label: 'Created' } },
			measures: {
				gross: measure.sum(row.col('gross'), {
					label: 'Gross',
					money: { unit: 'minor' }
				}),
				net: measure.sum(row.col('net'), {
					label: 'Net',
					money: { unit: 'minor' }
				}),
				tax: measure.sum(row.col('tax'), {
					label: 'Tax',
					money: { unit: 'minor' }
				})
			},
			dimensions: {}
		})
		const pg = analyticsFor(postgresDialect(), [invoices])
		const [stmt] = await pg.explain(
			{ dataset: 'invoices', measures: ['gross', 'net', 'tax'] },
			ctx
		)
		const minMatches = stmt?.text.match(/min\(coalesce\(/g) ?? []
		const maxMatches = stmt?.text.match(/max\(coalesce\(/g) ?? []
		expect(minMatches).toHaveLength(1)
		expect(maxMatches).toHaveLength(1)
	})

	test('uses correlated EXISTS semi-join for open relation/M2M lookups, prunes lookup-resolved notIn FKs, and keeps time isEmpty SARGable', async () => {
		const executed: string[] = []
		const pg = createAnalytics({
			datasets: [orders],
			sources: {
				main: {
					dialect: postgresDialect(),
					execute: async (stmt) => {
						executed.push(stmt.text)
						return [{ key: 'r1', label: 'North' }]
					}
				}
			},
			tenant: (c: { tenantId: string }) => c.tenantId,
			now: () => NOW
		})

		await pg.listValues('orders', 'region', ctx)
		expect(executed[0]).toContain('FROM "regions" AS "regions"')
		expect(executed[0]).toContain('EXISTS (SELECT 1 FROM "orders"')

		executed.length = 0
		await pg.listValues('orders', 'tag', ctx)
		expect(executed[0]).toContain('FROM "tags" AS "tags"')
		expect(executed[0]).toContain('EXISTS (SELECT 1 FROM "orders"')

		// Lookup-resolved notIn prunes the FK join on orders.regionId
		executed.length = 0
		await pg.query(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'region', op: 'notIn', values: ['North'] }]
			},
			ctx
		)
		const mainSql = executed.find((sql) => sql.includes('count(*)')) ?? ''
		expect(mainSql).not.toContain('JOIN "regions"')
		expect(mainSql).toContain('"orders"."regionId" <> $')

		// SARGable isEmpty / isNotEmpty on time dimensions tests raw timestamp directly
		const [timeEmpty] = await pg.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				filters: [{ dimension: 'day', op: 'isNotEmpty' }]
			},
			ctx
		)
		expect(timeEmpty?.text).toContain('"orders"."createdAt" IS NOT NULL')
		expect(timeEmpty?.text).not.toContain('to_char(')
	})

	test('compiles inlineTimeBounds (default on vs opt-out), binary-tree coarse buckets, and piecewise DST INTERVAL', async () => {
		const pgUtc = analyticsFor(postgresDialect({ timestamps: 'utc' }))
		const pgTz = analyticsFor(postgresDialect({ timestamps: 'timestamptz' }))
		const pgNoInline = analyticsFor(
			postgresDialect({ timestamps: 'utc', inlineTimeBounds: false })
		)

		// Default inlineTimeBounds: coarse week buckets compile as binary-tree CASE returning DATE,
		// with zero AT TIME ZONE and zero date_trunc; user filters remain parameterized.
		const [weekStmt] = await pgUtc.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['week'],
				period: { from: '2026-10-01', to: '2026-10-31' },
				filters: [{ dimension: 'status', op: 'in', values: ['PAID'] }]
			},
			ctx
		)
		expect(weekStmt?.text).toContain('CASE WHEN ("orders"."createdAt") < ')
		expect(weekStmt?.text).toContain("DATE '2026-10-05'")
		expect(weekStmt?.text).not.toContain('AT TIME ZONE')
		expect(weekStmt?.text).not.toContain('date_trunc')
		expect(weekStmt?.values).toEqual(['tenant-1', false, 'PAID'])

		// Single-bucket coarse grouping emits explicit DATE literal (and ::text in non-raw paths)
		const [singleWeek] = await pgUtc.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['week'],
				period: { from: '2026-10-05', to: '2026-10-07' }
			},
			ctx
		)
		expect(singleWeek?.text).toContain("DATE '2026-10-05'")
		expect(singleWeek?.text).not.toContain('CASE WHEN')

		// Both timestamp modes switch offset at the same instant, on October 25 in Copenhagen.
		const dstQuery = {
			dataset: 'orders' as const,
			measures: ['orders'] as const,
			groupBy: ['day'] as const,
			period: { from: '2026-10-20', to: '2026-10-30' } as const
		}
		const [dstUtc] = await pgUtc.explain(dstQuery, ctx)
		expect(dstUtc?.text).toContain("INTERVAL '120 minutes'")
		expect(dstUtc?.text).toContain("INTERVAL '60 minutes'")
		expect(dstUtc?.text).toContain("'2026-10-25 01:00:00.000'")
		expect(dstUtc?.text).not.toContain('AT TIME ZONE')

		const [dstTz] = await pgTz.explain(dstQuery, ctx)
		expect(dstTz?.text).toContain('AT TIME ZONE (CASE WHEN')
		expect(dstTz?.text).toContain(
			"'2026-10-25T01:00:00.000Z' THEN INTERVAL '120 minutes' ELSE INTERVAL '60 minutes'"
		)
		const [summer] = await pgTz.explain(
			{ ...dstQuery, period: { last: { days: 7 } } },
			ctx
		)
		expect(summer?.text).toContain("AT TIME ZONE INTERVAL '120 minutes'")
		const [paramDay] = await analyticsFor(
			postgresDialect({ inlineTimeBounds: false })
		).explain(dstQuery, ctx)
		expect(paramDay?.text).toContain("AT TIME ZONE 'Europe/Copenhagen'")

		// Opting out (inlineTimeBounds: false) keeps period bounds parameterized and period-invariant SQL.
		const [paramWeek] = await pgNoInline.explain(
			{
				dataset: 'orders',
				measures: ['orders'],
				groupBy: ['week'],
				period: { from: '2026-10-01', to: '2026-10-31' }
			},
			ctx
		)
		expect(paramWeek?.text).toContain("date_trunc('week'")
		expect(paramWeek?.text).toContain("AT TIME ZONE 'Europe/Copenhagen'")
		expect(paramWeek?.values).toContain('2026-09-30 22:00:00.000')
		expect(paramWeek?.values).toContain('2026-10-31 23:00:00.000')
	})

	test('compiles bounded parallel 2-stage GROUPING SETS without a covering set and defers day-grain weekday', async () => {
		const dailyRow = table<{
			id: string
			tenantId: string
			placement: string
			day: Date
			sprays: number
		}>('daily_usage')
		const dailyDs = defineDataset({
			key: 'daily',
			label: 'Daily',
			description: 'Daily sprays',
			from: dailyRow,
			tenantColumn: dailyRow.col('tenantId'),
			time: {
				day: {
					column: dailyRow.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				sprays: measure.sum(dailyRow.col('sprays'), { label: 'Sprays' })
			},
			dimensions: (d) => ({
				day: d.timeBucket('day', 'day'),
				weekday: d.timePart('day', 'isodow'),
				placement: d.enum(dailyRow.col('placement'), {
					label: 'Placement',
					labels: { a: 'A', b: 'B' }
				})
			})
		})
		const pg = analyticsFor(postgresDialect({ timestamps: 'utc' }), [dailyDs])
		// Batching ((day), (weekday), (placement), ()) has NO covering set, yet bounded product
		// (30 days × 2 placements <= 4096) triggers 2-stage parallel pre-aggregation AND defers
		// date_part('isodow', ...) out of the inner scan to the outer GROUPING SETS!
		const stmts = await pg.explainBatch(
			[
				{
					dataset: 'daily',
					measures: ['sprays'],
					groupBy: ['day'],
					limit: 31,
					period: { from: '2026-10-01', to: '2026-10-30' }
				},
				{
					dataset: 'daily',
					measures: ['sprays'],
					groupBy: ['weekday'],
					period: { from: '2026-10-01', to: '2026-10-30' }
				},
				{
					dataset: 'daily',
					measures: ['sprays'],
					groupBy: ['placement'],
					period: { from: '2026-10-01', to: '2026-10-30' }
				}
			],
			ctx
		)
		expect(stmts).toHaveLength(1)
		const sql = stmts[0]?.text ?? ''
		expect(sql).toContain('AS "_gs_in"')
		expect(sql).toContain('GROUP BY GROUPING SETS')
		// date_part('isodow', ...) is deferred onto "_gs_in"."g_weekday" rather than raw inner scan
		expect(sql).toContain('date_part(\'isodow\', ("_gs_in"."g_weekday"))')
		// Inner _gs_in MUST NOT carry LIMIT 20001 when non-timeBucket columns (weekday/placement) are present.
		expect(sql).not.toContain('LIMIT 20001\n) AS "_gs_in"')

		// Pure calendar time-bucket _gs_in ((day), ()) DOES safely carry LIMIT 20001.
		const pureCalendarStmts = await pg.explainBatch(
			[
				{
					dataset: 'daily',
					measures: ['sprays'],
					groupBy: ['day'],
					limit: 31,
					totals: false,
					period: { from: '2026-10-01', to: '2026-10-30' }
				},
				{
					dataset: 'daily',
					measures: ['sprays'],
					period: { from: '2026-10-01', to: '2026-10-30' }
				}
			],
			ctx
		)
		expect(pureCalendarStmts).toHaveLength(1)
		expect(pureCalendarStmts[0]?.text).toContain('LIMIT 20001\n) AS "_gs_in"')
	})

	test('renderHashCountDistinct handles empty groupingSets: [[]] without invalid GROUPING() and preserves ORDER BY / LIMIT / OFFSET', () => {
		const ev = table<{ id: string; unitId: string; status: string }>('events')
		const pg = postgresDialect({ timestamps: 'utc' })
		const emptyGs = pg.compile({
			from: ev.ref,
			virtualJoins: [],
			where: [],
			select: [
				{
					alias: 'm_units',
					node: {
						kind: 'aggregate',
						fn: 'countDistinct',
						arg: ev.col('unitId').node,
						where: null
					}
				}
			],
			groupBy: [],
			groupingSets: [[]],
			orderBy: [],
			limit: null,
			now: NOW
		})
		expect(emptyGs.text).not.toContain('GROUPING()')
		expect(emptyGs.text).toContain('GROUP BY GROUPING SETS (())')

		const cappedGs = pg.compile({
			from: ev.ref,
			virtualJoins: [],
			where: [],
			select: [
				{ alias: 'g_status', node: ev.col('status').node },
				{
					alias: 'm_units',
					node: {
						kind: 'aggregate',
						fn: 'countDistinct',
						arg: ev.col('unitId').node,
						where: null
					}
				}
			],
			groupBy: [],
			groupingSets: [[0], []],
			orderBy: [{ index: 1, direction: 'desc' }],
			limit: 10,
			offset: 5,
			now: NOW
		})
		expect(cappedGs.text).toContain('ORDER BY "m_units" DESC NULLS FIRST')
		expect(cappedGs.text).toContain('LIMIT 10')
		expect(cappedGs.text).toContain('OFFSET 5')
	})

	test('compiles 2-stage hash count(DISTINCT) for GROUPING SETS and defers functionally-determined to-one joins', async () => {
		const ev = table<{
			id: string
			tenantId: string
			unitId: string
			sprays: number
			day: Date
		}>('events')
		const unitTbl = ev.leftJoin(
			table<{
				id: string
				siteId: string
				placement: 'OFFICE' | 'TOILET'
			}>('units'),
			(u) => eq(u.col('id'), ev.col('unitId'))
		)
		const siteTbl = unitTbl.leftJoin(
			table<{ id: string; kind: 'HOTEL' | 'RETAIL' }>('sites'),
			(s) => eq(s.col('id'), unitTbl.col('siteId'))
		)
		const usageDs = defineDataset({
			key: 'usage',
			label: 'Usage',
			description: 'Daily usage by unit',
			from: ev,
			tenantColumn: ev.col('tenantId'),
			time: {
				day: {
					column: ev.col('day'),
					label: 'Day',
					grain: 'day',
					timezone: 'UTC'
				}
			},
			measures: {
				sprays: measure.sum(ev.col('sprays'), { label: 'Sprays' }),
				units: measure.countDistinct(ev.col('unitId'), { label: 'Units' })
			},
			dimensions: {
				unit: dimension.relation({
					label: 'Unit',
					key: unitTbl.col('id'),
					name: unitTbl.col('id')
				}),
				site: dimension.relation({
					label: 'Site',
					key: siteTbl.col('id'),
					name: siteTbl.col('id')
				}),
				placement: dimension.enum(unitTbl.col('placement'), {
					label: 'Placement',
					labels: { OFFICE: 'Office', TOILET: 'Toilet' }
				}),
				siteKind: dimension.enum(siteTbl.col('kind'), {
					label: 'Site kind',
					labels: { HOTEL: 'Hotel', RETAIL: 'Retail' }
				})
			}
		})
		const pg = analyticsFor(postgresDialect({ timestamps: 'utc' }), [usageDs])
		// Batching adjacent periods of an uncapped explicit groupingSets query + a KPI over the
		// same distinct key (`events.unitId`) merges into 1 statement that groups the inner scan by
		// `unitId` alone and joins `units` + `sites` once on `_cd.__dk`.
		const stmts = await pg.explainBatch(
			[
				{
					dataset: 'usage',
					measures: ['sprays', 'units'],
					groupBy: ['placement', 'siteKind'],
					groupingSets: [
						['placement', 'siteKind'],
						['placement'],
						['siteKind'],
						[]
					],
					period: { from: '2026-10-01', to: '2026-10-07' }
				},
				{
					dataset: 'usage',
					measures: ['sprays', 'units'],
					groupBy: ['placement', 'siteKind'],
					groupingSets: [
						['placement', 'siteKind'],
						['placement'],
						['siteKind'],
						[]
					],
					period: { from: '2026-09-24', to: '2026-09-30' }
				},
				{
					dataset: 'usage',
					measures: ['units'],
					period: { from: '2026-10-01', to: '2026-10-07' }
				}
			],
			ctx
		)
		expect(stmts).toHaveLength(1)
		const sql = stmts[0]?.text ?? ''
		expect(sql).toContain('AS "_cd"')
		expect(sql).toContain('GROUP BY 1\n) AS "_cd"')
		// Inner `_cd` groups solely by `__dk` and outer joins are proven to-one, so outer
		// GROUPING SETS count rows directly (unlocking Hash/MixedAggregate without Sort) and
		// reuse sibling `count(*) FILTER` states instead of duplicate `bool_or(...)`.
		expect(sql).not.toContain('count(DISTINCT "_cd"."__dk")')
		expect(sql).toContain('count(*) FILTER (WHERE "_cd"."__dk" IS NOT NULL')
		expect(sql).not.toContain('bool_or(')
		expect(sql).toContain('GROUP BY GROUPING SETS')

		// When inner `_cd` groups by a non-FD column alongside `__dk`, outer `GROUPING SETS`
		// must still deduplicate `__dk` across groups via `count(DISTINCT "_cd"."__dk")`.
		const multiInner = postgresDialect({ timestamps: 'utc' }).compile({
			from: ev.ref,
			virtualJoins: [],
			where: [],
			select: [
				{
					alias: 'g_day',
					node: {
						kind: 'timeBucket',
						unit: 'day',
						item: ev.col('day').node,
						timezone: 'UTC'
					}
				},
				{
					alias: 'm_units',
					node: {
						kind: 'aggregate',
						fn: 'countDistinct',
						arg: ev.col('unitId').node,
						where: null
					}
				}
			],
			groupBy: [],
			groupingSets: [[0], []],
			orderBy: [],
			limit: null,
			now: NOW
		})
		expect(multiInner.text).toContain('GROUP BY 1, 2\n) AS "_cd"')
		expect(multiInner.text).toContain('count(DISTINCT "_cd"."__dk")')
	})

	test('hoists common ungrouped aggregate filters into WHERE, strips redundant FILTER predicates via canonical equivalence, and never hoists on grouped queries', async () => {
		const booking = table<{
			id: string
			tenantId: string
			type: 'USAGE' | 'DELIVERY'
			quantity: number
			createdAt: Date
		}>('bookings')
		const bookingsDs = defineDataset({
			key: 'bookings',
			label: 'Bookings',
			description: 'Inventory bookings',
			from: booking,
			tenantColumn: booking.col('tenantId'),
			time: {
				created: { column: booking.col('createdAt'), label: 'Created' }
			},
			measures: {
				usage: measure.sum(booking.col('quantity'), {
					label: 'Usage',
					where: eq(booking.col('type'), 'USAGE')
				}),
				total: measure.sum(booking.col('quantity'), { label: 'Total' })
			},
			dimensions: (d) => ({
				type: d.enum(booking.col('type'), {
					label: 'Type',
					labels: { USAGE: 'Usage', DELIVERY: 'Delivery' }
				}),
				day: d.timeBucket('created', 'day')
			})
		})
		const pg = analyticsFor(postgresDialect({ timestamps: 'utc' }), [
			bookingsDs
		])

		// 1. Ungrouped comparison with filtered measure hoists `type = 'USAGE'` into WHERE and strips it from FILTER.
		const [ungrouped] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['usage'],
				period: { from: '2026-10-01', to: '2026-10-07' },
				compareToPrevious: true
			},
			ctx
		)
		expect(ungrouped?.text).toContain('WHERE')
		expect(ungrouped?.text).toContain('AND ("bookings"."type" = $')
		expect(ungrouped?.text).not.toContain('FILTER (WHERE (("bookings"."type"')

		// 2. Ungrouped query mixing filtered + unfiltered measure must NOT hoist `type = 'USAGE'`.
		const [mixed] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['usage', 'total'],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			ctx
		)
		expect(mixed?.text).not.toContain('AND ("bookings"."type" = $')
		expect(mixed?.text).toContain('FILTER (WHERE ("bookings"."type" = $')

		// 3. Grouped query without explicit filter must NOT hoist `type = 'USAGE'` (would drop 0-usage groups).
		const [groupedNoFilter] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['usage'],
				groupBy: ['day'],
				totals: false,
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			ctx
		)
		expect(groupedNoFilter?.text).not.toContain('AND ("bookings"."type" = $')

		// 4. Grouped query WITH explicit `type = 'USAGE'` filter strips redundant `type = $n` from FILTER (`in([v]) === eq(v)`).
		const [groupedFiltered] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['usage'],
				groupBy: ['day'],
				totals: false,
				filters: [{ dimension: 'type', op: 'in', values: ['USAGE'] }],
				period: { from: '2026-10-01', to: '2026-10-07' }
			},
			ctx
		)
		expect(groupedFiltered?.text).toContain('AND ("bookings"."type" = $')
		expect(groupedFiltered?.text).not.toContain('FILTER (WHERE')
	})

	test('compiles bucketBitmasks (day/week/month, onlyGids, presenceOnly, inner deduplication) and bucketPivot (single- and two-stage)', () => {
		const dialect = postgresDialect({ timestamps: 'utc' })
		const fact = table<{
			id: string
			unitId: string
			day: Date
			sprays: number
		}>('daily_usage')
		const unit = fact.leftJoin(
			table<{ id: string; orgId: string }>('units'),
			(u) => eq(u.col('id'), fact.col('unitId'))
		)
		const org = unit.leftJoin(
			table<{ id: string; name: string }>('orgs'),
			(o) => eq(o.col('id'), unit.col('orgId'))
		)

		// 1. BucketDistinctBitmask on GROUPING SETS with day + week + month + presenceOnly + onlyGids.
		const bmSql = dialect.compile({
			from: fact.ref,
			virtualJoins: [],
			where: [
				{
					kind: 'compare',
					op: '>=',
					left: fact.col('day').node,
					right: {
						kind: 'param',
						value: new Date('2026-10-01T00:00:00Z'),
						inline: true
					}
				},
				{
					kind: 'compare',
					op: '<',
					left: fact.col('day').node,
					right: {
						kind: 'param',
						value: new Date('2026-11-01T00:00:00Z'),
						inline: true
					}
				}
			],
			select: [
				{ alias: 'g_org', node: org.col('id').node },
				{
					alias: 'm_units',
					node: {
						kind: 'aggregate',
						fn: 'countDistinct',
						arg: fact.col('unitId').node,
						where: null
					}
				}
			],
			groupBy: [],
			groupingSets: [[0], []],
			orderBy: [],
			limit: null,
			now: NOW,
			deferrableJoins: [unit.ref, org.ref],
			bucketBitmasks: [
				{
					alias: '__bm_0',
					unit: 'day',
					timeExpr: fact.col('day').node,
					timezone: 'UTC',
					dateOnly: true,
					firstBucket: '2026-10-01',
					bucketCount: 3,
					where: null,
					onlyGids: [1]
				},
				{
					alias: '__bm_1',
					unit: 'day',
					timeExpr: fact.col('day').node,
					timezone: 'UTC',
					dateOnly: true,
					firstBucket: '2026-10-01',
					bucketCount: 3,
					where: null,
					presenceOnly: true,
					onlyGids: [1]
				},
				{
					alias: '__bm_2',
					unit: 'week',
					timeExpr: fact.col('day').node,
					timezone: 'Europe/Copenhagen',
					firstBucket: '2026-09-28',
					bucketCount: 2,
					where: null,
					onlyGids: [0]
				},
				{
					alias: '__bm_3',
					unit: 'month',
					timeExpr: fact.col('day').node,
					timezone: 'UTC',
					dateOnly: true,
					firstBucket: '2026-10-01',
					bucketCount: 2,
					where: null,
					onlyGids: [1]
				}
			]
		})
		// Inner deduplicates `__bm_0` and `__bm_1` onto one `__bm0` bit_or column.
		expect(bmSql.text).toContain('GROUP BY 1\n) AS "_cd"')
		expect(bmSql.text).toContain('AS "__bm0"')
		expect(bmSql.text).toContain('AS "__bm1"')
		expect(bmSql.text).toContain('AS "__bm2"')
		expect(bmSql.text).not.toContain('AS "__bm3"')
		expect(bmSql.text).toContain("DATE '2026-10-01'")
		expect(bmSql.text).toContain('/ 7)')
		expect(bmSql.text).toContain('EXTRACT(YEAR FROM')
		expect(bmSql.text).toContain('bit_or("_cd"."__bm0")')
		expect(bmSql.text).toContain('CASE WHEN GROUPING("orgs"."id") IN (1) THEN')
		expect(bmSql.text).toContain('array_to_string(ARRAY[')

		// 2. BucketPivot with deferred leaf LEFT JOIN (`orgs` deferred to outer query).
		const pivotSql = dialect.compile({
			from: fact.ref,
			virtualJoins: [],
			where: [
				{
					kind: 'compare',
					op: '>=',
					left: fact.col('day').node,
					right: { kind: 'param', value: '2026-10-01', inline: true }
				},
				{
					kind: 'compare',
					op: '<',
					left: fact.col('day').node,
					right: { kind: 'param', value: '2026-10-05', inline: true }
				}
			],
			select: [
				{ alias: 'g_org', node: org.col('id').node },
				{ alias: 'g_org__label', node: org.col('name').node }
			],
			groupBy: [0, 1],
			orderBy: [],
			limit: 501,
			now: NOW,
			deferrableJoins: [unit.ref, org.ref],
			bucketPivot: {
				unit: 'day',
				timeExpr: fact.col('day').node,
				timezone: 'UTC',
				dateOnly: true,
				firstBucket: '2026-10-01',
				buckets: [
					{ start: '2026-10-01', end: '2026-10-02' },
					{ start: '2026-10-02', end: '2026-10-03' },
					{ start: '2026-10-03', end: '2026-10-04' },
					{ start: '2026-10-04', end: '2026-10-05' }
				],
				presenceAlias: '__bm_pres',
				measures: [
					{
						alias: 'm_sprays',
						fn: 'sum',
						arg: fact.col('sprays').node,
						where: null
					},
					{ alias: 'm_cnt', fn: 'count', arg: null, where: null }
				]
			}
		})
		// `orgs` is deferred to the outer join while inner aggregates by `units.orgId`.
		expect(pivotSql.text).toContain(') AS "_pre" LEFT JOIN "orgs"')
		expect(pivotSql.text).toContain('bit_or("_pre"."__bp_p") AS "__bm_pres"')
		expect(pivotSql.text).toContain("= '2026-10-01'")
		expect(pivotSql.text).toContain('coalesce(sum("_pre"."__bp_1_0"), 0)::text')
		expect(pivotSql.text).toContain('AS "m_sprays"')
		expect(pivotSql.text).toContain('AS "m_cnt"')

		// 3. Single-stage BucketPivot when no leaf join is deferred.
		const singlePivotSql = dialect.compile({
			from: fact.ref,
			virtualJoins: [],
			where: [],
			select: [{ alias: 'g_unit', node: fact.col('unitId').node }],
			groupBy: [0],
			orderBy: [],
			limit: 501,
			now: NOW,
			bucketPivot: {
				unit: 'day',
				timeExpr: fact.col('day').node,
				timezone: 'UTC',
				dateOnly: true,
				firstBucket: '2026-10-01',
				buckets: [
					{ start: '2026-10-01', end: '2026-10-02' },
					{ start: '2026-10-02', end: '2026-10-03' }
				],
				presenceAlias: '__bm_pres',
				measures: [
					{
						alias: 'm_min',
						fn: 'min',
						arg: fact.col('sprays').node,
						where: null
					}
				]
			}
		})
		expect(singlePivotSql.text).not.toContain('AS "_pre"')
		expect(singlePivotSql.text).toContain('bit_or(1::bigint <<')
		expect(singlePivotSql.text).toContain('min("daily_usage"."sprays") FILTER')
	})
})
