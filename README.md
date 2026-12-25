# measurr

A small, typed semantic layer. You declare **datasets** (one fact table each) with
**measures** and **dimensions**; callers (people, charts, an LLM tool) send a small JSON
query; the engine compiles it to SQL for your database, runs it through your driver and
returns shaped, typed rows.

- No SQL text in definitions: datasets are built from typed expression builders, so a
  renamed column, `avg` over a string or `between` on an enum fails typecheck.
- Database-neutral definitions: dialects plug in through the `Dialect` interface. Postgres
  (`measurr/postgres`), ClickHouse (`measurr/clickhouse`) and BigQuery (`measurr/bigquery`)
  ship today, and `measurr/rows`
  runs the same datasets over rows from an API or from memory.
- Tenant-scoped by construction: the engine adds the tenant filter to every statement and
  refuses to run without a tenant. A caller can be scoped to one tenant or a list of them;
  platform admins can query every tenant only through an explicit `allTenants` value that no
  query input can carry. A dataset without tenants (staff work) is only for those admins.
- Access per dataset and per field: a staff-only measure lives on the same dataset as the
  measures everyone may use.
- The query schema is generated with Zod, so it doubles as an LLM tool schema
  (`z.toJSONSchema`) and as the request validator. It can be built per caller, offering only
  the datasets and fields they may use.
- No driver or ORM dependency. `zod` is a peer dependency.

## Quick start

```ts
import {
	caseWhen, createAnalytics, defineDataset, dimension, eq, exists, gte, measure, table
} from 'measurr'
import { postgresDialect } from 'measurr/postgres'

// Row types are plain TypeScript types (Prisma models work as they are).
const order = table<Order>('orders')

// A join declares its ON clause once. Any expression that reads `region` brings the join
// with it; the planner adds it only when a query uses such an expression.
const region = order.leftJoin(table<Region>('regions'), (r) =>
	eq(r.col('id'), order.col('regionId'))
)

// A many-to-many link is a standalone table plus its link condition.
const orderTag = table<OrderTag>('order_tags')
const tag = orderTag.leftJoin(table<Tag>('tags'), (t) => eq(t.col('id'), orderTag.col('tagId')))
const refund = table<Refund>('refunds')

export const orders = defineDataset({
	key: 'orders',
	label: 'Orders',
	description: 'One row per order. Test orders are excluded.',
	from: order,
	tenantColumn: order.col('tenantId'),
	scope: eq(order.col('isTest'), false),
	time: { created: { column: order.col('createdAt'), label: 'Created' } },
	measures: {
		orders: measure.count({ label: 'Orders' }),
		revenue: measure.sum(order.col('amount'), { label: 'Revenue' }),
		// Only callers `authorizeField` allows for 'staff' see or query it.
		margin: measure.sum(order.col('amount').sub(order.col('cost')), {
			label: 'Margin',
			access: 'staff'
		}),
		refunded: measure.countWhere(exists(refund, eq(refund.col('orderId'), order.col('id'))), {
			label: 'Refunded orders'
		}),
		paidShare: measure.share({ label: 'Paid', numerator: eq(order.col('status'), 'PAID') }),
		refundRate: measure.ratio('refunded', 'orders', { label: 'Refund rate' })
	},
	dimensions: {
		// `labels` must name every value the column's type can hold.
		status: dimension.enum(order.col('status'), {
			label: 'Status',
			labels: { OPEN: 'Open', PAID: 'Paid', REFUNDED: 'Refunded' }
		}),
		region: dimension.relation({
			label: 'Region', key: region.col('id'), name: region.col('name'), empty: 'No region'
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
			expr: caseWhen([[gte(order.col('amount'), 1000), 'large']], 'small'),
			values: { large: 'Large', small: 'Small' }
		}),
		week: dimension.timeBucket('created', 'week'),
		hour: dimension.timePart('created', 'hour')
	}
})

export const analytics = createAnalytics({
	datasets: [orders],
	sources: {
		main: {
			dialect: postgresDialect({ timestamps: 'utc' }),
			// Run read-only, with a statement timeout, through any driver.
			execute: ({ text, values }) => db.unsafe(text, [...values])
		}
	},
	tenant: (ctx: Ctx) => ctx.organizationId,
	authorize: (dataset, ctx) => ctx.can(`analytics:${dataset.key}`),
	authorizeField: (dataset, key, access, ctx) => ctx.roles.includes(access),
	timezone: (ctx) => ctx.timezone,
	onQuery: (event, ctx) => metrics.record(event.dataset, event.durationMs, event.outcome)
})

const result = await analytics.query(
	{
		dataset: 'orders',
		measures: ['orders', 'paidShare'],
		groupBy: ['status'],
		filters: [{ dimension: 'tag', op: 'in', values: ['Complaint'] }],
		period: { last: { days: 30 } },
		compareToPrevious: true
	},
	ctx
)
result.rows[0]?.status.key // 'OPEN' | 'PAID' | 'REFUNDED'
result.rows[0]?.paidShare // Ratio | null
```

## Callers and tools

Three rules decide what a caller may use, and everything that offers datasets goes through
them:

- `authorize(dataset, ctx)` decides which datasets `ctx` may query (all when omitted).
- `authorizeField(dataset, key, access, ctx)` decides which marked measures and dimensions it
  may use. A field is marked with `access`, a string your app defines (`'staff'`); unmarked
  fields are open to everyone who may query the dataset. The hook is called only for marked
  fields, once per access key (a query asks only about the fields it names), and is required
  as soon as one field is marked
  (`createAnalytics` throws otherwise). A `ratio` also needs the access of the measures it
  divides, so a margin rate is as restricted as the margin. The hook's `access` is typed as the
  union of the keys the datasets use (`AccessKey`) and `key` as their field keys (`FieldKey`),
  so a new key such as `'finance'` fails an exhaustive `switch` in the hook until it is handled.
- A dataset without a tenant column is only for a `ctx` whose `tenant(ctx)` is `allTenants`
  (see below).

With them:

- `analytics.listDatasets(ctx)` resolves to the catalog entries (measures, dimensions, closed
  values) of the datasets `ctx` may query, without the fields it may not use. A dataset with
  no measure left for `ctx` is left out.
- `analytics.querySchemaFor(ctx)` resolves to the input schema for the same datasets and
  fields, for a tool built per caller, so a model is never offered what it may not use. It
  rejects with `AnalyticsError('forbidden')` when nothing is allowed.
  `analytics.querySchema({ datasets })` is the schema for a list you already have (typed for
  those datasets only), and `querySchema()` covers every dataset and field. Schemas are built
  once per set of datasets and fields, so `querySchemaFor(ctx)` returns the same object as
  `querySchema({ datasets })` when `ctx` may use every field of the allowed set: cache a tool
  built from it by the keys of what it offers.
- `analytics.describe(ctx)` is a short overview of the same datasets, one markdown line each:
  key, label, the first sentence of its description and its default period. Put it in a tool's
  description for a model to read first, and leave the fields to the schema, which already
  describes each of them. It is `describeDatasets(await analytics.listDatasets(ctx))`, and
  empty when nothing is allowed. A description built once at startup and shown to everyone
  (a route whose description is evaluated at module load) takes the datasets instead:
  `describeDatasets({ datasets, excludeRestricted: true })` leaves out every field marked with
  `access` and the datasets left with no measure, so it never advertises staff-only data.

  ```ts
  description: `Counts and sums over these datasets:\n${await analytics.describe(ctx)}`
  // - `orders` (Orders): One row per order. Default period: the last 30 days.
  ```
- `analytics.query` checks all three again on every call, so a schema offered too widely still
  cannot leak a dataset or a field. Naming a field `ctx` may not use (as a measure, in
  `groupBy` or `sort`, or in a filter) fails with `AnalyticsError('forbidden')`, which names
  the field.

`AnalyticsResultSchema` is any dataset's result without its keys: rows of `{ key, label }`
per grouped dimension and a number or null per measure, with totals, `previous?`, `notes`,
`truncated` and `fields`. `analytics.resultSchema(key)` is the same envelope with the dataset's fields, so a
result that passes one passes the other. Use it for a tool's output contract.

`analyticsToolGuidance` is a few markdown bullets for a model's instructions: use the tool for
every how-many, how-much, per-period or split-by question and never count from lists; state the
period and filters; compare with the previous period when the change is the point; say when
grouped rows overlap; ask only when the period is genuinely ambiguous. It does not name the
tool, so add a line that does:

```ts
const instructions = `# Numbers
The analytics tool is analytics_query.
${analyticsToolGuidance}`
```

`onQuery(event, ctx)` hears every `query` once it succeeds or fails:
`{ dataset, metric?, durationMs, rows, outcome: 'success' | 'error', cache?, error? }`, a union on
`outcome`: `error` is there only when it is `'error'`. `dataset` is one of the instance's dataset
keys, or null when the input named no known dataset, so free text from a model never becomes a metric
label. `metric` is the metric the registry ran the query for.
`cache` is `'hit'` or `'miss'` when a cache is configured. What the hook throws or rejects with is
swallowed; it cannot fail a query.

`onStatement(event)` hears every statement a source runs, once: a query's, the one a batch
shares between several queries, a label lookup's. `{ dataset, source, durationMs, rows,
outcome, stats?, error? }`, where `stats` is what the source reported through the `report`
callback `execute` receives: `{ bytesProcessed?, cached?, id? }`. `bigquerySource` reports the
bytes a job processed, whether BigQuery's cache answered and the job id, so this is where a
dashboard's warehouse cost shows. It is swallowed like `onQuery`.

```ts
onStatement: (event) => metrics.record('bytes', event.stats?.bytesProcessed ?? 0, { dataset: event.dataset })
```

`tracer` adds OpenTelemetry spans with no OpenTelemetry dependency: pass any object shaped like
an `@opentelemetry/api` `Tracer` (`trace.getTracer('measurr')`), or `{ tracer, attributes?,
includeSql? }`. Every span runs as an active `INTERNAL` span so downstream driver, Prisma,
BigQuery, cache, or `hanzio/api-wrapper` spans nest underneath it. Telemetry errors are
swallowed like `onQuery`.

```ts
import { trace } from '@opentelemetry/api'

const analytics = createAnalytics({
	datasets: [orders],
	sources: { main },
	tenant: (ctx) => ctx.organizationId,
	tracer: {
		tracer: trace.getTracer('measurr'),
		attributes: (info, ctx) => ({ 'tenant.id': ctx.organizationId }),
		includeSql: true // parameterized `db.query.text` on SQL statements, never parameter values
	}
})
```

Spans emitted:

- `measurr.query <metric | dataset>`, `measurr.rows <dataset>`, `measurr.list_values <dataset>.<dim>`:
  carry `measurr.dataset`, `measurr.metric`, `measurr.measures`, `measurr.group_by`,
  `measurr.rollup`, `measurr.cache`, `measurr.deduplicated` (with a link to the in-flight leader
  span when `addLink` is available), `measurr.rows`, and any `attributes(info, ctx)` entries.
- `measurr.statement <source>.<dataset>`: covers concurrency queue wait (`measurr.queue_wait_ms`)
  and `source.execute`, carrying `measurr.source`, `measurr.dialect`, `measurr.statement.kind`
  (`query`, `lookup`, `rows`, `rows_count`), `measurr.rows`, and `StatementStats`
  (`measurr.db.bytes_processed`, `measurr.db.cached`, `measurr.db.job_id`). With `includeSql:
  true`, SQL statements also attach parameterized `db.query.text` (skipped for `rowSource` and
  `memorySource`).
- `measurr.cache.get`, `measurr.cache.get_many`, and `measurr.resolver <dataset>.<measure>`:
  record cache hits/misses (including swallowed cache errors as `ERROR` on the cache span) and
  `measure.resolved` execution.
- `measurr.batch` (`queryBatch` / `streamBatch`) and `measurr.metrics` / `measurr.metric <key>`
  (`createMetricRegistry`, picking up `analytics`'s tracer automatically): solo statements nest
  under their own `measurr.query`, while batch-coalesced statements and `cache.getMany` nest under
  the batch/metrics span and carry span links to every query they served.
- Failures record `error.type`, `measurr.error.code` (for `AnalyticsError` and `MetricError`), an
  exception event, and `ERROR` status; caller-initiated aborts (`signal.abort()`) and early stream
  breaks mark `measurr.cancelled: true` with unset status so navigation cancels do not inflate
  error rates (`timeoutMs` timeouts still record `ERROR`).

Each measure in `listDatasets` has a `valueType`: `count` (a whole number, never null),
`ratio` (0-1, from `share` and `ratio`), `money` (with its `moneyUnit`) or `number` (sums,
averages, medians, per-day rates), so a UI knows to format a share as a percentage. A resolved
measure has the `result` it declares. Each entry also has its `defaultPeriod`, and each time
field its `grain` and `timezone` when it holds whole days.

## Query options

```ts
const result = await analytics.query(
	{ dataset: 'orders', measures: ['orders'], groupBy: ['day', 'status'], limit: 400, totals: false },
	ctx,
	{ signal: request.signal }
)
result.fields
// { groupBy: [{ key: 'day', label: 'Day', kind: 'timeBucket', unit: 'day' },
//             { key: 'status', label: 'Status', kind: 'enum', values: [{ key: 'OPEN', label: 'Open' }, ...] }],
//   measures: [{ key: 'orders', label: 'Orders', valueType: 'count' }] }
```

- `fields` describes every result: its grouped dimensions (kind, a time bucket's `unit`, a
  closed dimension's `values`) and its measures (label, `valueType`), so a chart drawn from a
  model's tool output needs no guessing.
- `totals: false` skips a grouped query's totals statement, and the result has no `totals`
  (its type says so). The presenters do not need them. It is for app code: `querySchema` does
  not offer it to a model, which would then add up overlapping rows.
- `filters` skips falsy entries, so a filter can be conditional:
  `filters: [status && { dimension: 'status', op: 'in', values: [status] }]`. Also for app
  code only; the schema a model gets takes filters and nothing else.
- `createAnalytics({ maxLimit, maxMeasures, maxGroupBy, maxPeriodDays })` customizes app-side
  query bounds (`analytics.maxLimit` reads `maxLimit` back). Exact literal `maxMeasures` and
  `maxGroupBy` caps are enforced at compile time too. The LLM schema built by `querySchema()`
  keeps conservative defaults (4 measures, 2 groupBy, 100 limit, 731 days) and omits
  `groupingSets`.
- `compare` supports `'previousPeriod'`, `'previousYear'`, `'sameWeekdays'` (shifts back by
  whole weeks to align weekdays), and `'previousYearSameWeekdays'` (shifts back 364 days).
- `groupingSets` runs multiple rollups/breakdowns in one SQL `GROUP BY GROUPING SETS` scan with
  per-set SQL row limits (`row_number() OVER (PARTITION BY "__gid" ...)` on Postgres,
  `LIMIT n+1 BY "__gid"` on ClickHouse). Helpers `hierarchySets(['a', 'b'])` and
  `crossGroupingSets([['a'], []], [['b'], []])` build typed grouping sets.
- `rowScope(dataset, ctx)` injects a per-caller row predicate (for example site or team
  permissions) into every query, lookup and drill-down. It is fail-closed: return `allRows`
  explicitly for unrestricted callers; returning `null` or `undefined` rejects with
  `AnalyticsError('missing_row_scope')` (`401`). Add `lookup.scopeColumns: [mapColumn(...)]` on
  relation dimensions so lookups stay on the dimension table under `rowScope`.
- `createAnalytics({ concurrency })` caps how many statements run at once on each source, so a
  large dashboard cannot take every pooled connection.
- `signal` aborts a query: it rejects with the signal's reason, statements waiting for a slot
  never start, and `execute` gets `{ signal }` as its second argument to cancel a running one.
- `analytics.period(input, ctx)` resolves a period the way `query` does (its local days, start
  and end instants and length, or null for all time), and `analytics.scope(ctx)` returns the
  tenant scope `query` would use, refusing a missing one. Use them when code reads the same rows
  another way (Prisma, another database).


## Caching

`cache: { get, set }` keeps finished results in a store of your choice, such as Redis. A query
is parsed and authorized first, so a cached result never reaches a caller who may not run the
query. The key is `measurr:<dataset>:<sha256>`, hashed from the query with its defaults, the
tenant scope, the timezone and the resolved days (so `last 30 days` moves on at local midnight).
Results are plain JSON.

```ts
const TTL_SECONDS: Record<AnalyticsDatasetKey, number> = { orders: 300, units: 60 }

createAnalytics({
	// ...
	cache: {
		// A miss bypasses the cache; the fresh result is still stored.
		get: async (key, { ctx }) =>
			ctx.refresh ? null : JSON.parse((await redis.get(`${BUILD_ID}:${key}`)) ?? 'null'),
		set: (key, result, { dataset }) =>
			redis.setex(`${BUILD_ID}:${key}`, TTL_SECONDS[dataset], JSON.stringify(result))
	}
})
```

A stored value that is not a result of its dataset counts as a miss, and a cache that throws or
rejects is a miss or a skipped write, never a failed query. The key also covers the source name,
dialect, compiled SQL and parameters, derived measure definitions, labels and currency settings.
Changing a filter constant or a formula therefore invalidates old results even when the SQL text
stays the same. Resolver code is outside the hash. Prefix keys with a build id (as above) to
invalidate results when resolver code changes. A dataset that uses `minutesAgo` is as stale as
the time to live.

With a cache, identical queries that run at the same time (two metrics of one dashboard, two
people opening it) share one run. The entry names the `metric` a registry ran the query for, so
`set` can pick a time to live per metric. The key holds the tenant scope and nothing else from
`ctx`, so a cached or shared result must not depend on anything else in it: a resolver that
reads the user from `ctx` belongs in an uncached instance.

### Finished days

A dashboard over the last 90 days counts 89 days that no longer change. When the facts of a
dataset are final once their day is over (events, sensor readings, a ledger), give it
`historyTtlMs`, and a query up to today reads only today's rows:

```ts
defineDataset({
	key: 'usage',
	// ...
	historyTtlMs: 60 * 60_000 // reuse what was counted over finished days for an hour
})
```

The first time a query is asked it runs as always. Asked again, it is read in two parts, the
finished days and today, and from then on the finished days come from memory. The previous period
of a comparison is finished too, so it is not read again either. Results are the same as without
the option (sums of floats up to rounding).

- **Today is always read.** A change to an earlier day, and to what its rows join (a unit moved to
  another region, a new name), shows after `historyTtlMs` at the latest, or at once with
  `bypassCache`. Leave the option out for rows that change later, such as orders with a status.
- **What is reused:** counts, sums, averages, shares, minimums and maximums, everything derived
  from them, and on Postgres distinct counts of up to 10,000 keys per group. Other measures
  (`median`, `percentile`) reuse only the finished buckets of a query grouped by day, week, month,
  quarter or year.
- **What runs whole:** `{ all: true }`, a query with over 10,000 groups, measures that use
  `minutesAgo`, and a query a rollup answers.
- Days are the time field's: the caller's timezone, or a day-grain field's own.
- It is kept per process, by tenant scope, timezone and row scope, up to 500,000 values with the
  least recently used dropped first. `explain` shows the statements of the first time.

## Chart shapes

`measurr/shapes` turns a result into what a chart or a KPI card draws. The functions are pure
and add no numbers the result does not hold; with `compareToPrevious` they carry the previous
period too.

```ts
import { toDistribution, toKpi, toPivot, toTimeseries, toLeaderboard } from 'measurr/shapes'

toKpi(result, 'orders')
// { kind: 'kpi', value: 12, previous: 8, change: 0.5 }

toTimeseries(result, { bucket: 'day', measure: 'orders', series: 'status' })
// { kind: 'timeseries', unit, series: [{ key, label, points: [{ bucket: '2026-10-01', value }], previous? }] }

toDistribution(result, { by: 'status', measure: 'orders' }) // segments with share of the total
toPivot(result, { rows: 'weekday', columns: 'hour', measure: 'orders' }) // values[row][column]
toLeaderboard(result, { by: 'region', measure: 'revenue' }) // ranked rows with every measure
```

- `toTimeseries` gives every bucket of the period a point; buckets without rows get `fill` (0 by
  default, pass `null` for averages). `bucket` is any time-bucket dimension the query grouped
  by; what one bucket is (day, week, month) comes from the result's `fields`. An ungrouped series exists even for a period without rows.
  An all-time result has only the buckets it found. The previous period's points are on its own
  buckets; compare them by position.
- `seriesKeys` (and `segmentKeys` for distributions) lists keys to draw even when no row has
  them, a zero lane per channel, first and in that order. `'all'` takes a closed dimension's
  values from the result's `fields`.
- A grouped query returns at most `limit` rows (20 by default, 100 at most, or `maxLimit`), and
  the shape keeps `truncated`. Set a `limit` that covers every bucket and series: 30 days split
  into three series fit in 100, 90 days into eleven do not.
- `toDistribution`'s `total` is the measure over every row, so many-to-many shares can add up to
  more than 1; it is null for a result without totals. `toPivot` sorts numeric keys (weekdays,
  hours).

### Presentation

`presentKpi`, `presentTimeseries`, `presentDistribution`, `presentLeaderboard`, `presentPivot`
and `presentTable` turn a result into the wire outputs a dashboard draws (`KpiOutput`,
`TimeSeriesOutput`, `DistributionOutput`, `LeaderboardOutput`, `PivotOutput`, `TableOutput`). A
missing value is 0, keys are strings, and the caller picks labels, units and chart types. An
output whose query was cut at its `limit` has `truncated: true`:

```ts
presentKpi(result, 'paidShare', { label: 'Paid', percent: true })
// { kind: 'kpi', value: 25, unit: 'PERCENTAGE', label: 'Paid' }

presentKpi(result, { label: 'Orders' })
// a result with one measure needs no `measure`; `presentLeaderboard` and
// `presentDistribution` also leave out `by` when the result groups by one dimension

presentTimeseries(result, {
	bucket: 'day', measure: 'orders', series: 'status',
	seriesKeys: 'all', // a lane for every status, rows or not
	keys: { PAID: 'paid' }, // wire keys, by String(key); 'null' names the empty group
	labels: { paid: 'Settled' }, // labels by wire key
	chartType: 'line'
})
// points are { ts: Date, bucket: '2026-10-01', value }: ts is the bucket's local start date as
// UTC midnight, so format `bucket`, not `ts` in the viewer's timezone

presentTimeseries(result, {
	bucket: 'day', measure: 'orders',
	series: byStatus ? 'status' : undefined, // split only when asked
	keys: { orders: 'volume' } // without a series, the one line is named after the measure
})

presentTimeseries(result, {
	bucket: 'day',
	measures: [
		{ measure: 'sprays', chartType: 'bar' },
		{ measure: 'averageBattery', axis: 'right', chartType: 'line', label: 'Battery' }
	]
})
// one series per measure, each on its own axis: a bar of sprays under a line of battery

presentDistribution(result, { by: 'tag', measure: 'orders', chartType: 'donut', order: ['t2'] })
// total is what the segments add up to, percent is 0-100; keys order omits go last.
// `order` takes the wire keys, so `Object.keys(LABELS)` (a string[]) fails typecheck: use a
// typed key list such as hanzio's `typedKeys(LABELS)`

presentLeaderboard(result, { by: 'region', measure: 'orders', meta: (values) => ({ revenue: values.revenue }) })

presentPivot(result, { rows: 'weekday', columns: 'hour', measure: 'orders', totals: true })
// rows and columns by label; totals are sums of the cells, so leave them off for an average

presentPivot(perUnit, {
	rows: 'organization', columns: 'placement', measure: 'spraysPerUnitPerDay',
	totals: 'groupingSets', // row, column and grand totals the database computed
	rowKeys: 'all', columnKeys: 'all', // every value of a closed dimension, cells or not
	cellTooltip: ({ values }) => `${values.unitsReporting} units`
})
// for a measure that does not add up (an average, a rate per unit): query with
// `groupingSets: crossGroupingSets([['organization'], []], [['placement'], []])`

presentTable(result, { columns: ['region', 'orders'], labels: { orders: 'Count' } })
// a column per grouped dimension (its label; a bucket's date) and per measure, from `fields`

presentTable(byType, { rowKeys: 'all' })
// a result grouped by one closed dimension: a row for every value, counts 0 and the rest null
```

`isKpi`, `isTimeSeries`, `isDistribution`, `isTable`, `isLeaderboard` and `isPivot` narrow a
`MetricOutput`. `OUTPUT_KINDS` lists every kind, and `pickRenderer(map, output, fallback)` picks
a renderer from a map that must name every kind (a new kind fails typecheck) and falls back for a
kind the client does not know yet. The module is pure, so a browser bundle can import the types
and guards.

## Dashboard metrics

`measurr/metrics` names the numbers a dashboard shows: one query and the output it is drawn
in, or a `resolve` function for a number a dataset cannot give. The registry runs a batch for a
caller and streams one chunk per metric.

```ts
import { createMetricRegistry, metricDefiner } from 'measurr/metrics'
import { presentKpi, presentTimeseries } from 'measurr/shapes'

// Typed by the analytics instance: its datasets check `query`, its context is `run.ctx`. The
// second parameter is the app's own fields. Types only, so nothing is imported at runtime.
export const defineMetric = metricDefiner<
	typeof analytics,
	{ allowedRoles?: readonly Role[] }
>()

const orderTrend = defineMetric({
	key: 'orders.trend',
	kind: 'timeseries',
	description: 'Orders over time',
	allowedRoles: ['owner', 'member'],
	filterSchema: z.object({ status: z.enum(['OPEN', 'PAID']).optional() }), // optional
	query: ({ bucket, filters }) => ({
		dataset: 'orders',
		measures: ['orders'],
		groupBy: [bucket],
		filters: [filters.status && { dimension: 'status', op: 'in', values: [filters.status] }]
	}),
	shape: (result, { bucket }) =>
		presentTimeseries(result, { bucket, measure: 'orders', chartType: 'bar' })
})

const myOpenItems = defineMetric({
	key: 'workItems.mine',
	kind: 'kpi',
	description: 'Open items assigned to me',
	supportsTimeRange: false, // a snapshot: all time, no previous period
	// `ctx` is the caller; the tenant scope applies anyway.
	query: ({ ctx }) => ({
		dataset: 'workItems',
		measures: ['items'],
		filters: [{ dimension: 'assignee', op: 'in', values: [ctx.userId] }]
	}),
	shape: (result) => presentKpi(result, 'items')
})

// Prisma, another database: the registry still decides the period, the previous period and
// the tenant scope. Filter every read by `tenant`.
const seatsUsed = defineMetric({
	key: 'billing.seats',
	kind: 'kpi',
	description: 'Seats in use',
	resolve: async ({ period, tenant, signal }) => ({
		kind: 'kpi',
		value: await countSeats({ organizationIds: tenant, from: period?.start, to: period?.end, signal })
	})
})

export const metrics = createMetricRegistry({
	analytics,
	metrics: [orderTrend, myOpenItems, seatsUsed] as const,
	canRun: (metric, ctx) => (metric.allowedRoles ?? ALL_ROLES).includes(ctx.role),
	onError: (error, { key, code }) => logger.error('metric.failed', { key, code, error })
})

const input = metrics.requestSchema.extend({ refresh: z.boolean().default(false) }).parse(body)
for await (const chunk of metrics.run(input, ctx, { signal: request.signal })) send(chunk)
// { key, requestKey, result: { current, previous?, supportsTimeRange, period }, done }
// or { key, requestKey, error, code, done }

const { results, errors } = await metrics.collect(input, ctx) // by request key, typed per key
const seats = await metrics.one('billing.seats', { period: { last: { days: 7 } } }, ctx)
// `one` checks `filters` against the metric's `filterSchema`
const paid = await metrics.one('orders.trend', { filters: { status: 'PAID' } }, ctx)
```

- A request names its period like a query, `period: { last: { days: 7 } }` or any other
  `PeriodInput`, counted in `analytics.timezone(ctx)`, so a client that does not know the
  tenant's timezone can still ask for "the last 7 days". Or it sends `from` and `to` as
  instants, counted as the local days they fall on; `from` alone counts up to today. `to`
  without `from`, or `period` with either, rejects with `invalid_period`. Without any, a metric
  counts all time; a snapshot always does. An app that calls `analytics.query` from its own
  engine counts the same days with `periodFromInstants({ from, to }, await
  analytics.timezone(ctx))`, which gives the `{ from, to }` period (or null for none) and throws
  a `PeriodError` for `to` without `from`.
- Every result carries the `period` it counted: `{ from, to, timezone }` or `{ all: true,
  timezone }`, so a chart can mark today without a second request.
- `query` returns the query without `period` or `compareToPrevious`. The registry also fills
  in what a dashboard wants: a grouped query runs without totals unless it says `totals: true`
  (they cost a statement per period, and `shape`'s `result` has no `totals` without it), and a
  `timeseries` or `pivot` metric that names no `limit` gets `analytics.maxLimit`, so a series
  is cut only when it has more rows than the instance allows. `compareToPrevious` adds
  the previous period, whose series points are put on the current buckets so a chart overlays
  them. With week or month buckets the two periods can differ by a bucket: points pair from the
  end, and a previous point before the current period's first bucket is dropped.
- `granularity` (hour to year, inferred from the period's days when omitted: day up to 31
  days, week up to 90, else month) picks `run.bucket`: `'hour' | 'day' | 'week' | 'month'`;
  `hour` draws `'hour'` (DST-accurate in the caller's timezone) and `quarter` and `year` draw
  `'month'`, and the output's `granularity` says which. Name time-bucket dimensions after them
  so `groupBy: [bucket]` works. A metric whose query reads a [day-grain time
  field](#the-model) gets `run.bucket: 'day'` when asked for hours, so a "today" dashboard that
  asks every widget for hours still draws its daily charts.
- When caching `resolve` metrics on an analytics instance that uses `rowScope`, pass
  `rowScopeKey(ctx)` to `createMetricRegistry` (startup throws otherwise) so cached results
  never leak across row scopes. Resolved currencies from `analytics.currency(ctx)` are hashed
  into the resolve cache key automatically.
- The metrics of a request that count the same rows without grouping are read in one statement
  (see [Shared statements](#shared-statements)): a row of counts, sums and shares over one
  dataset with the same filters costs one statement, with or without the previous period.
  `canRun` is asked for every requested metric before any of them starts.
- `query` and `shape` get `run.ctx`, typed as the analytics instance's context. A filter on
  the caller's own id is part of the query, so the cache key already separates users.
- A `resolve` metric gets the filters, bucket and granularity, the `period` (local days with
  `start` and `end` instants, or null for all time), the `tenant` from `analytics.scope(ctx)`
  (`allTenants` included), `ctx` and a `signal`. It is called once for the period and, with
  `compareToPrevious`, once for the previous one. Nothing scopes its reads but the code: filter
  every read by `tenant`.
- A metric fails alone, with a `code` next to its message: `unknown_metric`, `forbidden`
  (`canRun` refused it), `invalid_filters`, `truncated`, `shape_failed`, `internal` (a driver
  error or a throwing `resolve`; the message does not say what), or the engine's codes such as
  `missing_tenant`. `onError(error, { key, requestKey, code, metric }, ctx)` hears every
  failure with what was thrown.
- A time series whose query was cut at its `limit` fails with `truncated` instead of drawing
  zeros for the newest buckets. Raise `maxLimit` or ask for a shorter period.
- `filterSchema` and `supportsTimeRange` are optional: without them a metric takes no filters
  and counts the request's period.
- `metricDefiner<typeof analytics, Extra>()` takes the app's own definition fields as `Extra`
  (the roles a metric allows, catalog metadata, UI hints for filters); the registry carries
  them to `canRun` and `available` without reading them. Where the instance cannot be
  imported, name its type: `metricDefiner<Analytics<typeof datasets, Ctx>, Extra>()`.
- Keys and outputs stay literal: a chunk narrows to its metric by `key`, `collect`'s results and
  `one` are typed per key, and `MetricOutputOf<typeof metrics, 'orders.trend'>`,
  `MetricFiltersOf` (what `filterSchema` parses to), `MetricFiltersInputOf` (what a request
  may send), `MetricKeysOfKind` and `registry.get(key)` are typed per metric.
  `registry.available(ctx)` lists what `canRun` allows, for a catalog.
- At an API boundary, where the request is not a literal, `MetricRequestOf<typeof metrics>`
  types it (each entry's `filters` for its metric) and `MetricResultOf<typeof metrics, K>` is
  what `one(K, ...)` gives. `registry.defineRequest({ ... })` keeps a request literal and
  checked, for one kept in a variable.
- A consumer that stops reading `run` (a closed stream) aborts the statements still running;
  `signal` does the same from outside.
- `metricOutputSchemas` (one per kind), `MetricOutputSchema` and `MetricResultSchema` are Zod
  schemas for an endpoint's output contract or a cached output; `ts` is coerced, so JSON parses
  back.

**Access belongs to `ctx`.** `canRun` decides which metrics a caller may run, and `tenant(ctx)`
decides what any of them can count. Keep both in one discriminated context and never add a
bypass flag:

```ts
type Ctx =
	| { kind: 'member'; organizationId: OrganizationId; role: Role }
	| { kind: 'staff'; organizationIds: readonly OrganizationId[] | typeof allTenants; role: 'staff' }

canRun: (metric, ctx) => (metric.allowedRoles ?? ALL_ROLES).includes(ctx.role),
tenant: (ctx) => (ctx.kind === 'member' ? ctx.organizationId : ctx.organizationIds)
```

A job that reports for one organization (a monthly PDF, an email) is a caller too: build a
`ctx` scoped to that organization, the same one a member of it would get, rather than a staff
context with every tenant. A metric that forgets a scope then counts too little, never another
customer's rows.

The same holds for an app that runs its own metric engine on top of `analytics.query`: give
each metric a `ctx` scoped like the caller that asked for it. A shared "metric" context that
passes `authorize` and `authorizeField` lets every metric, a customer-facing one included,
read the fields marked for staff.

### Moving off a hand-rolled metrics engine

An app that already has its own engine (Prisma or SQL per metric, a role list, a cache TTL)
moves one metric at a time. What maps to what:

| Hand-rolled | measurr |
| --- | --- |
| A role list per metric (`allowedRoles`) | An extra definition field from `metricDefiner<typeof analytics, { allowedRoles }>()`, read by `canRun` |
| An average per unit or per order (`metric: 'AVG'`) | `measure.formula` or `measure.ratio` over a sum and a count |
| Per unit per day | `measure.perDay(of, { per })` |
| A rate per granularity bucket | `measure.perDay`, or a ratio over a count of buckets |
| Catalog and filter metadata | Extra definition fields, listed by `registry.available(ctx)` |
| A cache TTL per metric | `cache.set` choosing the time to live from `entry.metric` |
| A KPI with a small chart | Two metrics, drawn together by the client |
| Prisma or SQL in each metric | `query` + `shape`; `resolve` for forecasts, other databases and API data |
| Converting `from`/`to` to days | `periodFromInstants`, or the registry's own request schema |

Compare the old and new numbers before switching a metric over. Two differences are expected:
a daily summary table counts whole days, where raw events can start a period at any instant
(see "Daily rollups cannot see part of a day" under [The model](#the-model)), and a per-day
average counts today as a whole day.

## Serving queries

`measurr/handler` serves queries from any server framework:

- `queryBatch(analytics, { total: q1, byStatus: q2 }, ctx)` runs named queries in parallel and
  resolves to `{ results, errors }`, typed per name. One failing query does not fail the
  others; an error other than `AnalyticsError` is reported as `{ code: 'internal' }` without
  its message.
- `streamBatch(analytics, queries, ctx)` yields `{ key, result }` or `{ key, error }` as each
  query finishes, for a streaming endpoint. A consumer that stops reading aborts the statements
  still running.
- Both take `{ signal }` as a fourth argument; aborting it rejects with the signal's reason.
- Both read queries that count the same rows in one statement (see below).
- `toHttpError(error)` maps an `AnalyticsError` to `{ status, code, message, data? }`:
  `forbidden` is 403 `FORBIDDEN`, `missing_tenant` and `missing_row_scope` are 401
  `UNAUTHORIZED`, and the rest (including `mixed_currency`) are 400 `BAD_REQUEST` with the code
  and details. The codes are the names oRPC and tRPC use:

```ts
try {
	return await analytics.query(input, ctx)
} catch (error) {
	if (!(error instanceof AnalyticsError)) throw error
	const { code, message, data } = toHttpError(error)
	throw new ORPCError(code, { message, data })
}
```

### Shared statements

Queries that run in a batch and count the same rows without grouping share a statement: the
rows are read once, and every measure any of them asked for is computed over them. "The same
rows" means the same dataset, filters (in any order, labels resolved to keys), period, time
field, timezone and tenant scope. Each query is still parsed, authorized, cached and reported
on its own, and gets only the measures it asked for.

```ts
// One statement: count(*), sum(amount) and avg(amount) over the same rows.
const { results } = await queryBatch(
	analytics,
	{
		orders: { dataset: 'orders', measures: ['orders'] },
		revenue: { dataset: 'orders', measures: ['revenue'] },
		average: { dataset: 'orders', measures: ['averageAmount'] }
	},
	ctx
)
```

- Only measures the database computes in one pass over the rows are shared: counts, sums,
  averages, and the shares and ratios made of them. A query with a distinct count, a median
  or a measure that uses `exists` keeps a statement of its own. Those cost as much in a
  shared statement as alone, and alone they run side by side on separate connections.
- What sharing saves is database work and connections, not always time: the queries would
  have run in parallel. On a seeded Postgres (300,000 rows read), four such numbers compared
  with the previous period took a third to a half of the database time in one statement,
  and about as long to come back. It pays off most when connections are scarce (a small
  pool, `concurrency`) or each statement costs several round trips.
- A shared statement that fails is run again for each of its queries, so a measure the
  database refuses fails only the queries that asked for it.
- Aborting one query leaves the statement running for the others; it stops when every query
  it was read for has been aborted.
- A query with a label lookup runs its statement after the lookup, without holding up the
  rest of the batch. A query the cache answers adds nothing to a statement.
- `minutesAgo` counts from the clock of the first query of a shared statement, a few
  milliseconds from the others'.
- For queries you start yourself, make a batch and start them in the same tick. Queries
  without a batch never share a statement.

```ts
const batch = analytics.batch()
const [orders, revenue] = await Promise.all([
	analytics.query({ dataset: 'orders', measures: ['orders'] }, ctx, { batch }),
	analytics.query({ dataset: 'orders', measures: ['revenue'] }, ctx, { batch })
])
```

`analytics.explain` shows the statements a query runs on its own.

## Per-day measures

"Sprays per unit per day" is a sum over a count over the days of the period, and no one SQL
aggregate knows the days. `measure.perDay` divides by them:

```ts
measures: {
	sprays: measure.sum(usage.col('sprays'), { label: 'Sprays' }),
	unitsReporting: measure.countDistinct(usage.col('unitId'), { label: 'Units reporting' }),
	spraysPerDay: measure.perDay('sprays', { label: 'Sprays per day' }),
	spraysPerUnitPerDay: measure.perDay('sprays', { per: 'unitsReporting', label: 'Sprays per unit per day' })
}
```

The value is `of / per / days`. The database reads `of` and `per` like any other measures, and
the division happens after the query, as for `ratio`, so shared statements, comparisons,
grouping sets and rollups work as they do for the measures it divides.

- `days` is the calendar length of the period. In a row grouped by a time bucket of the query's
  time field it is the days of that bucket inside the period: a period from a Wednesday makes
  its first week five days long. With several buckets the finest counts; a bucket of another
  time field does not clip the period, and neither does a weekday.
- Filters do not shrink `days`: with a filter to weekdays, a week still divides by seven.
- Each period of a comparison divides by its own days: a leap February by 29, the one a year
  before by 28.
- A period ending today counts today as a whole day, so its per-day values read lower until the
  day ends. A dashboard that wants settled numbers ends its period yesterday.
- All time has no length, so the value is null; so it is when `per` is zero.
- `per` is an aggregate (`count`, `countDistinct`, `sum`) or a formula, not a ratio or a share:
  sprays per employee per day divides by `sum(employees)`. `of` is any measure but a resolved or per-day one, and `ratio`,
  `formula` and `resolved` cannot build on a per-day measure.
- Of a `money` measure, it is money in the same unit, with the same currency checks.
- It needs the access of `of` and `per`. It sorts like `of / per` where every row has as many
  days (no bucket of the time field, or day or hour buckets), and sorting by it is refused for
  rows of weeks, months, quarters or years, whose lengths differ.
- It reads a rollup when `of` and `per` can, and the contract kit checks that each per-day value
  times its days is `of / per`.

## Resolved measures

Some numbers one statement cannot give: sprays per employee when the employees live in another
database, a forecast. Declare such a measure with `measure.resolved` and give the code to
`createAnalytics`. It stays a measure like any other: it is in the catalog and the schema,
checked for access, scoped to the tenant and cached.

```ts
const sprays = defineDataset({
	// ...
	measures: {
		sprays: measure.sum(status.col('sprays'), { label: 'Sprays' }),
		spraysPerEmployee: measure.resolved({ label: 'Sprays per employee', result: 'number', uses: ['sprays'] })
	}
})

createAnalytics({
	// ...
	resolvers: {
		sprays: {
			spraysPerEmployee: async ({ rows, totals, tenant }) => {
				const employees = await hr.employeeCount(tenant)
				const perEmployee = (value: number | null) =>
					value === null || employees === 0 ? null : value / employees
				return { rows: rows.map(({ values }) => perEmployee(values.sprays)), totals: perEmployee(totals.sprays) }
			}
		}
	}
})
```

- `uses` names the measures of the same dataset the resolver reads. The database computes them
  for every row and for the totals, even when the query does not ask for them, and the result
  holds only what it asked for. A measure with no `uses` still gets one value per group.
- The resolver gets the rows in order (`dimensions` for the grouped keys, `values` for the used
  measures), the `totals`, `groupBy`, the `filters` (open-dimension labels resolved to keys),
  the `period`, the `tenant` scope and `ctx`. It returns one value per row and one for the
  totals. With `compareToPrevious` it is called once per period.
- `createAnalytics` throws when a resolved measure has no resolver, and when `resolvers` names
  anything else. A wrong number of values fails the query; a value that is not a finite number
  is null, and a `count` result is 0 instead.
- A resolved measure needs the access of the measures it uses, like a ratio. It cannot be sorted
  by (the database limits the rows before the value exists), and `ratio` and `uses` cannot name
  one, nor a per-day measure.
- The contract kit leaves resolved measures out: they are app code, so test them with it.

## Money and multi-currency safety

Mark monetary measures with `money: { unit: 'minor' | 'major' }` (or `{ result: 'money', unit }`
on `formula` and `resolved`). Minor-unit measures return a branded `MinorUnits | null` type so
raw cents/øre cannot be formatted as major units by accident.

- **Per-row currency (`currencyColumn`):** declare `currencyColumn` on `defineDataset`. For every
  money measure, the engine verifies currency uniformity in SQL (catching mixed currencies,
  `NULL` currencies, and cross-period currency changes in `compare` with
  `AnalyticsError('mixed_currency')`), while filtered money measures check only their matching
  rows and grouped multi-currency queries nullify mixed totals with a note.
- **Per-caller currency (`currency` hook):** required at compile time and startup when a dataset
  declares a `money` measure without `currencyColumn`. Return an ISO 4217 code, a list of codes,
  or `mixedCurrency` (fail-closed: `null`/`undefined` are rejected).
- **Presenters & formatting:** `presentKpi`, `presentTimeseries`, `presentDistribution`,
  `presentLeaderboard`, `presentPivot` and `presentTable` attach structured `money` metadata
  (`{ currency, minorUnits, unit }`) and scale minor units to major by default only when the
  currency is uniform (pass `scale: 'minor'` to keep raw minor units). `minorUnitsOf`,
  `formatMoney` and `createAnalytics({ minorUnits })` handle ISO 4217 exponents (0, 2, 3) and
  custom overrides.

## Drill-down rows (`analytics.rows`)

Declare `rows: { key, columns, defaultSort? }` on a dataset using `rowColumn(expr, options)` to
let users click any aggregate cell and inspect the underlying records:

```ts
const page = await analytics.rows(
	{ dataset: 'orders', period: { from: '2026-01-01', to: '2026-01-31' } },
	ctx,
	{
		cell: { status: 'PAID', day: '2026-01-15' },
		measure: 'paidGross',
		columns: ['id', 'reference', 'amountMinor'],
		search: 'acme',
		sort: [{ by: 'amountMinor', direction: 'desc', nulls: 'last' }],
		page: 1,
		pageSize: 50,
		includeTotal: true
	}
)
```

- Always queries the base table (`dataset.from`), applying tenant, `dataset.scope`, `rowScope`,
  period, filters, `cell`, optional SQL `measure` predicate, and authorized-only `search`
  (`searchable: true` is restricted to string columns).
- Appends `rows.key ASC` as a deterministic tiebreaker, emits explicit `NULLS FIRST`/`NULLS LAST`
  across Postgres and ClickHouse, enforces `authorizeField` on columns, `sort.by`, `cell`,
  `measure` and `search`, caps paging via `maxRowsPageSize` (default `500`) and `maxRowsOffset`
  (default `50_000`), and stays excluded from LLM `querySchema()`.

## Declarative rollups

Attach pre-aggregated summary tables to a dataset without changing any caller queries:

```ts
import { defineRollup, mapColumn, withRollups } from 'measurr'

const dailyRollup = defineRollup(orders, {
	key: 'daily',
	from: ordersDaily,
	tenantColumn: ordersDaily.col('tenantId'),
	time: {
		field: 'created',
		grain: 'day',
		column: ordersDaily.col('bucketDate'),
		columnType: 'date', // 'timestamp' (default) or local 'date'
		timezone: 'UTC' // or async (tenantId) => ianaZone
	},
	preScoped: true, // false rewrites and re-applies dataset.scope via `columns`
	dimensions: { status: ordersDaily.col('status') },
	measures: {
		orders: ordersDaily.col('orderCount'),
		revenue: ordersDaily.col('revenueSum'),
		averageAmount: { sum: ordersDaily.col('revenueSum'), count: ordersDaily.col('orderCount') }
	},
	columns: [mapColumn(order.col('currency'), ordersDaily.col('currency'))]
})

export const ordersWithRollups = withRollups(orders, [dailyRollup])
```

- **Fail-closed routing:** a rollup is used only when every requested leaf measure and
  grouped/filtered dimension is mapped, `period`, `previous` and all time filters align to the
  rollup grain in the rollup timezone, timezones are provably sound (exact match, or hourly
  timestamp rollups with whole-hour offsets in both zones over `period` and `previous`),
  `rowScope` / unscoped `dataset.scope` / `currencyColumn` rewrite cleanly, no `minutesAgo` or
  `exists` appears, and optional async `eligible` returns `true`.
- Ranked by highest `priority` (default `0`), then coarsest grain (`month > week > day > hour`),
  then fewest mapped dimensions. `onQuery` and `explainBatch` report `rollup`, and `BatchPlanner`
  partitions rollup statements separately from base-table statements.
- A `countDistinct` (or `approxCountDistinct`) measure maps to the rollup column holding its
  key, for a rollup with a row per key in each of its groups: a per-unit daily table counts
  `units: usageDaily.col('unitId')`. Its `where` must rewrite onto the rollup's columns, or the
  base table answers.
- A rollup over a day-grain time field cannot be hourly and must be bucketed in the field's
  timezone; it then serves callers in any timezone.
- Verify rollups against base tables with `assertRollupParity` (also run automatically by
  `assertDatasetContract` when rollups are attached).

## Tenants and platform admins

`tenant(ctx)` decides the scope of every statement, including the lookups that resolve filter
labels. It returns a tenant id (`TenantId`, a non-empty string or a finite number), a readonly
list of them, or `allTenants` to drop the tenant filter for a caller allowed to see every
tenant. Anything else is refused with `AnalyticsError('missing_tenant')`: null, undefined,
`''`, a list containing one of those or `allTenants`, or any other value. A missing
organization never widens a query.

A list compiles to `tenantColumn IN (...)` with one parameter per id; a one-element list is
the same statement as its id. An empty list is a scope that matches no rows: a reseller with
no connected organizations sees zeros, never everything. Lists are for callers scoped to a set
of organizations, such as an organization-group admin, a reseller, or either narrowed to a
region:

```ts
tenant: (ctx: Ctx) => ctx.visibleOrganizationIds // readonly OrganizationId[]
```

The scope comes only from `ctx`, which your server builds from the session. `allTenants` is a
symbol, so a query (JSON, a model's tool call) cannot carry it. A discriminated context keeps
the rule in one typed place:

```ts
import { allTenants } from 'measurr'

type Ctx =
	// A super admin may narrow to one organization, or see all of them.
	| { role: 'superAdmin'; organizationId?: OrganizationId }
	// Everyone else is always scoped to the organization they are signed in to.
	| { role: 'member'; organizationId: OrganizationId }

const analytics = createAnalytics({
	// ...
	tenant: (ctx: Ctx) =>
		ctx.role === 'superAdmin' ? (ctx.organizationId ?? allTenants) : ctx.organizationId
})
```

Resolve a super admin's optional organization id on the server (from the request, after
checking the session) before building `ctx`; never read it from the query input. Unscoped
lookups resolve labels across tenants, so `"Complaint"` matches every tenant's tag of that
name.

**Datasets without tenants.** Some tables belong to no organization, such as maintenance
cases staff work on. Declare them with `tenantColumn: null`. The key stays required, so a
forgotten tenant column still fails typecheck.

```ts
export const maintenance = defineDataset({
	key: 'maintenance',
	label: 'Maintenance',
	description: 'One row per maintenance case.',
	from: maintenanceCase,
	tenantColumn: null,
	// ...
})
```

Only a `ctx` whose `tenant(ctx)` is `allTenants` may query such a dataset, label lookups
included. An id or a list of ids, even an empty one, fails with `AnalyticsError('forbidden')`
before any statement runs; a narrower scope is never ignored. `listDatasets(ctx)` and
`querySchemaFor(ctx)` leave the dataset out for those callers.

## The model

| Concept | What it is |
| --- | --- |
| Dataset | One fact table: tenant column (or `null`), optional scope, time fields (or `null`, each with an optional partition column, and a `grain: 'day'` with its `timezone` for a column of whole days), default period, lookup period, measures, dimensions, source. |
| Measure | `count`, `countWhere`, `countDistinct`, `sum`, `avg`, `median`, `share` (one condition over another), `ratio` (one measure over another, after aggregation), `perDay` (a measure per day of the period, optionally per another measure) or `resolved` (computed by the app after the query runs). Optionally restricted with `access`. |
| Dimension | `enum`, `computed` (closed value sets), `relation` (to-one), `manyToMany`, `number`, `timeBucket` (day, ISO week, month), `timePart` (ISO weekday, hour). Optionally restricted with `access`. |
| Query | `dataset`, 1-4 `measures`, 0-2 `groupBy`, `filters`, `period`, `time`, `compareToPrevious`, `sort` (by an asked measure or grouped dimension), `limit` (1-100 or `maxLimit`, default 20), and for app code `totals`. |
| Result | `{ period, rows, totals, previous?, notes, truncated, fields }`; `period` is `{ from, to, timezone }` or `{ all: true, timezone }`. `previous` is typed as present when the query says `compareToPrevious: true`. |

**Operators per dimension kind.** Closed and open dimensions take `in`, `notIn`, `isEmpty`
and `isNotEmpty`; numeric and time dimensions take `between`, `isEmpty` and `isNotEmpty`. The
query types and the generated schema both enforce this. `notIn` keeps rows without a value,
unlike SQL's `NOT IN`.

**Open values are keys or labels.** Filters on `relation` and `manyToMany` dimensions accept
keys or names (case-insensitive); the engine resolves them before planning. An unknown value
fails with `AnalyticsError('unknown_value')` listing the valid values, so a model can retry
once.

The lookup reads the fact table of the tenant by default, every row it ever had. Give the
dimension a `lookup` to read the names from their own table instead; the key and the name must
be columns of it, and `tenantColumn` scopes it (null for a table every tenant shares). The
valid values are then every entry of that table, not only those with rows.

Without a `lookup` table, `lookupPeriod` on the dataset bounds what the lookup reads:
`lookupPeriod: { last: { days: 90 } }` resolves the names seen in the last 90 days, on the
default time field, in the tenant's timezone. It applies to a filter by name, the valid values
an unknown value lists, and `listValues`. A warehouse billed by bytes (BigQuery) needs one of
the two: otherwise every name in a filter is a full scan, and a table that requires a
partition filter refuses it.

```ts
team: dimension.relation({
	label: 'Team', key: team.col('id'), name: team.col('name'),
	lookup: { tenantColumn: team.col('organizationId') }
})
```

**Errors carry typed details.** `isAnalyticsError(error, code?)` narrows by code:
`unknown_value` details are `{ dimension, unknown, valid }` and `invalid_query` details are the
schema's issues; the other codes have none.

```ts
try {
	return await analytics.query(input, ctx)
} catch (error) {
	if (isAnalyticsError(error, 'unknown_value')) return { retryWith: error.details.valid }
	throw error
}
```

**Periods** are whole local days in the tenant's timezone (`timezone` hook, UTC by default):
`{ last: { days } }`, `{ from, to }` (inclusive ISO dates) or `{ preset }` (`today`,
`yesterday`, `thisWeek`, `lastWeek`, `thisMonth`, `lastMonth`, `thisYear`). At most two years.
The previous period has the same length and ends the day before. Time buckets use the same
timezone. `time` picks the time field the period applies to; a time dimension names its own.

`localDate(instant, timezone)` gives the local day an instant falls on, as the `IsoDate` a
`{ from, to }` period takes, so app code that turns dates into a period counts the same days:

```ts
import { localDate } from 'measurr'

const period = { from: localDate(from, 'Europe/Copenhagen'), to: localDate(new Date(), 'Europe/Copenhagen') }
```

`{ all: true }` drops the time filter: every row counts, and time buckets and parts still group
by the time field. It has no previous period, so `compareToPrevious` with it fails typecheck
when the query is written in place, and is an `invalid_query` otherwise. The result's `period` is then `{ all: true, timezone }` instead of
`{ from, to, timezone }`; `previous.period` is always a range. The type follows the query. A
query that names a range, or names no period on a dataset whose default is a range, gets
`{ from, to, timezone }`, so `result.period.from` needs no narrowing. A query typed only as
`AnalyticsQuery` (parsed from the schema) gets the `ResultPeriod` union; narrow it with
`'all' in result.period`.

A table partitioned by a `DATE` column other than its time column (a BigQuery table
partitioned by `event_date`) names that column as the time field's `partitionDate`, typed as a
`YYYY-MM-DD` string:

```ts
time: {
	occurred: {
		column: event.col('occurredAt'),
		label: 'Occurred',
		partitionDate: event.col('eventDate')
	}
}
```

Every bound a statement puts on the time column (a period, a comparison's span, a batch's span,
a `lookupPeriod`) then bounds `partitionDate` too, a day wider on each side, so it holds
whatever timezone the partition's days are in. The time column's own bounds keep the result
exact; the partition bounds let the database skip partitions.

**Day-grain time fields.** A summary table with one row per entity per day (usage per unit per
UTC day) holds days, not instants. Declare whose days they are:

```ts
time: {
	day: {
		column: usage.col('day'),
		label: 'Day',
		grain: 'day',
		timezone: 'UTC',        // the table sums UTC days
		columnType: 'timestamp' // the default: midnight in `timezone`; or 'date' for a DATE column
	}
}
```

A period then reads the field's days by calendar date: a caller in `Pacific/Honolulu` asking
for 1 December gets the rows of 1 December, as one in `Pacific/Auckland` does, although their
1 December starts 23 hours apart. Without the grain, a timestamp at UTC midnight is an instant
like any other, and every tenant west of UTC files each row a day early. Buckets and weekdays of
the field are its own days, comparisons shift its dates, and a rollup over it must be bucketed
in its timezone. It has no hours: `timeBucket(field, 'hour')` and `timePart(field, 'hour')`
fail typecheck (and `defineDataset` refuses them), and a dashboard metric asked for hours over
it draws days, saying `granularity: 'day'`. When the caller's timezone differs, the result
notes that the days are the field's. `listDatasets` and the generated schema state each field's
grain and timezone.

A query that names no period (or sends null) gets the dataset's `defaultPeriod`, the last 30
days unless the dataset says otherwise. A dataset that describes current state (units,
organizations) sets `defaultPeriod: { all: true }`, so "how many units per status" counts
every unit. The generated schema states each dataset's default, so a model knows what leaving
`period` out means.

A dataset over a table with no time column at all (regions, plans) sets `time: null`. It always
counts every row: its default period is `{ all: true }`, its schema takes no other period and no
`time`, and a period range or `compareToPrevious` fails typecheck.

**Totals are a separate, ungrouped statement**, so a many-to-many grouping (an order with
two tags appears in two rows) never inflates them. Filters on many-to-many dimensions compile
to `EXISTS`, so they never multiply rows either.

**How many statements a query runs.** A query that does not group is one statement, also with
`compareToPrevious`: the two periods are adjacent, so one statement reads both and computes
every measure once per period. A grouped query is one statement for its rows and one for its
totals; with `compareToPrevious` it is three, the rows of each period and one totals statement
for both. `totals: false` drops the totals statement. Each filter that names an open
dimension's values adds one label lookup, and the lookups run together.

**Queries that run together share statements.** The metric registry, `queryBatch` and
`streamBatch` put their queries in a batch. Queries of a batch that count the same rows without
grouping (the same dataset, filters, period and tenant scope) are read in one statement that
holds the counts, sums and averages of all of them, and the totals of a grouped query join it
too. Six such numbers of a dashboard over one dataset, each compared with the previous period,
are one statement instead of six. More on this under [Shared statements](#shared-statements).

**Put the tenant on the fact row when an entity moves between tenants.** A usage table that
reaches its organization through `unit.organizationId` files a unit's whole history under its
current organization: usage from before the unit moved follows it to the new customer. Store
the organization on each usage row when it is written, and history stays with the customer
where it happened.

**Summary tables store sums and counts, never averages.** An average of daily averages weights
a quiet day like a busy one. Keep `batteryLevelSum` and `statusCount` on the daily row and
declare the average as `measure.ratio('batteryLevelSum', 'statusCount')` (or a rollup's
`{ sum, count }`): it then adds up correctly over any period and any grouping.

**Daily tables declare their timezone.** A table of UTC days read as plain timestamps files
every row a day early for a tenant west of UTC, and nothing fails: declare the field
`grain: 'day', timezone: 'UTC'` (see Day-grain time fields above).

**Daily rollups cannot see part of a day.** A dataset over a table with one row per day (usage
per unit per day) counts whole local days. It cannot start a unit at the hour it joined or end a
period mid-day, so a total read from raw events with exact instants can differ on a unit's first
day and at the edges of the period. Filter such rows by day (`day >= joinedDay`) and say so in
the dataset's description, or compute the exact number in a `resolve` metric.

**Result types are honest.** `count` measures are `number`; `sum`, `avg` and `median` are
`number | null`; `share` and `ratio` are a branded `Ratio | null` (0-1). A row has a field only
for the dimensions it was grouped by. Relation, many-to-many, number and time keys may be
null (no related row, no value). Enum and computed keys are null only when their expression
can be: a nullable enum column, or a `caseWhen` without `otherwise`. Name that group with
`empty` (default "None"), or `coalesce` the column to a value.

## Types that do the work

- `table<Row>(name).col(key)` only accepts keys of `Row` whose type maps to SQL
  (`number`/`bigint`/Decimal → number, `string` → string, `boolean`, `Date` → timestamp). JSON
  and relation fields are excluded.
- Every comparison also exists as a method, with the same checks:
  `order.col('status').eq('PAID')`, `.ne`, `.gt`, `.gte`, `.lt`, `.lte`, `.between(min, max)`,
  `.in([...])`, `.notIn([...])`, `.coalesce(...)`, `.lower()`, `.toText()`, `.ilike`,
  `.contains`, `.startsWith`, `.endsWith`, and `.and`, `.or`, `.not` on boolean expressions.
  `between`, `notInList` and `notExists` are the standalone forms, and `exists` and `notExists`
  take a callback, so a subquery table needs no variable:
  `exists(table<Refund>('refunds'), (r) => r.col('orderId').eq(order.col('id')))`.
- Operands must match: `eq(numberColumn, 'x')` fails. A column keeps its value type, so
  `eq(order.col('status'), 'PAD')` and `inList(order.col('status'), ['CLOSED'])` fail on an
  enum column (`toText` compares with anything). `.add/.sub/.mul/.div` exist only on number
  expressions; `div` is always floating-point and null when dividing by zero.
- `measure.avg/sum/median` take numbers, `measure.share` takes booleans, time fields take
  timestamps.
- Expressions know whether they can be null. A nullable or optional field gives a nullable
  column; `caseWhen` without `otherwise` is nullable; `coalesce` with a plain fallback is not.
  Plain operands are never null, so `eq(column, null)` fails: use `isNull`.
- `dimension.enum` needs a label for every value the column's type can hold, so a new enum
  value fails typecheck until it has one. The error is on `labels`, which autocompletes the
  values and refuses one the column cannot hold. A column typed only as `string` takes its
  values from `labels`.
- A measure and a dimension, or a measure and a derived measure, cannot share a key.
- `dimension.computed` fails when `values` misses a value its `caseWhen` can produce.
- `dimension.relation` takes its key type from the key column, so a branded id column types
  the key in filters and rows; `relation<number>` over a string column fails.
- `groupOnly` dimensions cannot be named in `filters`, and `filterOnly` ones cannot be named
  in `groupBy` or `sort`.
- `measure.ratio('a', 'b')` must name measures of the same dataset; time dimensions must name
  declared time fields.
- `AnalyticsQuery<typeof analytics>` is the query union; `analytics.query` returns rows typed
  by the query's `measures` and `groupBy`. A query written out in place gives rows with
  exactly those keys. One built at runtime (a parsed request, `measures` picked by a
  condition) gives rows whose keys are optional, since nothing says which ones it asked for;
  write `as const` on a list to keep its keys.
- A query written in place is checked against its own dataset, so a mistake is reported on
  the property that has it. Two things `query` refuses also fail typecheck there: `sort.by`
  must be one of the query's measures or grouped dimensions, and `compareToPrevious` is not
  for an all-time period. A metric's `query` cannot set `period` or `compareToPrevious`,
  which the registry sets.
- A function that passes its own generic query on keeps both with
  `AnalyticsQuery<typeof analytics, Q>`:

  ```ts
  const run = <const Q extends AnalyticsQuery<typeof analytics, Q>>(input: Q, ctx: Ctx) =>
  	analytics.query(input, ctx)
  ```
- A query kept in a variable or shared between files keeps its literal lists and its checks
  with `analytics.defineQuery({ ... })`, no `as const` needed. Where the instance cannot be
  imported, `queryDefiner<typeof analytics>()` makes the same function. `explainBatch` holds
  each of its queries to the same rules as `query`.
- A literal query asks for 1-4 measures and groups by at most two dimensions; more fails
  typecheck on the list.
- For props and pickers, `DatasetMeasureKey`, `DatasetDimensionKey`, `DatasetGroupableKey`,
  `DatasetFilterableKey` and `DatasetTimeKey` take a dataset, and `AnalyticsQueryFor`,
  `AnalyticsFilterFor` and `AnalyticsResultFor` take an instance and one dataset key.
- Every optional field of the public options and outputs also takes `undefined`, so they work
  under `exactOptionalPropertyTypes`.

A configuration mistake names the closest key: an unknown dataset, time field, measure,
source, row source table or resource, or metric ends with `Did you mean "orders"?`. With
`authorize` set, an unknown dataset gets no hint, since the closest one may be hidden from the
caller.

What the types cannot see, `defineDataset` checks when the module loads: every column is
reachable from the dataset's table (joins, `exists` subqueries, the many-to-many link), ratio
measures have no cycles, and a computed dimension's `values` cover every value its expression
can produce (repeating the type check for expressions typed only as `string`). `createAnalytics` then checks every dataset's source exists and compiles every
measure, grouping and filter once, so a definition the dialect cannot render fails at startup.

## Sources and dialects

A source is `{ dialect, execute }`. `execute` receives `{ text, values }` (positional values
for the `$n` placeholders) and returns rows as plain objects. Read-only transactions, statement timeouts and row
caps belong in `execute`. A dataset names its source with `source`; with one source it is the
default.

Rows can come back as the driver returns them. The dialect's `decodeNumber` accepts numbers,
numeric strings, bigints and decimal objects with a `toNumber()` method (Prisma's `Decimal`,
decimal.js); anything else is null. Relation keys that are numbers decode the same way.

For example, Prisma 7 or older in a read-only transaction that Postgres stops after five seconds:

```ts
const STATEMENT_TIMEOUT_MS = 5_000

const main: AnalyticsSource = {
	dialect: postgresDialect({ timestamps: 'utc' }),
	execute: ({ text, values }) =>
		prisma.$transaction(
			async (tx) => {
				await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
				await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
				return tx.$queryRawUnsafe<Record<string, unknown>[]>(text, ...values)
			},
			{ timeout: STATEMENT_TIMEOUT_MS + 1_000 }
		)
}
```

Each statement there is an interactive transaction: five round trips (begin, two `SET`s, the
query, commit). One round trip does the same when the connection itself is read-only with a
timeout, for example a role made for analytics:

```sql
CREATE ROLE analytics_reader LOGIN PASSWORD '...';
GRANT SELECT ON ALL TABLES IN SCHEMA public TO analytics_reader;
ALTER ROLE analytics_reader SET default_transaction_read_only = on;
ALTER ROLE analytics_reader SET statement_timeout = '5s';
```

```ts
const analyticsDb = new PrismaClient({ datasourceUrl: process.env.ANALYTICS_DATABASE_URL })
const main: AnalyticsSource = {
	dialect: postgresDialect({ timestamps: 'utc' }),
	execute: ({ text, values }) => analyticsDb.$queryRawUnsafe(text, ...values)
}
```

**`postgresSource(pool, options?)`** from `measurr/postgres` is that read-only transaction over a
`pg` `Pool`, whichever ORM the app uses. It is the source for **Prisma 8**, whose client takes the
same pool, so both share its connections:

```ts
import postgres from '@prisma/orm-postgres/runtime'
import { postgresSource } from 'measurr/postgres'
import { Pool } from 'pg'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const db = postgres({ contract, pg: pool })

const main = postgresSource(pool, { timestamps: 'utc' })
```

- `timestamps` depends on the columns. A plain `DateTime` from Prisma 7 or older is a
  `timestamp(3)` holding UTC: pass `'utc'`, also after moving to Prisma 8. In a new Prisma 8
  schema it is `timestamptz(3)`: leave the option out. A schema with both needs two sources.
- `statementTimeoutMs` is 5000 by default; `null` keeps the connection's own.
- Each statement is four statements in three round trips. `readOnly: false` is a single one, for
  a pool whose role is read-only with a timeout, as above.
- Aborting rejects the query at once. Postgres finishes the statement or stops it at the timeout,
  and only then does the connection go back to the pool. A connection that broke is closed.
- `postgresSource(() => pool)` reads the pool on each query, for a pool made after the import.

**`measurr/prisma`** is for Prisma 5, 6 and 7. A Prisma 8 client has no `$queryRawUnsafe`,
`$transaction` or DMMF, so `prismaSource`, `prismaTables` and `assertPrismaSchema` throw on it, and
`prismaTenantFilter` and `prismaPeriodFilter` build operators (`in`, `gte`) its `where` does not
take. Nothing here reads Prisma 8's `contract.json`: define tables with `table()`.

`prismaSource(prisma, options?)` is the Prisma transaction above as one call: a
read-only transaction with `SET LOCAL statement_timeout` (`statementTimeoutMs`, 5000 by
default, `null` to skip), `timestamps: 'utc'` for Prisma's `DateTime`, and the query's
`AbortSignal`. `readOnly: false` is the single round trip for a read-only role, or for a
connection its own options make read-only. That transaction is four round trips, which a
dashboard of many small queries notices:

```ts
const analyticsDb = new PrismaClient({
	adapter: new PrismaPg({
		connectionString: process.env.DATABASE_URL,
		max: 4,
		options: '-c default_transaction_read_only=on -c statement_timeout=5000'
	})
})
const main = prismaSource(analyticsDb, { readOnly: false })
```

```ts
import { prismaSource } from 'measurr/prisma'

const main = prismaSource(prisma)
// Built at import time, while tests mock `prisma` as null: read the client on each query.
const lazy = prismaSource(() => prisma)
```

A client passed directly is checked when the source is built (it needs `$transaction` unless
`readOnly: false`); a getter's client, and a client that is null, fail on the first query.

`assertPrismaSchema(datasets, metadata, { timestamps? })` checks, without a database, that every
table, column and implicit many-to-many table (`_<relation>` with `A` and `B`) a dataset reads
is in the Prisma schema, and throws one error listing every mismatch. `prismaTables<Models>(metadata)`
builds the tables from the same metadata: `table`, `leftJoin` and `innerJoin` by relation field,
and `manyToMany` for an implicit join table. `metadata` is the DMMF (`Prisma.dmmf`, or any
`{ models }` list) or a client (`prisma._runtimeDataModel`).

Prisma 7's runtime data model is slimmer: its fields say only name, kind, type, relation name and
column. On it, `assertPrismaSchema` matches tables by name in any schema and accepts
`_<relation>` for every relation (it cannot tell a one-to-many from a many-to-many), and
`timestamps: 'timestamptz'` and `leftJoin` / `innerJoin` fail, since they need native types
and foreign keys. Pass the DMMF from a generator for those.

`concurrency` on `createAnalytics` keeps a dashboard from taking every connection of the pool.

**`measurr/clickhouse`** `clickhouseDialect()`: typed `{pN:Type}` parameters, backquoted
identifiers, `-If` and `-OrNull` aggregates (an empty group is null, as in Postgres), an exact
interpolated median, `uniqExact` for distinct counts, and buckets with `toTimeZone`. Every
statement ends with `SETTINGS join_use_nulls = 1, enable_positional_arguments = 1`, so a left
join without a match gives null (an empty group) instead of an empty string. Pass the values
with `toQueryParams`:

```ts
import { clickhouseDialect, toQueryParams } from 'measurr/clickhouse'

const events: AnalyticsSource = {
	dialect: clickhouseDialect(),
	execute: async (statement) => {
		const result = await clickhouse.query({
			query: statement.text,
			query_params: toQueryParams(statement),
			format: 'JSONEachRow'
		})
		return result.json()
	}
}
```

ClickHouse cannot run correlated subqueries, so a dataset on it cannot use `exists` or filter
by a many-to-many dimension (mark it `groupOnly`); `createAnalytics` fails at startup if it
does. Time columns are `DateTime` or `DateTime64`, which hold instants. Tested against
ClickHouse 24.

**`measurr/bigquery`** `bigquerySource(bigquery, options?)` runs datasets on BigQuery with a
client from `@google-cloud/bigquery` (measurr does not depend on it). Each statement is one
query job; when a query is aborted (a closed stream, `timeoutMs`), the job is cancelled, so
BigQuery stops scanning.

```ts
import { BigQuery } from '@google-cloud/bigquery'
import { bigquerySource } from 'measurr/bigquery'

const warehouse = bigquerySource(new BigQuery(), {
	defaultDataset: 'analytics', // unqualified tables; or table('orders', { schema: 'my-project.analytics' })
	location: 'EU',
	maximumBytesBilled: 10e9 // fail a query instead of billing a full scan
})
```

Options: `defaultDataset` (a dataset id or `{ projectId, datasetId }`), `location`,
`maximumBytesBilled`, `jobTimeoutMs` (30000 by default, `null` to skip) and job `labels`. A
getter (`() => bigquery`) reads the client on each query. Each job reports the bytes it
processed, whether BigQuery's cache answered and its id to `onStatement`.

BigQuery bills by bytes scanned, so:
- set `maximumBytesBilled`;
- partition the fact tables by their time column, or name the partition column as the time
  field's `partitionDate`, so the period prunes them;
- give relation dimensions a `lookup` table, or the dataset a `lookupPeriod`, so a filter by
  name does not scan the whole table;
- run a dashboard's queries as one `batch`: they share one `GROUPING SETS` scan.

`bigqueryDialect()` is the dialect alone, for an `execute` of your own: named `@pN`
parameters (`toQueryParams(statement)` gives the client's `{ params, types }`), backquoted
identifiers, `COUNTIF` and `IF(...)` inside aggregates, `SAFE_DIVIDE`, `JSON_VALUE`,
`IN UNNEST` for array columns, and buckets with `DATETIME(ts, timezone)`. Time columns are
`TIMESTAMP`; a `DATETIME` column needs a view that converts it. BigQuery's `GROUPING` takes
one column, so the grouping bitmask a shared scan reads is `GROUPING(a) * 2 + GROUPING(b)`.
A null value is written as `NULL`, not as a parameter. BigQuery has no exact percentile
aggregate, so `median` and
`percentile` sort each group's values into an array and interpolate like Postgres;
`approxPercentile` uses `APPROX_QUANTILES` and suits large groups. Tested against the
[BigQuery emulator](https://github.com/goccy/bigquery-emulator), which runs BigQuery's own
SQL analyzer.

**`measurr/postgres`** `postgresDialect({ timestamps })`: `$n` parameters (untyped,
so Postgres infers them from the column, which keeps enum columns working), double-quoted
identifiers, `FILTER (WHERE ...)`, `count(DISTINCT ...)`, `percentile_cont`, correlated
`EXISTS`, buckets with `AT TIME ZONE`, GROUP BY by position. Set `timestamps: 'utc'` for
`timestamp without time zone` columns that hold UTC (`DateTime` in Prisma 7 and older); the default
`'timestamptz'` is for `timestamp with time zone`.

By default, `inlineTimeBounds: true` puts resolved period bounds in the SQL so Postgres can
prune partitions when it plans the query. For bounded time buckets, measurr can also use
offsets from the app's `Intl` timezone data, accounting for clock changes within the period.
If the database and app have different timezone data and you want Postgres to apply its
own rules to buckets, set `inlineTimeBounds: false`. This also parameterizes the bounds.

## Rows from an API

`measurr/rows` is a source for data that is not in a database: a CRM, a billing system, any
API that returns records. Datasets are defined the same way; `rowSource` loads the rows of
each table a statement reads and evaluates the statement in JavaScript (joins, filters,
groups, aggregates, time buckets in the tenant's timezone), with the answers Postgres gives
for the same rows.

```ts
import { rowSource } from 'measurr/rows'

const deal = table<Deal>('deals')
const company = deal.leftJoin(table<Company>('companies'), (c) =>
	eq(c.col('id'), deal.col('companyId'))
)

export const deals = defineDataset({
	key: 'deals',
	label: 'Deals',
	description: 'One row per deal in the CRM.',
	from: deal,
	source: 'crm',
	tenantColumn: deal.col('portalId'),
	time: { closed: { column: deal.col('closedAt'), label: 'Closed' } },
	measures: {
		deals: measure.count({ label: 'Deals' }),
		value: measure.sum(deal.col('amount'), { label: 'Value' }),
		winRate: measure.share({ label: 'Win rate', numerator: eq(deal.col('stage'), 'won') })
	},
	dimensions: {
		stage: dimension.enum(deal.col('stage'), { label: 'Stage', labels: STAGE_LABELS }),
		company: dimension.relation({ label: 'Company', key: company.col('id'), name: company.col('name') }),
		month: dimension.timeBucket('closed', 'month')
	}
})

const crm = rowSource({
	// One call per table a statement reads. `filters` says which rows it needs.
	load: async ({ table, columns, filters, signal }) => {
		// The tenant scope: `=` for one tenant, `in` for a caller scoped to several.
		const portal = filters.find((filter) => filter.column === 'portalId')
		const portalId = portal?.op === '=' ? portal.value : null
		const records = await crmClient.search(portalId, table, { properties: columns, filters, signal })
		// Rows carry the tenant column: the source checks it again.
		return records.map((record) => ({ ...record, portalId }))
	}
})

createAnalytics({ datasets: [orders, deals], sources: { main, crm }, /* ... */ })
```

- **`filters` narrow what the API returns.** For a dataset's own table they are the tenant,
  the scope, the period (`closedAt >= start`, `closedAt < end`) and the query's plain filters,
  each as `{ column, op, value }`, `{ column, op: 'in' | 'notIn', values }` or
  `{ column, op: 'isNull' | 'isNotNull' }`. For a joined table, or one an `exists` reads, they
  are the keys the other rows refer to (`id in [...]`), so only the companies of the loaded
  deals are fetched. A table no row refers to is not asked for at all.
- **Filters are applied again to what `load` returns**, the tenant's included. A loader may
  use the ones its API can express and ignore the rest: returning too many rows makes a query
  slower, never wrong, and a loader that forgets the tenant returns rows that are then dropped.
- **Values may come as the API sends them.** Timestamps as `Date`s, ISO strings (UTC when
  they name no zone) or epoch milliseconds; numbers as numeric strings; booleans as `'true'`
  and `'false'`.
- **Every query reads the rows it counts.** Nothing is aggregated by the API, so this suits
  thousands of records, with `cache` on `createAnalytics` so a dashboard does not page through
  the API on every view, and `concurrency` to stay under its rate limit. A query's rows and
  totals share one load, and the queries of a batch that count the same rows share a statement
  (see [Shared statements](#shared-statements)). Sync larger data to a database and define
  the dataset there.
- **Differences from a database.** Text sorts by code unit, not by a locale. `exists` inside a
  join condition is not supported (`createAnalytics` throws at startup). `analytics.explain`
  shows each statement as the Postgres SQL it is equal to.

### Combining multiple endpoints and `hanzio/api-wrapper`

When several datasets or metrics combine the same endpoints (for example, every widget needs
`/users` or `/plans`), declare them under `resources`. Each resource is deduplicated in-flight,
cached across the entire dashboard batch (`queryBatch` or `createMetricRegistry`), and
optionally cached across requests via `ttlMs` or `cache` (such as `hanzio/api-wrapper`'s
`api.cache`).

```ts
import { paginate } from 'hanzio/api-wrapper'
import { collectPages, rowSource, unwrap } from 'measurr/rows'

const crm = rowSource({
	schema: { deals: dealTable, tickets: ticketTable, users: userTable },
	// Static client or per-tenant factory (memoized per batch and tenant).
	client: ({ tenant }) => getCrmApi(tenant),
	// Reuse `api.cache` directly (or `({ client }) => client.cache`), or set `ttlMs`.
	cache: ({ client }) => client.cache,
	resources: {
		// Auto-unwraps `ApiWrapperResponse<T>` and `api.safe.*` `Result`s.
		users: ({ client, signal }) => client.listUsers({ signal }),
		plans: {
			scope: 'global',
			ttlMs: 5 * 60_000,
			load: ({ client, signal }) => client.listPlans({ signal })
		}
	},
	tables: {
		users: { key: 'all', load: ({ resource }) => resource('users') },
		deals: {
			// Coalesces overlapping/adjacent periods in a batch (e.g. 7d + 60d compare -> 1 call)
			// and reuses cached wider ranges for narrower queries.
			rangeColumn: 'createdAt',
			load: async ({ client, filter, resource, signal }) => {
				const range = filter.range('createdAt')
				const [deals, users, plans] = await Promise.all([
					collectPages(
						paginate(
							(cursor) =>
								client.listDeals({
									reqQuery: {
										cursor,
										from: range?.from?.toISOString(),
										to: range?.to?.toISOString()
									},
									signal
								}),
							(res) => res.data.nextCursor,
							{ signal }
						),
						(res) => res.data.items,
						{ signal }
					),
					resource('users'),
					resource('plans')
				])
				const userById = new Map(users.map((u) => [u.id, u]))
				const planById = new Map(plans.map((p) => [p.id, p]))
				return deals.map((d) => ({
					...d,
					ownerTeam: userById.get(d.ownerId)?.team ?? null,
					planTier: planById.get(userById.get(d.ownerId)?.planId ?? '')?.tier ?? null
				}))
			}
		},
		tickets: {
			key: 'all',
			load: async ({ client, resource, signal }) => {
				const [tickets, users] = await Promise.all([
					unwrap(client.safe.listTickets({ signal })),
					resource('users')
				])
				const userById = new Map(users.map((u) => [u.id, u]))
				return tickets.map((t) => ({
					...t,
					assigneeTeam: userById.get(t.assigneeId)?.team ?? null
				}))
			}
		}
	}
})

// Bust cached resources and any tables/resources that depended on them (e.g. on a webhook).
crm.invalidate({ resource: 'users', tenant: orgId })
```

- **`tenant` on every load:** root tables, joined tables, `exists` subqueries and resources all
  receive `tenant` and the resolved `client`, and cache keys are partitioned by tenant unless
  `scope: 'global'` is set.
- **Typed resource params:** a resource's loader takes `(ctx, params)`, and
  `resource(name, params)` takes what the loader declares: with
  `dealsByStage: (ctx, stage: 'won' | 'open') => ...`, `resource('dealsByStage', 'won')` is
  checked and `resource('dealsByStage')` fails typecheck.
- **Typed `filter` helper:** read `filter.eq('status')`, `filter.in('id')`,
  `filter.range('createdAt')` or `filter.all('createdAt')` instead of scanning `filters`.
- **Caching keys:** set `key: 'all'` when a table endpoint returns all rows for the tenant (so
  joins with different `id in [...]` never re-fetch), `key: ({ filter }) => ...` to cache only
  on the filters your API uses, or `rangeColumn: 'createdAt'` for superset date-range reuse and
  same-batch interval coalescing.
- **Parallel joins:** independent sibling `LEFT JOIN` tables load concurrently in dependency
  waves.

`memorySource({ orders: [...], regions: [...] })` is the same source over arrays by table
name, for tests and small reference data. With it the contract kit runs without a database:

```ts
import { memorySource } from 'measurr/rows'

await assertDatasetContract({ dataset: orders, source: memorySource(fixtures), tenant: 'A' })
```

Name the row types and the rows are checked against them, so a misspelt column fails
typecheck instead of counting as null: `memorySource<{ orders: Order; regions: Region }>({ ... })`.
A row may leave columns out.

## Testing your datasets

`measurr/testing` runs the same checks for every dataset against a seeded database:

```ts
import { assertDatasetContract } from 'measurr/testing'

await assertDatasetContract({ dataset: orders, source, tenant: seededTenantId })
```

It checks that every measure runs and returns a number or null, every grouping runs and its
groups add up to the total (except many-to-many), `isEmpty` plus `isNotEmpty` equals the total,
open dimensions filter by label to their group's count, closed dimensions filter by value, an
empty tenant and an empty tenant list see nothing (tenant isolation), and day buckets in a
far-from-UTC timezone (default `Pacific/Auckland`) agree with single-day periods. For a
day-grain time field it also checks that callers in `Pacific/Auckland` and `Pacific/Honolulu`
count the same rows on every date: a check in one timezone passes even when every day is filed a
day early, since its buckets and its periods shift alike. Fields marked with `access` are
checked like any other.

A dataset without a tenant column has no tenant rows to isolate. Pass `tenant: allTenants`,
and the kit replaces the isolation checks with one that an empty tenant and an empty tenant
list are refused with `forbidden`. Every other check runs as usual.

```ts
await assertDatasetContract({ dataset: maintenance, source, tenant: allTenants })
```

`assertMetricContract({ registry, ctx })` runs every metric of a registry once over the last 30
days (or `period`), comparing with the previous period, and fails when one errors, draws
another kind than it declares, or a metric over a time range has no previous period. Give it a
`ctx` that `canRun` allows everything for, scoped to a seeded tenant.

```ts
import { assertMetricContract } from 'measurr/testing'

await assertMetricContract({ registry: metrics, ctx: seededOwner })
```

## Extending

- **A measure or dimension** is one entry in a dataset. Dimensions are groupable and
  filterable unless `groupOnly` or `filterOnly` says otherwise, and every field is open to
  everyone who may query the dataset unless `access` restricts it. The contract kit covers it
  without a new test.
- **A dataset** is one `defineDataset` call added to `createAnalytics({ datasets })`.
- **An aggregate** (a new `measure.*` kind) is one entry in `AGGREGATES` in `src/expr.ts`,
  which says whether it can share a statement (`onePass`) and whether rollups and grouped
  totals can combine it (`additive`), plus its `measure` builder in `src/dataset.ts`. The type
  checker then points at each dialect and the in-memory evaluator in `src/rows.ts`; add it to
  the fixtures so the engine comparison tests cover it.
- **A computed value** is written with the expression builders (`caseWhen`, `exists`,
  `coalesce`, `toText`, `minutesAgo`, comparisons, `and`/`or`/`not`), never SQL. When a
  definition needs something they cannot say, add a builder and render it in every dialect.
- **A dialect** implements `Dialect` (`name`, `compile`, `decodeNumber`). Most dialects only
  provide a `SqlRenderer` (quoting, parameters, aggregates, division, time buckets and parts)
  and call `renderStatement`. `param` may return `{ literal }` to write a value into the SQL
  instead of binding it, and `groupingMask` writes the `GROUPING SETS` bitmask for a database
  whose `GROUPING` takes one argument. It is done when the snapshot tests and the
  contract kit pass on it.

## Stable API

measurr follows strict semver (`1.0.0+`); see [docs/releasing.md](docs/releasing.md). The
runtime exports of every entrypoint in `package.json` `exports` are locked by
`src/api-surface.test.ts` and its snapshot. Low-level compiler AST types (`ExprNode`,
`SelectStatement`) are exported for dialect authors and may grow new node kinds in minor
releases.

## Install

```sh
npm install measurr zod
```

`zod` 4 is a peer dependency. The types need TypeScript 5.9 or newer.

## Development

```sh
bun install
bun run lint   # types and Biome
bun test
# With a throwaway Postgres, ClickHouse and BigQuery emulator (the integration tests create and drop their own tables):
docker run -d -p 9050:9050 ghcr.io/goccy/bigquery-emulator:0.8.1 --project=test --dataset=measurr
ANALYTICS_TEST_DATABASE_URL=postgres://... ANALYTICS_TEST_CLICKHOUSE_URL=http://user:password@localhost:8123 ANALYTICS_TEST_BIGQUERY_URL=http://localhost:9050 bun test
bun run build && bun run verify:package
```

Run `bun scripts/benchmark.ts` to time seven in-memory queries on 64,000 seeded orders.
For a comparison, pass the path to another checkout with its dependencies installed, as in
`bun scripts/benchmark.ts ../measurr-main`. The script alternates run order, checks results
for equality, and prints the median and p90 of ten samples after warmup. Each sample averages
five queries. Database execution and chart rendering are outside these timings.

The BigQuery emulator slows down with every job it has run. To finish several times sooner, start
more of them on other ports and list them all, the first included, in
`ANALYTICS_TEST_BIGQUERY_URLS` (comma-separated); the engine suite takes turns between them. Its BigQuery tests then
run several at a time: use `bun test --max-concurrency=4`, as CI does, since Bun's default is 20.

On a machine with Google Cloud credentials, the BigQuery client sends them to the emulator and
fails; point `CLOUDSDK_CONFIG` at an empty directory for the test run.

The integration test reads `ANALYTICS_TEST_DATABASE_URL`, not `DATABASE_URL`, because Bun
loads `.env` files and that name may point at a real database. CI runs them against Postgres 17,
ClickHouse 24 and the BigQuery emulator 0.8.1.

Releases are automated with Release Please; see [docs/releasing.md](docs/releasing.md).

## License

MIT
