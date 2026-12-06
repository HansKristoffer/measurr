/**
 * The example datasets the package's tests use: orders with a region (to-one), tags
 * (many-to-many), refunds (correlated `exists`) and two time fields; sales with staff-only
 * fields; and maintenance cases, which belong to no tenant.
 */
import {
	caseWhen,
	contains,
	defineDataset,
	dimension,
	duration,
	endsWith,
	eq,
	exists,
	gte,
	measure,
	startsWith,
	table
} from '../index.js'

export type RegionId = string & { readonly __brand: 'Region' }

export const OrderStatus = {
	OPEN: 'OPEN',
	PAID: 'PAID',
	REFUNDED: 'REFUNDED'
} as const
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus]

export type Order = {
	id: string
	tenantId: string
	customerId: string
	status: OrderStatus
	amount: number
	cost: number
	rating: number | null
	regionId: RegionId | null
	isTest: boolean
	createdAt: Date
	shippedAt: Date | null
	/** JSON columns cannot be used in datasets. */
	metadata: Record<string, unknown> | null
}

export type Region = { id: RegionId; tenantId: string; name: string }
export type OrderTag = { orderId: string; tagId: string }
export type Tag = { id: string; tenantId: string; name: string }
export type Refund = { id: string; orderId: string; createdAt: Date }

export const STATUS_LABELS = {
	OPEN: 'Open',
	PAID: 'Paid',
	REFUNDED: 'Refunded'
} satisfies Record<OrderStatus, string>

const order = table<Order>('orders')
const region = order.leftJoin(table<Region>('regions'), (r) =>
	eq(r.col('id'), order.col('regionId'))
)
const orderTag = table<OrderTag>('order_tags')
const tag = orderTag.leftJoin(table<Tag>('tags'), (t) =>
	eq(t.col('id'), orderTag.col('tagId'))
)
const refund = table<Refund>('refunds')

const orderMeasures = {
	orders: measure.count({ label: 'Orders' }),
	customers: measure.countDistinct(order.col('customerId'), {
		label: 'Customers'
	}),
	revenue: measure.sum(order.col('amount'), { label: 'Revenue' }),
	averageAmount: measure.avg(order.col('amount'), {
		label: 'Average amount'
	}),
	medianAmount: measure.median(order.col('amount'), {
		label: 'Median amount'
	}),
	averageRating: measure.avg(order.col('rating'), {
		label: 'Average rating'
	}),
	p90Amount: measure.percentile(order.col('amount'), 0.9, {
		label: 'P90 amount'
	}),
	largestAmount: measure.max(order.col('amount'), { label: 'Largest amount' }),
	hoursToShip: measure.avg(
		duration(order.col('shippedAt'), order.col('createdAt'), 'hours'),
		{ label: 'Hours to ship' }
	),
	paidShare: measure.share({
		label: 'Paid',
		numerator: eq(order.col('status'), 'PAID')
	})
}

const orderDimensions = {
	status: dimension.enum(order.col('status'), {
		label: 'Status',
		labels: STATUS_LABELS
	}),
	region: dimension.relation({
		label: 'Region',
		key: region.col('id'),
		name: region.col('name'),
		empty: 'No region'
	}),
	tag: dimension.manyToMany({
		label: 'Tag',
		through: {
			table: orderTag,
			on: eq(orderTag.col('orderId'), order.col('id')),
			key: tag.col('id'),
			name: tag.col('name')
		},
		note: 'An order with several tags counts once per tag.'
	}),
	size: dimension.computed({
		label: 'Size',
		expr: caseWhen(
			[
				[gte(order.col('amount'), 1000), 'large'],
				[gte(order.col('amount'), 100), 'medium']
			],
			'small'
		),
		values: { large: 'Large', medium: 'Medium', small: 'Small' }
	}),
	customerKind: dimension.computed({
		label: 'Customer kind',
		expr: caseWhen(
			[
				[startsWith(order.col('customerId'), 'c1'), 'first'],
				[endsWith(order.col('customerId'), '7'), 'lucky'],
				[contains(order.col('customerId'), '3'), 'three']
			],
			'other'
		),
		values: { first: 'First', lucky: 'Lucky', three: 'Three', other: 'Other' }
	}),
	rating: dimension.number(order.col('rating'), { label: 'Rating' }),
	day: dimension.timeBucket('created', 'day'),
	week: dimension.timeBucket('created', 'week'),
	month: dimension.timeBucket('created', 'month'),
	quarter: dimension.timeBucket('created', 'quarter'),
	weekday: dimension.timePart('created', 'isodow'),
	hour: dimension.timePart('created', 'hour')
}

const ordersBase = {
	key: 'orders',
	label: 'Orders',
	description: 'One row per order. Test orders are excluded.',
	from: order,
	tenantColumn: order.col('tenantId'),
	scope: eq(order.col('isTest'), false),
	time: {
		created: { column: order.col('createdAt'), label: 'Created' },
		shipped: { column: order.col('shippedAt'), label: 'Shipped' }
	}
} as const

export const orders = defineDataset({
	...ordersBase,
	measures: {
		...orderMeasures,
		refunded: measure.countWhere(
			exists(refund, eq(refund.col('orderId'), order.col('id'))),
			{ label: 'Refunded orders' }
		),
		refundRate: measure.ratio('refunded', 'orders', { label: 'Refund rate' })
	},
	dimensions: orderDimensions
})

/** `orders` without the correlated subqueries ClickHouse cannot run: no `exists`, no tag filter. */
export const portableOrders = defineDataset({
	...ordersBase,
	measures: orderMeasures,
	dimensions: {
		...orderDimensions,
		tag: dimension.manyToMany({
			label: 'Tag',
			through: {
				table: orderTag,
				on: eq(orderTag.col('orderId'), order.col('id')),
				key: tag.col('id'),
				name: tag.col('name')
			},
			note: 'An order with several tags counts once per tag.',
			groupOnly: true
		})
	}
})

/** Current state: every order counts unless a query names a period. Regions are looked up. */
export const orderBook = defineDataset({
	key: 'orderBook',
	label: 'Order book',
	description: 'Every order, whenever it was created.',
	from: order,
	tenantColumn: order.col('tenantId'),
	scope: eq(order.col('isTest'), false),
	time: { created: { column: order.col('createdAt'), label: 'Created' } },
	defaultPeriod: { all: true },
	measures: { orders: measure.count({ label: 'Orders' }) },
	dimensions: {
		status: dimension.enum(order.col('status'), {
			label: 'Status',
			labels: STATUS_LABELS
		}),
		region: dimension.relation({
			label: 'Region',
			key: region.col('id'),
			name: region.col('name'),
			empty: 'No region',
			// Labels resolve on the regions table itself, scoped to the tenant.
			lookup: { tenantColumn: region.col('tenantId') }
		}),
		month: dimension.timeBucket('created', 'month')
	}
})

/** Customers, resellers and staff query sales; margin and the customer split are staff-only. */
export const sales = defineDataset({
	key: 'sales',
	label: 'Sales',
	description: 'One row per order. Test orders are excluded.',
	from: order,
	tenantColumn: order.col('tenantId'),
	scope: eq(order.col('isTest'), false),
	time: { created: { column: order.col('createdAt'), label: 'Created' } },
	measures: {
		orders: measure.count({ label: 'Orders' }),
		revenue: measure.sum(order.col('amount'), { label: 'Revenue' }),
		margin: measure.sum(order.col('amount').sub(order.col('cost')), {
			label: 'Margin',
			access: 'staff'
		}),
		marginRate: measure.ratio('margin', 'revenue', { label: 'Margin rate' })
	},
	dimensions: {
		status: dimension.enum(order.col('status'), {
			label: 'Status',
			labels: STATUS_LABELS
		}),
		customer: dimension.relation({
			label: 'Customer',
			key: order.col('customerId'),
			name: order.col('customerId'),
			access: 'staff'
		})
	}
})

export type Maintenance = {
	id: string
	kind: 'REPAIR' | 'SERVICE'
	technician: string | null
	cost: number
	createdAt: Date
}

const maintenanceCase = table<Maintenance>('maintenance')

/** Repairs done by staff: no organization owns them, so only every-tenant callers see them. */
export const maintenance = defineDataset({
	key: 'maintenance',
	label: 'Maintenance',
	description: 'One row per maintenance case.',
	from: maintenanceCase,
	tenantColumn: null,
	time: {
		created: { column: maintenanceCase.col('createdAt'), label: 'Created' }
	},
	measures: {
		cases: measure.count({ label: 'Cases' }),
		cost: measure.sum(maintenanceCase.col('cost'), { label: 'Cost' })
	},
	dimensions: {
		kind: dimension.enum(maintenanceCase.col('kind'), {
			label: 'Kind',
			labels: { REPAIR: 'Repair', SERVICE: 'Service' }
		}),
		technician: dimension.relation({
			label: 'Technician',
			key: maintenanceCase.col('technician'),
			name: maintenanceCase.col('technician'),
			empty: 'Unassigned'
		})
	}
})

/** The moment every test that seeds rows treats as now. */
export const NOW = new Date('2026-10-07T10:00:00Z')

export type OrderTables = {
	orders: Omit<Order, 'metadata'>[]
	regions: Region[]
	tags: Tag[]
	order_tags: OrderTag[]
	refunds: Refund[]
	maintenance: Maintenance[]
}

/** A deterministic pseudo-random number in [0, 1), from a seed. */
export function seededRandom(seed: number) {
	let state = seed
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296
		return state / 4_294_967_296
	}
}

/** A few hundred orders of two tenants over the 100 days before `NOW`, the same on every run. */
function seedOrders(): OrderTables {
	const random = seededRandom(7)
	const below = (max: number) => Math.floor(random() * max)
	const pick = <T>(items: readonly T[]) => items[below(items.length)] as T

	const regions: Region[] = [
		{ id: 'north' as RegionId, tenantId: 'A', name: 'North' },
		{ id: 'south' as RegionId, tenantId: 'A', name: 'South' },
		{ id: 'west' as RegionId, tenantId: 'A', name: 'West' },
		{ id: 'east' as RegionId, tenantId: 'B', name: 'East' }
	]
	const tags: Tag[] = [
		{ id: 'complaint', tenantId: 'A', name: 'Complaint' },
		{ id: 'billing', tenantId: 'A', name: 'Billing' },
		{ id: 'vip', tenantId: 'A', name: 'Vip' },
		{ id: 'other', tenantId: 'B', name: 'Complaint' }
	]
	const tables: OrderTables = {
		orders: [],
		regions,
		tags,
		order_tags: [],
		refunds: [],
		maintenance: [
			{
				id: 'm1',
				kind: 'REPAIR',
				technician: 'Kim',
				cost: 300,
				createdAt: new Date('2026-10-01T09:00:00Z')
			},
			{
				id: 'm2',
				kind: 'REPAIR',
				technician: null,
				cost: 100,
				createdAt: new Date('2026-10-02T09:00:00Z')
			},
			{
				id: 'm3',
				kind: 'SERVICE',
				technician: 'Kim',
				cost: 50,
				createdAt: new Date('2026-09-15T09:00:00Z')
			}
		]
	}

	for (let n = 0; n < 320; n++) {
		const tenantId = n % 5 === 0 ? 'B' : 'A'
		const amount = below(200) * 10
		const createdAt = new Date(NOW.getTime() - below(100 * 86_400) * 1000)
		const id = `o${n}`
		tables.orders.push({
			id,
			tenantId,
			customerId: `c${below(40)}`,
			status: pick(['OPEN', 'PAID', 'PAID', 'REFUNDED']),
			amount,
			cost: amount / 2,
			rating: random() < 0.25 ? null : 1 + below(5),
			regionId:
				random() < 0.2
					? null
					: pick(regions.filter((region) => region.tenantId === tenantId)).id,
			isTest: random() < 0.05,
			createdAt,
			shippedAt:
				random() < 0.3
					? null
					: new Date(createdAt.getTime() + below(3 * 86_400) * 1000)
		})
		for (const tag of tags) {
			if (tag.tenantId === tenantId && random() < 0.3)
				tables.order_tags.push({ orderId: id, tagId: tag.id })
		}
		if (random() < 0.15) {
			tables.refunds.push({ id: `r${n}`, orderId: id, createdAt: NOW })
		}
	}
	return tables
}

/** The seeded order tables: memory sources read them and the engine suite loads them. */
export const orderTables = seedOrders()
