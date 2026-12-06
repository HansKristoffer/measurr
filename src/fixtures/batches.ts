/**
 * Batches of queries over the order and spray fixtures, with the statements each engine runs for
 * them. The batch suite runs every batch over memory and the engine suite on each database; both
 * check every query of a batch against the same query run alone. Fewer statements is fine (lower
 * the number); more is a regression in the batch planner.
 */

export type Engine = 'memory' | 'postgres' | 'clickhouse' | 'bigquery'

export type Batch = {
	name: string
	queries: Record<string, object>
	statements: Record<Engine, number>
	/** Needs correlated subqueries (`refunded`, a tag filter), which ClickHouse cannot run. */
	correlated?: true
	/** A rule the statements must keep, checked on the memory source's SQL. */
	check?: (texts: readonly string[]) => void
}

const paid = { dimension: 'status', op: 'in', values: ['PAID'] } as const
const rated = { dimension: 'rating', op: 'isNotEmpty' } as const
const orders = (measures: readonly string[], rest: object = {}) => ({
	dataset: 'orders',
	measures,
	...rest
})
const compared = { compareToPrevious: true } as const

const each = (statements: number) => ({
	memory: statements,
	postgres: statements,
	clickhouse: statements,
	bigquery: statements
})

export const BATCHES: Batch[] = [
	{
		name: 'queries over the same rows share one statement',
		queries: {
			orders: orders(['orders']),
			money: orders(['revenue', 'orders']),
			average: orders(['averageAmount'])
		},
		statements: each(1)
	},
	{
		name: 'compared queries share the statement for both periods',
		queries: {
			orders: orders(['orders'], {
				period: { last: { days: 7 } },
				...compared
			}),
			revenue: orders(['revenue'], {
				period: { last: { days: 7 } },
				...compared
			})
		},
		statements: each(1)
	},
	{
		name: 'filters in another order are the same rows',
		queries: {
			a: orders(['orders'], { filters: [paid, rated] }),
			b: orders(['revenue'], { filters: [rated, paid] })
		},
		statements: each(1)
	},
	{
		name: 'sibling filtered KPIs share a scan',
		queries: {
			paid: orders(['orders', 'revenue'], { filters: [paid] }),
			refunded: orders(['orders', 'revenue'], {
				filters: [{ dimension: 'status', op: 'in', values: ['REFUNDED'] }]
			})
		},
		statements: each(1),
		check: ([text]) => {
			if (!text?.includes('"orders"."status" IN ($'))
				throw new Error('the shared scan does not guard on both statuses')
		}
	},
	{
		name: 'distinct counts and medians: their own statements, or one where the engine merges them',
		queries: {
			orders: orders(['orders']),
			revenue: orders(['revenue']),
			customers: orders(['customers']),
			median: orders(['medianAmount'])
		},
		statements: { memory: 1, postgres: 3, clickhouse: 1, bigquery: 1 }
	},
	{
		name: 'a mixed query lends its one-pass half to the shared scan',
		queries: {
			orders: orders(['orders']),
			revenue: orders(['revenue']),
			refunded: orders(['refunded', 'orders'])
		},
		statements: { memory: 2, postgres: 2, clickhouse: 0, bigquery: 2 },
		correlated: true
	},
	{
		name: 'a mixed query stays whole when no one-pass query can share it',
		queries: {
			refunded: orders(['refunded', 'orders']),
			paid: orders(['customers', 'revenue'], { filters: [paid] })
		},
		statements: { memory: 2, postgres: 2, clickhouse: 0, bigquery: 2 },
		correlated: true
	},
	{
		name: 'a mixed year-over-year query runs one statement a period',
		queries: {
			refunded: orders(['refunded', 'orders'], { compare: 'previousYear' })
		},
		statements: { memory: 2, postgres: 2, clickhouse: 0, bigquery: 2 },
		correlated: true
	},
	{
		name: 'contained periods and filters share a scan; another time field does not',
		queries: {
			all: orders(['orders']),
			paid: orders(['orders'], { filters: [paid] }),
			week: orders(['orders'], { period: { last: { days: 7 } } }),
			shipped: orders(['orders'], { time: 'shipped' }),
			compared: orders(['orders'], compared)
		},
		statements: each(2)
	},
	{
		name: 'a KPI rides on the grand total of a grouped query',
		queries: {
			revenue: orders(['revenue']),
			byStatus: orders(['orders'], { groupBy: ['status'] })
		},
		statements: each(1)
	},
	{
		name: 'a dashboard of KPIs and three charts is one GROUPING SETS scan',
		queries: {
			total: orders(['orders', 'revenue', 'averageAmount']),
			paid: orders(['orders', 'revenue'], { filters: [paid] }),
			refunded: orders(['orders', 'revenue'], {
				filters: [{ dimension: 'status', op: 'in', values: ['REFUNDED'] }]
			}),
			lastWeek: orders(['orders', 'revenue'], {
				period: { last: { days: 7 } }
			}),
			byStatus: orders(['orders', 'revenue'], { groupBy: ['status'] }),
			bySize: orders(['orders', 'revenue'], { groupBy: ['size'] }),
			byDay: orders(['orders', 'revenue'], { groupBy: ['day'], limit: 50 })
		},
		statements: each(1)
	},
	{
		name: 'a compared dashboard, daily series included, is one scan',
		queries: {
			total: orders(['orders', 'revenue', 'averageAmount'], compared),
			paid: orders(['orders', 'revenue'], { filters: [paid], ...compared }),
			plain: orders(['orders', 'revenue']),
			byStatus: orders(['orders', 'revenue'], {
				groupBy: ['status'],
				...compared
			}),
			bySize: orders(['orders', 'revenue'], { groupBy: ['size'], ...compared }),
			byDay: orders(['orders', 'revenue'], {
				groupBy: ['day'],
				limit: 50,
				...compared
			})
		},
		statements: each(1)
	},
	{
		name: 'compared, plain and grouped compared queries with a correlated measure',
		queries: {
			comparedKpi: orders(['orders', 'revenue', 'refundRate'], compared),
			plainKpi: orders(['orders', 'averageAmount']),
			paidCompared: orders(['orders'], { filters: [paid], ...compared }),
			comparedByStatus: orders(['orders', 'revenue'], {
				groupBy: ['status'],
				...compared
			})
		},
		statements: { memory: 2, postgres: 2, clickhouse: 0, bigquery: 2 },
		correlated: true
	},
	{
		name: 'a week that straddles both periods splits exactly in one scan',
		queries: {
			byWeek: orders(['orders', 'revenue'], {
				groupBy: ['week'],
				period: { from: '2026-09-30', to: '2026-10-06' },
				...compared
			})
		},
		statements: each(1)
	},
	{
		name: 'grouped queries with the same grouping, sort and limit share a statement',
		queries: {
			ordersByDay: orders(['orders'], { groupBy: ['day'], totals: false }),
			revenueByDay: orders(['revenue'], { groupBy: ['day'], totals: false })
		},
		statements: each(1)
	},
	{
		name: 'bounded groupings share across sorts; different limits share the larger one',
		queries: {
			byStatusOrders: orders(['orders'], {
				groupBy: ['status'],
				totals: false
			}),
			byStatusRevenue: orders(['revenue'], {
				groupBy: ['status'],
				totals: false
			}),
			top2: orders(['orders'], { groupBy: ['day'], limit: 2, totals: false }),
			top10: orders(['revenue'], { groupBy: ['day'], limit: 10, totals: false })
		},
		statements: each(2),
		check: (texts) => {
			const byDay = texts.find((text) => text.includes('"g_day"'))
			if (!byDay?.includes('LIMIT 11'))
				throw new Error('the shared limit is not the larger one plus one')
		}
	},
	{
		name: 'a year-over-year query shares its current period with a plain KPI',
		queries: {
			yoyOrders: orders(['orders'], {
				period: { from: '2026-10-01', to: '2026-10-07' },
				compare: 'previousYear'
			}),
			currentRevenue: orders(['revenue'], {
				period: { from: '2026-10-01', to: '2026-10-07' }
			})
		},
		statements: each(2)
	},
	{
		name: 'a label lookup runs once for the batch, and the filter skips the join',
		queries: {
			northOrders: orders(['orders'], {
				filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
			}),
			northRevenue: orders(['revenue'], {
				filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
			}),
			northAverage: orders(['averageAmount'], {
				filters: [{ dimension: 'region', op: 'in', values: ['North'] }]
			})
		},
		statements: each(2),
		check: (texts) => {
			const main = texts.find((text) => !text.includes('AS "label"'))
			if (
				main?.includes('JOIN "regions"') ||
				!(
					main?.includes('"orders"."regionId" IN') ||
					main?.includes('"orders"."regionId" =')
				)
			)
				throw new Error('a region filter by key still joins regions')
		}
	},
	{
		name: 'a resolved measure gets what it uses from the shared statement',
		queries: {
			perDay: { dataset: 'sprays', measures: ['spraysPerDay'] },
			reports: { dataset: 'sprays', measures: ['reports', 'sprays'] }
		},
		statements: each(1)
	},
	{
		name: 'spray KPIs, a distinct count and a median, with a grouped chart',
		queries: {
			volume: {
				dataset: 'sprays',
				measures: ['sprays', 'reports'],
				...compared
			},
			units: {
				dataset: 'sprays',
				measures: ['units', 'spraysPerUnit'],
				...compared
			},
			median: { dataset: 'sprays', measures: ['medianBattery'], ...compared },
			byPlacement: {
				dataset: 'sprays',
				measures: ['sprays'],
				groupBy: ['placement'],
				...compared
			}
		},
		statements: { memory: 1, postgres: 3, clickhouse: 1, bigquery: 1 }
	}
]
