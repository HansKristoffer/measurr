import {
	type AggregateFn,
	type DurationUnit,
	type ExprNode,
	type ParamValue,
	type TableRef,
	type TimeBucketUnit,
	type TimePartName,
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
	quote(identifier: string): string
	/**
	 * Registers a parameter and returns its placeholder and the value bound to it. `index` is
	 * 1-based. Return `{ literal }` instead to write the value into the SQL; it takes no
	 * parameter, so the next one gets this index.
	 */
	param(
		value: ParamValue,
		index: number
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
	/** Bucket start key in `timezone`: `YYYY-MM-DDTHH:00` for hour, `YYYY-MM-DD` otherwise. */
	timeBucket(
		unit: TimeBucketUnit,
		expr: string,
		timezone: string,
		dateOnly?: boolean
	): string
	/** An integer: ISO weekday 1-7 or hour 0-23 in `timezone`. */
	timePart(
		part: TimePartName,
		expr: string,
		timezone: string,
		dateOnly?: boolean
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

class RenderContext {
	private readonly quotedAliases = new Map<TableRef, string>()
	private readonly usedAliases = new Set<string>()
	private readonly values: unknown[] = []
	/** Deduplicates identical parameters within compatible type contexts (Postgres-enum safe). */
	private readonly paramPlaceholders = new Map<string, string>()

	constructor(
		private readonly renderer: SqlRenderer,
		private readonly now: Date
	) {}

	render(statement: SelectStatement): CompiledStatement {
		const r = this.renderer
		const nodes = new Array<ExprNode>(
			statement.select.length + statement.where.length
		)
		let n = 0
		for (let i = 0; i < statement.select.length; i++) {
			const item = statement.select[i]
			if (item) nodes[n++] = item.node
		}
		for (let i = 0; i < statement.where.length; i++) {
			const item = statement.where[i]
			if (item) nodes[n++] = item
		}
		const joins = collectJoins(
			nodes,
			statement.from,
			statement.virtualJoins,
			statement.where
		)

		const renderedExprs = statement.select.map((item) => this.expr(item.node))
		const select = statement.select.map(
			(item, index) => `${renderedExprs[index]} AS ${r.quote(item.alias)}`
		)

		let groupingClause: string | null = null
		let hasGroupingMask = false
		if (statement.groupingSets && statement.groupingSets.length > 0) {
			const allGroupIndexes: number[] = []
			const seen = new Set<number>()
			for (const set of statement.groupingSets) {
				for (const index of set) {
					if (!statement.select[index]) {
						throw new CompileError(
							`GROUPING SETS refers to missing select item ${index}`
						)
					}
					if (!seen.has(index)) {
						seen.add(index)
						allGroupIndexes.push(index)
					}
				}
			}
			if (allGroupIndexes.length > 0) {
				hasGroupingMask = true
				const grouped = allGroupIndexes.map(
					(index) => renderedExprs[index] as string
				)
				const mask = r.groupingMask
					? r.groupingMask(grouped)
					: `GROUPING(${grouped.join(', ')})`
				select.unshift(`${mask} AS ${r.quote(GROUPING_MASK_ALIAS)}`)
			}
			const setsSql = statement.groupingSets
				.map((set) =>
					set.length === 0
						? '()'
						: `(${set.map((index) => renderedExprs[index]).join(', ')})`
				)
				.join(', ')
			groupingClause = `GROUP BY GROUPING SETS (${setsSql})`
		}

		const lines: string[] = []
		const commentLine = statement.comment
			? (() => {
					const clean = statement.comment
						.replaceAll('/*', '')
						.replaceAll('*/', '')
						.replace(/[\r\n]+/g, ' ')
						.trim()
					return clean ? `/* ${clean} */` : null
				})()
			: null
		if (
			commentLine &&
			!(
				statement.perGroupingSetLimit &&
				hasGroupingMask &&
				!r.limitByGroupingMask
			)
		) {
			lines.push(commentLine)
		}
		lines.push(
			`SELECT ${select.join(', ')}`,
			`FROM ${this.tableSource(statement.from, joins)}`
		)

		if (statement.where.length > 0) {
			lines.push(
				`WHERE ${statement.where.map((node) => this.expr(node)).join(' AND ')}`
			)
		}
		if (groupingClause) {
			lines.push(groupingClause)
		} else if (statement.groupBy.length > 0) {
			// By position: a repeated expression would bind its parameters again, and Postgres
			// treats `$1` in SELECT and `$3` in GROUP BY as different expressions.
			const refs = statement.groupBy.map((index) => {
				if (!statement.select[index])
					throw new CompileError(
						`GROUP BY refers to missing select item ${index}`
					)
				return String(index + 1)
			})
			lines.push(`GROUP BY ${refs.join(', ')}`)
		}
		if (statement.perGroupingSetLimit && hasGroupingMask) {
			const cap = Math.trunc(statement.perGroupingSetLimit.limit)
			const orderItems = statement.perGroupingSetLimit.orderBy.map(
				({ index, direction }) => {
					const item = statement.select[index]
					if (!item) {
						throw new CompileError(
							`ORDER BY refers to missing select item ${index}`
						)
					}
					return {
						alias: r.quote(item.alias),
						dir: direction === 'asc' ? 'ASC' : 'DESC'
					}
				}
			)
			const gidCol = r.quote(GROUPING_MASK_ALIAS)
			if (r.limitByGroupingMask) {
				const orderSql = [
					`${gidCol} ASC`,
					...orderItems.map((o) => `${o.alias} ${o.dir}`)
				].join(', ')
				lines.push(`ORDER BY ${orderSql}`, `LIMIT ${cap} BY ${gidCol}`)
				return { text: lines.join('\n'), values: this.values }
			}
			const innerSql = lines.join('\n')
			const gsAlias = r.quote('_gs')
			const limAlias = r.quote('_lim')
			const rnCol = r.quote('__rn')
			const partOrder =
				orderItems.length > 0
					? ` ORDER BY ${orderItems.map((o) => `${gsAlias}.${o.alias} ${o.dir}`).join(', ')}`
					: ''
			const outCols = [
				`${limAlias}.${gidCol}`,
				...statement.select.map((item) => `${limAlias}.${r.quote(item.alias)}`)
			].join(', ')
			const wrapped = [
				...(commentLine ? [commentLine] : []),
				`SELECT ${outCols}`,
				`FROM (`,
				`SELECT ${gsAlias}.*, row_number() OVER (PARTITION BY ${gsAlias}.${gidCol}${partOrder}) AS ${rnCol}`,
				`FROM (`,
				innerSql,
				`) AS ${gsAlias}`,
				`) AS ${limAlias}`,
				`WHERE ${limAlias}.${rnCol} <= ${cap}`
			].join('\n')
			return { text: wrapped, values: this.values }
		}
		if (statement.orderBy.length > 0) {
			const refs = statement.orderBy.map(({ index, direction, nulls }) => {
				const item = statement.select[index]
				if (!item)
					throw new CompileError(
						`ORDER BY refers to missing select item ${index}`
					)
				const nullsSql =
					nulls === 'first'
						? ' NULLS FIRST'
						: nulls === 'last'
							? ' NULLS LAST'
							: ''
				return `${r.quote(item.alias)} ${direction === 'asc' ? 'ASC' : 'DESC'}${nullsSql}`
			})
			lines.push(`ORDER BY ${refs.join(', ')}`)
		}
		if (statement.limit !== null)
			lines.push(`LIMIT ${Math.trunc(statement.limit)}`)
		if (
			statement.offset !== undefined &&
			statement.offset !== null &&
			statement.offset > 0
		) {
			lines.push(`OFFSET ${Math.trunc(statement.offset)}`)
		}

		return { text: lines.join('\n'), values: this.values }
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
		const from = this.tableSource(table, collectJoins([where], table, []))

		return `SELECT 1 FROM ${from} WHERE ${this.expr(where)}`
	}

	private param(value: ParamValue, stringContext = 'literal'): string {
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

		const rendered = this.renderer.param(value, this.values.length + 1)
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

	private expr(node: ExprNode, stringContext = 'literal'): string {
		const r = this.renderer

		switch (node.kind) {
			case 'column':
				return `${this.quotedAlias(node.table)}.${r.quote(node.column)}`
			case 'param':
				return this.param(node.value, stringContext)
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
				const values = node.values
					.map((value) => this.expr(value, ctx))
					.join(', ')
				return `(${this.expr(node.item)} ${node.negated ? 'NOT IN' : 'IN'} (${values}))`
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
			case 'aggregate':
				return r.aggregate(
					node.fn,
					node.arg ? this.expr(node.arg) : null,
					node.where ? this.expr(node.where) : null,
					node.percentile
				)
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
					node.dateOnly
				)
			case 'timePart':
				return r.timePart(
					node.part,
					this.expr(node.item),
					node.timezone,
					node.dateOnly
				)
		}
	}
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
