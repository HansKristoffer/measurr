/**
 * The expression tree datasets are written with. Builders return `Expr` values that carry a
 * small, dialect-free node tree; no SQL text exists until a dialect renders a planned
 * statement. Every expression knows its SQL type, so `avg` over a string or `timeBucket` over a
 * number fails typecheck.
 */

export type SqlType = 'number' | 'string' | 'boolean' | 'timestamp'

/** A value a query parameter can hold. Timestamps are passed as `Date`. */
export type ParamValue = string | number | boolean | Date | null

export type CompareOp = '=' | '<>' | '>' | '>=' | '<' | '<='

export const TIME_BUCKET_UNITS = [
	'hour',
	'day',
	'week',
	'month',
	'quarter',
	'year'
] as const
export type TimeBucketUnit = (typeof TIME_BUCKET_UNITS)[number]
export type TimePartName = 'isodow' | 'hour'
export type DurationUnit = 'seconds' | 'minutes' | 'hours' | 'days'
/**
 * Every aggregate and how plans may treat it. `onePass`: the database reads it in one pass over
 * the rows, so it can share a statement with measures filtered differently (multi-pass ones,
 * like a distinct count or a median, cost as much shared as alone). `additive`: the same
 * aggregate over partial results (groups, rollup rows) gives the whole's value.
 */
export const AGGREGATES = {
	count: { onePass: true, additive: true },
	countDistinct: { onePass: false, additive: false },
	approxCountDistinct: { onePass: false, additive: false },
	sum: { onePass: true, additive: true },
	avg: { onePass: true, additive: false },
	min: { onePass: true, additive: true },
	max: { onePass: true, additive: true },
	median: { onePass: false, additive: false },
	percentile: { onePass: false, additive: false },
	approxPercentile: { onePass: false, additive: false }
} as const satisfies Record<
	string,
	{ readonly onePass: boolean; readonly additive: boolean }
>
export type AggregateFn = keyof typeof AGGREGATES

/**
 * A table occurrence. A joined table points at the table it hangs off and carries its own
 * `ON` clause, so any column read from it brings the join along.
 */
export type TableRef = {
	readonly name: string
	readonly schema?: string | undefined
	readonly alias: string | undefined
	/** ClickHouse `FINAL` table modifier (e.g. for `ReplacingMergeTree`). Ignored on Postgres. */
	readonly final?: boolean | undefined
	readonly join: TableJoin | undefined
}

export type TableJoin = {
	readonly type: 'left' | 'inner'
	readonly parent: TableRef
	readonly on: ExprNode
}

export type ExprNode =
	| {
			readonly kind: 'column'
			readonly table: TableRef
			readonly column: string
	  }
	| {
			readonly kind: 'param'
			readonly value: ParamValue
			/** True only for internally-resolved period/partition bounds safe to inline as SQL literals. */
			readonly inline?: true | undefined
	  }
	| {
			readonly kind: 'compare'
			readonly op: CompareOp
			readonly left: ExprNode
			readonly right: ExprNode
	  }
	| {
			readonly kind: 'logical'
			readonly op: 'and' | 'or'
			readonly items: readonly ExprNode[]
	  }
	| { readonly kind: 'not'; readonly item: ExprNode }
	| {
			readonly kind: 'isNull'
			readonly item: ExprNode
			readonly negated: boolean
	  }
	| {
			readonly kind: 'in'
			readonly item: ExprNode
			readonly values: readonly ExprNode[]
			readonly negated: boolean
	  }
	| {
			readonly kind: 'case'
			readonly branches: readonly {
				readonly when: ExprNode
				readonly result: ExprNode
			}[]
			readonly otherwise: ExprNode | null
	  }
	| {
			readonly kind: 'exists'
			readonly table: TableRef
			readonly where: ExprNode
			readonly negated: boolean
	  }
	| {
			readonly kind: 'coalesce'
			readonly items: readonly ExprNode[]
	  }
	| {
			readonly kind: 'arithmetic'
			readonly op: '+' | '-' | '*' | '/'
			readonly left: ExprNode
			readonly right: ExprNode
	  }
	| { readonly kind: 'lower'; readonly item: ExprNode }
	| { readonly kind: 'toText'; readonly item: ExprNode }
	| {
			readonly kind: 'aggregate'
			readonly fn: AggregateFn
			readonly arg: ExprNode | null
			readonly where: ExprNode | null
			/** For `percentile`: fraction strictly between 0 and 1 (e.g. `0.95` for p95). */
			readonly percentile?: number | undefined
			/** For `countDistinct`: give the keys (some may repeat) rather than their count, or null for more. */
			readonly maxKeys?: number | undefined
	  }
	| {
			readonly kind: 'duration'
			readonly end: ExprNode
			readonly start: ExprNode
			readonly unit: DurationUnit
	  }
	| {
			readonly kind: 'like'
			readonly item: ExprNode
			readonly pattern: string
			readonly caseInsensitive: boolean
	  }
	| {
			readonly kind: 'jsonField'
			readonly item: ExprNode
			readonly path: readonly string[]
			readonly type: 'string' | 'number' | 'boolean'
	  }
	| {
			readonly kind: 'arrayOp'
			readonly op: 'contains' | 'overlaps'
			readonly item: ExprNode
			readonly values: readonly ExprNode[]
	  }
	| {
			readonly kind: 'timeBucket'
			readonly unit: TimeBucketUnit
			readonly item: ExprNode
			readonly timezone: string
			readonly dateOnly?: boolean | undefined
	  }
	| {
			readonly kind: 'timePart'
			readonly part: TimePartName
			readonly item: ExprNode
			readonly timezone: string
			readonly dateOnly?: boolean | undefined
			/** True when the source time field has `grain: 'day'` (low distinct-value cardinality). */
			readonly dayGrain?: true | undefined
	  }
	/** The moment the query runs, minus `minutes`; rendered as a timestamp parameter. */
	| { readonly kind: 'minutesAgo'; readonly minutes: number }

/** What a raw value of a SQL type looks like in TypeScript. */
export type ValueOf<T extends SqlType> = T extends 'number'
	? number
	: T extends 'string'
		? string
		: T extends 'boolean'
			? boolean
			: Date

/**
 * An expression of SQL type `T` whose values fit `V | null`, or a plain value of `V` that
 * becomes a parameter. `V` narrows both expressions and plain values, so comparing a branded
 * `OrderId` to a `RegionId` or `eq(order.col('status'), 'PAD')` fails typecheck. Plain values
 * are never null: compare with `isNull` instead.
 */
export type Operand<T extends SqlType, V = ValueOf<T>> = Expr<T, V | null> | V

/** The values an operand or a `caseWhen` branch can produce. */
type ValuesOf<O> = O extends Expr<SqlType, infer V> ? V : O

/** `null` when `V` can be null or undefined (an optional field), otherwise `never`. */
type NullOf<V> = null extends V ? null : undefined extends V ? null : never

/** Every column of a left-joined table can be null when no related row matches. */
type NullableRow<Row> = { [K in keyof Row]: Row[K] | null }

/**
 * `T` is the SQL type; `V` is the TypeScript type of its values, including `null` when the
 * expression can be null. `V` defaults to "any value of `T`, or null", the SQL default; columns,
 * literals and `caseWhen` narrow it (an enum's members, a branded id, a non-null column).
 */
export class Expr<T extends SqlType, V = ValueOf<T> | null> {
	/** Phantom: the SQL type this expression evaluates to. Not `declare`: Playwright's Babel transform rejects it. */
	readonly sqlType!: T
	/** Phantom: the values this expression can produce. */
	readonly valueType!: V

	constructor(readonly node: ExprNode) {}

	isNull(): Expr<'boolean', boolean> {
		return new Expr({ kind: 'isNull', item: this.node, negated: false })
	}

	isNotNull(): Expr<'boolean', boolean> {
		return new Expr({ kind: 'isNull', item: this.node, negated: true })
	}

	eq<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('=', this, other)
	}

	ne<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('<>', this, other)
	}

	gt<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('>', this, other)
	}

	gte<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('>=', this, other)
	}

	lt<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('<', this, other)
	}

	lte<U extends ParamValue>(
		this: Expr<T, U>,
		other: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return compare('<=', this, other)
	}

	/** Inclusive range check: `this >= min AND this <= max`. */
	between<U extends ParamValue>(
		this: Expr<T, U>,
		min: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>,
		max: Operand<NoInfer<T>, NonNullable<NoInfer<U>>>
	): Expr<'boolean'> {
		return between(this, min, max)
	}

	in<U extends ParamValue>(
		this: Expr<T, U>,
		values: readonly NonNullable<NoInfer<U>>[]
	): Expr<'boolean'> {
		return inList(this, values)
	}

	notIn<U extends ParamValue>(
		this: Expr<T, U>,
		values: readonly NonNullable<NoInfer<U>>[]
	): Expr<'boolean'> {
		return notInList(this, values)
	}

	coalesce<
		U extends ParamValue,
		const R extends readonly Operand<NoInfer<T>>[]
	>(this: Expr<T, U>, ...fallbacks: R): Expr<T, CoalescedTuple<U, R>> {
		return new Expr({
			kind: 'coalesce',
			items: [this.node, ...fallbacks.map((item) => toNode(item))]
		})
	}

	and(
		this: Expr<'boolean', unknown>,
		...others: Expr<'boolean', unknown>[]
	): Expr<'boolean'> {
		return and(this, ...others)
	}

	or(
		this: Expr<'boolean', unknown>,
		...others: Expr<'boolean', unknown>[]
	): Expr<'boolean'> {
		return or(this, ...others)
	}

	not(this: Expr<'boolean', unknown>): Expr<'boolean'> {
		return not(this)
	}

	lower<U extends string | null>(
		this: Expr<'string', U>
	): Expr<'string', string | NullOf<U>> {
		return lower(this)
	}

	toText<U>(this: Expr<SqlType, U>): Expr<'string', string | NullOf<U>> {
		return toText(this)
	}

	ilike(this: Expr<'string', unknown>, pattern: string): Expr<'boolean'> {
		return ilike(this, pattern)
	}

	contains(this: Expr<'string', unknown>, text: string): Expr<'boolean'> {
		return contains(this, text)
	}

	startsWith(this: Expr<'string', unknown>, prefix: string): Expr<'boolean'> {
		return startsWith(this, prefix)
	}

	endsWith(this: Expr<'string', unknown>, suffix: string): Expr<'boolean'> {
		return endsWith(this, suffix)
	}

	add<L extends number | null, R extends Operand<'number'>>(
		this: Expr<'number', L>,
		other: R
	): Expr<'number', number | NullOf<L> | NullOf<ValuesOf<R>>> {
		return arithmetic('+', this, other)
	}

	sub<L extends number | null, R extends Operand<'number'>>(
		this: Expr<'number', L>,
		other: R
	): Expr<'number', number | NullOf<L> | NullOf<ValuesOf<R>>> {
		return arithmetic('-', this, other)
	}

	mul<L extends number | null, R extends Operand<'number'>>(
		this: Expr<'number', L>,
		other: R
	): Expr<'number', number | NullOf<L> | NullOf<ValuesOf<R>>> {
		return arithmetic('*', this, other)
	}

	/** Always a floating-point division, and `null` when dividing by zero. */
	div(this: Expr<'number'>, other: Operand<'number'>): Expr<'number'> {
		return arithmetic('/', this, other)
	}
}

function arithmetic<V = number | null>(
	op: '+' | '-' | '*' | '/',
	left: Expr<'number'>,
	right: Operand<'number'>
): Expr<'number', V> {
	return new Expr({
		kind: 'arithmetic',
		op,
		left: left.node,
		right: toNode(right)
	})
}

/** Maps a column's TypeScript type to its SQL type; `never` for columns we cannot use. */
export type SqlTypeOf<V> = [NonNullable<V>] extends [never]
	? never
	: [NonNullable<V>] extends [Date]
		? 'timestamp'
		: [NonNullable<V>] extends [number | bigint]
			? 'number'
			: [NonNullable<V>] extends [boolean]
				? 'boolean'
				: [NonNullable<V>] extends [string]
					? 'string'
					: [NonNullable<V>] extends [{ toNumber(): number }]
						? 'number'
						: never

/**
 * The value type a column keeps: its own type when it fits its SQL type (an enum, a branded
 * id), plus `null` when the field is nullable or optional.
 */
export type ColumnValueOf<V> =
	| ([NonNullable<V>] extends [ValueOf<SqlTypeOf<V>>]
			? NonNullable<V>
			: ValueOf<SqlTypeOf<V>>)
	| NullOf<V>

/** Keys of `Row` whose values map to a SQL type (JSON and relation fields are excluded). */
export type ColumnKey<Row> = {
	[K in keyof Row]-?: [SqlTypeOf<Row[K]>] extends [never] ? never : K
}[keyof Row] &
	string

/** Object members of a JSON column type (distributes over discriminated unions). */
type JsonObjectOf<V> = Extract<NonNullable<V>, Record<string, unknown>>

/** Keys of `Row` holding a JSON/object column (excludes scalars, Dates, Decimals and arrays). */
export type JsonColumnKey<Row> = {
	[K in keyof Row]-?: [SqlTypeOf<Row[K]>] extends [never]
		? [NonNullable<Row[K]>] extends [readonly unknown[]]
			? never
			: [JsonObjectOf<Row[K]>] extends [never]
				? never
				: K
		: never
}[keyof Row] &
	string

type AllJsonKeys<O> =
	O extends Record<string, unknown> ? keyof O & string : never

type JsonPropAt<O, P extends string> =
	O extends Record<string, unknown> ? (P extends keyof O ? O[P] : never) : never

type IsOpenJson<O> = string extends AllJsonKeys<O> ? true : false

type JsonKeyFor<O, Target> =
	IsOpenJson<O> extends true
		? string
		: {
				[P in AllJsonKeys<O>]: [
					Extract<NonNullable<JsonPropAt<O, P>>, Target>
				] extends [never]
					? never
					: P
			}[AllJsonKeys<O>]

type JsonScalarResult<O, P extends string, Target> =
	IsOpenJson<O> extends true
		? Target | null
		: Extract<NonNullable<JsonPropAt<O, P>>, Target> | null

type JsonNestedObject<O, P extends string> =
	IsOpenJson<O> extends true
		? Record<string, unknown>
		: JsonObjectOf<JsonPropAt<O, P>>

type ArrayElementOf<V> =
	NonNullable<V> extends readonly (infer E)[]
		? [SqlTypeOf<E>] extends ['string' | 'number']
			? E
			: never
		: never

/** Keys of `Row` holding a Postgres/ClickHouse scalar array column (e.g. Prisma `String[]`). */
export type ArrayColumnKey<Row> = {
	[K in keyof Row]-?: [ArrayElementOf<Row[K]>] extends [never] ? never : K
}[keyof Row] &
	string

/** Typed handle on a JSON/JSONB column (works with `prisma-typed` Zod unions and Prisma `JsonValue`). */
export class JsonColumn<O extends Record<string, unknown>> {
	constructor(
		private readonly column: ExprNode,
		private readonly segments: readonly string[] = []
	) {}

	private field<T extends 'string' | 'number' | 'boolean', V>(
		key: string,
		type: T
	): Expr<T, V> {
		return new Expr({
			kind: 'jsonField',
			item: this.column,
			path: [...this.segments, key],
			type
		})
	}

	/** Extracts a string field (`col->>'key'` on Postgres, `JSONExtract(..., 'Nullable(String)')` on ClickHouse). */
	string<const P extends JsonKeyFor<O, string>>(
		key: P
	): Expr<'string', JsonScalarResult<O, P, string>> {
		return this.field(key, 'string')
	}

	/** Extracts a numeric field (`(col->>'key')::double precision` on Postgres, `JSONExtract(..., 'Nullable(Float64)')` on ClickHouse). */
	number<const P extends JsonKeyFor<O, number>>(
		key: P
	): Expr<'number', JsonScalarResult<O, P, number>> {
		return this.field(key, 'number')
	}

	/** Extracts a boolean field (`(col->>'key')::boolean` on Postgres, `JSONExtract(..., 'Nullable(Bool)')` on ClickHouse). */
	boolean<const P extends JsonKeyFor<O, boolean>>(
		key: P
	): Expr<'boolean', JsonScalarResult<O, P, boolean>> {
		return this.field(key, 'boolean')
	}

	/** Descends into a nested JSON object (`col->'a'->'b'->>'c'`). */
	path<const P extends JsonKeyFor<O, Record<string, unknown>>>(
		key: P
	): JsonColumn<JsonNestedObject<O, P>> {
		return new JsonColumn(this.column, [...this.segments, key])
	}
}

/** Typed handle on a scalar array column (`table.array('tags')`), used with `arrayContains` / `arrayOverlaps`. */
export class ArrayExpr<T extends 'string' | 'number', V = ValueOf<T>> {
	/** Phantom: the SQL type of array elements. */
	readonly elementSqlType!: T
	/** Phantom: the narrowed TypeScript element type (including Prisma enums / branded ids). */
	readonly elementType!: V

	constructor(readonly node: ExprNode) {}
}

/** Options for naming, schema-qualifying and column-mapping a table. */
export type TableOptions<Row> = {
	alias?: string | undefined
	/** Optional database schema / ClickHouse database prefix (e.g. `'analytics'`). */
	schema?: string | undefined
	/**
	 * Explicit TypeScript-property-to-SQL-column overrides (e.g. Prisma `@map` columns).
	 * Takes precedence over `naming`.
	 */
	columns?: Partial<Record<ColumnKey<Row>, string>> | undefined
	/** Automatic column naming convention: `'snake_case'` converts `createdAt` to `created_at`. */
	naming?: 'snake_case' | undefined
	/**
	 * Emit ClickHouse `FINAL` after the table alias (for `ReplacingMergeTree` / `CollapsingMergeTree`
	 * deduplication). Ignored on Postgres and `measurr/rows`.
	 */
	final?: boolean | undefined
}

function toSnakeCase(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
		.toLowerCase()
}

/**
 * A typed handle on a table. `Row` is any object type (a Prisma model, a hand-written type);
 * `col` only accepts its keys and returns an expression of the matching SQL type.
 */
export class Table<Row> {
	readonly row!: Row

	constructor(
		readonly ref: TableRef,
		private readonly columnMap?: Readonly<Record<string, string | undefined>>,
		private readonly naming?: 'snake_case'
	) {}

	col<K extends ColumnKey<Row>>(
		key: K
	): Expr<SqlTypeOf<Row[K]>, ColumnValueOf<Row[K]>> {
		return new Expr(this.columnNode(key))
	}

	/** Typed accessor for a JSON/JSONB column (`order.json('data').string('kind')`). */
	json<K extends JsonColumnKey<Row>>(key: K): JsonColumn<JsonObjectOf<Row[K]>> {
		return new JsonColumn(this.columnNode(key))
	}

	/** Typed accessor for a scalar array column (`order.array('tags')`), e.g. Prisma `String[]`. */
	array<K extends ArrayColumnKey<Row>>(
		key: K
	): ArrayExpr<
		SqlTypeOf<ArrayElementOf<Row[K]>> & ('string' | 'number'),
		ArrayElementOf<Row[K]>
	> {
		return new ArrayExpr(this.columnNode(key))
	}

	private columnNode(key: string): ExprNode {
		const mapped =
			this.columnMap?.[key] ??
			(this.naming === 'snake_case' ? toSnakeCase(key) : key)
		return {
			kind: 'column',
			table: this.ref,
			column: mapped
		}
	}

	/**
	 * Left-joins `other` to this table. Columns read from the returned handle bring the join with
	 * them and are nullable, since a row with no match yields null.
	 */
	leftJoin<Other>(
		other: Table<Other>,
		on: (joined: Table<Other>) => Expr<'boolean'>
	): Table<NullableRow<Other>> {
		return this.join('left', other, on) as Table<NullableRow<Other>>
	}

	innerJoin<Other>(
		other: Table<Other>,
		on: (joined: Table<Other>) => Expr<'boolean'>
	): Table<Other> {
		return this.join('inner', other, on)
	}

	private join<Other>(
		type: 'left' | 'inner',
		other: Table<Other>,
		on: (joined: Table<Other>) => Expr<'boolean'>
	): Table<Other> {
		const ref: { -readonly [K in keyof TableRef]: TableRef[K] } = {
			...other.ref
		}
		const joined = new Table<Other>(ref, other.columnMap, other.naming)
		ref.join = { type, parent: this.ref, on: on(joined).node }

		return joined
	}
}

/**
 * A table handle. Pass an alias string or `{ alias, schema, columns, naming }`; the compiler
 * makes aliases unique per statement.
 */
export function table<Row>(
	name: string,
	options?: string | TableOptions<Row>
): Table<Row> {
	if (typeof options === 'string' || options === undefined) {
		return new Table<Row>({ name, alias: options, join: undefined })
	}
	return new Table<Row>(
		{
			name,
			...(options.schema !== undefined && { schema: options.schema }),
			...(options.final && { final: true }),
			alias: options.alias,
			join: undefined
		},
		options.columns as Readonly<Record<string, string | undefined>> | undefined,
		options.naming
	)
}

function toNode(value: Expr<SqlType, unknown> | ParamValue): ExprNode {
	if (value instanceof Expr) return value.node

	return { kind: 'param', value }
}

/** A literal value, always sent as a query parameter. */
export function literal<V extends string | number | boolean | Date>(
	value: V
): Expr<CaseType<V>, V> {
	return new Expr({ kind: 'param', value })
}

function compare<T extends SqlType, V extends ParamValue>(
	op: CompareOp,
	left: Expr<T, V>,
	right: Operand<T, NonNullable<V>>
): Expr<'boolean'> {
	return new Expr({
		kind: 'compare',
		op,
		left: left.node,
		right: toNode(right)
	})
}

export function eq<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('=', left, right)
}

export function ne<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('<>', left, right)
}

export function gt<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('>', left, right)
}

export function gte<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('>=', left, right)
}

export function lt<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('<', left, right)
}

export function lte<T extends SqlType, V extends ParamValue>(
	left: Expr<T, V>,
	right: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return compare('<=', left, right)
}

/** Inclusive range check: `item >= min AND item <= max`. */
export function between<T extends SqlType, V extends ParamValue>(
	item: Expr<T, V>,
	min: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>,
	max: Operand<NoInfer<T>, NonNullable<NoInfer<V>>>
): Expr<'boolean'> {
	return and(compare('>=', item, min), compare('<=', item, max))
}

export function and(...items: Expr<'boolean', unknown>[]): Expr<'boolean'> {
	return new Expr({
		kind: 'logical',
		op: 'and',
		items: items.map((i) => i.node)
	})
}

export function or(...items: Expr<'boolean', unknown>[]): Expr<'boolean'> {
	return new Expr({
		kind: 'logical',
		op: 'or',
		items: items.map((i) => i.node)
	})
}

export function not(item: Expr<'boolean', unknown>): Expr<'boolean'> {
	if (item.node.kind === 'exists') {
		return new Expr({ ...item.node, negated: !item.node.negated })
	}

	return new Expr({ kind: 'not', item: item.node })
}

export function isNull(item: Expr<SqlType, unknown>): Expr<'boolean', boolean> {
	return item.isNull()
}

export function isNotNull(
	item: Expr<SqlType, unknown>
): Expr<'boolean', boolean> {
	return item.isNotNull()
}

type CaseValue = string | number | boolean | Date | Expr<SqlType, unknown>

type CaseType<V> =
	V extends Expr<infer T, unknown>
		? T
		: V extends string
			? 'string'
			: V extends number
				? 'number'
				: V extends boolean
					? 'boolean'
					: V extends Date
						? 'timestamp'
						: never

/** Rejects mixed SQL types across branches (e.g. `'string' | 'number'` collapses to `never`). */
type SingleSqlType<T extends SqlType> = [T] extends [never]
	? never
	: (T extends unknown ? (k: T) => void : never) extends (k: infer I) => void
		? [I] extends [never]
			? never
			: T
		: never

type CaseValueOf<T extends SqlType> = [T] extends [never]
	? never
	: Expr<T, unknown> | ValueOf<T>

type SameSqlType<V> = [SingleSqlType<CaseType<V>>] extends [never]
	? { readonly mixedBranchTypes: CaseType<V> }
	: unknown

/**
 * `CASE WHEN ... THEN ... ELSE ... END`. Branches are checked in order, and every result
 * (including `otherwise`) must share one SQL type. Plain values become parameters; a computed
 * dimension's `values` must list every plain value used here. Without `otherwise`, rows
 * matching no branch are null, and the type says so.
 */
export function caseWhen<const V extends CaseValue>(
	branches: readonly (readonly [Expr<'boolean', unknown>, V])[] & SameSqlType<V>
): Expr<CaseType<V>, ValuesOf<V> | null>
export function caseWhen<
	const V extends CaseValue,
	const O extends CaseValueOf<SingleSqlType<NoInfer<CaseType<V>>>>
>(
	branches: readonly (readonly [Expr<'boolean', unknown>, V])[] &
		SameSqlType<V>,
	otherwise: O
): Expr<CaseType<V>, ValuesOf<V | O>>
export function caseWhen(
	branches: readonly (readonly [Expr<'boolean', unknown>, CaseValue])[],
	otherwise?: CaseValue
): Expr<SqlType, unknown> {
	if (branches.length === 0) {
		throw new Error('caseWhen needs at least one branch')
	}

	return new Expr({
		kind: 'case',
		branches: branches.map(([when, then]) => ({
			when: when.node,
			result: toNode(then)
		})),
		otherwise: otherwise === undefined ? null : toNode(otherwise)
	})
}

/**
 * A correlated `EXISTS`: true when `from` has a row matching `where`. Accepts either a
 * predicate expression or a callback receiving `from` so inline `table<T>('...')` handles
 * need no extra variable:
 *
 * ```ts
 * exists(table<Refund>('refunds'), (r) => r.col('orderId').eq(order.col('id')))
 * ```
 */
export function exists<Row>(
	from: Table<Row>,
	where:
		| Expr<'boolean', unknown>
		| ((sub: Table<Row>) => Expr<'boolean', unknown>)
): Expr<'boolean', boolean> {
	const resolved = typeof where === 'function' ? where(from) : where
	return new Expr({
		kind: 'exists',
		table: from.ref,
		where: resolved.node,
		negated: false
	})
}

/** A correlated `NOT EXISTS`: true when `from` has no row matching `where`. */
export function notExists<Row>(
	from: Table<Row>,
	where:
		| Expr<'boolean', unknown>
		| ((sub: Table<Row>) => Expr<'boolean', unknown>)
): Expr<'boolean', boolean> {
	return not(exists(from, where)) as Expr<'boolean', boolean>
}

/** Null only when every item can be null; a plain fallback value is never null. */
type Coalesced<V, Rest> = [Rest] extends [never]
	? V
	: null extends Rest
		? V | Rest
		: NonNullable<V> | Rest

/** Folds nullability left-to-right across a tuple so a later non-null fallback strips `null`. */
type CoalescedTuple<
	V,
	R extends readonly unknown[]
> = number extends R['length']
	? Coalesced<V, ValuesOf<R[number]>>
	: R extends readonly [infer Head, ...infer Tail]
		? null extends V
			? CoalescedTuple<NonNullable<V> | ValuesOf<Head>, Tail>
			: V
		: V

export function coalesce<
	T extends SqlType,
	V extends ParamValue,
	const R extends readonly Operand<NoInfer<T>>[]
>(first: Expr<T, V>, ...rest: R): Expr<T, CoalescedTuple<V, R>> {
	return new Expr({
		kind: 'coalesce',
		items: [first.node, ...rest.map((item) => toNode(item))]
	})
}

/** Matches `item` against a fixed list of values. */
export function inList<T extends SqlType, V extends ParamValue>(
	item: Expr<T, V>,
	values: readonly NonNullable<NoInfer<V>>[]
): Expr<'boolean'> {
	return list(item, values, false)
}

/** Matches when `item` is not in a fixed list of values (`NOT IN`). */
export function notInList<T extends SqlType, V extends ParamValue>(
	item: Expr<T, V>,
	values: readonly NonNullable<NoInfer<V>>[]
): Expr<'boolean'> {
	return list(item, values, true)
}

function list(
	item: Expr<SqlType, unknown>,
	values: readonly ParamValue[],
	negated: boolean
): Expr<'boolean'> {
	return new Expr({
		kind: 'in',
		item: item.node,
		values: values.map((value) => toNode(value)),
		negated
	})
}

/** `item` as text, for example to compare an enum column with a value outside the enum. */
export function toText<V>(
	item: Expr<SqlType, V>
): Expr<'string', string | NullOf<V>> {
	return new Expr({ kind: 'toText', item: item.node })
}

/** Lowercases a string expression, preserving nullability. */
export function lower<V extends string | null>(
	item: Expr<'string', V>
): Expr<'string', string | NullOf<V>> {
	return new Expr({ kind: 'lower', item: item.node })
}

/** Escapes `\`, `%` and `_` so `text` matches itself inside a `LIKE` pattern. */
export function escapeLike(text: string): string {
	return text.replace(/[\\%_]/g, '\\$&')
}

/** Case-insensitive SQL `LIKE` pattern match (`%` matches any sequence, `_` any single char, `\` escapes). */
export function ilike(
	item: Expr<'string', unknown>,
	pattern: string
): Expr<'boolean'> {
	return new Expr({
		kind: 'like',
		item: item.node,
		pattern,
		caseInsensitive: true
	})
}

/** Case-insensitive substring match; special LIKE characters are escaped automatically. */
export function contains(
	item: Expr<'string', unknown>,
	text: string
): Expr<'boolean'> {
	return ilike(item, `%${escapeLike(text)}%`)
}

/** Case-insensitive prefix match; special LIKE characters are escaped automatically. */
export function startsWith(
	item: Expr<'string', unknown>,
	prefix: string
): Expr<'boolean'> {
	return ilike(item, `${escapeLike(prefix)}%`)
}

/** Case-insensitive suffix match; special LIKE characters are escaped automatically. */
export function endsWith(
	item: Expr<'string', unknown>,
	suffix: string
): Expr<'boolean'> {
	return ilike(item, `%${escapeLike(suffix)}`)
}

/**
 * Floating-point elapsed time `end - start` in `unit` (`'seconds'`, `'minutes'`, `'hours'`,
 * `'days'`). Null when either timestamp is null.
 */
export function duration<E extends Date | null, S extends Date | null>(
	end: Expr<'timestamp', E>,
	start: Expr<'timestamp', S>,
	unit: DurationUnit = 'seconds'
): Expr<'number', number | NullOf<E> | NullOf<S>> {
	return new Expr({
		kind: 'duration',
		end: end.node,
		start: start.node,
		unit
	})
}

/**
 * The moment the query runs, minus `minutes`, such as "created in the last 15 minutes". The
 * query's clock supplies the moment, so it follows the `now` option of `createAnalytics`.
 */
export function minutesAgo(minutes: number): Expr<'timestamp', Date> {
	return new Expr({ kind: 'minutesAgo', minutes })
}

/** Follows the join chain up to the table that is not joined to anything. */
export function rootOf(ref: TableRef): TableRef {
	let current = ref
	while (current.join) current = current.join.parent

	return current
}

/** True when array column `column` contains `value` (`$1 = ANY(col)` on Postgres, `has(col, v)` on ClickHouse). */
export function arrayContains<
	T extends 'string' | 'number',
	V extends ParamValue
>(column: ArrayExpr<T, V>, value: NoInfer<V>): Expr<'boolean'> {
	return new Expr({
		kind: 'arrayOp',
		op: 'contains',
		item: column.node,
		values: [{ kind: 'param', value }]
	})
}

/** True when array column `column` contains at least one element from `values`. */
export function arrayOverlaps<
	T extends 'string' | 'number',
	V extends ParamValue
>(column: ArrayExpr<T, V>, values: readonly NoInfer<V>[]): Expr<'boolean'> {
	return new Expr({
		kind: 'arrayOp',
		op: 'overlaps',
		item: column.node,
		values: values.map((value) => ({ kind: 'param', value }))
	})
}

/** True when array column `column` contains every element in `values`. */
export function arrayContainsAll<
	T extends 'string' | 'number',
	V extends ParamValue
>(column: ArrayExpr<T, V>, values: readonly NoInfer<V>[]): Expr<'boolean'> {
	if (values.length === 0) {
		return new Expr({
			kind: 'compare',
			op: '=',
			left: { kind: 'param', value: 1 },
			right: { kind: 'param', value: 1 }
		})
	}
	const items = values.map((v) => arrayContains(column, v).node)
	return new Expr(
		items.length === 1 && items[0]
			? items[0]
			: { kind: 'logical', op: 'and', items }
	)
}

/** Invokes `visit` on each direct child of `node` without allocating intermediate arrays. */
export function forEachChild(
	node: ExprNode,
	visit: (child: ExprNode) => void
): void {
	switch (node.kind) {
		case 'compare':
		case 'arithmetic':
			visit(node.left)
			visit(node.right)
			return
		case 'duration':
			visit(node.end)
			visit(node.start)
			return
		case 'logical':
		case 'coalesce':
			for (let i = 0; i < node.items.length; i++) {
				const item = node.items[i]
				if (item) visit(item)
			}
			return
		case 'not':
		case 'isNull':
		case 'lower':
		case 'toText':
		case 'like':
		case 'jsonField':
		case 'timeBucket':
		case 'timePart':
			visit(node.item)
			return
		case 'in':
		case 'arrayOp':
			visit(node.item)
			for (let i = 0; i < node.values.length; i++) {
				const value = node.values[i]
				if (value) visit(value)
			}
			return
		case 'case':
			for (let i = 0; i < node.branches.length; i++) {
				const branch = node.branches[i]
				if (branch) {
					visit(branch.when)
					visit(branch.result)
				}
			}
			if (node.otherwise) visit(node.otherwise)
			return
		case 'aggregate':
			if (node.arg) visit(node.arg)
			if (node.where) visit(node.where)
			return
		case 'exists':
			visit(node.where)
			return
		case 'column':
		case 'param':
		case 'minutesAgo':
			return
	}
}

/** Visits every node in a tree, depth first (inlined to avoid per-node closure allocations). */
export function walk(node: ExprNode, visit: (node: ExprNode) => void): void {
	visit(node)
	switch (node.kind) {
		case 'column':
		case 'param':
		case 'minutesAgo':
			return
		case 'compare':
		case 'arithmetic':
			walk(node.left, visit)
			walk(node.right, visit)
			return
		case 'duration':
			walk(node.end, visit)
			walk(node.start, visit)
			return
		case 'logical':
		case 'coalesce': {
			const items = node.items
			for (let i = 0; i < items.length; i++) walk(items[i] as ExprNode, visit)
			return
		}
		case 'not':
		case 'isNull':
		case 'lower':
		case 'toText':
		case 'like':
		case 'jsonField':
		case 'timeBucket':
		case 'timePart':
			walk(node.item, visit)
			return
		case 'in':
		case 'arrayOp': {
			walk(node.item, visit)
			const vals = node.values
			for (let i = 0; i < vals.length; i++) walk(vals[i] as ExprNode, visit)
			return
		}
		case 'case': {
			const branches = node.branches
			for (let i = 0; i < branches.length; i++) {
				const b = branches[i]
				if (b) {
					walk(b.when, visit)
					walk(b.result, visit)
				}
			}
			if (node.otherwise) walk(node.otherwise, visit)
			return
		}
		case 'aggregate':
			if (node.arg) walk(node.arg, visit)
			if (node.where) walk(node.where, visit)
			return
		case 'exists':
			walk(node.where, visit)
			return
	}
}

/** A plain column node. */
export type ColumnNode = Extract<ExprNode, { kind: 'column' }>

/** A type-checked pair mapping a base-table column to a target-table column. */
export type ColumnMapping = readonly [ColumnNode, ColumnNode]

/**
 * Type-checked column mapping pair used by `defineRollup({ columns })` and
 * `dimension.relation({ lookup: { scopeColumns } })`. Both sides must be plain columns of
 * matching SQL and value types.
 */
export function mapColumn<T extends SqlType, V>(
	from: Expr<T, V>,
	to: Expr<T, V>
): ColumnMapping {
	if (from.node.kind !== 'column' || to.node.kind !== 'column') {
		throw new Error(
			'mapColumn expects plain table.col(...) expressions on both sides'
		)
	}
	return [from.node, to.node]
}

/** Indexes `ColumnMapping` pairs by source `TableRef` identity and column name. */
export function buildColumnMap(
	mappings: readonly ColumnMapping[]
): Map<TableRef, Map<string, ExprNode>> {
	const map = new Map<TableRef, Map<string, ExprNode>>()
	for (const [from, to] of mappings) {
		let cols = map.get(from.table)
		if (!cols) {
			cols = new Map()
			map.set(from.table, cols)
		}
		cols.set(from.column, to)
	}
	return map
}

/** Transforms every node in an `ExprNode` tree bottom-up, returning a new tree. */
function mapNode(node: ExprNode, fn: (node: ExprNode) => ExprNode): ExprNode {
	let mapped: ExprNode
	switch (node.kind) {
		case 'compare':
		case 'arithmetic':
			mapped = {
				...node,
				left: mapNode(node.left, fn),
				right: mapNode(node.right, fn)
			}
			break
		case 'duration':
			mapped = {
				...node,
				end: mapNode(node.end, fn),
				start: mapNode(node.start, fn)
			}
			break
		case 'logical':
		case 'coalesce':
			mapped = {
				...node,
				items: node.items.map((item) => mapNode(item, fn))
			}
			break
		case 'not':
		case 'isNull':
		case 'lower':
		case 'toText':
		case 'like':
		case 'jsonField':
		case 'timeBucket':
		case 'timePart':
			mapped = { ...node, item: mapNode(node.item, fn) }
			break
		case 'in':
		case 'arrayOp':
			mapped = {
				...node,
				item: mapNode(node.item, fn),
				values: node.values.map((v) => mapNode(v, fn))
			}
			break
		case 'case':
			mapped = {
				...node,
				branches: node.branches.map((branch) => ({
					when: mapNode(branch.when, fn),
					result: mapNode(branch.result, fn)
				})),
				otherwise: node.otherwise ? mapNode(node.otherwise, fn) : null
			}
			break
		case 'aggregate':
			mapped = {
				...node,
				arg: node.arg ? mapNode(node.arg, fn) : null,
				where: node.where ? mapNode(node.where, fn) : null
			}
			break
		case 'exists':
			mapped = { ...node, where: mapNode(node.where, fn) }
			break
		case 'column':
		case 'param':
		case 'minutesAgo':
			mapped = node
			break
	}
	return fn(mapped)
}

/**
 * Rewrites column references in `node` using `columnMap`.
 * Fail-closed: returns `null` if any column is unmapped, if any `exists` node is encountered,
 * or if an unmapped joined-table column is encountered.
 */
export function rewriteColumnNodes(
	node: ExprNode,
	columnMap: ReadonlyMap<TableRef, ReadonlyMap<string, ExprNode>>
): ExprNode | null {
	let failed = false
	const rewritten = mapNode(node, (inner) => {
		if (failed) return inner
		if (inner.kind === 'exists') {
			failed = true
			return inner
		}
		if (inner.kind === 'column') {
			const replacement = columnMap.get(inner.table)?.get(inner.column)
			if (!replacement) {
				failed = true
				return inner
			}
			return replacement
		}
		return inner
	})
	return failed ? null : rewritten
}

/** Rewrites every column reference on `from` in `node` to reference `to`. */
export function replaceTableRef(
	node: ExprNode,
	from: TableRef,
	to: TableRef
): ExprNode {
	return mapNode(node, (inner) =>
		inner.kind === 'column' && inner.table === from
			? { ...inner, table: to }
			: inner
	)
}

/** True when any node in the tree matches `predicate`, stopping at the first match. */
export function someNode(
	node: ExprNode,
	predicate: (node: ExprNode) => boolean
): boolean {
	if (predicate(node)) return true
	switch (node.kind) {
		case 'column':
		case 'param':
		case 'minutesAgo':
			return false
		case 'compare':
		case 'arithmetic':
			return someNode(node.left, predicate) || someNode(node.right, predicate)
		case 'duration':
			return someNode(node.end, predicate) || someNode(node.start, predicate)
		case 'logical':
		case 'coalesce': {
			const items = node.items
			for (let i = 0; i < items.length; i++) {
				if (someNode(items[i] as ExprNode, predicate)) return true
			}
			return false
		}
		case 'not':
		case 'isNull':
		case 'lower':
		case 'toText':
		case 'like':
		case 'jsonField':
		case 'timeBucket':
		case 'timePart':
			return someNode(node.item, predicate)
		case 'in':
		case 'arrayOp': {
			if (someNode(node.item, predicate)) return true
			const vals = node.values
			for (let i = 0; i < vals.length; i++) {
				if (someNode(vals[i] as ExprNode, predicate)) return true
			}
			return false
		}
		case 'case': {
			const branches = node.branches
			for (let i = 0; i < branches.length; i++) {
				const b = branches[i]
				if (
					b &&
					(someNode(b.when, predicate) || someNode(b.result, predicate))
				) {
					return true
				}
			}
			return node.otherwise ? someNode(node.otherwise, predicate) : false
		}
		case 'aggregate':
			return (
				(node.arg !== null && someNode(node.arg, predicate)) ||
				(node.where !== null && someNode(node.where, predicate))
			)
		case 'exists':
			return someNode(node.where, predicate)
	}
}

const hasExistsCache = new WeakMap<ExprNode, boolean>()

/**
 * True when the tree holds an `exists` subquery. Joined tables' `ON` clauses are not part of
 * the tree: a column brings its join along, so check those where joins are rendered.
 */
export function hasExists(node: ExprNode | null | undefined): boolean {
	if (!node) return false
	const cached = hasExistsCache.get(node)
	if (cached !== undefined) return cached
	const result = someNode(node, (inner) => inner.kind === 'exists')
	hasExistsCache.set(node, result)
	return result
}

const canonicalExprCache = new WeakMap<object, string>()
const canonicalTableCache = new WeakMap<TableRef, string>()

// Within a plan, table occurrences are identities. Two unaliased joins to the same
// table may use different ON clauses. Following join.on recursively would also cycle.
let nextTableId = 0

export function canonicalTableRef(ref: TableRef): string {
	let cached = canonicalTableCache.get(ref)
	if (cached === undefined) {
		cached = String(nextTableId++)
		canonicalTableCache.set(ref, cached)
	}
	return cached
}

function canonicalArray(items: readonly unknown[]): string {
	let out = '['
	for (let i = 0; i < items.length; i++) {
		if (i > 0) out += ','
		out += canonicalJson(items[i])
	}
	return `${out}]`
}

function canonicalExprNode(node: ExprNode): string | null {
	switch (node.kind) {
		case 'column':
			return `{"column":${JSON.stringify(node.column)},"kind":"column","table":${canonicalTableRef(node.table)}}`
		case 'param':
			return `{${node.inline !== undefined ? `"inline":${node.inline ? 'true' : 'false'},` : ''}"kind":"param","value":${canonicalJson(node.value)}}`
		case 'compare':
			return `{"kind":"compare","left":${canonicalJson(node.left)},"op":${JSON.stringify(node.op)},"right":${canonicalJson(node.right)}}`
		case 'logical':
			return `{"items":${canonicalArray(node.items)},"kind":"logical","op":"${node.op}"}`
		case 'not':
			return `{"item":${canonicalJson(node.item)},"kind":"not"}`
		case 'isNull':
			return `{"item":${canonicalJson(node.item)},"kind":"isNull","negated":${node.negated ? 'true' : 'false'}}`
		case 'in':
			return `{"item":${canonicalJson(node.item)},"kind":"in","negated":${node.negated ? 'true' : 'false'},"values":${canonicalArray(node.values)}}`
		case 'coalesce':
			return `{"items":${canonicalArray(node.items)},"kind":"coalesce"}`
		case 'arithmetic':
			return `{"kind":"arithmetic","left":${canonicalJson(node.left)},"op":"${node.op}","right":${canonicalJson(node.right)}}`
		case 'lower':
			return `{"item":${canonicalJson(node.item)},"kind":"lower"}`
		case 'toText':
			return `{"item":${canonicalJson(node.item)},"kind":"toText"}`
		case 'aggregate':
			return `{"arg":${canonicalJson(node.arg)},"fn":"${node.fn}","kind":"aggregate",${node.maxKeys !== undefined ? `"maxKeys":${node.maxKeys},` : ''}${node.percentile !== undefined ? `"percentile":${canonicalJson(node.percentile)},` : ''}"where":${canonicalJson(node.where)}}`
		case 'exists':
			return `{"kind":"exists","negated":${node.negated ? 'true' : 'false'},"table":${canonicalTableRef(node.table)},"where":${canonicalJson(node.where)}}`
		case 'timeBucket':
			return `{${node.dateOnly !== undefined ? `"dateOnly":${node.dateOnly ? 'true' : 'false'},` : ''}"item":${canonicalJson(node.item)},"kind":"timeBucket","timezone":${JSON.stringify(node.timezone)},"unit":"${node.unit}"}`
		case 'timePart':
			return `{${node.dateOnly !== undefined ? `"dateOnly":${node.dateOnly ? 'true' : 'false'},` : ''}${node.dayGrain !== undefined ? `"dayGrain":${node.dayGrain ? 'true' : 'false'},` : ''}"item":${canonicalJson(node.item)},"kind":"timePart","part":"${node.part}","timezone":${JSON.stringify(node.timezone)}}`
		default:
			return null
	}
}

/** Expression equality within this process only. Never use these keys for persisted results. */
export function canonicalJson(value: unknown): string {
	if (value === null) return 'null'
	if (typeof value === 'boolean') return value ? 'true' : 'false'
	if (typeof value === 'number') {
		return Number.isFinite(value) ? String(value) : 'null'
	}
	if (typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
	if (value instanceof Date) return `"${value.toISOString()}"`
	if (Array.isArray(value)) return canonicalArray(value)
	// A joined table's `join.on` refers back to the table.
	if ('name' in value && 'alias' in value && 'join' in value) {
		return canonicalTableRef(value as TableRef)
	}
	// Immutable ExprNode AST objects are hashed repeatedly by the planner/compiler.
	const isExprNode = 'kind' in value && !('label' in value)
	if (isExprNode) {
		const cached = canonicalExprCache.get(value)
		if (cached !== undefined) return cached
		const fast = canonicalExprNode(value as ExprNode)
		if (fast !== null) {
			canonicalExprCache.set(value, fast)
			return fast
		}
	}
	const keys = Object.keys(value).sort()
	let out = '{'
	let first = true
	const rec = value as Record<string, unknown>
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i] as string
		const item = rec[key]
		if (item === undefined) continue
		if (!first) out += ','
		first = false
		out += `${JSON.stringify(key)}:${canonicalJson(item)}`
	}
	out += '}'
	if (isExprNode) canonicalExprCache.set(value, out)
	return out
}
