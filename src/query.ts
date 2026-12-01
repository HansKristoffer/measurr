import { z } from 'zod'
import type {
	AnyDataset,
	AnyDimension,
	AnyMeasure,
	Dataset,
	DimensionValue,
	MeasureResult,
	MeasureValue,
	MoneyUnit,
	SqlMeasureKey
} from './dataset.js'
import type { TimeBucketUnit } from './expr.js'
import {
	type IsoDate,
	type IsoHour,
	MAX_PERIOD_DAYS,
	type PeriodInput,
	type PeriodPreset,
	type TimeBucketKey
} from './period.js'

export const MAX_MEASURES = 4
export const MAX_GROUP_BY = 2
export const MAX_LIMIT = 100
export const DEFAULT_LIMIT = 20
export const MAX_GROUPING_SETS = 32
export const MAX_GROUPING_SET_COLUMNS = 16

/** Compile-time tuple caps for `measures` and `groupBy`, parameterized by `createAnalytics`. */
export type QueryCaps<
	MaxM extends number = number,
	MaxG extends number = number
> = {
	readonly maxMeasures: MaxM
	readonly maxGroupBy: MaxG
}

export type DefaultQueryCaps = QueryCaps<
	typeof MAX_MEASURES,
	typeof MAX_GROUP_BY
>

const PERIOD_PRESETS = [
	'today',
	'yesterday',
	'thisWeek',
	'lastWeek',
	'thisMonth',
	'lastMonth',
	'thisQuarter',
	'lastQuarter',
	'thisYear',
	'lastYear'
] as const satisfies readonly PeriodPreset[]

/** How a query compares against an earlier period. */
export type ComparisonMode =
	| 'previousPeriod'
	| 'sameWeekdays'
	| 'previousYear'
	| 'previousYearSameWeekdays'

export const COMPARISON_MODES = [
	'previousPeriod',
	'sameWeekdays',
	'previousYear',
	'previousYearSameWeekdays'
] as const satisfies readonly ComparisonMode[]

// ---------------------------------------------------------------------------------------------
// Static types

type EmptinessFilter<Name> = { dimension: Name; op: 'isEmpty' | 'isNotEmpty' }

type RangeFilter<Name extends string, T> =
	| { dimension: Name; op: 'between'; from: T; to?: T | undefined }
	| { dimension: Name; op: 'between'; from?: T | undefined; to: T }
	| { dimension: Name; op: 'gt' | 'gte' | 'lt' | 'lte'; value: T }

type TimeFilterValue<Dim> = Dim extends { keyType?: infer K }
	? NonNullable<K> extends TimeBucketKey
		? NonNullable<K>
		: IsoDate
	: IsoDate

type OpenFilterValue<K> = [unknown] extends [K]
	? string | number
	: NonNullable<K> extends number
		? string | number
		: string

type FilterFor<Name extends string, Dim> = Dim extends {
	category: 'closed'
	keyType?: infer K
}
	?
			| {
					dimension: Name
					op: 'in' | 'notIn'
					values: readonly NonNullable<K>[]
			  }
			| EmptinessFilter<Name>
	: Dim extends { category: 'open'; keyType?: infer K }
		? // Open sets take keys (string or number for numeric key columns) or labels; labels resolve at query time.
				| {
						dimension: Name
						op: 'in' | 'notIn'
						values: readonly OpenFilterValue<K>[]
				  }
				| EmptinessFilter<Name>
		: Dim extends { category: 'numeric' }
			? RangeFilter<Name, number> | EmptinessFilter<Name>
			: RangeFilter<Name, TimeFilterValue<Dim>> | EmptinessFilter<Name>

/** Dimensions a query may group by: all but `filterOnly` ones. */
export type GroupableKey<Dm> = {
	[K in keyof Dm & string]: Dm[K] extends { groupable: false } ? never : K
}[keyof Dm & string]

/** Groupable dimensions allowed inside `groupingSets` (excludes `manyToMany` to prevent inflation). */
export type NonManyToManyGroupableKey<Dm> = {
	[K in keyof Dm & string]: Dm[K] extends
		| { groupable: false }
		| { kind: 'manyToMany' }
		? never
		: K
}[keyof Dm & string]

/** Dimensions a query may filter by: all but `groupOnly` ones. */
export type FilterableKey<Dm> = {
	[K in keyof Dm & string]: Dm[K] extends { filterable: false } ? never : K
}[keyof Dm & string]

/** What a conditional filter leaves behind (`status && { ... }`); `query` drops these. */
type Skipped = false | null | undefined | 0 | ''

export type DatasetFilter<Dm> = {
	[Name in keyof Dm & string]: Dm[Name] extends { filterable: false }
		? never
		: FilterFor<Name, Dm[Name]>
}[keyof Dm & string]

/** The query one dataset accepts. Distributes over a union of datasets. */
export type DatasetQuery<DS> =
	DS extends Dataset<infer K, infer M, infer Dm, infer T>
		? {
				dataset: K
				measures: readonly (keyof M & string)[]
				groupBy?: readonly GroupableKey<Dm>[] | undefined
				/**
				 * Compute multiple groupings in a single database scan (`GROUP BY GROUPING SETS`).
				 * Every dimension listed in a set must also appear in `groupBy`; `manyToMany`
				 * dimensions are disallowed. App-only (omitted from `querySchema`).
				 */
				groupingSets?:
					| readonly (readonly NonManyToManyGroupableKey<Dm>[])[]
					| undefined
				/** Every filter must match. Falsy entries are skipped, for `condition && { ... }`. */
				filters?: readonly (DatasetFilter<Dm> | Skipped)[] | undefined
				/** Null or omitted: the default period. */
				period?:
					| ([T] extends [never] ? { readonly all: true } : PeriodInput)
					| null
					| undefined
				time?: ([T] extends [never] ? never : T) | undefined
				compareToPrevious?: ([T] extends [never] ? false : boolean) | undefined
				/**
				 * Compare with `'previousPeriod'` (same length immediately before) or `'previousYear'`
				 * (same local dates one year earlier). Takes precedence over `compareToPrevious`.
				 */
				compare?: ([T] extends [never] ? never : ComparisonMode) | undefined
				sort?:
					| {
							by: SqlMeasureKey<M> | GroupableKey<Dm>
							direction?: 'asc' | 'desc' | undefined
					  }
					| undefined
				limit?: number | undefined
				/**
				 * False skips the ungrouped totals statement of a grouped query; the result then has
				 * no `totals`. Not offered to models (`querySchema` leaves it out). Defaults to true.
				 */
				totals?: boolean | undefined
			}
		: never

/** Extract the key, measure, dimension or time keys directly from a `Dataset` type. */
export type DatasetKey<D> = D extends Dataset<infer K> ? K : never
export type DatasetMeasureKey<D> =
	D extends Dataset<string, infer M> ? keyof M & string : never
export type DatasetDimensionKey<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? keyof Dm & string
		: never
export type DatasetGroupableKey<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? GroupableKey<Dm>
		: never
export type DatasetFilterableKey<D> =
	D extends Dataset<string, Record<string, AnyMeasure>, infer Dm>
		? FilterableKey<Dm>
		: never
export type DatasetTimeKey<D> =
	D extends Dataset<
		string,
		Record<string, AnyMeasure>,
		Record<string, AnyDimension>,
		infer T
	>
		? T
		: never

type Simplify<T> = { [K in keyof T]: T[K] } & {}

type IsUnion<T, Whole = T> = T extends unknown
	? [Whole] extends [T]
		? false
		: true
	: never

/** Every key a `measures` or `groupBy` list `L` may hold. */
type Listed<L> = L extends readonly (infer K extends string)[] ? K : never

/** The keys one form of a list surely holds: the literal members of a literal list. */
type SureOf<L> = L extends readonly unknown[]
	? number extends L['length']
		? never
		: { [I in keyof L]: IsUnion<L[I]> extends true ? never : L[I] }[number]
	: never

/**
 * The keys a list holds whatever form it takes: all of `['orders', 'revenue']`, the shared
 * ones of `staff ? ['orders', 'margin'] : ['orders']`, and none of a `string[]` or of a list
 * that may be left out, since nothing says which keys those hold.
 */
type AlwaysListed<L> = [L] extends [never]
	? never
	: (L extends unknown ? (k: SureOf<L>) => void : never) extends (
				k: infer I
			) => void
		? I
		: never

/** `Q`'s list under `Name`, or undefined when the query has none. */
type ListOf<Q, Name extends 'measures' | 'groupBy'> = Name extends keyof Q
	? Q[Name]
	: undefined

/**
 * A result row for the lists `Measures` and `Groups` of a query: a key the query surely asks
 * for is there, and a key it may ask for is optional.
 */
export type ResultRow<
	M,
	Dm,
	Measures,
	Groups,
	SureG = AlwaysListed<Groups>
> = Simplify<
	{
		[G in SureG & keyof Dm]: DimensionValue<Dm[G]>
	} & {
		[G in Exclude<Listed<Groups>, SureG> & keyof Dm]?: DimensionValue<Dm[G]>
	} & ResultTotals<M, Measures>
>

type ResultRowWithTotals<
	Dm,
	Totals,
	Groups,
	SureG = AlwaysListed<Groups>
> = Simplify<
	{
		[G in SureG & keyof Dm]: DimensionValue<Dm[G]>
	} & {
		[G in Exclude<Listed<Groups>, SureG> & keyof Dm]?: DimensionValue<Dm[G]>
	} & Totals
>

export type ResultTotals<M, Measures, Sure = AlwaysListed<Measures>> = Simplify<
	{
		[Key in Sure & keyof M]: MeasureValue<M[Key]>
	} & {
		[Key in Exclude<Listed<Measures>, Sure> & keyof M]?: MeasureValue<M[Key]>
	}
>

/** The days a result covers: local days `from` to `to` (inclusive), or all time. */
export type ResultPeriod =
	| { from: IsoDate; to: IsoDate; timezone: string }
	| { all: true; timezone: string }

/** The period query `Q` names; null or none means the dataset's `Default`. */
type QueryPeriod<Q, Default> = Q extends unknown
	? 'period' extends keyof Q
		? OrDefault<Q['period' & keyof Q], Default>
		: Default
	: never
type OrDefault<P, Default> = P extends null | undefined ? Default : P
type PeriodShape<P> = P extends { all: true }
	? Extract<ResultPeriod, { all: true }>
	: Exclude<ResultPeriod, { all: true }>

/** A grouped dimension of a result, as the dataset describes it. */
export type ResultGroupField = {
	key: string
	label: string
	kind: AnyDimension['kind']
	/** For a time bucket: what one bucket is. */
	unit?: TimeBucketUnit
	/** For an enum or computed dimension: every value it can have, in definition order. */
	values?: { key: string; label: string }[]
}

/** Currency metadata stamped on `fields.measures[i].money` for `money` measures. */
export type ResultMeasureMoney = {
	unit: MoneyUnit
	/** Resolved ISO 4217 currency code when all rows share one currency, or `null` when rows span multiple currencies or 0 rows matched. */
	currency: string | null
	/** Minor-unit exponent when `currency` is known, or `null` when `currency` is `null`. */
	minorUnits: number | null
}

/** A measure of a result, as the dataset describes it. */
export type ResultMeasureField = {
	key: string
	label: string
	/** `count`: a whole number, never null. `ratio`: 0-1. `money`: currency-scoped amount. `number`: the rest. */
	valueType: MeasureResult
	money?: ResultMeasureMoney | undefined
}

/** What a result's row keys are: its grouped dimensions and its measures, in query order. */
export type ResultFields = {
	groupBy: ResultGroupField[]
	measures: ResultMeasureField[]
}

/** One grouping set inside a `groupingSets` query result. */
export type GroupingSetResult<
	Row,
	GroupKeys extends readonly string[] = readonly string[]
> = {
	groupBy: GroupKeys
	rows: Row[]
}

export type QueryResult<
	Row,
	Totals,
	Period extends ResultPeriod = ResultPeriod
> = {
	period: Period
	rows: Row[]
	totals: Totals
	/** Only for a range: an all-time period has no previous period. */
	previous?: {
		period: { from: IsoDate; to: IsoDate; timezone: string }
		rows: Row[]
		totals: Totals
	}
	notes: string[]
	/** Whether the period's rows were cut at the query's `limit`. */
	truncated: boolean
	fields: ResultFields
}

/** What a query with `totals: false` returns: no totals for either period. */
export type ResultWithoutTotals<
	Row,
	Period extends ResultPeriod = ResultPeriod
> = Simplify<
	Omit<QueryResult<Row, never, Period>, 'totals' | 'previous'> & {
		previous?: {
			period: { from: IsoDate; to: IsoDate; timezone: string }
			rows: Row[]
		}
	}
>

type LooseRow<M, Dm> = Simplify<
	{ [G in keyof Dm & string]?: DimensionValue<Dm[G]> } & {
		[K in keyof M & string]?: MeasureValue<M[K]>
	}
>

type LooseTotals<M> = Simplify<{ [K in keyof M & string]?: MeasureValue<M[K]> }>

/** What `analytics.resultSchema(key)` parses: any query result of dataset `D`. */
export type DatasetResult<D> =
	D extends Dataset<string, infer M, infer Dm>
		? {
				period: ResultPeriod
				rows: LooseRow<M, Dm>[]
				totals?: LooseTotals<M>
				groupingSets?: GroupingSetResult<LooseRow<M, Dm>, string[]>[]
				previous?: {
					period: { from: IsoDate; to: IsoDate; timezone: string }
					rows: LooseRow<M, Dm>[]
					totals?: LooseTotals<M>
					groupingSets?: GroupingSetResult<LooseRow<M, Dm>, string[]>[]
				}
				notes: string[]
				truncated: boolean
				fields?: ResultFields
			}
		: never

type WithTotals<Q, Row, Totals, Period extends ResultPeriod> = Q extends {
	totals: false
}
	? ResultWithoutTotals<Row, Period>
	: QueryResult<Row, Totals, Period>

type GroupingSetsOf<Q> = 'groupingSets' extends keyof Q
	? Q['groupingSets']
	: undefined

type MappedGroupingSets<Dm, Totals, Sets> = Sets extends readonly unknown[]
	? {
			-readonly [I in keyof Sets]: Sets[I] extends readonly string[]
				? GroupingSetResult<ResultRowWithTotals<Dm, Totals, Sets[I]>, Sets[I]>
				: never
		}
	: never

type WithGroupingSets<Q, Dm, Totals, R extends { previous?: unknown }> = [
	Exclude<GroupingSetsOf<Q>, undefined>
] extends [never]
	? R
	: undefined extends GroupingSetsOf<Q>
		? R & {
				groupingSets?: MappedGroupingSets<
					Dm,
					Totals,
					Exclude<GroupingSetsOf<Q>, undefined>
				>
				previous?: {
					groupingSets?: MappedGroupingSets<
						Dm,
						Totals,
						Exclude<GroupingSetsOf<Q>, undefined>
					>
				}
			}
		: R & {
				groupingSets: MappedGroupingSets<Dm, Totals, GroupingSetsOf<Q>>
				previous?: {
					groupingSets: MappedGroupingSets<Dm, Totals, GroupingSetsOf<Q>>
				}
			}

/** `previous` is there whenever the query literally asks for it. */
type WithPrevious<Q, R extends { previous?: unknown }> = Q extends
	| { compareToPrevious: true }
	| { compare: ComparisonMode }
	? Simplify<Omit<R, 'previous'> & { previous: NonNullable<R['previous']> }>
	: R

type ResultForDataset<
	D,
	Q,
	Totals = D extends Dataset<string, infer M>
		? ResultTotals<M, ListOf<Q, 'measures'>>
		: never
> =
	D extends Dataset<string, infer _M, infer Dm, string, infer P>
		? WithPrevious<
				Q,
				WithGroupingSets<
					Q,
					Dm,
					Totals,
					WithTotals<
						Q,
						ResultRowWithTotals<Dm, Totals, ListOf<Q, 'groupBy'>>,
						Totals,
						PeriodShape<QueryPeriod<Q, P>>
					>
				>
			>
		: never

/**
 * The typed result of query `Q` against the datasets `DS`. A query written out in place gives
 * rows with exactly its measures and groupings; one built at runtime (a parsed request, a
 * `string[]` of measures) gives rows whose keys are optional.
 */
export type ResultOf<DS, Q> = Q extends { dataset: infer K extends string }
	? ResultForDataset<Extract<DS, { readonly key: K }>, Q>
	: never

/** True iff literal tuple `L` has length strictly greater than `Max`. False for wide `number`. */
type ExceedsTuple<
	L extends readonly unknown[],
	Max extends number
> = `${Max}` extends keyof L ? true : false

/** Enforces 1..Max measures on literal tuples while leaving runtime arrays to runtime validation. */
type CheckMeasuresTuple<L, Max extends number> = L extends readonly unknown[]
	? number extends L['length']
		? unknown
		: L['length'] extends 0
			? { measures: readonly [atLeastOneMeasure: unknown, ...unknown[]] }
			: ExceedsTuple<L, Max> extends true
				? { measures: { readonly length: Max } }
				: unknown
	: unknown

/** Enforces at most Max grouped dimensions on literal tuples. */
type CheckGroupByTuple<L, Max extends number> = L extends readonly unknown[]
	? number extends L['length']
		? unknown
		: ExceedsTuple<L, Max> extends true
			? { groupBy?: { readonly length: Max } | undefined }
			: unknown
	: unknown

type RulesOf<DS, Q, Caps extends QueryCaps> = DS extends {
	readonly key: infer K
	readonly defaultPeriod: infer P
}
	? Q extends { dataset: K }
		? DatasetQuery<DS> &
				CheckMeasuresTuple<ListOf<Q, 'measures'>, Caps['maxMeasures']> &
				CheckGroupByTuple<ListOf<Q, 'groupBy'>, Caps['maxGroupBy']> & {
					groupingSets?:
						| readonly (readonly Listed<ListOf<Q, 'groupBy'>>[])[]
						| undefined
					sort?:
						| {
								by: Listed<ListOf<Q, 'measures'>> | Listed<ListOf<Q, 'groupBy'>>
						  }
						| undefined
					compareToPrevious?: [QueryPeriod<Q, P>] extends [{ all: true }]
						? false | undefined
						: boolean | undefined
					compare?: [QueryPeriod<Q, P>] extends [{ all: true }]
						? undefined
						: ComparisonMode | undefined
				}
		: never
	: never

/**
 * What a query written out in place is held to:
 * - checked against only the dataset it names (avoiding expanding every dataset's filter union),
 *   so a mistake is reported on the property that has it and typechecking stays fast;
 * - enforces 1..maxMeasures and at most maxGroupBy grouped dimensions on literal tuples;
 * - every dimension in `groupingSets` must appear in `groupBy`;
 * - `sort.by` must be one of its measures or grouped dimensions;
 * - `compareToPrevious` / `compare` are disallowed for an all-time or timeless period.
 *
 * Nothing is required while `Q` names no dataset yet. A function that passes its own generic
 * query on to `query` declares it the same way: `<const Q extends QueryRules<DS, Q> &
 * DatasetQuery<DS>>`; the `DatasetQuery` half gives the literal lists their contextual type.
 */
export type QueryRules<DS, Q, Caps extends QueryCaps = DefaultQueryCaps> = [
	RulesOf<DS, Q, Caps>
] extends [never]
	? unknown
	: RulesOf<DS, Q, Caps>

type HierarchyPrefixes<H extends readonly string[]> = number extends H['length']
	? readonly (readonly H[number][])[]
	: H extends readonly [...infer Init extends readonly string[], string]
		? readonly [readonly [...H], ...HierarchyPrefixes<readonly [...Init]>]
		: readonly [readonly []]

/**
 * Builds every prefix of a dimension hierarchy from finest to coarsest (SQL `ROLLUP` order),
 * e.g. `hierarchySets(['region', 'category'])` -> `[['region', 'category'], ['region'], []]`.
 */
export function hierarchySets<const H extends readonly string[]>(
	hierarchy: H
): HierarchyPrefixes<H> {
	const sets: string[][] = []
	for (let i = hierarchy.length; i >= 0; i--) {
		sets.push(hierarchy.slice(0, i))
	}
	return sets as unknown as HierarchyPrefixes<H>
}

type CrossOne<
	Item extends readonly string[],
	B extends readonly (readonly string[])[]
> = B extends readonly [
	infer BHead extends readonly string[],
	...infer BTail extends readonly (readonly string[])[]
]
	? readonly [readonly [...Item, ...BHead], ...CrossOne<Item, BTail>]
	: readonly []

type CrossSets<
	A extends readonly (readonly string[])[],
	B extends readonly (readonly string[])[]
> = number extends A['length']
	? readonly (readonly (A[number][number] | B[number][number])[])[]
	: number extends B['length']
		? readonly (readonly (A[number][number] | B[number][number])[])[]
		: A extends readonly [
					infer AHead extends readonly string[],
					...infer ATail extends readonly (readonly string[])[]
				]
			? readonly [...CrossOne<AHead, B>, ...CrossSets<ATail, B>]
			: readonly []

/**
 * Cartesian product of two grouping-set lists, e.g. crossing a location hierarchy with a
 * category hierarchy so every subtotal level runs in one `GROUPING SETS` scan.
 */
export function crossGroupingSets<
	const A extends readonly (readonly string[])[],
	const B extends readonly (readonly string[])[]
>(a: A, b: B): CrossSets<A, B> {
	const sets: string[][] = []
	for (const left of a) {
		for (const right of b) {
			sets.push([...left, ...right])
		}
	}
	return sets as unknown as CrossSets<A, B>
}

// ---------------------------------------------------------------------------------------------
// Runtime schemas

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** A real calendar day; the pattern has checked the shape and that month and day are in range. */
function isCalendarDate(date: string): boolean {
	const year = Number(date.slice(0, 4))
	const month = Number(date.slice(5, 7))
	const day = Number(date.slice(8, 10))
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
	return day <= (month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0))
}

// Not `z.iso.date()`: its JSON Schema carries a 290-character leap-year pattern, repeated for
// every date a model's schema offers. The short pattern plus a refinement accepts the same dates.
const isoDate = z
	.string()
	.regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
	.refine(isCalendarDate, 'Not a calendar date')
	.describe('A date, YYYY-MM-DD.') as unknown as z.ZodType<IsoDate>

const isoHour = z
	.string()
	.regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):00$/)
	.describe(
		'An hour bucket, YYYY-MM-DDTHH:00.'
	) as unknown as z.ZodType<IsoHour>

export function buildPeriodSchema(maxPeriodDays: number = MAX_PERIOD_DAYS) {
	return z.union([
		z.object({
			last: z.object({
				days: z
					.number()
					.int()
					.min(1)
					.max(maxPeriodDays)
					.describe('Number of days, ending today.')
			})
		}),
		z.object({ from: isoDate, to: isoDate.describe('Last day, inclusive.') }),
		z.object({ preset: z.enum(PERIOD_PRESETS) }),
		z
			.object({ all: z.literal(true) })
			.describe('Every row, with no time filter.')
	])
}

export const periodSchema = buildPeriodSchema(MAX_PERIOD_DAYS)

/** How the schema names a dataset's default period, so a model knows what omitting it means. */
function describePeriod(period: PeriodInput): string {
	if ('all' in period) return 'all time (no time filter)'
	if ('last' in period) return `the last ${period.last.days} days`
	if ('from' in period) return `${period.from} to ${period.to}`
	return period.preset
}

function describeList(
	entries: [string, { label: string; description?: string | undefined }][]
) {
	return entries
		.map(
			([key, entry]) =>
				`${key}: ${entry.label}${entry.description ? ` (${entry.description})` : ''}`
		)
		.join(' · ')
}

function nonEmpty(values: string[]): [string, ...string[]] | null {
	const [first, ...rest] = values
	return first === undefined ? null : [first, ...rest]
}

function filterSchema(key: string, dim: AnyDimension) {
	const dimension = z.literal(key)
	const description = `${dim.label}${dim.description ? `: ${dim.description}` : ''}`
	const emptiness = z.object({
		dimension,
		op: z.enum(['isEmpty', 'isNotEmpty'])
	})

	switch (dim.category) {
		case 'closed': {
			const labels: [string, { label: string }][] = Object.entries(
				dim.values
			).map(([value, label]) => [value, { label }])
			const keys = nonEmpty(labels.map(([value]) => value))
			if (!keys) throw new Error(`Dimension ${key} lists no values`)

			const values = z.array(z.enum(keys)).min(1).describe(describeList(labels))
			return z
				.discriminatedUnion('op', [
					z.object({ dimension, op: z.enum(['in', 'notIn']), values }),
					emptiness
				])
				.describe(description)
		}
		case 'open':
			return z
				.discriminatedUnion('op', [
					z.object({
						dimension,
						op: z.enum(['in', 'notIn']),
						values: z
							.array(z.union([z.string(), z.number()]))
							.min(1)
							.describe('Keys or names; names match case-insensitively.')
					}),
					emptiness
				])
				.describe(description)
		case 'numeric':
			return z
				.discriminatedUnion('op', [
					z.object({
						dimension,
						op: z.literal('between'),
						from: z.number().optional(),
						to: z.number().optional()
					}),
					z.object({
						dimension,
						op: z.enum(['gt', 'gte', 'lt', 'lte']),
						value: z.number()
					}),
					emptiness
				])
				.describe(`${description} (inclusive range or gt/gte/lt/lte)`)
		case 'time': {
			const hourly = dim.kind === 'timeBucket' && dim.unit === 'hour'
			const bound = hourly ? isoHour : isoDate
			return z
				.discriminatedUnion('op', [
					z.object({
						dimension,
						op: z.literal('between'),
						from: bound.optional(),
						to: bound.optional()
					}),
					z.object({
						dimension,
						op: z.enum(['gt', 'gte', 'lt', 'lte']),
						value: bound
					}),
					emptiness
				])
				.describe(
					`${description} (${hourly ? 'bucket start hours' : 'bucket start dates'}, inclusive between or gt/gte/lt/lte)`
				)
		}
	}
}

/** How a schema is built: `querySchema()` for callers, `parse` for what `query` accepts. */
export type QuerySchemaOptions = {
	/** The highest `limit`; `MAX_LIMIT` unless `createAnalytics({ maxLimit })` raises it. */
	maxLimit?: number | undefined
	/** The highest number of measures; `MAX_MEASURES` (4) unless `createAnalytics({ maxMeasures })` changes it. */
	maxMeasures?: number | undefined
	/** The highest number of grouped dimensions; `MAX_GROUP_BY` (2) unless `createAnalytics({ maxGroupBy })` changes it. */
	maxGroupBy?: number | undefined
	/** The highest period length in days; `MAX_PERIOD_DAYS` (731) unless `createAnalytics({ maxPeriodDays })` raises it. */
	maxPeriodDays?: number | undefined
	/** Adds the fields only app code may set (`totals`, `groupingSets`), which a model's schema leaves out. */
	parse?: boolean | undefined
}

function datasetQueryBranch(dataset: AnyDataset, options: QuerySchemaOptions) {
	const maxLimit = options.maxLimit ?? MAX_LIMIT
	const maxMeasures = options.maxMeasures ?? MAX_MEASURES
	const maxGroupBy = options.maxGroupBy ?? MAX_GROUP_BY
	const maxPeriodDays = options.maxPeriodDays ?? MAX_PERIOD_DAYS
	const datasetPeriodSchema =
		maxPeriodDays === MAX_PERIOD_DAYS
			? periodSchema
			: buildPeriodSchema(maxPeriodDays)
	const measures: [string, AnyMeasure][] = Object.entries(dataset.measures)
	const dimensions: [string, AnyDimension][] = Object.entries(
		dataset.dimensions
	)
	const groupable = dimensions.filter(([, dim]) => dim.groupable)
	const filterable = dimensions.filter(([, dim]) => dim.filterable)

	const measureKeys = nonEmpty(measures.map(([key]) => key))
	if (!measureKeys) throw new Error(`Dataset ${dataset.key} has no measures`)
	const groupKeys = nonEmpty(groupable.map(([key]) => key))
	const timeKeys = nonEmpty(Object.keys(dataset.time))
	// The database limits rows before a resolved measure exists, so it cannot sort them.
	const sqlMeasureKeys = measures
		.filter(([, entry]) => entry.kind !== 'resolved')
		.map(([key]) => key)
	const sortKeys =
		nonEmpty([...sqlMeasureKeys, ...(groupKeys ?? [])]) ?? measureKeys

	const notes = groupable
		.filter(([, dim]) => dim.kind === 'manyToMany' && dim.note)
		.map(([key, dim]) => `${key}: ${dim.kind === 'manyToMany' ? dim.note : ''}`)

	const [firstFilter, ...otherFilters] = filterable.map(([key, dim]) =>
		filterSchema(key, dim)
	)
	const filters =
		firstFilter &&
		z
			.array(z.discriminatedUnion('dimension', [firstFilter, ...otherFilters]))
			.optional()
			.describe('Every filter must match.')

	return z
		.object({
			dataset: z
				.literal(dataset.key)
				.describe(`${dataset.label}. ${dataset.description}`),
			measures: z
				.array(z.enum(measureKeys))
				.min(1)
				.max(maxMeasures)
				.describe(describeList(measures)),
			...(groupKeys && {
				groupBy: z
					.array(z.enum(groupKeys))
					.max(maxGroupBy)
					.optional()
					.describe([describeList(groupable), ...notes].join('\n'))
			}),
			...(options.parse && {
				groupingSets: z
					.array(z.array(groupKeys ? z.enum(groupKeys) : z.never()))
					.min(1)
					.max(MAX_GROUPING_SETS)
					.optional()
			}),
			...(filters && {
				// App code may leave falsy entries (`condition && { ... }`); a model may not.
				filters: options.parse
					? z.preprocess(
							(value) => (Array.isArray(value) ? value.filter(Boolean) : value),
							filters
						)
					: filters
			}),
			// Nullable as well: LLM tool callers send null for a field they leave out.
			period: (timeKeys
				? datasetPeriodSchema.describe(
						`Which days to count, in the organization timezone. Defaults to ${describePeriod(dataset.defaultPeriod)}. A range covers at most ${maxPeriodDays === MAX_PERIOD_DAYS ? 'two years' : `${maxPeriodDays} days`}.`
					)
				: z
						.object({ all: z.literal(true) })
						.describe(
							'This dataset has no time fields and always counts all rows.'
						)
			).nullish(),
			...(timeKeys && {
				time: z
					.enum(timeKeys)
					.optional()
					.describe(
						`Which time field the period applies to; time dimensions name their own. Defaults to ${dataset.defaultTime}. ${describeList(Object.entries(dataset.time))}`
					)
			}),
			...((timeKeys || options.parse) && {
				compareToPrevious: z
					.boolean()
					.optional()
					.describe("Same as compare: 'previousPeriod'."),
				compare: z
					.enum(COMPARISON_MODES)
					.optional()
					.describe(
						'Also return an earlier comparison period: previousPeriod (adjacent same length), sameWeekdays (shifted by whole weeks to align weekdays), previousYear (same dates a year earlier), or previousYearSameWeekdays (52 weeks earlier). Not for all-time periods.'
					)
			}),
			sort: z
				.object({
					by: z.enum(sortKeys),
					direction: z.enum(['asc', 'desc']).optional()
				})
				.optional()
				.describe(
					'One of the asked measures or grouped dimensions. Defaults to time order when grouped by time, otherwise the first measure, descending.'
				),
			limit: z
				.number()
				.int()
				.min(1)
				.max(maxLimit)
				.optional()
				.describe(`Maximum number of groups. Defaults to ${DEFAULT_LIMIT}.`),
			...(options.parse && { totals: z.boolean().optional() })
		})
		.superRefine((query, context) => {
			// Sorting by something the query does not return would be silently ignored.
			const by = query.sort?.by
			if (by !== undefined) {
				// groupBy is spread in conditionally above, which hides its type here.
				const { groupBy } = query as { groupBy?: string[] | undefined }
				const returned: string[] = [...query.measures, ...(groupBy ?? [])]
				if (!returned.includes(by)) {
					context.addIssue({
						code: 'custom',
						path: ['sort', 'by'],
						message: `Sort by one of the asked measures or grouped dimensions: ${returned.join(', ')}`
					})
				}
				const sortMeasure = dataset.measures[by]
				if (sortMeasure?.kind === 'resolved') {
					context.addIssue({
						code: 'custom',
						path: ['sort', 'by'],
						message: `${by} is computed after the query runs and cannot be sorted by`
					})
				}
			}

			const period = query.period ?? dataset.defaultPeriod
			if (query.compare && 'all' in period) {
				context.addIssue({
					code: 'custom',
					path: ['compare'],
					message: 'An all-time period has no previous period to compare with'
				})
			}
			if (query.compareToPrevious && 'all' in period) {
				context.addIssue({
					code: 'custom',
					path: ['compareToPrevious'],
					message: 'An all-time period has no previous period to compare with'
				})
			}

			const queryFilters = (
				query as {
					filters?:
						| {
								op: string
								from?: unknown
								to?: unknown
						  }[]
						| undefined
				}
			).filters
			if (queryFilters) {
				for (let index = 0; index < queryFilters.length; index++) {
					const filter = queryFilters[index]
					if (
						filter?.op === 'between' &&
						filter.from === undefined &&
						filter.to === undefined
					) {
						context.addIssue({
							code: 'custom',
							path: ['filters', index],
							message: 'between filter requires at least one of from or to'
						})
					}
				}
			}

			const queryGroupingSets = (
				query as { groupingSets?: string[][] | undefined }
			).groupingSets
			if (queryGroupingSets) {
				const { groupBy } = query as { groupBy?: string[] | undefined }
				const allowedDims = new Set(groupBy ?? [])
				const usedDims = new Set<string>()
				for (let s = 0; s < queryGroupingSets.length; s++) {
					const set = queryGroupingSets[s]
					if (!set) continue
					for (let i = 0; i < set.length; i++) {
						const dimKey = set[i]
						if (dimKey === undefined) continue
						if (!allowedDims.has(dimKey)) {
							context.addIssue({
								code: 'custom',
								path: ['groupingSets', s, i],
								message: `Grouping set dimension ${dimKey} must also be listed in groupBy`
							})
						}
						const dim = dataset.dimensions[dimKey]
						if (dim?.kind === 'manyToMany') {
							context.addIssue({
								code: 'custom',
								path: ['groupingSets', s, i],
								message: `Many-to-many dimension ${dimKey} cannot be used in groupingSets`
							})
						}
						usedDims.add(dimKey)
					}
				}
				let distinctCols = 0
				for (const dimKey of usedDims) {
					const dim = dataset.dimensions[dimKey]
					distinctCols += dim?.kind === 'relation' && dim.name ? 2 : 1
				}
				if (distinctCols > MAX_GROUPING_SET_COLUMNS) {
					context.addIssue({
						code: 'custom',
						path: ['groupingSets'],
						message: `groupingSets references ${distinctCols} SQL columns, exceeding the maximum of ${MAX_GROUPING_SET_COLUMNS}`
					})
				}
			}
		})
}

/** The input schema branch for one dataset. */
export function datasetQuerySchema(
	dataset: AnyDataset,
	options: QuerySchemaOptions = {}
): z.ZodType {
	return datasetQueryBranch(dataset, options)
}

/** A discriminated union on `dataset`, one branch per dataset. */
export function buildQuerySchema(
	datasets: readonly AnyDataset[],
	options: QuerySchemaOptions = {}
): z.ZodType {
	const [first, ...rest] = datasets.map((dataset) =>
		datasetQueryBranch(dataset, options)
	)
	if (!first) throw new Error('querySchema needs at least one dataset')

	return z.discriminatedUnion('dataset', [first, ...rest])
}

const rangeOutput = z.object({
	from: z.string(),
	to: z.string(),
	timezone: z.string()
})
export const periodOutput = z.union([
	rangeOutput,
	z.object({ all: z.literal(true), timezone: z.string() })
])
const measureValue = z.number().nullable()
const dimensionValue = z.object({
	key: z.union([z.string(), z.number()]).nullable(),
	label: z.string()
})

const fieldsOutput = z.object({
	groupBy: z.array(
		z.object({
			key: z.string(),
			label: z.string(),
			kind: z.enum([
				'enum',
				'computed',
				'relation',
				'manyToMany',
				'number',
				'timePart',
				'timeBucket'
			]),
			unit: z
				.enum(['hour', 'day', 'week', 'month', 'quarter', 'year'])
				.optional(),
			values: z
				.array(z.object({ key: z.string(), label: z.string() }))
				.optional()
		})
	),
	measures: z.array(
		z.object({
			key: z.string(),
			label: z.string(),
			valueType: z.enum(['count', 'number', 'ratio', 'money']),
			money: z
				.object({
					unit: z.enum(['minor', 'major']),
					currency: z.string().nullable(),
					minorUnits: z.number().int().min(0).nullable()
				})
				.optional()
		})
	)
})

/**
 * The envelope every result shares; only the row and totals shapes differ per dataset.
 * `totals` and `fields` are optional, for `totals: false` and for results stored before
 * `fields` existed.
 */
function resultSchemaOf<Row extends z.ZodType, Totals extends z.ZodType>(
	row: Row,
	totals: Totals
) {
	const groupingSet = z.object({
		groupBy: z.array(z.string()),
		rows: z.array(row)
	})
	return z.object({
		period: periodOutput,
		rows: z.array(row),
		totals: totals.optional(),
		groupingSets: z.array(groupingSet).optional(),
		previous: z
			.object({
				period: rangeOutput,
				rows: z.array(row),
				totals: totals.optional(),
				groupingSets: z.array(groupingSet).optional()
			})
			.optional(),
		notes: z.array(z.string()),
		truncated: z.boolean(),
		fields: fieldsOutput.optional()
	})
}

/** The result schema for one dataset. Row fields exist only for grouped dimensions. */
export function datasetResultSchema(dataset: AnyDataset): z.ZodType {
	const measures = Object.fromEntries(
		Object.entries(dataset.measures).map(([key, entry]) => [
			key,
			measureValue.optional().describe((entry as AnyMeasure).label)
		])
	)
	const dimensions = Object.fromEntries(
		Object.entries(dataset.dimensions).map(([key, entry]) => [
			key,
			dimensionValue.optional().describe((entry as AnyDimension).label)
		])
	)

	return resultSchemaOf(
		z.object({ ...dimensions, ...measures }),
		z.object(measures)
	)
}

/**
 * Any dataset's result, without the per-dataset keys (`analytics.resultSchema(key)` has
 * those): rows hold `{ key, label }` per grouped dimension and a number or null per measure.
 * For contracts that must not depend on the dataset list, such as an LLM tool's output.
 */
export const AnalyticsResultSchema = resultSchemaOf(
	z.record(z.string(), z.union([dimensionValue, measureValue])),
	z.record(z.string(), measureValue)
)
