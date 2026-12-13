import { describe, expect, test } from 'bun:test'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type AnalyticsQueryEvent,
	allRows,
	createAnalytics,
	defineDataset,
	eq,
	isAnalyticsError,
	measure,
	mixedCurrency,
	rowColumn,
	table
} from './index.js'
import { rowSource } from './rows.js'
import { queryBatch } from './handler.js'

type InvoiceRow = {
	id: string
	tenantId: string
	customerId: string | null
	status: 'paid' | 'pending' | 'refunded' | null
	currency: string | null
	amountMinor: number
	reference: string | null
	internalNote: string | null
	createdAt: Date
}

type CustomerRow = {
	id: string
	name: string
}

type InvoiceTagRow = {
	invoiceId: string
	tagId: string
}

type TagRow = {
	id: string
	name: string
}

const invoice = table<InvoiceRow>('invoices')
const customer = invoice.leftJoin(table<CustomerRow>('customers'), (c) =>
	eq(c.col('id'), invoice.col('customerId'))
)
const invoiceTag = table<InvoiceTagRow>('invoice_tags')
const tag = invoiceTag.leftJoin(table<TagRow>('tags'), (t) =>
	eq(t.col('id'), invoiceTag.col('tagId'))
)

const invoicesDataset = defineDataset({
	key: 'invoices',
	label: 'Invoices',
	description: 'One row per invoice.',
	from: invoice,
	tenantColumn: invoice.col('tenantId'),
	currencyColumn: invoice.col('currency'),
	time: {
		created: { column: invoice.col('createdAt'), label: 'Created' }
	},
	measures: {
		count: measure.count({ label: 'Invoices' }),
		paidCount: measure.countWhere(eq(invoice.col('status'), 'paid'), {
			label: 'Paid invoices'
		}),
		paidShare: measure.share({
			label: 'Paid share',
			numerator: eq(invoice.col('status'), 'paid')
		}),
		gross: measure.sum(invoice.col('amountMinor'), {
			label: 'Gross',
			money: { unit: 'minor' }
		}),
		paidGross: measure.sum(invoice.col('amountMinor'), {
			label: 'Paid gross',
			where: eq(invoice.col('status'), 'paid'),
			money: { unit: 'minor' }
		}),
		staffMetric: measure.sum(invoice.col('amountMinor'), {
			label: 'Staff gross',
			access: 'staff',
			money: { unit: 'minor' }
		}),
		resolvedMetric: measure.resolved({
			label: 'Resolved',
			result: 'number',
			uses: ['count'] as const
		})
	},
	dimensions: (d) => ({
		status: d.enum(invoice.col('status'), {
			label: 'Status',
			labels: { paid: 'Paid', pending: 'Pending', refunded: 'Refunded' },
			empty: 'Unassigned'
		}),
		customer: d.relation({
			label: 'Customer',
			key: invoice.col('customerId'),
			name: customer.col('name'),
			empty: 'Walk-in'
		}),
		tag: d.manyToMany({
			label: 'Tag',
			through: {
				table: invoiceTag,
				on: eq(invoiceTag.col('invoiceId'), invoice.col('id')),
				key: tag.col('id'),
				name: tag.col('name')
			},
			empty: 'Untagged'
		}),
		day: d.timeBucket('created', 'day'),
		hour: d.timeBucket('created', 'hour'),
		tier: d.computed({
			label: 'Tier',
			expr: invoice.col('currency'),
			values: { EUR: 'Euro', DKK: 'Krone' },
			access: 'staff'
		})
	}),
	rows: {
		key: invoice.col('id'),
		columns: {
			id: rowColumn(invoice.col('id'), { label: 'ID' }),
			reference: rowColumn(invoice.col('reference'), {
				label: 'Reference',
				searchable: true
			}),
			customerName: rowColumn(customer.col('name'), {
				label: 'Customer',
				searchable: true
			}),
			status: rowColumn(invoice.col('status'), { label: 'Status' }),
			amountMinor: rowColumn(invoice.col('amountMinor'), {
				label: 'Amount',
				money: { unit: 'minor' }
			}),
			currency: rowColumn(invoice.col('currency'), { label: 'Currency' }),
			createdAt: rowColumn(invoice.col('createdAt'), {
				label: 'Created',
				type: 'timestamp'
			}),
			internalNote: rowColumn(invoice.col('internalNote'), {
				label: 'Internal note',
				searchable: true,
				access: 'staff'
			})
		},
		defaultSort: [{ by: 'createdAt', direction: 'desc', nulls: 'last' }]
	}
})

type Ctx = {
	tenantId: string
	role: 'staff' | 'member'
	timezone?: string
}

const seedTables = {
	invoices: [
		{
			id: 'inv-1',
			tenantId: 't1',
			customerId: 'c1',
			status: 'paid',
			currency: 'EUR',
			amountMinor: 1000,
			reference: 'INV-ALPHA',
			internalNote: 'secret-vip',
			createdAt: new Date('2025-03-01T10:00:00Z')
		},
		{
			id: 'inv-2',
			tenantId: 't1',
			customerId: 'c1',
			status: 'paid',
			currency: 'EUR',
			amountMinor: 2500,
			reference: 'INV-BETA',
			internalNote: 'secret-vip',
			createdAt: new Date('2025-03-01T10:00:00Z')
		},
		{
			id: 'inv-3',
			tenantId: 't1',
			customerId: null,
			status: 'pending',
			currency: 'EUR',
			amountMinor: 500,
			reference: null,
			internalNote: 'follow-up',
			createdAt: new Date('2025-03-02T14:30:00Z')
		},
		{
			id: 'inv-4',
			tenantId: 't1',
			customerId: 'c2',
			status: null,
			currency: 'EUR',
			amountMinor: 800,
			reference: 'INV-DELTA',
			internalNote: null,
			createdAt: new Date('2025-03-02T15:00:00Z')
		},
		{
			id: 'inv-5',
			tenantId: 't1',
			customerId: 'c2',
			status: 'refunded',
			currency: 'DKK',
			amountMinor: 1200,
			reference: 'INV-EPSILON',
			internalNote: 'refund-reason',
			createdAt: new Date('2025-03-03T09:00:00Z')
		},
		{
			id: 'inv-other-tenant',
			tenantId: 't2',
			customerId: 'c1',
			status: 'paid',
			currency: 'EUR',
			amountMinor: 9999,
			reference: 'INV-ALPHA',
			internalNote: 'secret-vip',
			createdAt: new Date('2025-03-01T10:00:00Z')
		}
	] satisfies InvoiceRow[],
	customers: [
		{ id: 'c1', name: 'Acme Co' },
		{ id: 'c2', name: 'Nordic Labs' }
	] satisfies CustomerRow[],
	invoice_tags: [
		{ invoiceId: 'inv-1', tagId: 'tag-priority' },
		{ invoiceId: 'inv-1', tagId: 'tag-recurring' },
		{ invoiceId: 'inv-2', tagId: 'tag-priority' }
	] satisfies InvoiceTagRow[],
	tags: [
		{ id: 'tag-priority', name: 'Priority' },
		{ id: 'tag-recurring', name: 'Recurring' }
	] satisfies TagRow[]
}

function makeAnalytics(opts?: {
	dialect?:
		| ReturnType<typeof postgresDialect>
		| ReturnType<typeof clickhouseDialect>
	maxRowsPageSize?: number
	maxRowsOffset?: number
	onQuery?: (event: AnalyticsQueryEvent) => void
}) {
	const dbSource = opts?.dialect
		? { dialect: opts.dialect, execute: async () => [] }
		: rowSource({
				tables: {
					invoices: () => seedTables.invoices,
					customers: () => seedTables.customers,
					invoice_tags: () => seedTables.invoice_tags,
					tags: () => seedTables.tags
				}
			})
	return createAnalytics({
		datasets: [invoicesDataset],
		sources: { db: dbSource },
		tenant: (ctx: Ctx) => ctx.tenantId,
		rowScope: () => allRows,
		timezone: (ctx) => ctx.timezone ?? 'UTC',
		now: () => new Date('2025-03-04T00:00:00Z'),
		currency: () => mixedCurrency,
		authorizeField: (_ds, _field, access, ctx) =>
			access !== 'staff' || ctx.role === 'staff',
		resolvers: {
			invoices: {
				resolvedMetric: ({ rows, totals }) => ({
					rows: rows.map((r) => r.values.count * 2),
					totals: totals.count * 2
				})
			}
		},
		maxRowsPageSize: opts?.maxRowsPageSize,
		maxRowsOffset: opts?.maxRowsOffset,
		onQuery: opts?.onQuery
	})
}

const staffCtx: Ctx = { tenantId: 't1', role: 'staff' }
const memberCtx: Ctx = { tenantId: 't1', role: 'member' }
const fullPeriod = {
	from: '2025-03-01',
	to: '2025-03-03'
} as const

describe('analytics.rows drill-down', () => {
	test('each filter on the same relation keeps its own resolved keys', async () => {
		const analytics = makeAnalytics()
		const base = {
			dataset: 'invoices',
			period: fullPeriod,
			filters: [
				{ dimension: 'customer', op: 'in', values: ['Acme Co', 'c2'] },
				{ dimension: 'customer', op: 'notIn', values: ['Nordic Labs'] }
			]
		} as const
		const query = { ...base, measures: ['count'] } as const
		expect((await analytics.query(query, staffCtx)).totals.count).toBe(2)
		const page = await analytics.rows(base, staffCtx, {
			columns: ['id'],
			includeTotal: true
		})
		expect(page.rows).toEqual([{ id: 'inv-1' }, { id: 'inv-2' }])
		expect(page.totalCount).toBe(2)

		const batch = await queryBatch(
			analytics,
			{
				acme: query,
				bothTags: {
					...query,
					filters: [
						{ dimension: 'tag', op: 'in', values: ['Recurring'] },
						{ dimension: 'tag', op: 'in', values: ['Priority'] }
					]
				}
			},
			staffCtx
		)
		expect(batch.errors).toEqual({})
		expect(batch.results.acme?.totals.count).toBe(2)
		expect(batch.results.bothTags?.totals.count).toBe(1)
	})

	test('paginates with deterministic key tiebreak, hasMore, includeTotal, and page/offset caps', async () => {
		const events: AnalyticsQueryEvent[] = []
		const analytics = makeAnalytics({
			maxRowsPageSize: 3,
			maxRowsOffset: 4,
			onQuery: (e) => events.push(e)
		})

		// inv-1 and inv-2 share the exact same createdAt; key tiebreak (id ASC) puts inv-1 before inv-2
		const page1 = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				sort: [{ by: 'createdAt', direction: 'asc', nulls: 'last' }],
				page: 1,
				pageSize: 2,
				includeTotal: true
			}
		)
		expect(page1.rows.map((r) => r.id)).toEqual(['inv-1', 'inv-2'])
		expect(page1.hasMore).toBe(true)
		expect(page1.totalCount).toBe(5)
		expect(page1.page).toBe(1)
		expect(page1.pageSize).toBe(2)

		const page2 = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				sort: [{ by: 'createdAt', direction: 'asc', nulls: 'last' }],
				page: 2,
				pageSize: 2
			}
		)
		expect(page2.rows.map((r) => r.id)).toEqual(['inv-3', 'inv-4'])
		expect(page2.hasMore).toBe(true)
		expect(page2.totalCount).toBeUndefined()

		const page3 = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				sort: [{ by: 'createdAt', direction: 'asc', nulls: 'last' }],
				page: 3,
				pageSize: 2
			}
		)
		expect(page3.rows.map((r) => r.id)).toEqual(['inv-5'])
		expect(page3.hasMore).toBe(false)

		// onQuery records kind: 'rows'
		expect(events.length).toBe(3)
		expect(events.every((e) => e.kind === 'rows')).toBe(true)

		// Enforce maxRowsPageSize
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, staffCtx, {
				page: 1,
				pageSize: 4
			})
		).rejects.toMatchObject({ code: 'invalid_query' })

		// Enforce maxRowsOffset ((page - 1) * pageSize = 6 > 4)
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, staffCtx, {
				page: 3,
				pageSize: 3
			})
		).rejects.toMatchObject({ code: 'invalid_query' })

		// rows is absent from LLM querySchema()
		const schema = analytics.querySchema()
		expect(
			schema.safeParse({ dataset: 'invoices', measures: ['count'] }).success
		).toBe(true)
		expect('rows' in schema).toBe(false)
	})

	test('emits explicit NULLS FIRST / NULLS LAST and OFFSET on Postgres and ClickHouse', async () => {
		const pgAnalytics = makeAnalytics({ dialect: postgresDialect() })
		const pgStatements = await pgAnalytics.explainRows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				columns: ['id', 'reference'],
				sort: [{ by: 'reference', direction: 'asc', nulls: 'first' }],
				page: 2,
				pageSize: 2,
				includeTotal: true
			}
		)
		expect(pgStatements.length).toBe(2)
		expect(pgStatements[0]?.text).toContain('NULLS FIRST')
		expect(pgStatements[0]?.text).toContain('OFFSET')
		expect(pgStatements[0]?.text).toContain('LIMIT')

		const chDataset = defineDataset({
			key: 'invoices_ch',
			label: 'Invoices CH',
			description: 'ClickHouse dataset with rows.',
			from: invoice,
			tenantColumn: invoice.col('tenantId'),
			time: { created: { column: invoice.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Invoices' }) },
			dimensions: {},
			rows: {
				key: invoice.col('id'),
				columns: {
					id: rowColumn(invoice.col('id'), { label: 'ID' }),
					reference: rowColumn(invoice.col('reference'), {
						label: 'Reference',
						searchable: true
					})
				},
				defaultSort: [{ by: 'id', direction: 'asc' }]
			}
		})
		const chAnalytics = createAnalytics({
			datasets: [chDataset],
			sources: {
				db: { dialect: clickhouseDialect(), execute: async () => [] }
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			rowScope: () => allRows,
			timezone: () => 'UTC'
		})
		const chStatements = await chAnalytics.explainRows(
			{ dataset: 'invoices_ch', period: fullPeriod },
			staffCtx,
			{
				columns: ['id', 'reference'],
				sort: [{ by: 'reference', direction: 'desc', nulls: 'last' }],
				page: 2,
				pageSize: 2
			}
		)
		expect(chStatements[0]?.text).toContain('NULLS LAST')
		expect(chStatements[0]?.text).toContain('OFFSET')

		// Verify NULLS FIRST vs NULLS LAST execution in rowSource
		const memAnalytics = makeAnalytics()
		const nullsFirst = await memAnalytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				columns: ['id', 'reference'],
				sort: [{ by: 'reference', direction: 'asc', nulls: 'first' }],
				page: 1,
				pageSize: 5
			}
		)
		expect(nullsFirst.rows[0]?.id).toBe('inv-3') // reference is null

		const nullsLast = await memAnalytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{
				columns: ['id', 'reference'],
				sort: [{ by: 'reference', direction: 'asc', nulls: 'last' }],
				page: 1,
				pageSize: 5
			}
		)
		expect(nullsLast.rows[nullsLast.rows.length - 1]?.id).toBe('inv-3')
	})

	test('cell predicates filter null groups, timeBuckets, relations, manyToMany, enums, and measure predicates', async () => {
		const analytics = makeAnalytics()

		// Null group on enum
		const nullStatus = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { status: null } }
		)
		expect(nullStatus.rows.map((r) => r.id)).toEqual(['inv-4'])

		// Null group on relation
		const walkIn = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { customer: null } }
		)
		expect(walkIn.rows.map((r) => r.id)).toEqual(['inv-3'])

		// timeBucket day (SARGable bounds in UTC)
		const march2 = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { day: '2025-03-02' } }
		)
		expect(march2.rows.map((r) => r.id).sort()).toEqual(['inv-3', 'inv-4'])

		// timeBucket hour
		const hour14 = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { hour: '2025-03-02T14:00' } }
		)
		expect(hour14.rows.map((r) => r.id)).toEqual(['inv-3'])

		// manyToMany EXISTS cell predicate & null (untagged) cell predicate
		const priorityTagged = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { tag: 'tag-priority' } }
		)
		expect(priorityTagged.rows.map((r) => r.id).sort()).toEqual([
			'inv-1',
			'inv-2'
		])

		const untagged = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ cell: { tag: null } }
		)
		expect(untagged.rows.map((r) => r.id).sort()).toEqual([
			'inv-3',
			'inv-4',
			'inv-5'
		])

		// measure predicate: filtered aggregate and share
		const paidByCount = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ measure: 'paidCount' }
		)
		expect(paidByCount.rows.map((r) => r.id).sort()).toEqual(['inv-1', 'inv-2'])

		const paidByShare = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ measure: 'paidShare' }
		)
		expect(paidByShare.rows.map((r) => r.id).sort()).toEqual(['inv-1', 'inv-2'])

		// resolved measures are rejected for row drill-down
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, staffCtx, {
				measure: 'resolvedMetric' as never
			})
		).rejects.toMatchObject({ code: 'invalid_query' })
	})

	test('enforces authorizeField on columns, cell, measure, sort.by, and search', async () => {
		const analytics = makeAnalytics()

		// Restricted column denied for member
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, memberCtx, {
				columns: ['id', 'internalNote']
			})
		).rejects.toMatchObject({ code: 'forbidden' })

		// Restricted sort.by denied even when not in selected columns!
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, memberCtx, {
				columns: ['id'],
				sort: [{ by: 'internalNote', direction: 'asc' }]
			})
		).rejects.toMatchObject({ code: 'forbidden' })

		// Restricted cell dimension denied
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, memberCtx, {
				cell: { tier: 'EUR' }
			})
		).rejects.toMatchObject({ code: 'forbidden' })

		// Restricted measure denied
		await expect(
			analytics.rows({ dataset: 'invoices', period: fullPeriod }, memberCtx, {
				measure: 'staffMetric'
			})
		).rejects.toMatchObject({ code: 'forbidden' })

		// Search excludes restricted searchable column (internalNote) for member:
		// 'secret-vip' only appears in internalNote, so member finds 0 rows while staff finds 2!
		const memberSecretSearch = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			memberCtx,
			{ search: 'secret-vip' }
		)
		expect(memberSecretSearch.rows).toEqual([])

		const staffSecretSearch = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ search: 'secret-vip' }
		)
		expect(staffSecretSearch.rows.map((r) => r.id).sort()).toEqual([
			'inv-1',
			'inv-2'
		])

		// Member can still search authorized searchable columns (reference, customerName)
		const memberAcmeSearch = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			memberCtx,
			{ search: 'acme' }
		)
		expect(memberAcmeSearch.rows.map((r) => r.id).sort()).toEqual([
			'inv-1',
			'inv-2'
		])

		// When a dataset's ONLY searchable column is restricted, member search returns 0 rows without error
		const secretOnlyDs = defineDataset({
			key: 'secret_only',
			label: 'Secret only',
			description: 'Only restricted searchable column.',
			from: invoice,
			tenantColumn: invoice.col('tenantId'),
			time: { created: { column: invoice.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {},
			rows: {
				key: invoice.col('id'),
				columns: {
					id: rowColumn(invoice.col('id'), { label: 'ID' }),
					internalNote: rowColumn(invoice.col('internalNote'), {
						label: 'Note',
						searchable: true,
						access: 'staff'
					})
				},
				defaultSort: [{ by: 'id', direction: 'asc' }]
			}
		})
		const restrictedAnalytics = createAnalytics({
			datasets: [secretOnlyDs],
			sources: {
				db: rowSource({ tables: { invoices: () => seedTables.invoices } })
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			rowScope: () => allRows,
			timezone: () => 'UTC',
			authorizeField: (_ds, _field, access, ctx) =>
				access !== 'staff' || ctx.role === 'staff'
		})
		const noneFound = await restrictedAnalytics.rows(
			{ dataset: 'secret_only', period: fullPeriod },
			memberCtx,
			{ search: 'secret', includeTotal: true }
		)
		expect(noneFound.rows).toEqual([])
		expect(noneFound.hasMore).toBe(false)
		expect(noneFound.totalCount).toBe(0)
	})

	test('populates row-level money metadata (uniform currency vs mixed null)', async () => {
		const analytics = makeAnalytics()

		// Uniform EUR rows
		const eurRows = await analytics.rows(
			{
				dataset: 'invoices',
				period: { from: '2025-03-01', to: '2025-03-02' }
			},
			staffCtx,
			{ columns: ['id', 'amountMinor'] }
		)
		const amountFieldEur = eurRows.fields.find((f) => f.key === 'amountMinor')
		expect(amountFieldEur).toMatchObject({
			key: 'amountMinor',
			sqlType: 'number',
			moneyUnit: 'minor',
			currency: 'EUR',
			minorUnits: 2
		})

		// Mixed EUR + DKK rows → currency and minorUnits are null (moneyUnit stays 'minor')
		const mixedRows = await analytics.rows(
			{ dataset: 'invoices', period: fullPeriod },
			staffCtx,
			{ columns: ['id', 'amountMinor'] }
		)
		const amountFieldMixed = mixedRows.fields.find(
			(f) => f.key === 'amountMinor'
		)
		expect(amountFieldMixed).toMatchObject({
			key: 'amountMinor',
			sqlType: 'number',
			moneyUnit: 'minor',
			currency: null,
			minorUnits: null
		})
	})

	test('invariant: every aggregate cell matches analytics.rows totalCount and sum', async () => {
		const analytics = makeAnalytics()
		const eurPeriod = { from: '2025-03-01', to: '2025-03-02' } as const

		for (const groupDim of ['status', 'day', 'customer', 'tag'] as const) {
			const agg = await analytics.query(
				{
					dataset: 'invoices',
					period: eurPeriod,
					measures: ['count', 'gross'],
					groupBy: [groupDim]
				},
				staffCtx
			)

			for (const aggRow of agg.rows) {
				const cellVal = aggRow[groupDim]?.key ?? null
				const drill = await analytics.rows(
					{ dataset: 'invoices', period: eurPeriod },
					staffCtx,
					{
						cell: { [groupDim]: cellVal },
						columns: ['id', 'amountMinor'],
						page: 1,
						pageSize: 100,
						includeTotal: true
					}
				)
				expect(drill.totalCount).toBe(aggRow.count)
				const drillSum = drill.rows.reduce(
					(acc, row) => acc + (row.amountMinor ?? 0),
					0
				)
				expect(drillSum).toBe(Number(aggRow.gross))
			}
		}
	})

	test('rejects rows query when dataset has no rows config', async () => {
		const noRowsDs = defineDataset({
			key: 'no_rows',
			label: 'No rows',
			description: 'No rows config.',
			from: invoice,
			tenantColumn: invoice.col('tenantId'),
			time: { created: { column: invoice.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {}
		})
		const a = createAnalytics({
			datasets: [noRowsDs],
			sources: {
				db: rowSource({ tables: { invoices: () => seedTables.invoices } })
			},
			tenant: (ctx: Ctx) => ctx.tenantId,
			rowScope: () => allRows,
			timezone: () => 'UTC'
		})
		try {
			await a.rows({ dataset: 'no_rows' } as never, staffCtx)
			expect.unreachable('should fail')
		} catch (err) {
			expect(isAnalyticsError(err)).toBe(true)
			if (isAnalyticsError(err)) expect(err.code).toBe('invalid_query')
		}
	})
})
