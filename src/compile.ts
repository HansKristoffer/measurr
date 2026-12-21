import {
	type AggregateFn,
	type DurationUnit,
	type ExprNode,
	type ParamValue,
	type TableRef,
	type TimeBucketUnit,
	type TimePartName,
	canonicalJson,
	hasExists,
	rootOf,
	walk
} from './expr.js'

/** Seconds in each `duration` unit; a dialect scales it to the clock it subtracts with. */
export const SECONDS_PER: Readonly<Record<DurationUnit, number>> = {
	seconds: 1,
	minutes: 60,
	hours: 3600,
	days: 86400
}

/**
 * `value` between two `quote`s, with a backslash escaping backslashes and the quote: a
 * ClickHouse or GoogleSQL string literal (`'`) or identifier (`` ` ``).
 */
export function backslashQuoted(value: string, quote: "'" | '`'): string {
	const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
	return `${quote}${escaped}${quote}`
}

/** Column alias holding the SQL standard `GROUPING(...)` bitmask in `groupingSets` queries. */
export const GROUPING_MASK_ALIAS = '__gid'
/** Column alias tagging `UNION ALL` branches in single-scan `comparisonUnion` statements. */
export const COMPARISON_PART_ALIAS = '__part'

/** The planner assigns GROUPING bits in select order, regardless of which set comes first. */
export function groupingIndexes(
	sets: readonly (readonly number[])[]
): Set<number> {
	return new Set(sets.flat().sort((a, b) => a - b))
}

/**
 * Time-bucketed `count(DISTINCT ...)` computed inside a 2-stage hash-distinct scan via an
 * inner `bit_or(1::bigint << bucketIdx)` bitmask and an outer comma-separated bucket-count
 * string (or raw `bit_or` presence mask when `presenceOnly` is true).
 */
export type BucketDistinctBitmask = {
	readonly alias: string
	readonly unit: 'day' | 'week' | 'month'
	readonly timeExpr: ExprNode
	readonly timezone: string
	readonly dateOnly?: boolean | undefined
	readonly firstBucket: string
	readonly bucketCount: number
	readonly where: ExprNode | null
	/** On `GROUPING SETS` statements, only populate on these `__gid` values. */
	readonly onlyGids?: readonly number[] | undefined
	/** When true, emits `bit_or(innerMask)` to track every bucket with at least one row. */
	readonly presenceOnly?: boolean | undefined
}

/**
 * Single-pass time-bucket pivot for open-dimension time-series queries (`GROUP BY` non-time dims
 * only, computing per-bucket `FILTER (WHERE ...)` aggregates packed into comma-separated strings
 * plus a 64-bit `bit_or` presence mask). Eliminates row-count explosion across joins and wire I/O.
 */
export type BucketPivot = {
	readonly unit: 'day' | 'week' | 'month'
	readonly timeExpr: ExprNode
	readonly timezone: string
	readonly dateOnly?: boolean | undefined
	readonly firstBucket: string
	/** Half-open `[start, end)` bounds for each bucket `0..buckets.length - 1`. */
	readonly buckets: readonly {
		readonly start: Date | string
		readonly end: Date | string
	}[]
	readonly presenceAlias: string
	readonly measures: readonly {
		readonly alias: string
		readonly fn: 'count' | 'sum' | 'min' | 'max'
		readonly arg: ExprNode | null
		readonly where: ExprNode | null
	}[]
}

/**
 * A planned query, still free of SQL. The planner builds it; a dialect renders it. Joins are
 * not listed: the renderer adds exactly the joins the statement's columns need.
 */
export type SelectStatement = {
	readonly from: TableRef
	/**
	 * Joins for standalone tables (a many-to-many link table) that apply only when one of
	 * their columns is used.
	 */
	readonly virtualJoins: readonly JoinClause[]
	readonly where: readonly ExprNode[]
	readonly select: readonly SelectItem[]
	/** Indexes into `select`. */
	readonly groupBy: readonly number[]
	/**
	 * Optional multi-grouping sets (each an array of indexes into `select`, e.g. `[[], [0], [1]]`).
	 * When set, `renderStatement` prepends `GROUPING(...) AS "__gid"` and emits
	 * `GROUP BY GROUPING SETS (...)` with explicit expressions.
	 */
	readonly groupingSets?: readonly (readonly number[])[] | undefined
	/**
	 * Optional per-grouping-set row cap (used by explicit `groupingSets` queries so no single
	 * set can pull unbounded rows from the database or starve sibling subtotal sets).
	 */
	readonly perGroupingSetLimit?:
		| {
				readonly limit: number
				readonly orderBy: readonly {
					index: number
					direction: 'asc' | 'desc'
				}[]
		  }
		| undefined
	readonly orderBy: readonly {
		index: number
		direction: 'asc' | 'desc'
		nulls?: 'first' | 'last' | undefined
	}[]
	readonly limit: number | null
	readonly offset?: number | null | undefined
	/** The moment the query runs; `minutesAgo` expressions count back from it. */
	readonly now: Date
	/** Optional SQL comment prepended before `SELECT` (sanitized against comment close sequences). */
	readonly comment?: string | undefined
	/**
	 * To-one joined tables (e.g. `dimension.relation` targets whose join ON is `eq(key, parentFk)`)
	 * that may be safely deferred until after inner aggregation when referenced only by grouped
	 * select items (late materialization).
	 */
	readonly deferrableJoins?: readonly TableRef[] | undefined
	/**
	 * When true, the union of all grouped dimensions has a bounded, compact Cartesian product, so
	 * dialects supporting `parallelGroupingSets` may pre-aggregate at the finest grain in parallel
	 * even when no single requested grouping set covers all grouped columns.
	 */
	readonly parallelGroupingSets?: boolean | undefined
	/**
	 * Single-scan adjacent grouped comparison plan: materializes both periods once in a CTE and
	 * returns top-N current (`__part = 0`), top-N previous (`__part = 1`), and optional grand totals
	 * (`__part = 2, 3`) via `UNION ALL`.
	 */
	readonly comparisonUnion?:
		| {
				readonly limit: number
				readonly currentCountIndex: number
				readonly previousCountIndex: number
				readonly currentOrderBy: readonly {
					index: number
					direction: 'asc' | 'desc'
				}[]
				readonly previousOrderBy: readonly {
					index: number
					direction: 'asc' | 'desc'
				}[]
				readonly groupIndexes: readonly number[]
				readonly measurePairs: readonly {
					readonly currentIndex: number
					readonly previousIndex: number
					readonly rollup: 'count' | 'sum' | 'min' | 'max' | 'null'
				}[]
				readonly includeTotals: boolean
		  }
		| undefined
	/**
	 * Optional time-bucketed distinct bitmasks piggybacked onto a 2-stage hash-distinct scan
	 * whose inner query groups solely by the distinct key.
	 */
	readonly bucketBitmasks?: readonly BucketDistinctBitmask[] | undefined
	/** Distinct key expression for `bucketBitmasks` when `select` has no distinct aggregate of its own. */
	readonly bucketBitmaskDistinctArg?: ExprNode | undefined
	/** Optional compact time-bucket pivot for open-dimension one-pass time-series queries. */
	readonly bucketPivot?: BucketPivot | undefined
}

export type SelectItem = { readonly alias: string; readonly node: ExprNode }

export type JoinClause = {
	readonly table: TableRef
	readonly type: 'left' | 'inner'
	readonly on: ExprNode
}

/** SQL text plus its positional parameters. */
export type CompiledStatement = {
	readonly text: string
	readonly values: readonly unknown[]
}

/** Optional dialect capabilities used by the batch planner. */
export type DialectCapabilities = {
	/** Supports standard SQL `GROUP BY GROUPING SETS (...)` and `GROUPING(...)` bitmasks. */
	readonly groupingSets?: boolean | undefined
	/**
	 * True when distinct/quantile aggregates share a table scan efficiently alongside single-pass
	 * aggregates (e.g. ClickHouse columnar pipelines). False on Postgres.
	 */
	readonly coalesceMultiPass?: boolean | undefined
	/**
	 * True when sibling ungrouped KPIs differing only by a scalar `EXISTS`-based computed
	 * dimension value can be pivoted into a single `GROUP BY <expr>` scan.
	 */
	readonly pivotExistsFilters?: boolean | undefined
	/**
	 * True when unbounded adjacent grouped comparisons can be compiled into one CTE + `UNION ALL`
	 * statement returning top-N rows for both periods (and optional grand totals) in a single scan.
	 */
	readonly comparisonUnion?: boolean | undefined
	/**
	 * True when the dialect optimizes single-key `count(DISTINCT ...)` via 2-stage HashAggregate
	 * (enabling cross-grouping and cross-period `GROUPING SETS` coalescing over shared distinct keys).
	 */
	readonly hashCountDistinct?: boolean | undefined
	/** True when a distinct count can return its keys (`SqlRenderer.distinctKeys`). */
	readonly distinctKeys?: boolean | undefined
	/**
	 * True when the dialect supports decomposing time-bucketed single-key `count(DISTINCT ...)`
	 * queries into an inner 64-bit bucket bitmask (`bit_or(1::bigint << bucketIdx)`) inside a
	 * 2-stage hash-distinct scan.
	 */
	readonly bucketDistinctBitmask?: boolean | undefined
	/**
	 * True when open-dimension lookups without an explicit `lookup` table can run as a correlated
	 * `EXISTS` semi-join from the dimension table instead of scanning and grouping the fact table.
	 */
	readonly semiJoinLookup?: boolean | undefined
}

/**
 * Everything a database needs: it renders statements and decodes what comes back. A dialect
 * has no driver dependency; the app's `execute` runs the SQL. Postgres ships in this package;
 * another database plugs in by implementing this, usually through a `SqlRenderer`.
 */
export type Dialect = {
	readonly name: string
	readonly capabilities?: DialectCapabilities | undefined
	compile(statement: SelectStatement): CompiledStatement
	/**
	 * Numbers may arrive as strings or bigints (numerics, 64-bit integers), or as decimal
	 * objects (Prisma's `Decimal`).
	 */
	decodeNumber(value: unknown): number | null
}

/** The places where SQL differs between databases. `renderStatement` handles the rest. */
export type SqlRenderer = {
	readonly name: string
	/** Whether to emit ClickHouse `FINAL` after `AS <alias>` for tables with `final: true`. */
	readonly supportsFinal?: boolean | undefined
	/** Whether to use `LIMIT n BY "__gid"` for `perGroupingSetLimit` instead of a window subquery. */
	readonly limitByGroupingMask?: boolean | undefined
	/**
	 * When true, statements whose distinct aggregates share one expression (and have no ordered-set
	 * percentiles or grouping sets) are rewritten into a 2-stage HashAggregate subquery so Postgres
	 * avoids single-threaded `Sort` nodes for `count(DISTINCT ...)`.
	 */
	readonly hashCountDistinct?: boolean | undefined
	/**
	 * When true, multi-set `GROUPING SETS` statements where one set covers all grouped columns (and
	 * all measures are re-aggregatable) pre-aggregate in a parallelizable inner `GROUP BY` first so
	 * Postgres avoids single-threaded `MixedAggregate` over large scans.
	 */
	readonly parallelGroupingSets?: boolean | undefined
	/**
	 * When true, proven to-one leaf `LEFT JOIN`s listed in `statement.deferrableJoins` that are only
	 * referenced by grouped select items are deferred until after inner aggregation.
	 */
	readonly deferLeafLeftJoins?: boolean | undefined
	quote(identifier: string): string
	/**
	 * Registers a parameter and returns its placeholder and the value bound to it. `index` is
	 * 1-based. Return `{ literal }` instead to write the value into the SQL; it takes no
	 * parameter, so the next one gets this index.
	 */
	param(
		value: ParamValue,
		index: number,
		inline?: boolean
	): { placeholder: string; value: unknown } | { literal: string }
	/**
	 * The `GROUPING` bitmask over a `GROUPING SETS` statement's grouped expressions, the first
	 * one the highest bit. `GROUPING(a, b)` when absent; a database whose `GROUPING` takes one
	 * argument writes `GROUPING(a) * 2 + GROUPING(b)`.
	 */
	groupingMask?(exprs: readonly string[]): string
	aggregate(
		fn: AggregateFn,
		arg: string | null,
		where: string | null,
		percentile?: number
	): string
	/**
	 * The non-null values of `arg` as the text of a JSON array, or null when there are more than
	 * `max`: each value once, or with `repeats` as often as it occurs.
	 */
	distinctKeys?(
		arg: string,
		where: string | null,
		max: number,
		repeats: boolean
	): string
	/** Floating-point division that is null when dividing by zero. */
	divide(left: string, right: string): string
	toText(expr: string): string
	/** Elapsed time `end - start` in `unit`, floating-point; null if either is null. */
	duration?(end: string, start: string, unit: DurationUnit): string
	/** Pattern match (`pattern` is an already-bound placeholder). */
	like?(item: string, pattern: string, caseInsensitive: boolean): string
	/** Typed JSON/JSONB field extraction along `path`. */
	jsonField?(
		item: string,
		path: readonly string[],
		type: 'string' | 'number' | 'boolean'
	): string
	/** Scalar array predicate (`contains` or `overlaps`, `values` are already-bound placeholders). */
	arrayOp?(
		op: 'contains' | 'overlaps',
		item: string,
		values: readonly string[]
	): string
	/**
	 * Optional compact `IN` / `NOT IN` rendering (e.g. Postgres `= ANY($n)` / `<> ALL($n)`).
	 * Called only when every element is a non-null `string` or finite `number` of the same type.
	 * Return `null` to fall back to standard `IN (...)`.
	 */
	inList?(
		item: string,
		values: readonly (string | number)[],
		negated: boolean,
		bindArray: (value: ParamValue) => string,
		bindScalar: (value: ParamValue) => string
	): string | null
	/** Bucket start key in `timezone`: `YYYY-MM-DDTHH:00` for hour, `YYYY-MM-DD` otherwise. */
	timeBucket(
		unit: TimeBucketUnit,
		expr: string,
		timezone: string,
		dateOnly?: boolean,
		bounds?: { readonly start: Date; readonly end: Date }
	): string
	/**
	 * Optional compact native bucket expression (e.g. Postgres `date` / `timestamp`) for `GROUP BY`
	 * and `GROUPING SETS`, paired with `formatTimeBucket` applied once to the aggregated rows.
	 */
	timeBucketRaw?(
		unit: TimeBucketUnit,
		expr: string,
		timezone: string,
		dateOnly?: boolean,
		bounds?: { readonly start: Date; readonly end: Date }
	): string
	/** Formats a column produced by `timeBucketRaw` into the canonical string bucket key. */
	formatTimeBucket?(unit: TimeBucketUnit, column: string): string
	/** Zero-based integer bucket offset of `expr` from `firstBucket` (`YYYY-MM-DD`) in `timezone`. */
	bucketIndex?(
		unit: 'day' | 'week' | 'month',
		expr: string,
		firstBucket: string,
		timezone: string,
		dateOnly?: boolean,
		bounds?: { readonly start: Date; readonly end: Date }
	): string
	/** An integer: ISO weekday 1-7 or hour 0-23 in `timezone`. */
	timePart(
		part: TimePartName,
		expr: string,
		timezone: string,
		dateOnly?: boolean,
		bounds?: { readonly start: Date; readonly end: Date }
	): string
}

export class CompileError extends Error {
	override readonly name = 'CompileError'
}

/**
 * Decodes numbers the way drivers return them: numbers, numeric strings, bigints and decimal
 * objects with a `toNumber()` method (Prisma's `Decimal`, decimal.js). Anything else is null.
 */
export function decodeNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null
	if (typeof value === 'number') return Number.isNaN(value) ? null : value
	if (typeof value === 'bigint') return Number(value)
	if (typeof value === 'string') {
		// Number('') is 0; an empty string is no number.
		const parsed = value.trim() === '' ? Number.NaN : Number(value)
		return Number.isNaN(parsed) ? null : parsed
	}
	if (
		typeof value === 'object' &&
		'toNumber' in value &&
		typeof value.toNumber === 'function'
	) {
		return decodeNumber(value.toNumber())
	}

	return null
}

export function renderStatement(
	statement: SelectStatement,
	renderer: SqlRenderer
): CompiledStatement {
	return new RenderContext(renderer, statement.now).render(statement)
}

type RenderOrderTerm = (
	term: SelectStatement['orderBy'][number],
	qualifier?: string
) => string

class RenderContext {
	private readonly quotedAliases = new Map<TableRef, string>()
	private readonly usedAliases = new Set<string>()
	private readonly values: unknown[] = []
	/** Deduplicates identical parameters within compatible type contexts (Postgres-enum safe). */
	private readonly paramPlaceholders = new Map<string, string>()
	private readonly columnTimeBounds = new Map<
		string,
		{ readonly start: Date; readonly end: Date }
	>()
	private guaranteedWhere: ReadonlySet<string> = new Set()

	constructor(
		private readonly renderer: SqlRenderer,
		private readonly now: Date
	) {}

	render(statement: SelectStatement): CompiledStatement {
		const r = this.renderer
		const { select } = statement
		const hasGroupingSets = Boolean(
			statement.groupingSets && statement.groupingSets.length > 0
		)
		const hasBucketBitmasks = Boolean(
			r.hashCountDistinct &&
				r.bucketIndex &&
				statement.bucketBitmasks &&
				statement.bucketBitmasks.length > 0
		)
		const isUngrouped =
			!hasGroupingSets &&
			statement.groupBy.length === 0 &&
			!statement.comparisonUnion &&
			!hasBucketBitmasks
		// On ungrouped statements where every aggregate requires the same non-EXISTS conjunct(s),
		// hoist those conjuncts into WHERE so indexes (including partial indexes) can be used and
		// per-row FILTER checks are eliminated.
		const hoistedWhere = isUngrouped
			? collectCommonAggregateFilters(select)
			: []
		const where =
			hoistedWhere.length > 0
				? appendUniqueWhere(statement.where, hoistedWhere)
				: statement.where
		const effectiveStatement =
			where === statement.where ? statement : { ...statement, where }
		this.collectColumnTimeBounds(where)
		this.guaranteedWhere = collectGuaranteedConjuncts(where)
		const itemAt = (index: number, clause: string): SelectItem => {
			const item = select[index]
			if (!item) {
				throw new CompileError(
					`${clause} refers to missing select item ${index}`
				)
			}
			return item
		}
		// Explicit NULLS everywhere, at Postgres' defaults (last ascending, first descending):
		// ClickHouse and BigQuery default otherwise, and rows sorted in JavaScript (merged scans,
		// the row source) follow Postgres.
		const orderTerm: RenderOrderTerm = (
			{ index, direction, nulls = direction === 'asc' ? 'last' : 'first' },
			qualifier
		) => {
			const col = r.quote(itemAt(index, 'ORDER BY').alias)
			return `${qualifier ? `${qualifier}.${col}` : col} ${direction.toUpperCase()} NULLS ${nulls.toUpperCase()}`
		}
		const extraNodes: ExprNode[] = []
		if (effectiveStatement.bucketBitmaskDistinctArg) {
			extraNodes.push(effectiveStatement.bucketBitmaskDistinctArg)
		}
		if (effectiveStatement.bucketBitmasks) {
			for (const bm of effectiveStatement.bucketBitmasks) {
				extraNodes.push(bm.timeExpr)
				if (bm.where) extraNodes.push(bm.where)
			}
		}
		if (effectiveStatement.bucketPivot) {
			extraNodes.push(effectiveStatement.bucketPivot.timeExpr)
			for (const m of effectiveStatement.bucketPivot.measures) {
				if (m.arg) extraNodes.push(m.arg)
				if (m.where) extraNodes.push(m.where)
			}
		}
		const joins = collectJoins(
			[...select.map((item) => item.node), ...where, ...extraNodes],
			effectiveStatement.from,
			effectiveStatement.virtualJoins,
			where
		)

		const groupedIndexSet =
			hasGroupingSets && effectiveStatement.groupingSets
				? groupingIndexes(effectiveStatement.groupingSets)
				: new Set(effectiveStatement.groupBy)
		for (const index of groupedIndexSet) {
			itemAt(index, hasGroupingSets ? 'GROUPING SETS' : 'GROUP BY')
		}

		// When the dialect supports raw compact time buckets (e.g. Postgres date/timestamp),
		// group by the native type and format `to_char` once on the aggregated output rows.
		const deferredBuckets = new Map<number, TimeBucketUnit>()
		const canDeferBuckets = Boolean(
			r.timeBucketRaw && r.formatTimeBucket && groupedIndexSet.size > 0
		)
		const renderSelectNode = (node: ExprNode, index: number): string => {
			if (
				canDeferBuckets &&
				groupedIndexSet.has(index) &&
				node.kind === 'timeBucket'
			) {
				deferredBuckets.set(index, node.unit)
				return (r.timeBucketRaw as NonNullable<SqlRenderer['timeBucketRaw']>)(
					node.unit,
					this.expr(node.item),
					node.timezone,
					node.dateOnly,
					this.boundsFor(node.item)
				)
			}
			return this.expr(node)
		}

		const distinctArg =
			r.hashCountDistinct && !statement.comparisonUnion
				? (findSingleDistinctArg(statement, groupedIndexSet) ??
					(hasBucketBitmasks &&
					statement.bucketBitmaskDistinctArg &&
					canReaggregateSelect(statement, groupedIndexSet)
						? statement.bucketBitmaskDistinctArg
						: null))
				: null

		const canParallelGsShape = Boolean(
			r.parallelGroupingSets &&
				hasGroupingSets &&
				statement.groupingSets &&
				statement.groupingSets.length >= 2 &&
				(statement.parallelGroupingSets ||
					statement.groupingSets.some(
						(set) => set.length === groupedIndexSet.size
					))
		)
		const needsReagg =
			groupedIndexSet.size > 0 &&
			(Boolean(statement.comparisonUnion) ||
				canParallelGsShape ||
				Boolean(
					r.deferLeafLeftJoins &&
						!distinctArg &&
						joins.length > 0 &&
						statement.deferrableJoins &&
						statement.deferrableJoins.length > 0
				))
		const reaggregatable =
			needsReagg && canReaggregateSelect(statement, groupedIndexSet)

		const deferredJoins =
			reaggregatable &&
			r.deferLeafLeftJoins &&
			!distinctArg &&
			statement.deferrableJoins &&
			statement.deferrableJoins.length > 0
				? findDeferredJoins(statement, joins, groupedIndexSet)
				: []

		const canParallelGroupingSets = Boolean(
			reaggregatable && canParallelGsShape
		)

		let lines: string[]
		if (statement.comparisonUnion) {
			lines = this.renderComparisonUnion(
				statement,
				statement.comparisonUnion,
				joins,
				deferredJoins,
				groupedIndexSet,
				renderSelectNode,
				deferredBuckets,
				orderTerm
			)
		} else if (distinctArg) {
			lines = this.renderHashCountDistinct(
				effectiveStatement,
				joins,
				groupedIndexSet,
				distinctArg,
				renderSelectNode,
				deferredBuckets,
				orderTerm
			)
		} else if (canParallelGroupingSets && statement.groupingSets) {
			lines = this.renderParallelGroupingSets(
				statement,
				joins,
				deferredJoins,
				groupedIndexSet,
				renderSelectNode,
				deferredBuckets,
				orderTerm
			)
		} else if (deferredJoins.length > 0 && !hasGroupingSets) {
			lines = this.renderDeferredGrouped(
				statement,
				joins,
				deferredJoins,
				groupedIndexSet,
				renderSelectNode,
				deferredBuckets,
				orderTerm
			)
		} else {
			const exprs = select.map((item, index) =>
				renderSelectNode(item.node, index)
			)
			const columns = select.map(
				(item, index) => `${exprs[index]} AS ${r.quote(item.alias)}`
			)
			if (statement.bucketPivot && r.bucketIndex && !hasGroupingSets) {
				columns.push(
					...this.renderSingleStageBucketPivot(statement.bucketPivot)
				)
			}
			const gid = r.quote(GROUPING_MASK_ALIAS)

			let groupBy: string | undefined
			let masked = false
			if (hasGroupingSets && statement.groupingSets) {
				const indexes = [...groupedIndexSet]
				if (indexes.length > 0) {
					masked = true
					const grouped = indexes.map((index) => exprs[index] as string)
					const mask =
						r.groupingMask?.(grouped) ?? `GROUPING(${grouped.join(', ')})`
					columns.unshift(`${mask} AS ${gid}`)
				}
				const sets = statement.groupingSets.map(
					(set) => `(${set.map((index) => exprs[index]).join(', ')})`
				)
				groupBy = `GROUP BY GROUPING SETS (${sets.join(', ')})`
			} else if (statement.groupBy.length > 0) {
				// By position: a repeated expression would bind its parameters again, and Postgres
				// treats `$1` in SELECT and `$3` in GROUP BY as different expressions.
				const refs = statement.groupBy.map((index) => index + 1)
				groupBy = `GROUP BY ${refs.join(', ')}`
			}

			lines = [
				`SELECT ${columns.join(', ')}`,
				`FROM ${this.tableSource(statement.from, joins)}`
			]
			if (where.length > 0) {
				lines.push(
					`WHERE ${where.map((node) => this.expr(node)).join(' AND ')}`
				)
			}
			if (groupBy) lines.push(groupBy)

			const formatOuter = (aliasQualifier: string): string[] => {
				const format = r.formatTimeBucket as NonNullable<
					SqlRenderer['formatTimeBucket']
				>
				const out: string[] = []
				if (masked) out.push(`${aliasQualifier}.${gid}`)
				for (let i = 0; i < select.length; i++) {
					const item = select[i] as SelectItem
					const col = r.quote(item.alias)
					const unit = deferredBuckets.get(i)
					out.push(
						unit
							? `${format(unit, `${aliasQualifier}.${col}`)} AS ${col}`
							: `${aliasQualifier}.${col}`
					)
				}
				return out
			}

			const perSet = masked ? statement.perGroupingSetLimit : undefined
			if (perSet) {
				const cap = Math.trunc(perSet.limit)
				const order = perSet.orderBy.map((t) => orderTerm(t))
				if (r.limitByGroupingMask) {
					lines.push(
						`ORDER BY ${[`${gid} ASC`, ...order].join(', ')}`,
						`LIMIT ${cap} BY ${gid}`
					)
				} else {
					// No LIMIT BY: number each set's rows in a window and keep the first `cap`.
					const [gs, lim, rn] = ['_gs', '_lim', '__rn'].map((name) =>
						r.quote(name)
					)
					const outer =
						deferredBuckets.size > 0
							? formatOuter(lim as string)
							: [gid, ...select.map((item) => r.quote(item.alias))].map(
									(column) => `${lim}.${column}`
								)
					const partOrder =
						order.length > 0
							? ` ORDER BY ${order.map((o) => `${gs}.${o}`).join(', ')}`
							: ''
					lines = [
						`SELECT ${outer.join(', ')}`,
						'FROM (',
						`SELECT ${gs}.*, row_number() OVER (PARTITION BY ${gs}.${gid}${partOrder}) AS ${rn}`,
						'FROM (',
						...lines,
						`) AS ${gs}`,
						`) AS ${lim}`,
						`WHERE ${lim}.${rn} <= ${cap}`
					]
				}
			} else {
				const offset = statement.offset ?? 0
				if (deferredBuckets.size > 0) {
					const b = r.quote('_b')
					const hasLimit = statement.limit !== null || offset > 0
					if (hasLimit && statement.orderBy.length > 0) {
						lines.push(
							`ORDER BY ${statement.orderBy.map((t) => orderTerm(t)).join(', ')}`
						)
					}
					if (statement.limit !== null) {
						lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
					}
					if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
					lines = [
						`SELECT ${formatOuter(b).join(', ')}`,
						'FROM (',
						...lines,
						`) AS ${b}`
					]
					if (statement.orderBy.length > 0) {
						// Preserve exact sort order via `_b` pathkeys (zero extra sort in Postgres).
						lines.push(
							`ORDER BY ${statement.orderBy.map((t) => orderTerm(t, b)).join(', ')}`
						)
					}
				} else {
					if (statement.orderBy.length > 0) {
						lines.push(
							`ORDER BY ${statement.orderBy.map((t) => orderTerm(t)).join(', ')}`
						)
					}
					if (statement.limit !== null) {
						lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
					}
					if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
				}
			}
		}

		const comment = statement.comment
			?.replaceAll('/*', '')
			.replaceAll('*/', '')
			.replace(/[\r\n]+/g, ' ')
			.trim()
		if (comment) lines.unshift(`/* ${comment} */`)

		return { text: lines.join('\n'), values: this.values }
	}

	/**
	 * Build the outer expressions for both two-stage plans. Register each inner
	 * aggregate once, so a sum and an average can share the same partial sum.
	 */
	private outerMeasureRenderer(
		innerCols: string[],
		innerAlias: string,
		distinctKey?: string,
		distinctAcrossGroups = false,
		countedWheres?: ReadonlySet<string>
	): (node: ExprNode) => string {
		const r = this.renderer
		const columns = new Map<string, string>()
		const addInner = (sql: string) => {
			const existing = columns.get(sql)
			if (existing) return existing
			const alias = r.quote(`__a${columns.size}`)
			innerCols.push(`${sql} AS ${alias}`)
			const column = `${innerAlias}.${alias}`
			columns.set(sql, column)
			return column
		}

		const outer = (node: ExprNode): string => {
			switch (node.kind) {
				case 'param':
					return this.expr(node)
				case 'coalesce':
					return `coalesce(${node.items.map(outer).join(', ')})`
				case 'arithmetic': {
					const left = outer(node.left)
					const right = outer(node.right)
					return node.op === '/'
						? r.divide(left, right)
						: `(${left} ${node.op} ${right})`
				}
				case 'aggregate': {
					const { fn } = node
					const effectiveWhere = stripRedundantFilter(
						node.where,
						this.guaranteedWhere
					)
					const where = effectiveWhere ? this.expr(effectiveWhere) : null
					if (fn === 'countDistinct' || fn === 'approxCountDistinct') {
						if (!distinctKey)
							throw new CompileError(
								'Missing distinct key in two-stage aggregate'
							)
						// Reuse a sibling `count(*) FILTER (WHERE W)` instead of maintaining a
						// duplicate `bool_or(W)` aggregate state per inner group.
						const matchExpr = where
							? effectiveWhere &&
								countedWheres?.has(canonicalPredicateKey(effectiveWhere))
								? `(${addInner(r.aggregate('count', null, where))} > 0)`
								: addInner(`bool_or(${where})`)
							: null
						if (node.maxKeys !== undefined) {
							// A key repeats at most once per inner group, which the reader drops for less
							// than the sort of a DISTINCT.
							return this.distinctKeys(
								`${innerAlias}.${distinctKey}`,
								matchExpr,
								node.maxKeys,
								true
							)
						}
						if (distinctAcrossGroups) {
							return matchExpr
								? `count(DISTINCT ${innerAlias}.${distinctKey}) FILTER (WHERE ${matchExpr})`
								: `count(DISTINCT ${innerAlias}.${distinctKey})`
						}
						const match = matchExpr ? ` AND ${matchExpr}` : ''
						return `count(*) FILTER (WHERE ${innerAlias}.${distinctKey} IS NOT NULL${match})`
					}
					if (fn === 'count') {
						const count = addInner(r.aggregate(fn, null, where))
						return `coalesce(sum(${count}), 0)`
					}
					const arg = node.arg ? this.expr(node.arg) : null
					if (fn === 'avg') {
						const sum = addInner(r.aggregate('sum', arg, where))
						const count = addInner(
							`count(${arg})${where ? ` FILTER (WHERE ${where})` : ''}`
						)
						return r.divide(`sum(${sum})`, `sum(${count})`)
					}
					const col = addInner(r.aggregate(fn, arg, where))
					return `${fn}(${col})`
				}
				default:
					throw new CompileError(
						`Unexpected ${node.kind} inside two-stage aggregate rewrite`
					)
			}
		}
		return outer
	}

	private distinctKeys(
		arg: string,
		where: string | null,
		max: number,
		repeats: boolean
	): string {
		const { distinctKeys, name } = this.renderer
		if (!distinctKeys)
			throw new CompileError(`Dialect ${name} cannot return distinct keys`)
		return distinctKeys(arg, where, max, repeats)
	}

	/**
	 * Rewrites a Postgres statement whose distinct counts share one key expression into a
	 * 2-stage HashAggregate: inner groups by `[innerGroupCols..., distinctKey]`, outer counts
	 * distinct keys (supporting both `GROUP BY` and `GROUPING SETS`) and re-aggregates sibling
	 * sums/counts/mins/maxes/avgs. When proven to-one joins are functionally determined by the
	 * distinct key, their grouped columns move to the outer query so the inner aggregate keeps
	 * accurate cardinality estimates and unlocks parallel scans.
	 */
	private renderHashCountDistinct(
		statement: SelectStatement,
		joins: readonly JoinClause[],
		groupedIndexSet: ReadonlySet<number>,
		distinctArg: ExprNode,
		renderSelectNode: (node: ExprNode, index: number) => string,
		deferredBuckets: Map<number, TimeBucketUnit>,
		orderTerm: RenderOrderTerm
	): string[] {
		const r = this.renderer
		const { select, where } = statement
		const hasGroupingSets = Boolean(
			statement.groupingSets && statement.groupingSets.length > 0
		)
		const cd = r.quote('_cd')
		const dk = r.quote('__dk')

		const fdPlan =
			r.deferLeafLeftJoins &&
			statement.deferrableJoins &&
			statement.deferrableJoins.length > 0
				? findDistinctDependentJoins(
						statement,
						joins,
						groupedIndexSet,
						distinctArg
					)
				: null

		const innerJoins = fdPlan ? fdPlan.innerJoins : joins
		const outerOnlyGroups = fdPlan?.outerOnlyGroups ?? new Set<number>()

		// Register inner table aliases first before building outer joins.
		const innerFrom = this.tableSource(statement.from, innerJoins)

		const innerCols: string[] = []
		const innerGroupPositions: number[] = []
		const outerGroupExprs = new Map<number, string>()

		for (let i = 0; i < select.length; i++) {
			if (!groupedIndexSet.has(i) || outerOnlyGroups.has(i)) continue
			const item = select[i] as SelectItem
			const alias = r.quote(item.alias)
			innerCols.push(`${renderSelectNode(item.node, i)} AS ${alias}`)
			innerGroupPositions.push(innerCols.length)
			outerGroupExprs.set(i, `${cd}.${alias}`)
		}

		// Add the distinct key column to inner SELECT and GROUP BY.
		innerCols.push(`${this.expr(distinctArg)} AS ${dk}`)
		innerGroupPositions.push(innerCols.length)

		// Collect filtered `count(*)` predicates so filtered `countDistinct` measures on the
		// same slice reuse `count(*) > 0` instead of adding a redundant `bool_or(...)`.
		const countedWheres = new Set<string>()
		for (let i = 0; i < select.length; i++) {
			if (groupedIndexSet.has(i)) continue
			const item = select[i]
			if (!item) continue
			walk(item.node, (node) => {
				if (node.kind !== 'aggregate' || node.fn !== 'count') return
				const eff = stripRedundantFilter(node.where, this.guaranteedWhere)
				if (eff) countedWheres.add(canonicalPredicateKey(eff))
			})
		}

		// When the inner subquery groups solely by `__dk`, each inner row has a unique `__dk`
		// (and `fdPlan.outerJoins` are proven to-one), so even outer `GROUPING SETS` can count
		// rows directly via `MixedAggregate` without a `Sort` for `count(DISTINCT __dk)`.
		const distinctAcrossGroups =
			hasGroupingSets && innerGroupPositions.length > 1
		const rewriteOuter = this.outerMeasureRenderer(
			innerCols,
			cd,
			dk,
			distinctAcrossGroups,
			countedWheres
		)
		const outerMeasureExprs = new Map<number, string>()
		for (let i = 0; i < select.length; i++) {
			if (groupedIndexSet.has(i)) continue
			const item = select[i] as SelectItem
			outerMeasureExprs.set(i, rewriteOuter(item.node))
		}

		// Register inner `bit_or(1::bigint << bucketIdx)` aggregates for any piggybacked
		// time-bucketed distinct bitmasks.
		const compiledBitmasks: {
			readonly bm: BucketDistinctBitmask
			readonly bmCol: string
		}[] = []
		if (
			statement.bucketBitmasks &&
			statement.bucketBitmasks.length > 0 &&
			r.bucketIndex
		) {
			if (innerGroupPositions.length !== 1) {
				throw new CompileError(
					'bucketBitmasks requires inner grouping solely by the distinct key'
				)
			}
			const bmInnerCols = new Map<string, string>()
			const addBmInner = (sql: string): string => {
				const existing = bmInnerCols.get(sql)
				if (existing) return existing
				const alias = r.quote(`__bm${bmInnerCols.size}`)
				innerCols.push(`${sql} AS ${alias}`)
				const col = `${cd}.${alias}`
				bmInnerCols.set(sql, col)
				return col
			}
			for (const bm of statement.bucketBitmasks) {
				const idxSql = r.bucketIndex(
					bm.unit,
					this.expr(bm.timeExpr),
					bm.firstBucket,
					bm.timezone,
					bm.dateOnly,
					this.boundsFor(bm.timeExpr)
				)
				const effWhere = stripRedundantFilter(bm.where, this.guaranteedWhere)
				const whereSql = effWhere ? this.expr(effWhere) : null
				const innerSql = `bit_or(1::bigint << (${idxSql}))${whereSql ? ` FILTER (WHERE ${whereSql})` : ''}`
				compiledBitmasks.push({ bm, bmCol: addBmInner(innerSql) })
			}
		}

		const renderBitmaskOuterCol = (
			bm: BucketDistinctBitmask,
			bmCol: string,
			groupingMaskExpr: string | null
		): string => {
			let expr: string
			if (bm.presenceOnly) {
				expr = `bit_or(${bmCol})`
			} else {
				const parts: string[] = []
				for (let k = 0; k < bm.bucketCount; k++) {
					parts.push(
						`count(*) FILTER (WHERE ${cd}.${dk} IS NOT NULL AND (${bmCol} & ${1n << BigInt(k)}) <> 0)`
					)
				}
				expr = `array_to_string(ARRAY[${parts.join(', ')}], ',')`
			}
			if (groupingMaskExpr && bm.onlyGids && bm.onlyGids.length > 0) {
				expr = `CASE WHEN ${groupingMaskExpr} IN (${bm.onlyGids.join(', ')}) THEN ${expr} END`
			}
			return `${expr} AS ${r.quote(bm.alias)}`
		}

		const innerLines = [`SELECT ${innerCols.join(', ')}`, `FROM ${innerFrom}`]
		if (where.length > 0) {
			innerLines.push(
				`WHERE ${where.map((node) => this.expr(node)).join(' AND ')}`
			)
		}
		innerLines.push(`GROUP BY ${innerGroupPositions.join(', ')}`)

		// Build outer join clauses for tables functionally determined by `__dk`.
		const outerJoinClauses: string[] = []
		if (fdPlan) {
			for (const oj of fdPlan.outerJoins) {
				const keyword = oj.join.type === 'left' ? 'LEFT JOIN' : 'INNER JOIN'
				const tableAlias = this.quotedAlias(oj.join.table)
				const finalSuffix =
					oj.join.table.final && r.supportsFinal ? ' FINAL' : ''
				const rightSql = oj.fromDistinctKey
					? `${cd}.${dk}`
					: this.expr(oj.fkCol)
				outerJoinClauses.push(
					`${keyword} ${this.tableName(oj.join.table)} AS ${tableAlias}${finalSuffix} ON (${tableAlias}.${r.quote(oj.targetKeyCol)} = ${rightSql})`
				)
			}
		}

		for (let i = 0; i < select.length; i++) {
			if (!groupedIndexSet.has(i) || outerGroupExprs.has(i)) continue
			const item = select[i] as SelectItem
			outerGroupExprs.set(i, renderSelectNode(item.node, i))
		}

		const outerJoinTail =
			outerJoinClauses.length > 0 ? ` ${outerJoinClauses.join(' ')}` : ''

		if (hasGroupingSets && statement.groupingSets) {
			const gid = r.quote(GROUPING_MASK_ALIAS)
			const perSet = statement.perGroupingSetLimit
			const formatInline = !perSet && deferredBuckets.size > 0
			const format = r.formatTimeBucket

			const indexes = [...groupedIndexSet]
			const outerCols: string[] = []
			let groupingMaskExpr: string | null = null
			if (indexes.length > 0) {
				const groupedRaw = indexes.map(
					(index) => outerGroupExprs.get(index) as string
				)
				const mask =
					r.groupingMask?.(groupedRaw) ?? `GROUPING(${groupedRaw.join(', ')})`
				groupingMaskExpr = mask
				outerCols.push(`${mask} AS ${gid}`)
			}

			for (let i = 0; i < select.length; i++) {
				const item = select[i] as SelectItem
				const col = r.quote(item.alias)
				if (groupedIndexSet.has(i)) {
					const rawExpr = outerGroupExprs.get(i) as string
					const unit = deferredBuckets.get(i)
					outerCols.push(
						formatInline && unit && format
							? `${format(unit, rawExpr)} AS ${col}`
							: `${rawExpr} AS ${col}`
					)
				} else {
					outerCols.push(`${outerMeasureExprs.get(i)} AS ${col}`)
				}
			}
			for (const { bm, bmCol } of compiledBitmasks) {
				outerCols.push(renderBitmaskOuterCol(bm, bmCol, groupingMaskExpr))
			}

			const sets = statement.groupingSets.map(
				(set) =>
					`(${set.map((index) => outerGroupExprs.get(index)).join(', ')})`
			)
			let lines = [
				`SELECT ${outerCols.join(', ')}`,
				'FROM (',
				...innerLines,
				`) AS ${cd}${outerJoinTail}`,
				`GROUP BY GROUPING SETS (${sets.join(', ')})`
			]

			if (perSet && indexes.length > 0) {
				const cap = Math.trunc(perSet.limit)
				const order = perSet.orderBy.map((t) => orderTerm(t))
				const [gs, lim, rn] = ['_gs', '_lim', '__rn'].map((name) =>
					r.quote(name)
				)
				const outer = [`${lim}.${gid}`]
				for (let i = 0; i < select.length; i++) {
					const item = select[i] as SelectItem
					const col = r.quote(item.alias)
					const unit = deferredBuckets.get(i)
					outer.push(
						unit && format
							? `${format(unit, `${lim}.${col}`)} AS ${col}`
							: `${lim}.${col}`
					)
				}
				for (const { bm } of compiledBitmasks) {
					outer.push(`${lim}.${r.quote(bm.alias)}`)
				}
				const partOrder =
					order.length > 0
						? ` ORDER BY ${order.map((o) => `${gs}.${o}`).join(', ')}`
						: ''
				lines = [
					`SELECT ${outer.join(', ')}`,
					'FROM (',
					`SELECT ${gs}.*, row_number() OVER (PARTITION BY ${gs}.${gid}${partOrder}) AS ${rn}`,
					'FROM (',
					...lines,
					`) AS ${gs}`,
					`) AS ${lim}`,
					`WHERE ${lim}.${rn} <= ${cap}`
				]
			} else {
				if (statement.orderBy.length > 0) {
					lines.push(
						`ORDER BY ${statement.orderBy
							.map((t) =>
								deferredBuckets.has(t.index) && !outerOnlyGroups.has(t.index)
									? orderTerm(t, cd)
									: orderTerm(t)
							)
							.join(', ')}`
					)
				}
				if (statement.limit !== null) {
					lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
				}
				const offset = statement.offset ?? 0
				if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
			}
			return lines
		}

		const outerCols: string[] = []
		const outerGroupList: string[] = []
		for (let i = 0; i < select.length; i++) {
			const item = select[i] as SelectItem
			const col = r.quote(item.alias)
			if (groupedIndexSet.has(i)) {
				const rawExpr = outerGroupExprs.get(i) as string
				outerGroupList.push(rawExpr)
				const unit = deferredBuckets.get(i)
				outerCols.push(
					unit && r.formatTimeBucket
						? `${r.formatTimeBucket(unit, rawExpr)} AS ${col}`
						: `${rawExpr} AS ${col}`
				)
			} else {
				outerCols.push(`${outerMeasureExprs.get(i)} AS ${col}`)
			}
		}
		for (const { bm, bmCol } of compiledBitmasks) {
			outerCols.push(renderBitmaskOuterCol(bm, bmCol, null))
		}

		const lines = [
			`SELECT ${outerCols.join(', ')}`,
			'FROM (',
			...innerLines,
			`) AS ${cd}${outerJoinTail}`
		]
		if (outerGroupList.length > 0) {
			lines.push(`GROUP BY ${outerGroupList.join(', ')}`)
		}
		if (statement.orderBy.length > 0) {
			lines.push(
				`ORDER BY ${statement.orderBy
					.map((t) =>
						deferredBuckets.has(t.index) && !outerOnlyGroups.has(t.index)
							? orderTerm(t, cd)
							: orderTerm(t)
					)
					.join(', ')}`
			)
		}
		if (statement.limit !== null) {
			lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
		}
		const offset = statement.offset ?? 0
		if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
		return lines
	}

	/**
	 * Builds a reusable inner parallelizable pre-aggregation subquery (`GROUP BY` non-deferred
	 * grouped expressions + parent FKs for any deferred leaf `LEFT JOIN`s) together with the outer
	 * re-aggregation expressions and outer `LEFT JOIN` clauses.
	 */
	private buildTwoStage(
		statement: SelectStatement,
		joins: readonly JoinClause[],
		deferredJoins: readonly DeferredJoin[],
		groupedIndexSet: ReadonlySet<number>,
		innerAliasName: string,
		renderSelectNode: (node: ExprNode, index: number) => string
	): {
		innerAlias: string
		innerLines: string[]
		deferredJoinClauses: string[]
		outerGroupExprs: Map<number, string>
		outerMeasureExprs: Map<number, string>
		outerPivotCols: string[]
	} {
		const r = this.renderer
		const { select, where } = statement
		const innerAlias = r.quote(innerAliasName)
		const deferredTables = new Set(deferredJoins.map((d) => d.join.table))
		const innerJoins = joins.filter((j) => !deferredTables.has(j.table))

		// Assign table aliases for FROM + innerJoins first.
		const innerFrom = this.tableSource(statement.from, innerJoins)

		const innerCols: string[] = []
		const innerGroupPositions: number[] = []
		const outerGroupExprs = new Map<number, string>()

		// Non-deferred grouped select items go into inner GROUP BY.
		for (let i = 0; i < select.length; i++) {
			if (!groupedIndexSet.has(i)) continue
			const item = select[i] as SelectItem
			if (referencesAnyTable(item.node, deferredTables)) continue
			const alias = r.quote(item.alias)
			// On day-grain or DATE columns, group by the raw date/day inside the inner scan so
			// `date_part` runs once per distinct day instead of once per fact row.
			if (
				item.node.kind === 'timePart' &&
				(item.node.dateOnly || item.node.dayGrain)
			) {
				innerCols.push(`${this.expr(item.node.item)} AS ${alias}`)
				innerGroupPositions.push(innerCols.length)
				outerGroupExprs.set(
					i,
					r.timePart(
						item.node.part,
						`${innerAlias}.${alias}`,
						item.node.timezone,
						item.node.dateOnly
					)
				)
				continue
			}
			innerCols.push(`${renderSelectNode(item.node, i)} AS ${alias}`)
			innerGroupPositions.push(innerCols.length)
			outerGroupExprs.set(i, `${innerAlias}.${alias}`)
		}

		// Parent FK columns for deferred leaf LEFT JOINs go into inner GROUP BY (deduplicated).
		const fkAliases = new Map<string, string>()
		const djFkAlias = new Map<DeferredJoin, string>()
		let fkIdx = 0
		for (const dj of deferredJoins) {
			const fkKey = this.expr(dj.fkCol)
			let alias = fkAliases.get(fkKey)
			if (!alias) {
				alias = r.quote(`__fk${fkIdx++}`)
				fkAliases.set(fkKey, alias)
				innerCols.push(`${fkKey} AS ${alias}`)
				innerGroupPositions.push(innerCols.length)
			}
			djFkAlias.set(dj, alias)
		}

		const rewriteOuter = this.outerMeasureRenderer(innerCols, innerAlias)
		const outerMeasureExprs = new Map<number, string>()
		for (let i = 0; i < select.length; i++) {
			if (groupedIndexSet.has(i)) continue
			const item = select[i] as SelectItem
			outerMeasureExprs.set(i, rewriteOuter(item.node))
		}
		const outerPivotCols =
			statement.bucketPivot && r.bucketIndex
				? this.registerTwoStageBucketPivot(
						statement.bucketPivot,
						innerCols,
						innerAlias
					)
				: []

		const innerLines = [`SELECT ${innerCols.join(', ')}`, `FROM ${innerFrom}`]
		if (where.length > 0) {
			innerLines.push(
				`WHERE ${where.map((node) => this.expr(node)).join(' AND ')}`
			)
		}
		innerLines.push(`GROUP BY ${innerGroupPositions.join(', ')}`)

		// Register deferred table aliases and build outer LEFT JOIN clauses before rendering
		// outer group expressions that reference those deferred tables.
		const deferredJoinClauses: string[] = []
		for (const dj of deferredJoins) {
			const tableAlias = this.quotedAlias(dj.join.table)
			const finalSuffix = dj.join.table.final && r.supportsFinal ? ' FINAL' : ''
			const fkAlias = djFkAlias.get(dj) as string
			deferredJoinClauses.push(
				`LEFT JOIN ${this.tableName(dj.join.table)} AS ${tableAlias}${finalSuffix} ON (${tableAlias}.${r.quote(dj.targetKeyCol)} = ${innerAlias}.${fkAlias})`
			)
		}

		for (let i = 0; i < select.length; i++) {
			if (!groupedIndexSet.has(i) || outerGroupExprs.has(i)) continue
			const item = select[i] as SelectItem
			outerGroupExprs.set(i, renderSelectNode(item.node, i))
		}

		return {
			innerAlias,
			innerLines,
			deferredJoinClauses,
			outerGroupExprs,
			outerMeasureExprs,
			outerPivotCols
		}
	}

	private bucketFilterSql(
		bp: BucketPivot,
		timeSql: string,
		bucket: { readonly start: Date | string; readonly end: Date | string }
	): string {
		const startLit = this.param(bucket.start, 'literal', true)
		if (bp.dateOnly && bp.unit === 'day') {
			return `(${timeSql} = ${startLit})`
		}
		const endLit = this.param(bucket.end, 'literal', true)
		return `((${timeSql} >= ${startLit}) AND (${timeSql} < ${endLit}))`
	}

	private renderSingleStageBucketPivot(bp: BucketPivot): string[] {
		const r = this.renderer
		const bucketIndex = r.bucketIndex as NonNullable<SqlRenderer['bucketIndex']>
		const timeSql = this.expr(bp.timeExpr)
		const idxSql = bucketIndex(
			bp.unit,
			timeSql,
			bp.firstBucket,
			bp.timezone,
			bp.dateOnly,
			this.boundsFor(bp.timeExpr)
		)
		const bucketPreds = bp.buckets.map((b) =>
			this.bucketFilterSql(bp, timeSql, b)
		)
		const cols: string[] = [
			`bit_or(1::bigint << (${idxSql})) AS ${r.quote(bp.presenceAlias)}`
		]
		for (const m of bp.measures) {
			const argSql = m.arg ? this.expr(m.arg) : null
			const effWhere = stripRedundantFilter(m.where, this.guaranteedWhere)
			const baseWhereSql = effWhere ? this.expr(effWhere) : null
			const parts = bucketPreds.map((bpSql) => {
				const cond = baseWhereSql ? `(${baseWhereSql} AND ${bpSql})` : bpSql
				const agg = r.aggregate(m.fn, argSql, cond)
				return m.fn === 'count'
					? `(${agg})::text`
					: `coalesce((${agg})::text, '')`
			})
			cols.push(
				`array_to_string(ARRAY[${parts.join(', ')}], ',') AS ${r.quote(m.alias)}`
			)
		}
		return cols
	}

	private registerTwoStageBucketPivot(
		bp: BucketPivot,
		innerCols: string[],
		innerAlias: string
	): string[] {
		const r = this.renderer
		const bucketIndex = r.bucketIndex as NonNullable<SqlRenderer['bucketIndex']>
		const timeSql = this.expr(bp.timeExpr)
		const idxSql = bucketIndex(
			bp.unit,
			timeSql,
			bp.firstBucket,
			bp.timezone,
			bp.dateOnly,
			this.boundsFor(bp.timeExpr)
		)
		const presInner = r.quote('__bp_p')
		innerCols.push(`bit_or(1::bigint << (${idxSql})) AS ${presInner}`)
		const outerCols: string[] = [
			`bit_or(${innerAlias}.${presInner}) AS ${r.quote(bp.presenceAlias)}`
		]
		const bucketPreds = bp.buckets.map((b) =>
			this.bucketFilterSql(bp, timeSql, b)
		)
		for (let mi = 0; mi < bp.measures.length; mi++) {
			const m = bp.measures[mi] as BucketPivot['measures'][number]
			const argSql = m.arg ? this.expr(m.arg) : null
			const effWhere = stripRedundantFilter(m.where, this.guaranteedWhere)
			const baseWhereSql = effWhere ? this.expr(effWhere) : null
			const parts: string[] = []
			for (let k = 0; k < bucketPreds.length; k++) {
				const bpSql = bucketPreds[k] as string
				const cond = baseWhereSql ? `(${baseWhereSql} AND ${bpSql})` : bpSql
				const colAlias = r.quote(`__bp_${mi}_${k}`)
				innerCols.push(`${r.aggregate(m.fn, argSql, cond)} AS ${colAlias}`)
				const ref = `${innerAlias}.${colAlias}`
				if (m.fn === 'count') {
					parts.push(`coalesce(sum(${ref}), 0)::text`)
				} else {
					parts.push(`coalesce((${m.fn}(${ref}))::text, '')`)
				}
			}
			outerCols.push(
				`array_to_string(ARRAY[${parts.join(', ')}], ',') AS ${r.quote(m.alias)}`
			)
		}
		return outerCols
	}

	/**
	 * Renders a multi-set `GROUPING SETS` statement via a parallelizable inner `GROUP BY` on the
	 * finest grain (plus optional deferred to-one `LEFT JOIN`s), rolling up into all requested
	 * grouping sets in the outer query.
	 */
	private renderParallelGroupingSets(
		statement: SelectStatement,
		joins: readonly JoinClause[],
		deferredJoins: readonly DeferredJoin[],
		groupedIndexSet: ReadonlySet<number>,
		renderSelectNode: (node: ExprNode, index: number) => string,
		deferredBuckets: Map<number, TimeBucketUnit>,
		orderTerm: RenderOrderTerm
	): string[] {
		const r = this.renderer
		const { select } = statement
		const groupingSets =
			statement.groupingSets as readonly (readonly number[])[]
		const gid = r.quote(GROUPING_MASK_ALIAS)
		const stage = this.buildTwoStage(
			statement,
			joins,
			deferredJoins,
			groupedIndexSet,
			'_gs_in',
			renderSelectNode
		)
		const perSet = statement.perGroupingSetLimit
		const formatInline = !perSet && deferredBuckets.size > 0
		const format = r.formatTimeBucket

		const indexes = [...groupedIndexSet]
		const groupedRaw = indexes.map(
			(index) => stage.outerGroupExprs.get(index) as string
		)
		const mask =
			r.groupingMask?.(groupedRaw) ?? `GROUPING(${groupedRaw.join(', ')})`
		const outerCols: string[] = [`${mask} AS ${gid}`]

		for (let i = 0; i < select.length; i++) {
			const item = select[i] as SelectItem
			const col = r.quote(item.alias)
			if (groupedIndexSet.has(i)) {
				const rawExpr = stage.outerGroupExprs.get(i) as string
				const unit = deferredBuckets.get(i)
				outerCols.push(
					formatInline && unit && format
						? `${format(unit, rawExpr)} AS ${col}`
						: `${rawExpr} AS ${col}`
				)
			} else {
				outerCols.push(`${stage.outerMeasureExprs.get(i)} AS ${col}`)
			}
		}

		const sets = groupingSets.map(
			(set) =>
				`(${set.map((index) => stage.outerGroupExprs.get(index)).join(', ')})`
		)
		const fromTail =
			stage.deferredJoinClauses.length > 0
				? ` ${stage.deferredJoinClauses.join(' ')}`
				: ''
		// Only bound `_gs_in` with LIMIT 20001 when EVERY inner GROUP BY column is a calendar-
		// bounded time bucket (no deferred FK joins, no raw timePart/enum widening) so truncation
		// is mathematically impossible while Postgres still unlocks parallel scans over expressions.
		const pureCalendarInner =
			Boolean(statement.parallelGroupingSets) &&
			!perSet &&
			stage.deferredJoinClauses.length === 0 &&
			deferredBuckets.size > 0 &&
			groupedIndexSet.size === deferredBuckets.size
		const innerLines = pureCalendarInner
			? [...stage.innerLines, 'LIMIT 20001']
			: stage.innerLines
		let lines = [
			`SELECT ${outerCols.join(', ')}`,
			'FROM (',
			...innerLines,
			`) AS ${stage.innerAlias}${fromTail}`,
			`GROUP BY GROUPING SETS (${sets.join(', ')})`
		]

		if (perSet) {
			const cap = Math.trunc(perSet.limit)
			const order = perSet.orderBy.map((t) => orderTerm(t))
			const [gs, lim, rn] = ['_gs', '_lim', '__rn'].map((name) => r.quote(name))
			const outer = [`${lim}.${gid}`]
			for (let i = 0; i < select.length; i++) {
				const item = select[i] as SelectItem
				const col = r.quote(item.alias)
				const unit = deferredBuckets.get(i)
				outer.push(
					unit && format
						? `${format(unit, `${lim}.${col}`)} AS ${col}`
						: `${lim}.${col}`
				)
			}
			const partOrder =
				order.length > 0
					? ` ORDER BY ${order.map((o) => `${gs}.${o}`).join(', ')}`
					: ''
			lines = [
				`SELECT ${outer.join(', ')}`,
				'FROM (',
				`SELECT ${gs}.*, row_number() OVER (PARTITION BY ${gs}.${gid}${partOrder}) AS ${rn}`,
				'FROM (',
				...lines,
				`) AS ${gs}`,
				`) AS ${lim}`,
				`WHERE ${lim}.${rn} <= ${cap}`
			]
		} else {
			if (statement.orderBy.length > 0) {
				lines.push(
					`ORDER BY ${statement.orderBy.map((t) => orderTerm(t)).join(', ')}`
				)
			}
			if (statement.limit !== null) {
				lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
			}
			const offset = statement.offset ?? 0
			if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
		}
		return lines
	}

	/**
	 * Renders a single-period grouped statement with deferred to-one leaf `LEFT JOIN`s so the fact
	 * table aggregates in parallel by parent FK before joining dimension labels.
	 */
	private renderDeferredGrouped(
		statement: SelectStatement,
		joins: readonly JoinClause[],
		deferredJoins: readonly DeferredJoin[],
		groupedIndexSet: ReadonlySet<number>,
		renderSelectNode: (node: ExprNode, index: number) => string,
		deferredBuckets: Map<number, TimeBucketUnit>,
		orderTerm: RenderOrderTerm
	): string[] {
		const r = this.renderer
		const { select } = statement
		const stage = this.buildTwoStage(
			statement,
			joins,
			deferredJoins,
			groupedIndexSet,
			'_pre',
			renderSelectNode
		)
		const outerCols = [
			...select.map((item, i) => {
				const col = r.quote(item.alias)
				const expr = groupedIndexSet.has(i)
					? (stage.outerGroupExprs.get(i) as string)
					: (stage.outerMeasureExprs.get(i) as string)
				return `${expr} AS ${col}`
			}),
			...stage.outerPivotCols
		]
		const refs = statement.groupBy.map((index) => index + 1)
		let lines = [
			`SELECT ${outerCols.join(', ')}`,
			'FROM (',
			...stage.innerLines,
			`) AS ${stage.innerAlias} ${stage.deferredJoinClauses.join(' ')}`,
			`GROUP BY ${refs.join(', ')}`
		]

		const offset = statement.offset ?? 0
		if (deferredBuckets.size > 0 && r.formatTimeBucket) {
			const format = r.formatTimeBucket
			const b = r.quote('_b')
			const hasLimit = statement.limit !== null || offset > 0
			if (hasLimit && statement.orderBy.length > 0) {
				lines.push(
					`ORDER BY ${statement.orderBy.map((t) => orderTerm(t)).join(', ')}`
				)
			}
			if (statement.limit !== null) {
				lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
			}
			if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
			const formatted = select.map((item, i) => {
				const col = r.quote(item.alias)
				const unit = deferredBuckets.get(i)
				return unit ? `${format(unit, `${b}.${col}`)} AS ${col}` : `${b}.${col}`
			})
			lines = [
				`SELECT ${formatted.join(', ')}`,
				'FROM (',
				...lines,
				`) AS ${b}`
			]
			if (statement.orderBy.length > 0) {
				lines.push(
					`ORDER BY ${statement.orderBy.map((t) => orderTerm(t, b)).join(', ')}`
				)
			}
		} else {
			if (statement.orderBy.length > 0) {
				lines.push(
					`ORDER BY ${statement.orderBy.map((t) => orderTerm(t)).join(', ')}`
				)
			}
			if (statement.limit !== null) {
				lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
			}
			if (offset > 0) lines.push(`OFFSET ${Math.trunc(offset)}`)
		}
		return lines
	}

	/**
	 * Renders an adjacent grouped comparison (+ optional additive grand totals) as one materialized
	 * CTE scan followed by `UNION ALL` branches for current top-N (`__part = 0`), previous top-N
	 * (`__part = 1`), and optional grand totals (`__part = 2, 3`).
	 */
	private renderComparisonUnion(
		statement: SelectStatement,
		spec: NonNullable<SelectStatement['comparisonUnion']>,
		joins: readonly JoinClause[],
		deferredJoins: readonly DeferredJoin[],
		groupedIndexSet: ReadonlySet<number>,
		renderSelectNode: (node: ExprNode, index: number) => string,
		deferredBuckets: Map<number, TimeBucketUnit>,
		orderTerm: RenderOrderTerm
	): string[] {
		const r = this.renderer
		const { select, where } = statement
		const cmp = r.quote('_cmp')
		const part = r.quote(COMPARISON_PART_ALIAS)
		const ctes: string[] = []

		if (deferredJoins.length > 0) {
			const stage = this.buildTwoStage(
				statement,
				joins,
				deferredJoins,
				groupedIndexSet,
				'_pre',
				renderSelectNode
			)
			const cmpCols = select.map((item, i) => {
				const col = r.quote(item.alias)
				const expr = groupedIndexSet.has(i)
					? (stage.outerGroupExprs.get(i) as string)
					: (stage.outerMeasureExprs.get(i) as string)
				return `${expr} AS ${col}`
			})
			const refs = statement.groupBy.map((index) => index + 1)
			ctes.push(`${stage.innerAlias} AS (\n${stage.innerLines.join('\n')}\n)`)
			ctes.push(
				`${cmp} AS MATERIALIZED (\nSELECT ${cmpCols.join(', ')}\nFROM ${stage.innerAlias} ${stage.deferredJoinClauses.join(' ')}\nGROUP BY ${refs.join(', ')}\n)`
			)
		} else {
			const exprs = select.map((item, i) => renderSelectNode(item.node, i))
			const cmpCols = select.map(
				(item, i) => `${exprs[i]} AS ${r.quote(item.alias)}`
			)
			const refs = statement.groupBy.map((index) => index + 1)
			const cmpLines = [
				`SELECT ${cmpCols.join(', ')}`,
				`FROM ${this.tableSource(statement.from, joins)}`
			]
			if (where.length > 0) {
				cmpLines.push(
					`WHERE ${where.map((node) => this.expr(node)).join(' AND ')}`
				)
			}
			cmpLines.push(`GROUP BY ${refs.join(', ')}`)
			ctes.push(`${cmp} AS MATERIALIZED (\n${cmpLines.join('\n')}\n)`)
		}

		const format = r.formatTimeBucket
		const groupOut = spec.groupIndexes.map((gi) => {
			const item = select[gi] as SelectItem
			const col = r.quote(item.alias)
			const unit = deferredBuckets.get(gi)
			return unit && format
				? `${format(unit, `${cmp}.${col}`)} AS ${col}`
				: `${cmp}.${col}`
		})
		const currCountCol = `${cmp}.${r.quote((select[spec.currentCountIndex] as SelectItem).alias)}`
		const prevCountCol = `${cmp}.${r.quote((select[spec.previousCountIndex] as SelectItem).alias)}`
		const cap = Math.trunc(spec.limit)

		const currMeasures = spec.measurePairs.map((p) => {
			const alias = r.quote((select[p.currentIndex] as SelectItem).alias)
			return `${cmp}.${alias}`
		})
		const prevMeasures = spec.measurePairs.map((p) => {
			const currAlias = r.quote((select[p.currentIndex] as SelectItem).alias)
			const prevAlias = r.quote((select[p.previousIndex] as SelectItem).alias)
			return `${cmp}.${prevAlias} AS ${currAlias}`
		})

		const currOrder =
			spec.currentOrderBy.length > 0
				? ` ORDER BY ${spec.currentOrderBy.map((t) => orderTerm(t, cmp)).join(', ')}`
				: ''
		const prevOrder =
			spec.previousOrderBy.length > 0
				? ` ORDER BY ${spec.previousOrderBy.map((t) => orderTerm(t, cmp)).join(', ')}`
				: ''

		const branches = [
			`(SELECT 0 AS ${part}, ${[...groupOut, ...currMeasures].join(', ')} FROM ${cmp} WHERE ${currCountCol} > 0${currOrder} LIMIT ${cap})`,
			`(SELECT 1 AS ${part}, ${[...groupOut, ...prevMeasures].join(', ')} FROM ${cmp} WHERE ${prevCountCol} > 0${prevOrder} LIMIT ${cap})`
		]

		if (spec.includeTotals) {
			const nullGroups = spec.groupIndexes.map((gi) => {
				const alias = r.quote((select[gi] as SelectItem).alias)
				return `NULL AS ${alias}`
			})
			const reagg = (
				rollup: 'count' | 'sum' | 'min' | 'max' | 'null',
				src: string,
				outAlias: string
			) => {
				switch (rollup) {
					case 'count':
						return `coalesce(sum(${src}), 0) AS ${outAlias}`
					case 'sum':
						return `sum(${src}) AS ${outAlias}`
					case 'min':
						return `min(${src}) AS ${outAlias}`
					case 'max':
						return `max(${src}) AS ${outAlias}`
					case 'null':
						return `NULL AS ${outAlias}`
				}
			}
			const currTotals = spec.measurePairs.map((p) => {
				const alias = r.quote((select[p.currentIndex] as SelectItem).alias)
				return reagg(p.rollup, `${cmp}.${alias}`, alias)
			})
			const prevTotals = spec.measurePairs.map((p) => {
				const currAlias = r.quote((select[p.currentIndex] as SelectItem).alias)
				const prevAlias = r.quote((select[p.previousIndex] as SelectItem).alias)
				return reagg(p.rollup, `${cmp}.${prevAlias}`, currAlias)
			})
			branches.push(
				`(SELECT 2 AS ${part}, ${[...nullGroups, ...currTotals].join(', ')} FROM ${cmp} WHERE ${currCountCol} > 0)`,
				`(SELECT 3 AS ${part}, ${[...nullGroups, ...prevTotals].join(', ')} FROM ${cmp} WHERE ${prevCountCol} > 0)`
			)
		}

		return [`WITH ${ctes.join(',\n')}`, branches.join('\nUNION ALL\n')]
	}

	private quotedAlias(ref: TableRef): string {
		const existing = this.quotedAliases.get(ref)
		if (existing) return existing

		const base = ref.alias ?? ref.name
		let alias = base
		for (let n = 2; this.usedAliases.has(alias); n++) alias = `${base}_${n}`

		this.usedAliases.add(alias)
		const quoted = this.renderer.quote(alias)
		this.quotedAliases.set(ref, quoted)
		return quoted
	}

	private tableName(ref: TableRef): string {
		const q = this.renderer.quote
		return ref.schema ? `${q(ref.schema)}.${q(ref.name)}` : q(ref.name)
	}

	private tableSource(root: TableRef, joins: readonly JoinClause[]): string {
		const finalOf = (ref: TableRef) =>
			ref.final && this.renderer.supportsFinal ? ' FINAL' : ''
		const parts = [
			`${this.tableName(root)} AS ${this.quotedAlias(root)}${finalOf(root)}`
		]

		for (const join of joins) {
			const keyword = join.type === 'left' ? 'LEFT JOIN' : 'INNER JOIN'
			const source = `${this.tableName(join.table)} AS ${this.quotedAlias(join.table)}${finalOf(join.table)}`
			parts.push(`${keyword} ${source} ON ${this.expr(join.on)}`)
		}

		return parts.join(' ')
	}

	/**
	 * `SELECT 1 FROM <table and its joins> WHERE <where>`. The FROM is rendered first so table
	 * aliases are assigned in reading order.
	 */
	private existsSubquery(table: TableRef, where: ExprNode): string {
		const from = this.tableSource(
			table,
			collectJoins([where], table, [], [where])
		)

		return `SELECT 1 FROM ${from} WHERE ${this.expr(where)}`
	}

	private param(
		value: ParamValue,
		stringContext = 'literal',
		inline?: boolean
	): string {
		if (inline) {
			const rendered = this.renderer.param(value, this.values.length + 1, true)
			if ('literal' in rendered) return rendered.literal
		}
		// Dates, booleans, numbers and nulls share a single SQL type across positions.
		// Strings are scoped by column context so Postgres never conflates an enum column
		// parameter with a plain text literal.
		const dedupeKey =
			value === null
				? 'null'
				: value instanceof Date
					? `date:${value.getTime()}`
					: typeof value === 'string'
						? `str:${stringContext}:${value}`
						: typeof value === 'boolean'
							? `bool:${value}`
							: `num:${Number.isSafeInteger(value) ? 'i' : 'f'}:${Object.is(value, -0) ? '0' : value}`

		const existing = this.paramPlaceholders.get(dedupeKey)
		if (existing !== undefined) return existing

		const rendered = this.renderer.param(value, this.values.length + 1, inline)
		if ('literal' in rendered) return rendered.literal
		this.values.push(rendered.value)
		this.paramPlaceholders.set(dedupeKey, rendered.placeholder)

		return rendered.placeholder
	}

	private columnContext(node: ExprNode): string {
		if (node.kind === 'column') {
			return `${this.quotedAlias(node.table)}.${node.column}`
		}
		return 'literal'
	}

	private collectColumnTimeBounds(where: readonly ExprNode[]): void {
		const raw = new Map<string, { startMs: number; endMs: number }>()
		const visit = (node: ExprNode): void => {
			if (node.kind === 'logical' && node.op === 'and') {
				for (const item of node.items) visit(item)
				return
			}
			if (
				node.kind !== 'compare' ||
				node.left.kind !== 'column' ||
				node.right.kind !== 'param' ||
				!(node.right.value instanceof Date)
			) {
				return
			}
			const ms = node.right.value.getTime()
			const key = `${canonicalJson(node.left.table)}.${node.left.column}`
			let entry = raw.get(key)
			if (!entry) {
				entry = { startMs: -Infinity, endMs: Infinity }
				raw.set(key, entry)
			}
			if (node.op === '>=' || node.op === '>') {
				if (ms > entry.startMs) entry.startMs = ms
			} else if (node.op === '<') {
				if (ms < entry.endMs) entry.endMs = ms
			} else if (node.op === '<=') {
				if (ms + 1 < entry.endMs) entry.endMs = ms + 1
			}
		}
		for (const node of where) visit(node)
		const MAX_SPAN_MS = 800 * 86_400_000
		for (const [key, { startMs, endMs }] of raw) {
			if (
				Number.isFinite(startMs) &&
				Number.isFinite(endMs) &&
				endMs > startMs &&
				endMs - startMs <= MAX_SPAN_MS
			) {
				this.columnTimeBounds.set(key, {
					start: new Date(startMs),
					end: new Date(endMs)
				})
			}
		}
	}

	private boundsFor(
		node: ExprNode
	): { readonly start: Date; readonly end: Date } | undefined {
		if (node.kind !== 'column' || this.columnTimeBounds.size === 0) {
			return undefined
		}
		return this.columnTimeBounds.get(
			`${canonicalJson(node.table)}.${node.column}`
		)
	}

	private expr(node: ExprNode, stringContext = 'literal'): string {
		const r = this.renderer

		switch (node.kind) {
			case 'column':
				return `${this.quotedAlias(node.table)}.${r.quote(node.column)}`
			case 'param':
				return this.param(node.value, stringContext, node.inline)
			case 'minutesAgo':
				return this.param(new Date(this.now.getTime() - node.minutes * 60_000))
			case 'compare': {
				const leftCtx = this.columnContext(node.right)
				const rightCtx = this.columnContext(node.left)
				return `(${this.expr(node.left, leftCtx)} ${node.op} ${this.expr(node.right, rightCtx)})`
			}
			case 'logical': {
				if (node.items.length === 0)
					return node.op === 'and' ? '(1 = 1)' : '(1 = 0)'
				const joiner = node.op === 'and' ? ' AND ' : ' OR '
				return `(${node.items.map((item) => this.expr(item)).join(joiner)})`
			}
			case 'not':
				return `(NOT ${this.expr(node.item)})`
			case 'isNull':
				return `(${this.expr(node.item)} IS ${node.negated ? 'NOT ' : ''}NULL)`
			case 'in': {
				if (node.values.length === 0)
					return node.negated ? '(1 = 1)' : '(1 = 0)'
				const ctx = this.columnContext(node.item)
				const itemSql = this.expr(node.item)
				if (r.inList) {
					const raw = extractUniformPrimitives(node.values)
					if (raw) {
						const compact = r.inList(
							itemSql,
							raw,
							node.negated,
							(v) => this.param(v, `array:${ctx}`),
							(v) => this.param(v, ctx)
						)
						if (compact !== null) return compact
					}
				}
				const values = node.values
					.map((value) => this.expr(value, ctx))
					.join(', ')
				return `(${itemSql} ${node.negated ? 'NOT IN' : 'IN'} (${values}))`
			}
			case 'case': {
				const branches = node.branches
					.map(
						(branch) =>
							`WHEN ${this.expr(branch.when)} THEN ${this.expr(branch.result)}`
					)
					.join(' ')
				const otherwise = node.otherwise
					? ` ELSE ${this.expr(node.otherwise)}`
					: ''
				return `(CASE ${branches}${otherwise} END)`
			}
			case 'exists': {
				const body = this.existsSubquery(node.table, node.where)
				return `(${node.negated ? 'NOT ' : ''}EXISTS (${body}))`
			}
			case 'coalesce':
				return `coalesce(${node.items.map((item) => this.expr(item)).join(', ')})`
			case 'arithmetic': {
				const left = this.expr(node.left)
				const right = this.expr(node.right)
				if (node.op === '/') return r.divide(left, right)
				return `(${left} ${node.op} ${right})`
			}
			case 'lower':
				return `lower(${this.expr(node.item)})`
			case 'toText':
				return r.toText(this.expr(node.item))
			case 'aggregate': {
				const effectiveWhere = stripRedundantFilter(
					node.where,
					this.guaranteedWhere
				)
				const arg = node.arg ? this.expr(node.arg) : null
				const where = effectiveWhere ? this.expr(effectiveWhere) : null
				return node.maxKeys !== undefined && arg !== null
					? this.distinctKeys(arg, where, node.maxKeys, false)
					: r.aggregate(node.fn, arg, where, node.percentile)
			}
			case 'duration': {
				if (!r.duration) {
					throw new CompileError(
						`Dialect ${r.name} does not support duration() expressions`
					)
				}
				return r.duration(this.expr(node.end), this.expr(node.start), node.unit)
			}
			case 'like': {
				const item = this.expr(node.item)
				const pattern = this.param(node.pattern)
				if (r.like) return r.like(item, pattern, node.caseInsensitive)
				return node.caseInsensitive
					? `(lower(${item}) LIKE lower(${pattern}))`
					: `(${item} LIKE ${pattern})`
			}
			case 'jsonField': {
				if (!r.jsonField) {
					throw new CompileError(
						`Dialect ${r.name} does not support JSON field extraction`
					)
				}
				return r.jsonField(this.expr(node.item), node.path, node.type)
			}
			case 'arrayOp': {
				if (!r.arrayOp) {
					throw new CompileError(
						`Dialect ${r.name} does not support array column predicates`
					)
				}
				const ctx = this.columnContext(node.item)
				const item = this.expr(node.item)
				const values = node.values.map((v) =>
					v.kind === 'param' ? this.param(v.value, ctx) : this.expr(v)
				)
				return r.arrayOp(node.op, item, values)
			}
			case 'timeBucket':
				return r.timeBucket(
					node.unit,
					this.expr(node.item),
					node.timezone,
					node.dateOnly,
					this.boundsFor(node.item)
				)
			case 'timePart':
				return r.timePart(
					node.part,
					this.expr(node.item),
					node.timezone,
					node.dateOnly,
					this.boundsFor(node.item)
				)
		}
	}
}

/**
 * Returns the set of proven to-one joined tables (from `deferrableJoins`) functionally
 * determined by `distinctArg` (directly on its FK/PK or transitively through child to-one joins).
 */
export function distinctDependentTableSet(
	joins: readonly JoinClause[],
	deferrableJoins: readonly TableRef[],
	distinctArg: ExprNode
): Set<TableRef> {
	if (
		distinctArg.kind !== 'column' ||
		joins.length === 0 ||
		deferrableJoins.length === 0
	) {
		return new Set()
	}
	const allowed = new Set(deferrableJoins)
	type ParsedToOne = {
		readonly join: JoinClause
		readonly parent: TableRef
		readonly targetKeyCol: string
		readonly fkCol: {
			readonly kind: 'column'
			readonly table: TableRef
			readonly column: string
		}
	}
	const parsed: ParsedToOne[] = []
	for (const join of joins) {
		if (!allowed.has(join.table) || !join.table.join) continue
		const parent = join.table.join.parent
		const on = join.on
		if (on.kind !== 'compare' || on.op !== '=') continue
		if (
			on.left.kind === 'column' &&
			on.left.table === join.table &&
			on.right.kind === 'column' &&
			on.right.table === parent
		) {
			parsed.push({
				join,
				parent,
				targetKeyCol: on.left.column,
				fkCol: on.right
			})
		} else if (
			on.right.kind === 'column' &&
			on.right.table === join.table &&
			on.left.kind === 'column' &&
			on.left.table === parent
		) {
			parsed.push({
				join,
				parent,
				targetKeyCol: on.right.column,
				fkCol: on.left
			})
		}
	}
	const determined = new Set<TableRef>()
	for (const item of parsed) {
		const matchesFk =
			item.fkCol.table === distinctArg.table &&
			item.fkCol.column === distinctArg.column
		const matchesTarget =
			item.join.table === distinctArg.table &&
			item.targetKeyCol === distinctArg.column
		if (matchesFk || matchesTarget) determined.add(item.join.table)
	}
	let changed = determined.size > 0
	while (changed) {
		changed = false
		for (const item of parsed) {
			if (determined.has(item.join.table) || !determined.has(item.parent)) {
				continue
			}
			determined.add(item.join.table)
			changed = true
		}
	}
	return determined
}

type DistinctOuterJoin = {
	readonly join: JoinClause
	readonly targetKeyCol: string
	readonly fkCol: ExprNode
	readonly fromDistinctKey: boolean
}

/**
 * Finds proven to-one joins (listed in `statement.deferrableJoins`) functionally determined by
 * `distinctArg` so their grouped expressions move to the outer query of a 2-stage distinct
 * aggregate. Grouping the inner scan on fewer columns (often just the distinct key) gives
 * Postgres exact cardinality estimates and unlocks parallel scans.
 */
function findDistinctDependentJoins(
	statement: SelectStatement,
	joins: readonly JoinClause[],
	groupedIndexSet: ReadonlySet<number>,
	distinctArg: ExprNode
): {
	innerJoins: JoinClause[]
	outerJoins: DistinctOuterJoin[]
	outerOnlyGroups: Set<number>
} | null {
	if (distinctArg.kind !== 'column' || joins.length === 0) return null
	const allowed = new Set(statement.deferrableJoins ?? [])
	if (allowed.size === 0) return null

	type ParsedToOne = {
		readonly join: JoinClause
		readonly parent: TableRef
		readonly targetKeyCol: string
		readonly fkCol: {
			readonly kind: 'column'
			readonly table: TableRef
			readonly column: string
		}
	}
	const parsed: ParsedToOne[] = []
	for (const join of joins) {
		if (!allowed.has(join.table) || !join.table.join) continue
		const parent = join.table.join.parent
		const on = join.on
		if (on.kind !== 'compare' || on.op !== '=') continue
		if (
			on.left.kind === 'column' &&
			on.left.table === join.table &&
			on.right.kind === 'column' &&
			on.right.table === parent
		) {
			parsed.push({
				join,
				parent,
				targetKeyCol: on.left.column,
				fkCol: on.right
			})
		} else if (
			on.right.kind === 'column' &&
			on.right.table === join.table &&
			on.left.kind === 'column' &&
			on.left.table === parent
		) {
			parsed.push({
				join,
				parent,
				targetKeyCol: on.right.column,
				fkCol: on.left
			})
		}
	}
	if (parsed.length === 0) return null

	const fdMap = new Map<TableRef, DistinctOuterJoin>()
	// Seed with tables whose unique key directly equals `distinctArg` (either via parent FK or own PK).
	for (const item of parsed) {
		const matchesFk =
			item.fkCol.table === distinctArg.table &&
			item.fkCol.column === distinctArg.column
		const matchesTarget =
			item.join.table === distinctArg.table &&
			item.targetKeyCol === distinctArg.column
		if (matchesFk || matchesTarget) {
			fdMap.set(item.join.table, {
				join: item.join,
				targetKeyCol: item.targetKeyCol,
				fkCol: item.fkCol,
				fromDistinctKey: true
			})
		}
	}
	if (fdMap.size === 0) return null

	// Transitively include to-one children of already-determined tables (e.g. Unit -> Organization).
	let changed = true
	while (changed) {
		changed = false
		for (const item of parsed) {
			if (fdMap.has(item.join.table) || !fdMap.has(item.parent)) continue
			fdMap.set(item.join.table, {
				join: item.join,
				targetKeyCol: item.targetKeyCol,
				fkCol: item.fkCol,
				fromDistinctKey: false
			})
			changed = true
		}
	}

	const fdTables = new Set(fdMap.keys())
	const outerOnlyGroups = new Set<number>()
	const outerNeededTables = new Set<TableRef>()
	for (let i = 0; i < statement.select.length; i++) {
		if (!groupedIndexSet.has(i)) continue
		const item = statement.select[i]
		if (!item) continue
		let hasFdCol = false
		let allFd = true
		const referenced = new Set<TableRef>()
		walk(item.node, (inner) => {
			if (inner.kind === 'exists') {
				allFd = false
				return
			}
			if (inner.kind !== 'column') return
			if (fdTables.has(inner.table)) {
				hasFdCol = true
				referenced.add(inner.table)
			} else {
				allFd = false
			}
		})
		if (hasFdCol && allFd) {
			outerOnlyGroups.add(i)
			for (const t of referenced) outerNeededTables.add(t)
		}
	}
	if (outerOnlyGroups.size === 0) return null

	// Include transitive fd ancestors needed to join every outer-referenced table from `__dk`.
	for (const table of [...outerNeededTables]) {
		let cur: TableRef | undefined = table
		while (cur) {
			const entry = fdMap.get(cur)
			if (!entry || entry.fromDistinctKey) break
			const parent = entry.join.table.join?.parent
			if (parent && fdMap.has(parent)) {
				outerNeededTables.add(parent)
				cur = parent
			} else {
				break
			}
		}
	}

	const outerJoins: DistinctOuterJoin[] = []
	for (const join of joins) {
		if (!outerNeededTables.has(join.table)) continue
		const entry = fdMap.get(join.table)
		if (entry) outerJoins.push(entry)
	}

	// Determine which joins must remain in the inner query: every INNER JOIN, every join referenced
	// by WHERE / non-grouped select items / non-deferred grouped items / distinctArg, plus ancestors.
	const innerNeededTables = new Set<TableRef>()
	const markReferenced = (node: ExprNode) => {
		walk(node, (inner) => {
			if (inner.kind === 'column') innerNeededTables.add(inner.table)
		})
	}
	markReferenced(distinctArg)
	for (const w of statement.where) markReferenced(w)
	for (let i = 0; i < statement.select.length; i++) {
		if (outerOnlyGroups.has(i)) continue
		const item = statement.select[i]
		if (item) markReferenced(item.node)
	}
	if (statement.bucketBitmasks) {
		for (const bm of statement.bucketBitmasks) {
			markReferenced(bm.timeExpr)
			if (bm.where) markReferenced(bm.where)
		}
	}
	for (const join of joins) {
		if (join.type === 'inner') innerNeededTables.add(join.table)
	}
	// Close over join dependencies (parent and ON references).
	let innerChanged = true
	while (innerChanged) {
		innerChanged = false
		for (const join of joins) {
			if (!innerNeededTables.has(join.table)) continue
			const beforeSize = innerNeededTables.size
			if (join.table.join?.parent) {
				innerNeededTables.add(join.table.join.parent)
			}
			markReferenced(join.on)
			if (innerNeededTables.size > beforeSize) innerChanged = true
		}
	}

	const innerJoins = joins.filter((join) => innerNeededTables.has(join.table))
	return { innerJoins, outerJoins, outerOnlyGroups }
}

/**
 * Canonical key for a predicate conjunct, normalizing single-element `IN` / `NOT IN` to `=` / `<>`
 * so query filters (`in(col, [v])`) match measure `where` predicates (`eq(col, v)`).
 */
export function canonicalPredicateKey(node: ExprNode): string {
	if (node.kind === 'in' && node.values.length === 1) {
		const only = node.values[0] as ExprNode
		return canonicalJson({
			kind: 'compare',
			op: node.negated ? '<>' : '=',
			left: node.item,
			right: only
		})
	}
	return canonicalJson(node)
}

/**
 * Extracts top-level `AND` conjuncts (without `EXISTS`) that appear in EVERY aggregate's `where`
 * clause across an ungrouped `select` list. Hoisting them into `WHERE` preserves exact ungrouped
 * semantics (a 0-row ungrouped aggregate still returns 1 row with NULL/0) while enabling index use.
 */
function collectCommonAggregateFilters(
	select: readonly SelectItem[]
): ExprNode[] {
	let common: Map<string, ExprNode> | null = null
	let sawAggregate = false
	for (const item of select) {
		walk(item.node, (node) => {
			if (node.kind !== 'aggregate') return
			sawAggregate = true
			if (!node.where) {
				common = new Map()
				return
			}
			const mine = new Map<string, ExprNode>()
			for (const c of flattenAndConjuncts([node.where])) {
				if (hasExists(c)) continue
				mine.set(canonicalPredicateKey(c), c)
			}
			if (common === null) {
				common = mine
			} else {
				for (const key of [...common.keys()]) {
					if (!mine.has(key)) common.delete(key)
				}
			}
		})
	}
	if (
		!sawAggregate ||
		!common ||
		(common as Map<string, ExprNode>).size === 0
	) {
		return []
	}
	return [...(common as Map<string, ExprNode>).values()]
}

function appendUniqueWhere(
	base: readonly ExprNode[],
	extra: readonly ExprNode[]
): ExprNode[] {
	const existing = collectGuaranteedConjuncts(base)
	const added = extra.filter(
		(node) => !existing.has(canonicalPredicateKey(node))
	)
	return added.length > 0 ? [...base, ...added] : [...base]
}

export function flattenAndConjuncts(nodes: readonly ExprNode[]): ExprNode[] {
	const out: ExprNode[] = []
	const visit = (node: ExprNode) => {
		if (node.kind === 'logical' && node.op === 'and') {
			for (const item of node.items) visit(item)
		} else {
			out.push(node)
		}
	}
	for (const node of nodes) visit(node)
	return out
}

function collectGuaranteedConjuncts(where: readonly ExprNode[]): Set<string> {
	const set = new Set<string>()
	for (const item of flattenAndConjuncts(where)) {
		set.add(canonicalPredicateKey(item))
	}
	return set
}

/**
 * Strips top-level `AND` conjuncts from an aggregate `FILTER (WHERE ...)` that are already
 * guaranteed by the statement's top-level `WHERE` clause.
 */
function stripRedundantFilter(
	filter: ExprNode | null,
	guaranteedWhere: ReadonlySet<string>
): ExprNode | null {
	if (!filter || guaranteedWhere.size === 0) return filter
	const conjuncts = flattenAndConjuncts([filter])
	const remaining = conjuncts.filter(
		(item) => !guaranteedWhere.has(canonicalPredicateKey(item))
	)
	if (remaining.length === conjuncts.length) return filter
	if (remaining.length === 0) return null
	if (remaining.length === 1) return remaining[0] ?? null
	return { kind: 'logical', op: 'and', items: remaining }
}

type DeferredJoin = {
	readonly join: JoinClause
	readonly fkCol: ExprNode
	readonly targetKeyCol: string
}

function referencesTable(node: ExprNode, target: TableRef): boolean {
	let found = false
	walk(node, (inner) => {
		if (!found && inner.kind === 'column' && inner.table === target) {
			found = true
		}
	})
	return found
}

function referencesAnyTable(
	node: ExprNode,
	targets: ReadonlySet<TableRef>
): boolean {
	if (targets.size === 0) return false
	let found = false
	walk(node, (inner) => {
		if (!found && inner.kind === 'column' && targets.has(inner.table)) {
			found = true
		}
	})
	return found
}

function onlyReferencesTable(node: ExprNode, target: TableRef): boolean {
	let ok = true
	walk(node, (inner) => {
		if (inner.kind === 'column' && inner.table !== target) ok = false
		if (inner.kind === 'exists') ok = false
	})
	return ok
}

/**
 * True when every non-grouped select expression can be losslessly re-aggregated in two stages
 * (`count`, `sum`, `avg`, `min`, `max` plus `coalesce` / `arithmetic` / `param`).
 */
function canReaggregateSelect(
	statement: SelectStatement,
	groupedIndexSet: ReadonlySet<number>
): boolean {
	let ok = true
	const inspect = (node: ExprNode): void => {
		if (!ok) return
		switch (node.kind) {
			case 'param':
				return
			case 'coalesce':
				for (const item of node.items) inspect(item)
				return
			case 'arithmetic':
				inspect(node.left)
				inspect(node.right)
				return
			case 'aggregate':
				if (
					node.fn !== 'count' &&
					node.fn !== 'sum' &&
					node.fn !== 'avg' &&
					node.fn !== 'min' &&
					node.fn !== 'max'
				) {
					ok = false
				}
				return
			default:
				ok = false
		}
	}
	for (let i = 0; i < statement.select.length; i++) {
		if (groupedIndexSet.has(i)) continue
		const item = statement.select[i]
		if (item) inspect(item.node)
	}
	return ok
}

/**
 * Finds proven to-one leaf `LEFT JOIN`s (listed in `statement.deferrableJoins`) that are only
 * referenced by grouped select items and can be deferred until after inner aggregation.
 */
function findDeferredJoins(
	statement: SelectStatement,
	joins: readonly JoinClause[],
	groupedIndexSet: ReadonlySet<number>
): DeferredJoin[] {
	const allowed = new Set(statement.deferrableJoins ?? [])
	if (allowed.size === 0 || joins.length === 0) return []
	const deferred: DeferredJoin[] = []

	for (const join of joins) {
		if (join.type !== 'left' || !allowed.has(join.table) || !join.table.join) {
			continue
		}
		const parent = join.table.join.parent
		const on = join.on
		if (on.kind !== 'compare' || on.op !== '=') continue
		let targetKeyCol: string | null = null
		let fkCol: ExprNode | null = null
		if (
			on.left.kind === 'column' &&
			on.left.table === join.table &&
			on.right.kind === 'column' &&
			on.right.table === parent
		) {
			targetKeyCol = on.left.column
			fkCol = on.right
		} else if (
			on.right.kind === 'column' &&
			on.right.table === join.table &&
			on.left.kind === 'column' &&
			on.left.table === parent
		) {
			targetKeyCol = on.right.column
			fkCol = on.left
		}
		if (!targetKeyCol || !fkCol) continue

		// Must be a leaf join: no other join depends on `join.table`.
		if (
			joins.some(
				(other) =>
					other !== join &&
					(other.table.join?.parent === join.table ||
						referencesTable(other.on, join.table))
			)
		) {
			continue
		}
		// Must not be referenced in WHERE or in bucketPivot expressions.
		if (statement.where.some((w) => referencesTable(w, join.table))) continue
		if (
			statement.bucketPivot &&
			(referencesTable(statement.bucketPivot.timeExpr, join.table) ||
				statement.bucketPivot.measures.some(
					(m) =>
						(m.arg && referencesTable(m.arg, join.table)) ||
						(m.where && referencesTable(m.where, join.table))
				))
		) {
			continue
		}

		// Must not be referenced in non-grouped select items, and any grouped select item
		// referencing it must only reference columns of `join.table`.
		let usedInGroup = false
		let safe = true
		for (let i = 0; i < statement.select.length; i++) {
			const item = statement.select[i]
			if (!item || !referencesTable(item.node, join.table)) continue
			if (!groupedIndexSet.has(i)) {
				safe = false
				break
			}
			if (!onlyReferencesTable(item.node, join.table)) {
				safe = false
				break
			}
			usedInGroup = true
		}
		if (!safe || !usedInGroup) continue
		deferred.push({ join, fkCol, targetKeyCol })
	}

	return deferred
}

/**
 * Extracts uniform non-null `string` or finite `number` values from `IN (...)` operands, or
 * returns `null` if any operand is not a primitive param or mixes types.
 */
function extractUniformPrimitives(
	nodes: readonly ExprNode[]
): (string | number)[] | null {
	if (nodes.length === 0) return null
	const first = nodes[0]
	if (first?.kind !== 'param') return null
	const kind = typeof first.value
	if (kind !== 'string' && kind !== 'number') return null
	const out: (string | number)[] = []
	for (const n of nodes) {
		if (n.kind !== 'param' || typeof n.value !== kind) return null
		if (kind === 'number' && !Number.isFinite(n.value as number)) return null
		out.push(n.value as string | number)
	}
	return out
}

/**
 * Returns the shared distinct argument `ExprNode` if `statement` has one or more
 * `countDistinct`/`approxCountDistinct` aggregates over the exact same expression, zero
 * ordered-set percentiles, and only re-aggregatable non-grouped select expressions.
 */
function findSingleDistinctArg(
	statement: SelectStatement,
	groupedIndexSet: ReadonlySet<number>
): ExprNode | null {
	let distinctArg: ExprNode | null = null
	let distinctKey: string | null = null
	let eligible = true

	const inspect = (node: ExprNode): void => {
		if (!eligible) return
		switch (node.kind) {
			case 'param':
				return
			case 'coalesce':
				for (const item of node.items) inspect(item)
				return
			case 'arithmetic':
				inspect(node.left)
				inspect(node.right)
				return
			case 'aggregate': {
				if (
					node.fn === 'median' ||
					node.fn === 'percentile' ||
					node.fn === 'approxPercentile'
				) {
					eligible = false
					return
				}
				if (node.fn === 'countDistinct' || node.fn === 'approxCountDistinct') {
					if (!node.arg) {
						eligible = false
						return
					}
					const key = canonicalJson(node.arg)
					if (distinctKey === null) {
						distinctKey = key
						distinctArg = node.arg
					} else if (distinctKey !== key) {
						eligible = false
					}
				}
				return
			}
			default:
				eligible = false
		}
	}

	for (let i = 0; i < statement.select.length; i++) {
		if (groupedIndexSet.has(i)) continue
		const item = statement.select[i]
		if (item) inspect(item.node)
	}

	return eligible ? distinctArg : null
}

/**
 * True when `node` evaluates to NULL whenever every column of `table` is NULL (i.e. an
 * unmatched LEFT JOIN row). Conservative: returns false for `coalesce`, `case`, `not`, `exists`.
 */
function nullIntolerantExpr(node: ExprNode, table: TableRef): boolean {
	switch (node.kind) {
		case 'column':
			return node.table === table
		case 'lower':
		case 'toText':
		case 'jsonField':
		case 'timeBucket':
		case 'timePart':
			return nullIntolerantExpr(node.item, table)
		case 'arithmetic':
			return (
				nullIntolerantExpr(node.left, table) ||
				nullIntolerantExpr(node.right, table)
			)
		case 'duration':
			return (
				nullIntolerantExpr(node.end, table) ||
				nullIntolerantExpr(node.start, table)
			)
		default:
			return false
	}
}

/**
 * True when boolean predicate `node` can never evaluate to TRUE if every column of `table` is
 * NULL. Safe for promoting `LEFT JOIN table` to `INNER JOIN table`.
 */
function rejectsNullTable(node: ExprNode, table: TableRef): boolean {
	switch (node.kind) {
		case 'isNull':
			return node.negated && nullIntolerantExpr(node.item, table)
		case 'compare':
			return (
				nullIntolerantExpr(node.left, table) ||
				nullIntolerantExpr(node.right, table)
			)
		case 'in':
			return (
				!node.negated &&
				node.values.length > 0 &&
				nullIntolerantExpr(node.item, table)
			)
		case 'like':
			return nullIntolerantExpr(node.item, table)
		case 'arrayOp':
			return node.values.length > 0 && nullIntolerantExpr(node.item, table)
		case 'logical':
			if (node.items.length === 0) return false
			return node.op === 'and'
				? node.items.some((item) => rejectsNullTable(item, table))
				: node.items.every((item) => rejectsNullTable(item, table))
		default:
			return false
	}
}

/**
 * The joins `nodes` need, parents before children and `ON` dependencies before the join that
 * uses them. When `where` is supplied, any `LEFT JOIN` whose unmatched NULL rows are strictly
 * rejected by `where` (and its required parent joins) is promoted to `INNER JOIN`.
 */
export function collectJoins(
	nodes: readonly ExprNode[],
	root: TableRef,
	virtualJoins: readonly JoinClause[],
	where?: readonly ExprNode[]
): JoinClause[] {
	const virtualByRoot =
		virtualJoins.length > 0
			? new Map(virtualJoins.map((join) => [join.table, join]))
			: null
	const ordered: JoinClause[] = []
	const added = new Set<TableRef>([root])

	const visit = (node: ExprNode) =>
		walk(node, (inner) => {
			if (inner.kind !== 'column') return
			if (added.has(inner.table)) return
			const columnRoot = rootOf(inner.table)
			if (columnRoot === root || virtualByRoot?.has(columnRoot))
				ensure(inner.table)
		})

	const ensure = (ref: TableRef) => {
		if (added.has(ref)) return

		if (ref.join) {
			ensure(ref.join.parent)
			added.add(ref)
			visit(ref.join.on)
			ordered.push({ table: ref, type: ref.join.type, on: ref.join.on })
			return
		}

		const virtual = virtualByRoot?.get(ref)
		if (!virtual) return
		added.add(ref)
		visit(virtual.on)
		ordered.push(virtual)
	}

	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i]
		if (node) visit(node)
	}

	if (!where || where.length === 0 || ordered.length === 0) return ordered

	const promoted = new Set<TableRef>()
	for (const join of ordered) {
		if (
			join.type === 'left' &&
			where.some((cond) => rejectsNullTable(cond, join.table))
		) {
			promoted.add(join.table)
		}
	}
	if (promoted.size === 0) return ordered

	// Transitively promote parent LEFT JOINs when a promoted child's ON clause rejects NULL on them.
	for (let i = ordered.length - 1; i >= 0; i--) {
		const join = ordered[i]
		if (!join || !promoted.has(join.table)) continue
		for (let j = i - 1; j >= 0; j--) {
			const parent = ordered[j]
			if (
				parent &&
				parent.type === 'left' &&
				!promoted.has(parent.table) &&
				rejectsNullTable(join.on, parent.table)
			) {
				promoted.add(parent.table)
			}
		}
	}

	return ordered.map((join) =>
		promoted.has(join.table) ? { ...join, type: 'inner' as const } : join
	)
}
