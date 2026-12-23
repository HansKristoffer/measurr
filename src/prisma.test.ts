import { describe, expect, test } from 'bun:test'
import { clickhouseDialect } from './dialects/clickhouse.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	allTenants,
	arrayContains,
	arrayContainsAll,
	arrayOverlaps,
	createAnalytics,
	defineDataset,
	dimension,
	eq,
	mapColumn,
	measure,
	rowColumn,
	table
} from './index.js'
import type { ResolvedPeriod } from './period.js'
import {
	type PrismaClientLike,
	assertPrismaSchema,
	prismaPeriodFilter,
	prismaSource,
	prismaTables,
	prismaTenantFilter
} from './prisma.js'
import { memorySource } from './rows.js'

const NOW = new Date('2026-10-07T10:00:00Z')

// Realistic Prisma model types matching a `prisma-typed` codebase (with Zod JSON union + String[]).
type BookingData =
	| { kind: 'sauna'; seats: number; meta: { floor: number } }
	| { kind: 'plunge'; tempC: number; isOutdoor: boolean }

type BookingTag = 'VIP' | 'EXPRESS' | 'GROUP'

type BookingModel = {
	id: string
	organizationId: string
	venueId: string | null
	amount: number
	createdAt: Date
	data: BookingData
	tags: BookingTag[]
	rawMeta: Record<string, unknown> | null
}

type VenueModel = {
	id: string
	organizationId: string
	countryId: string
	name: string
	settings: { timezone: string } | null
}

type CountryModel = {
	id: string
	name: string
}

type LabelModel = {
	id: string
	name: string
}

type PrismaModels = {
	Booking: BookingModel
	Venue: VenueModel
	Country: CountryModel
	Label: LabelModel
}

// Mirrors Prisma 5/6/7 `Prisma.dmmf.datamodel` structure (with @@map, @@schema, @map, and implicit M2M).
const PRISMA_DMMF = {
	dmmf: {
		datamodel: {
			models: [
				{
					name: 'Booking',
					dbName: 'bookings',
					schema: 'app',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{
							name: 'organizationId',
							kind: 'scalar',
							type: 'String',
							dbName: 'organization_id'
						},
						{
							name: 'venueId',
							kind: 'scalar',
							type: 'String',
							dbName: 'venue_id'
						},
						{ name: 'amount', kind: 'scalar', type: 'Decimal' },
						{
							name: 'createdAt',
							kind: 'scalar',
							type: 'DateTime',
							dbName: 'created_at'
						},
						{ name: 'data', kind: 'scalar', type: 'Json' },
						{ name: 'tags', kind: 'enum', type: 'BookingTag', isList: true },
						{
							name: 'rawMeta',
							kind: 'scalar',
							type: 'Json',
							dbName: 'raw_meta'
						},
						{
							name: 'venue',
							kind: 'object',
							type: 'Venue',
							relationName: 'BookingToVenue',
							relationFromFields: ['venueId'],
							relationToFields: ['id']
						},
						{
							name: 'labels',
							kind: 'object',
							type: 'Label',
							isList: true,
							relationName: 'BookingToLabel'
						}
					]
				},
				{
					name: 'Venue',
					dbName: 'venues',
					schema: 'app',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{
							name: 'organizationId',
							kind: 'scalar',
							type: 'String',
							dbName: 'organization_id'
						},
						{
							name: 'countryId',
							kind: 'scalar',
							type: 'String',
							dbName: 'country_id'
						},
						{ name: 'name', kind: 'scalar', type: 'String' },
						{ name: 'settings', kind: 'scalar', type: 'Json' },
						{
							name: 'country',
							kind: 'object',
							type: 'Country',
							relationName: 'VenueToCountry',
							relationFromFields: ['countryId'],
							relationToFields: ['id']
						},
						{
							name: 'bookings',
							kind: 'object',
							type: 'Booking',
							isList: true,
							relationName: 'BookingToVenue'
						}
					]
				},
				{
					name: 'Country',
					dbName: 'countries',
					schema: 'shared',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{ name: 'name', kind: 'scalar', type: 'String' }
					]
				},
				{
					name: 'Label',
					dbName: 'labels',
					schema: 'app',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{ name: 'name', kind: 'scalar', type: 'String' },
						{
							name: 'bookings',
							kind: 'object',
							type: 'Booking',
							isList: true,
							relationName: 'BookingToLabel'
						}
					]
				}
			]
		}
	}
} as const

describe('prismaSource', () => {
	test('defaults to UTC timestamps, read-only transaction and 5s statement_timeout', async () => {
		const calls: { op: string; sql: string; values: unknown[] }[] = []
		let txOpts: { timeout?: number; maxWait?: number } | undefined

		const fakePrisma: PrismaClientLike = {
			$queryRawUnsafe: async (sql, ...values) => {
				calls.push({ op: 'direct', sql, values })
				return [{ m_count: 1 }] as never
			},
			$transaction: async (fn, opts) => {
				txOpts = opts
				return fn({
					$executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
						calls.push({ op: 'exec', sql, values })
					},
					$queryRawUnsafe: async (sql: string, ...values: unknown[]) => {
						calls.push({ op: 'query', sql, values })
						return [{ m_count: 7 }]
					}
				})
			}
		}

		const source = prismaSource(fakePrisma, { maxWaitMs: 2_000 })
		const order = table<{ id: string; tenantId: string; createdAt: Date }>(
			'orders'
		)
		const ds = defineDataset({
			key: 'orders',
			label: 'Orders',
			description: 'Orders',
			from: order,
			tenantColumn: order.col('tenantId'),
			time: { created: { column: order.col('createdAt'), label: 'Created' } },
			measures: { count: measure.count({ label: 'Count' }) },
			dimensions: {}
		})
		const analytics = createAnalytics({
			datasets: [ds],
			sources: { main: source },
			tenant: () => 't1',
			now: () => NOW
		})

		const result = await analytics.query(
			{ dataset: 'orders', measures: ['count'], period: { last: { days: 7 } } },
			{}
		)

		expect(result.totals.count).toBe(7)
		expect(txOpts).toEqual({ timeout: 6_000, maxWait: 2_000 })
		expect(calls.map((c) => c.op)).toEqual(['query', 'query'])
		expect(calls[0]?.sql).toBe(
			"SELECT set_config('transaction_read_only', 'on', true), set_config('statement_timeout', '5000', true)"
		)
		// Default timestamps: 'utc' strips T/Z for Postgres `timestamp without time zone`
		expect(calls[1]?.sql).toContain("'2026-10-01 00:00:00.000'")
	})

	test('statementTimeoutMs: null sets only SET TRANSACTION READ ONLY', async () => {
		const calls: { op: string; sql: string }[] = []
		const fakePrisma: PrismaClientLike = {
			$queryRawUnsafe: async () => [] as never,
			$transaction: async (fn) =>
				fn({
					$executeRawUnsafe: async (sql: string) => {
						calls.push({ op: 'exec', sql })
						return 0
					},
					$queryRawUnsafe: async (sql: string) => {
						calls.push({ op: 'query', sql })
						return [{ n: 1 }]
					}
				})
		}

		const source = prismaSource(fakePrisma, { statementTimeoutMs: null })
		const rows = await source.execute({ text: 'SELECT 1 AS n', values: [] })
		expect(rows).toEqual([{ n: 1 }])
		expect(calls).toEqual([
			{ op: 'exec', sql: 'SET TRANSACTION READ ONLY' },
			{ op: 'query', sql: 'SELECT 1 AS n' }
		])
	})

	test('readOnly: false skips $transaction for single round trip on analytics DB roles', async () => {
		let txCalls = 0
		let directCalls = 0
		const fakePrisma: PrismaClientLike = {
			$queryRawUnsafe: async () => {
				directCalls++
				return [{ m_count: 3 }] as never
			},
			$transaction: async () => {
				txCalls++
				return [] as never
			}
		}

		const source = prismaSource(fakePrisma, { readOnly: false })
		const rows = await source.execute({ text: 'SELECT 1', values: [] })
		expect(rows).toEqual([{ m_count: 3 }])
		expect(directCalls).toBe(1)
		expect(txCalls).toBe(0)
	})

	test('respects AbortSignal before and during execution, and validates options', async () => {
		const fakePrisma: PrismaClientLike = {
			$queryRawUnsafe: () => new Promise(() => {})
		}
		expect(() => prismaSource(fakePrisma, { readOnly: true })).toThrow(
			/\$transaction/
		)
		expect(() =>
			prismaSource(fakePrisma, { readOnly: false, statementTimeoutMs: 0 })
		).toThrow(/positive integer/)

		const source = prismaSource(fakePrisma, { readOnly: false })
		const preAborted = new AbortController()
		preAborted.abort(new Error('cancelled'))
		expect(() =>
			source.execute(
				{ text: 'SELECT 1', values: [] },
				{ signal: preAborted.signal }
			)
		).toThrow('cancelled')

		const midFlight = new AbortController()
		const pending = source.execute(
			{ text: 'SELECT 1', values: [] },
			{ signal: midFlight.signal }
		)
		midFlight.abort(new Error('mid-flight abort'))
		await expect(pending).rejects.toThrow('mid-flight abort')
	})
})

describe('prismaSource with a client that is not there yet', () => {
	const statement = { text: 'SELECT 1', values: [] }

	test('a client mocked as null builds, and fails only on a query', () => {
		const source = prismaSource(null as unknown as PrismaClientLike)
		expect(source.dialect.name).toBe('postgres')
		expect(() => source.execute(statement)).toThrow(/no Prisma client/)
	})

	test('a getter reads the client on each query', async () => {
		let current: PrismaClientLike | null = null
		const source = prismaSource(() => current as PrismaClientLike, {
			readOnly: false
		})
		expect(() => source.execute(statement)).toThrow(/no Prisma client/)

		current = { $queryRawUnsafe: async () => [{ n: 1 }] as never }
		expect(await source.execute(statement)).toEqual([{ n: 1 }])
		current = { $queryRawUnsafe: async () => [{ n: 2 }] as never }
		expect(await source.execute(statement)).toEqual([{ n: 2 }])
	})

	test("a getter's client still needs $transaction for readOnly, checked on the query", () => {
		const source = prismaSource(() => ({
			$queryRawUnsafe: async () => [] as never
		}))
		expect(() => source.execute(statement)).toThrow(/\$transaction/)
	})
})

test('a Prisma 8 client or contract fails with what to use instead', () => {
	// The surface of `postgres({ contract, pg })` from @prisma/orm-postgres 8.0.1.
	const prisma8 = {
		sql: {},
		orm: {},
		raw: {},
		query: async () => [],
		transaction: async () => []
	} as unknown as PrismaClientLike
	for (const readOnly of [true, false]) {
		expect(() => prismaSource(prisma8, { readOnly })).toThrow(
			/postgresSource\(pool\) from measurr\/postgres/
		)
	}
	expect(() =>
		prismaSource(() => prisma8).execute({ text: 'SELECT 1', values: [] })
	).toThrow(/Prisma 8/)

	const contract = { storage: { namespaces: {} } } as never
	expect(() => assertPrismaSchema([], contract)).toThrow(/Prisma 7 and older/)
	expect(() => prismaTables(contract)).toThrow(/Prisma 7 and older/)
})

describe('prismaTenantFilter and prismaPeriodFilter', () => {
	test('converts measurr Tenant and ResolvedPeriod into Prisma where inputs', () => {
		expect(prismaTenantFilter(allTenants)).toBeUndefined()
		expect(prismaTenantFilter('org-1')).toBe('org-1')
		expect(prismaTenantFilter(['org-1', 'org-2'])).toEqual({
			in: ['org-1', 'org-2']
		})
		expect(prismaTenantFilter([])).toEqual({ in: [] })

		expect(prismaPeriodFilter(null)).toBeUndefined()
		expect(prismaPeriodFilter(undefined)).toBeUndefined()
		const period: ResolvedPeriod = {
			from: '2026-10-01',
			to: '2026-10-07',
			timezone: 'Europe/Copenhagen',
			start: new Date('2026-09-30T22:00:00Z'),
			end: new Date('2026-10-07T22:00:00Z'),
			days: 7
		}
		expect(prismaPeriodFilter(period)).toEqual({
			gte: period.start,
			lt: period.end
		})
	})
})

describe('prismaTables and assertPrismaSchema', () => {
	test('derives @@map, @@schema, @map columns, owning/inverse/chained joins and alphabetical implicit M2M', async () => {
		const db = prismaTables<PrismaModels>(PRISMA_DMMF)
		const booking = db.table('Booking')
		const venue = db.leftJoin(booking, 'venue', 'Venue')
		const country = db.leftJoin(venue, 'country', 'Country')
		const labels = db.manyToMany(booking, 'labels', 'Label')

		// Inverse-side join (`Venue.bookings` -> `Booking`) also infers FK columns automatically
		const venueRoot = db.table('Venue')
		const venueBookings = db.leftJoin(venueRoot, 'bookings', 'Booking')
		expect(venueBookings.ref.join?.on).toBeDefined()

		const bookingsDs = defineDataset({
			key: 'bookings',
			label: 'Bookings',
			description: 'Bookings from Prisma',
			from: booking,
			tenantColumn: booking.col('organizationId'),
			time: { created: { column: booking.col('createdAt'), label: 'Created' } },
			measures: {
				bookings: measure.count({ label: 'Bookings' }),
				revenue: measure.sum(booking.col('amount'), { label: 'Revenue' }),
				totalSeats: measure.sum(booking.json('data').number('seats'), {
					label: 'Seats'
				}),
				vipBookings: measure.count({
					label: 'VIP',
					where: arrayContains(booking.array('tags'), 'VIP')
				})
			},
			dimensions: {
				kind: dimension.enum(booking.json('data').string('kind'), {
					label: 'Kind',
					labels: { sauna: 'Sauna', plunge: 'Cold plunge' }
				}),
				venue: dimension.relation({
					label: 'Venue',
					key: venue.col('id'),
					name: venue.col('name')
				}),
				country: dimension.relation({
					label: 'Country',
					key: country.col('id'),
					name: country.col('name')
				}),
				label: dimension.manyToMany({
					label: 'Label',
					through: labels.through('id', 'name')
				})
			}
		})

		// Schema verification passes cleanly with zero DB!
		expect(() => assertPrismaSchema([bookingsDs], PRISMA_DMMF)).not.toThrow()

		// Also works with `_runtimeDataModel` record format (Prisma 5/6/7/8 runtime client)
		const runtimeClientMeta = {
			_runtimeDataModel: {
				models: Object.fromEntries(
					PRISMA_DMMF.dmmf.datamodel.models.map((m) => [m.name, m])
				)
			}
		}
		expect(() =>
			assertPrismaSchema([bookingsDs], runtimeClientMeta)
		).not.toThrow()

		// Verify generated Postgres SQL uses exact @@schema, @@map, @map, chained joins, and implicit _BookingToLabel ("A"/"B")
		const analytics = createAnalytics({
			datasets: [bookingsDs],
			sources: {
				main: {
					dialect: postgresDialect({ timestamps: 'utc' }),
					execute: async () => []
				}
			},
			tenant: () => 'org-1',
			now: () => NOW
		})

		const [stmt] = await analytics.explain(
			{
				dataset: 'bookings',
				measures: ['bookings', 'totalSeats', 'vipBookings'],
				groupBy: ['country', 'label']
			},
			{}
		)
		const sql = stmt?.text ?? ''
		expect(sql).toContain('FROM "app"."bookings" AS "bookings"')
		expect(sql).toContain(
			'LEFT JOIN "app"."venues" AS "venues" ON ("venues"."id" = "bookings"."venue_id")'
		)
		expect(sql).toContain('"venues"."country_id"')
		expect(sql).toContain(
			'LEFT JOIN "shared"."countries" AS "countries" ON ("countries"."id" = "_pre"."__fk0")'
		)
		expect(sql).toContain(
			'LEFT JOIN "app"."_BookingToLabel" AS "_BookingToLabel" ON ("_BookingToLabel"."A" = "bookings"."id")'
		)
		expect(sql).toContain(
			'LEFT JOIN "app"."labels" AS "labels" ON ("labels"."id" = "_BookingToLabel"."B")'
		)
		expect(sql).toContain('"bookings"."organization_id" = $')
		expect(sql).toContain('"bookings"."created_at" >= \'')

		// Reverse alphabetical implicit M2M (Post -> Category -> `_CategoryToPost`, Post is "B", Category is "A")
		type Post = { id: string }
		type Category = { id: string; name: string }
		const reverseDb = prismaTables<{ Post: Post; Category: Category }>({
			models: [
				{
					name: 'Post',
					dbName: 'posts',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{
							name: 'categories',
							kind: 'object',
							type: 'Category',
							isList: true
						}
					]
				},
				{
					name: 'Category',
					dbName: 'categories',
					schema: 'tax',
					fields: [
						{ name: 'id', kind: 'scalar', type: 'String', isId: true },
						{ name: 'name', kind: 'scalar', type: 'String' },
						{ name: 'posts', kind: 'object', type: 'Post', isList: true }
					]
				}
			]
		})
		const post = reverseDb.table('Post')
		const m2m = reverseDb.manyToMany(post, 'categories', 'Category')
		expect(m2m.table.ref.name).toBe('_CategoryToPost')
		expect(m2m.table.ref.schema).toBe('tax') // First model alphabetically (Category) owns schema
		expect(m2m.on.node).toMatchObject({
			kind: 'compare',
			left: { kind: 'column', column: 'B' }, // Post is second alphabetically -> "B"
			right: { kind: 'column', column: 'id' }
		})
	})

	test("assertPrismaSchema and manyToMany work on Prisma 7's slim runtime data model", () => {
		// What Prisma 7.8 generates for `prisma._runtimeDataModel`: per field only name, kind, type,
		// relationName and dbName, per model only fields and dbName (no isList, isId,
		// relationFromFields, nativeType or schema).
		const prisma7 = {
			_runtimeDataModel: {
				models: Object.fromEntries(
					PRISMA_DMMF.dmmf.datamodel.models.map((model) => [
						model.name,
						{
							dbName: model.dbName,
							fields: model.fields.map((field) => ({
								name: field.name,
								kind: field.kind,
								type: field.type,
								relationName:
									'relationName' in field ? field.relationName : undefined,
								dbName: 'dbName' in field ? field.dbName : undefined
							}))
						}
					])
				)
			}
		}

		const db = prismaTables<PrismaModels>(prisma7)
		const booking = db.table('Booking')
		const labels = db.manyToMany(booking, 'labels', 'Label')
		expect(labels.table.ref.name).toBe('_BookingToLabel')
		expect(() => db.leftJoin(db.table('Venue'), 'bookings', 'Booking')).toThrow(
			/no relationFromFields .*pass the DMMF/
		)

		const helperDataset = defineDataset({
			key: 'helper',
			label: 'Bookings',
			description: 'Bookings',
			from: booking,
			tenantColumn: null,
			time: null,
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {
				label: dimension.manyToMany({
					label: 'Label',
					through: labels.through('id', 'name')
				})
			}
		})
		expect(() => assertPrismaSchema([helperDataset], prisma7)).not.toThrow()

		// gey-mono's shape: the implicit table written by hand, the model tables with a schema
		// the runtime model does not know.
		const byHand = (joinTable: string) => {
			const bookings = table<BookingModel>('bookings', { schema: 'app' })
			const link = table<{ A: string; B: string }>(joinTable)
			const label = link.leftJoin(
				table<LabelModel>('labels', { schema: 'app' }),
				(l) => eq(l.col('id'), link.col('B'))
			)
			return defineDataset({
				key: 'byHand',
				label: 'Bookings',
				description: 'Bookings',
				from: bookings,
				tenantColumn: null,
				time: null,
				measures: { n: measure.count({ label: 'N' }) },
				dimensions: {
					label: dimension.manyToMany({
						label: 'Label',
						through: {
							table: link,
							on: eq(link.col('A'), bookings.col('id')),
							key: label.col('id'),
							name: label.col('name')
						}
					})
				}
			})
		}
		expect(() =>
			assertPrismaSchema([byHand('_BookingToLabel')], prisma7)
		).not.toThrow()
		expect(() =>
			assertPrismaSchema([byHand('_BookingToLabels')], prisma7)
		).toThrow(/table "_BookingToLabels" does not exist/)
		expect(() =>
			assertPrismaSchema([byHand('_BookingToLabel')], prisma7, {
				timestamps: 'timestamptz'
			})
		).toThrow(/no native types .*pass the DMMF/)
	})

	test('assertPrismaSchema catches table drift, @map column drift and timestamptz mismatch with actionable hints', () => {
		const wrongTable = table<{
			id: string
			organizationId: string
			createdAt: Date
		}>('Booking') // Forgot @@map("bookings") and @@schema("app")!
		const wrongColTable = table<{
			id: string
			organizationId: string
			createdAt: Date
		}>('bookings', { schema: 'app' }) // Forgot @map("organization_id") & @map("created_at")!

		const dsBadTable = defineDataset({
			key: 'badTable',
			label: 'Bad',
			description: 'Bad',
			from: wrongTable,
			tenantColumn: wrongTable.col('organizationId'),
			time: {
				created: { column: wrongTable.col('createdAt'), label: 'Created' }
			},
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {}
		})

		const dsBadCol = defineDataset({
			key: 'badCol',
			label: 'BadCol',
			description: 'BadCol',
			from: wrongColTable,
			tenantColumn: wrongColTable.col('organizationId'),
			time: {
				created: { column: wrongColTable.col('createdAt'), label: 'Created' }
			},
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {}
		})

		expect(() => assertPrismaSchema([dsBadTable], PRISMA_DMMF)).toThrow(
			/Prisma model "Booking" maps to "app\.bookings"/
		)
		expect(() => assertPrismaSchema([dsBadCol], PRISMA_DMMF)).toThrow(
			/maps to column "organization_id" via @map/
		)

		// DateTime without @db.Timestamptz fails when checked against timestamps: 'timestamptz'
		const db = prismaTables<PrismaModels>(PRISMA_DMMF)
		const booking = db.table('Booking')
		const validDs = defineDataset({
			key: 'bookings',
			label: 'Bookings',
			description: 'Bookings',
			from: booking,
			tenantColumn: booking.col('organizationId'),
			time: { created: { column: booking.col('createdAt'), label: 'Created' } },
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {}
		})
		expect(() =>
			assertPrismaSchema([validDs], PRISMA_DMMF, { timestamps: 'timestamptz' })
		).toThrow(/without @db\.Timestamptz/)
	})
})

describe('assertPrismaSchema reads every column of a dataset', () => {
	type Drifted = {
		id: string
		organizationId: string
		venueId: string
		createdAt: Date
		currency: string
		day: string
	}
	const drifted = table<Drifted>('bookings', {
		schema: 'app',
		columns: {
			organizationId: 'organization_id',
			venueId: 'venue_id',
			createdAt: 'created_at'
		}
	})
	const venue = drifted.leftJoin(
		table<{ id: string; organizationId: string; name: string; region: string }>(
			'venues',
			{ schema: 'app', columns: { organizationId: 'organization_id' } }
		),
		(v) => eq(v.col('id'), drifted.col('venueId'))
	)

	test('the currency, partition, lookup and drill-down columns too', () => {
		const dataset = defineDataset({
			key: 'drifted',
			label: 'Drifted',
			description: 'Drifted',
			from: drifted,
			tenantColumn: drifted.col('organizationId'),
			currencyColumn: drifted.col('currency'),
			time: {
				created: {
					column: drifted.col('createdAt'),
					label: 'Created',
					partitionDate: drifted.col('day')
				}
			},
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {
				venue: dimension.relation({
					label: 'Venue',
					key: venue.col('id'),
					name: venue.col('name'),
					lookup: {
						tenantColumn: venue.col('organizationId'),
						scopeColumns: [
							mapColumn(drifted.col('venueId'), venue.col('region'))
						]
					}
				})
			},
			rows: {
				key: drifted.col('id'),
				columns: {
					currency: rowColumn(drifted.col('currency'), { label: 'C' })
				}
			}
		})

		let message = ''
		try {
			assertPrismaSchema([dataset], PRISMA_DMMF)
		} catch (error) {
			message = String(error)
		}
		expect(message).toContain('(3 issues)')
		for (const column of [
			'bookings.currency',
			'bookings.day',
			'venues.region'
		]) {
			expect(message).toContain(`column "${column}" does not exist`)
		}
	})

	test("a partition date column is not held to timestamps: 'timestamptz'", () => {
		const field = (name: string, nativeType: string) => ({
			name,
			kind: 'scalar',
			type: 'DateTime',
			isList: false,
			nativeType: [nativeType, []] as const
		})
		const metadata = {
			dmmf: {
				datamodel: {
					models: [
						{
							name: 'Booking',
							dbName: 'bookings',
							schema: 'app',
							fields: [
								{ name: 'id', kind: 'scalar', type: 'String', isId: true },
								field('createdAt', 'Timestamptz'),
								field('day', 'Date')
							]
						}
					]
				}
			}
		}
		const bookings = table<{ id: string; createdAt: Date; day: string }>(
			'bookings',
			{ schema: 'app' }
		)
		const dataset = defineDataset({
			key: 'partitioned',
			label: 'Partitioned',
			description: 'Partitioned',
			from: bookings,
			tenantColumn: null,
			time: {
				created: {
					column: bookings.col('createdAt'),
					label: 'Created',
					partitionDate: bookings.col('day')
				}
			},
			measures: { n: measure.count({ label: 'N' }) },
			dimensions: {}
		})
		expect(() =>
			assertPrismaSchema([dataset], metadata, { timestamps: 'timestamptz' })
		).not.toThrow()

		// Nor is a day-grain time field's DATE column, while a timestamp column still is.
		const daily = (columnType: 'date' | 'timestamp') =>
			defineDataset({
				key: 'daily',
				label: 'Daily',
				description: 'Daily',
				from: bookings,
				tenantColumn: null,
				time: {
					day: {
						column: bookings.col(columnType === 'date' ? 'day' : 'createdAt'),
						label: 'Day',
						grain: 'day',
						timezone: 'UTC',
						columnType
					}
				},
				measures: { n: measure.count({ label: 'N' }) },
				dimensions: {}
			})
		expect(() =>
			assertPrismaSchema([daily('date')], metadata, {
				timestamps: 'timestamptz'
			})
		).not.toThrow()
		expect(() =>
			assertPrismaSchema([daily('timestamp')], metadata, {
				timestamps: 'timestamptz'
			})
		).not.toThrow()
	})
})

describe('typed JSONB and array column expressions (Postgres, ClickHouse and rows)', () => {
	const booking = table<BookingModel>('bookings')
	const venue = booking.leftJoin(table<VenueModel>('venues'), (v) =>
		eq(v.col('id'), booking.col('venueId'))
	)

	// Compile-time type checks on discriminated-union JSON columns & enum arrays:
	const _validJsonKind = booking.json('data').string('kind')
	const _validJsonFloor = booking.json('data').path('meta').number('floor')
	const _validJsonBool = booking.json('data').boolean('isOutdoor')
	const _validUntypedJson = booking.json('rawMeta').string('anyDynamicKey')
	const _validArrayCheck = arrayContains(booking.array('tags'), 'VIP')
	void [
		_validJsonKind,
		_validJsonFloor,
		_validJsonBool,
		_validUntypedJson,
		_validArrayCheck
	]
	const _typeChecks = () => {
		// @ts-expect-error 'typo' is not a string key on BookingData
		booking.json('data').string('typo')
		// @ts-expect-error 'seats' is numeric, not string
		booking.json('data').string('seats')
		// @ts-expect-error 'UNKNOWN' is not in BookingTag
		arrayContains(booking.array('tags'), 'UNKNOWN')
		// @ts-expect-error 'notSauna' is not in 'sauna' | 'plunge'
		eq(booking.json('data').string('kind'), 'notSauna')
	}
	void _typeChecks

	const ds = defineDataset({
		key: 'bookings',
		label: 'Bookings',
		description: 'Bookings',
		from: booking,
		tenantColumn: booking.col('organizationId'),
		time: { created: { column: booking.col('createdAt'), label: 'Created' } },
		measures: {
			bookings: measure.count({ label: 'Bookings' }),
			seats: measure.sum(booking.json('data').number('seats'), {
				label: 'Seats'
			}),
			avgFloor: measure.avg(booking.json('data').path('meta').number('floor'), {
				label: 'Avg floor'
			}),
			outdoorCount: measure.count({
				label: 'Outdoor',
				where: eq(booking.json('data').boolean('isOutdoor'), true)
			}),
			vipCount: measure.count({
				label: 'VIP',
				where: arrayContains(booking.array('tags'), 'VIP')
			}),
			vipOrExpress: measure.count({
				label: 'VIP or Express',
				where: arrayOverlaps(booking.array('tags'), ['VIP', 'EXPRESS'])
			}),
			vipAndGroup: measure.count({
				label: 'VIP and Group',
				where: arrayContainsAll(booking.array('tags'), ['VIP', 'GROUP'])
			}),
			cphVenueCount: measure.count({
				label: 'CPH venues',
				where: eq(
					venue.json('settings').string('timezone'),
					'Europe/Copenhagen'
				)
			})
		},
		dimensions: {
			kind: dimension.enum(booking.json('data').string('kind'), {
				label: 'Kind',
				labels: { sauna: 'Sauna', plunge: 'Cold plunge' }
			}),
			venueTz: dimension.enum(venue.json('settings').string('timezone'), {
				label: 'Venue TZ',
				labels: { 'Europe/Copenhagen': 'Copenhagen', UTC: 'UTC' }
			})
		}
	})

	test('compiles JSONB and array predicates accurately on Postgres and ClickHouse (with INNER JOIN promotion)', async () => {
		const pg = createAnalytics({
			datasets: [ds],
			sources: {
				main: {
					dialect: postgresDialect({ timestamps: 'utc' }),
					execute: async () => []
				}
			},
			tenant: () => 'org-1',
			now: () => NOW
		})
		const [pgStmt] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['seats', 'avgFloor', 'outdoorCount', 'vipCount'],
				groupBy: ['kind'],
				filters: [
					{ dimension: 'venueTz', op: 'in', values: ['Europe/Copenhagen'] }
				]
			},
			{}
		)
		const [pgArrStmt] = await pg.explain(
			{
				dataset: 'bookings',
				measures: ['vipOrExpress', 'vipAndGroup']
			},
			{}
		)
		const pgSql = pgStmt?.text ?? ''
		expect(pgSql).toContain('("bookings"."data"->>\'kind\')')
		expect(pgSql).toContain(
			'(("bookings"."data"->>\'seats\')::double precision)'
		)
		expect(pgSql).toContain(
			'((("bookings"."data"->\'meta\')->>\'floor\')::double precision)'
		)
		expect(pgSql).toContain('(("bookings"."data"->>\'isOutdoor\')::boolean)')
		expect(pgSql).toContain('= ANY("bookings"."tags")')
		// Filtering on joined table's JSON column promotes LEFT JOIN venues -> INNER JOIN venues!
		expect(pgSql).toContain('INNER JOIN "venues"')
		expect(pgArrStmt?.text).toContain('OR')
		expect(pgArrStmt?.text).toContain('= ANY("bookings"."tags")')

		const ch = createAnalytics({
			datasets: [ds],
			sources: {
				main: { dialect: clickhouseDialect(), execute: async () => [] }
			},
			tenant: () => 'org-1',
			now: () => NOW
		})
		const [chStmt] = await ch.explain(
			{
				dataset: 'bookings',
				measures: ['seats', 'avgFloor', 'outdoorCount', 'vipCount'],
				groupBy: ['kind']
			},
			{}
		)
		const [chArrStmt] = await ch.explain(
			{
				dataset: 'bookings',
				measures: ['vipOrExpress']
			},
			{}
		)
		const chSql = chStmt?.text ?? ''
		expect(chSql).toContain(
			"JSONExtract(`bookings`.`data`, 'kind', 'Nullable(String)')"
		)
		expect(chSql).toContain(
			"JSONExtract(`bookings`.`data`, 'seats', 'Nullable(Float64)')"
		)
		expect(chSql).toContain(
			"JSONExtract(`bookings`.`data`, 'meta', 'floor', 'Nullable(Float64)')"
		)
		expect(chSql).toContain(
			"JSONExtract(`bookings`.`data`, 'isOutdoor', 'Nullable(Bool)')"
		)
		expect(chSql).toContain('has(`bookings`.`tags`, {p')
		expect(chArrStmt?.text).toContain('hasAny(`bookings`.`tags`, [{p')
	})

	test('evaluates JSONB fields and array predicates accurately on memorySource', async () => {
		const mem = createAnalytics({
			datasets: [ds],
			sources: {
				main: memorySource({
					bookings: [
						{
							id: 'b1',
							organizationId: 'org-1',
							venueId: 'v1',
							amount: 100,
							createdAt: new Date('2026-10-05T10:00:00Z'),
							data: { kind: 'sauna', seats: 6, meta: { floor: 2 } },
							tags: ['VIP', 'GROUP'],
							rawMeta: { note: 'top' }
						},
						{
							id: 'b2',
							organizationId: 'org-1',
							venueId: 'v1',
							amount: 50,
							createdAt: new Date('2026-10-06T10:00:00Z'),
							data: { kind: 'sauna', seats: 4, meta: { floor: 4 } },
							tags: ['EXPRESS'],
							rawMeta: null
						},
						{
							id: 'b3',
							organizationId: 'org-1',
							venueId: 'v2',
							amount: 30,
							createdAt: new Date('2026-10-06T12:00:00Z'),
							data: { kind: 'plunge', tempC: 4, isOutdoor: true },
							tags: [],
							rawMeta: null
						}
					],
					venues: [
						{
							id: 'v1',
							organizationId: 'org-1',
							countryId: 'dk',
							name: 'Harbor',
							settings: { timezone: 'Europe/Copenhagen' }
						},
						{
							id: 'v2',
							organizationId: 'org-1',
							countryId: 'dk',
							name: 'Pier',
							settings: { timezone: 'UTC' }
						}
					]
				})
			},
			tenant: () => 'org-1',
			now: () => NOW
		})

		const resJson = await mem.query(
			{
				dataset: 'bookings',
				measures: ['bookings', 'seats', 'avgFloor', 'outdoorCount'],
				groupBy: ['kind']
			},
			{}
		)
		const resArr = await mem.query(
			{
				dataset: 'bookings',
				measures: ['vipCount', 'vipOrExpress', 'vipAndGroup', 'cphVenueCount'],
				groupBy: ['kind']
			},
			{}
		)

		expect(resJson.totals).toEqual({
			bookings: 3,
			seats: 10,
			avgFloor: 3,
			outdoorCount: 1
		})
		expect(resJson.rows).toEqual([
			{
				kind: { key: 'sauna', label: 'Sauna' },
				bookings: 2,
				seats: 10,
				avgFloor: 3,
				outdoorCount: 0
			},
			{
				kind: { key: 'plunge', label: 'Cold plunge' },
				bookings: 1,
				seats: null,
				avgFloor: null,
				outdoorCount: 1
			}
		])
		expect(resArr.totals).toEqual({
			vipCount: 1,
			vipOrExpress: 2,
			vipAndGroup: 1,
			cphVenueCount: 2
		})
		expect(resArr.rows).toEqual([
			{
				kind: { key: 'sauna', label: 'Sauna' },
				vipCount: 1,
				vipOrExpress: 2,
				vipAndGroup: 1,
				cphVenueCount: 2
			},
			{
				kind: { key: 'plunge', label: 'Cold plunge' },
				vipCount: 0,
				vipOrExpress: 0,
				vipAndGroup: 0,
				cphVenueCount: 0
			}
		])
	})
})
