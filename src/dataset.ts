import {
	type AggregateFn,
	type ColumnMapping,
	type Expr,
	type ExprNode,
	type SqlType,
	type Table,
	type TableRef,
	type TimeBucketUnit,
	type TimePartName,
	caseWhen,
	forEachChild,
	not,
	rootOf
} from './expr.js'
import {
	DEFAULT_PERIOD,
	type IsoDate,
	type IsoHour,
	type PeriodInput,
	type PeriodRange,
	type TimeBucketKey,
	isValidTimezone,
	resolvePeriod
} from './period.js'
import { ownValue } from './records.js'
import type { AnyRollup } from './rollup.js'
import { didYouMeanSuffix } from './suggest.js'

declare const ratioBrand: unique symbol

/** A share or ratio between 0 and 1. Branded so nobody renders 0.42 as "0.42%". */
export type Ratio = number & { readonly [ratioBrand]: 'zeroToOne' }

declare const moneyBrand: unique symbol

/** Monetary amount in minor units (e.g. cents/øre). Branded so raw minor units are never formatted as major units. */
export type MinorUnits = number & { readonly [moneyBrand]: 'minor' }

export const MONEY_UNITS = ['minor', 'major'] as const
export type MoneyUnit = (typeof MONEY_UNITS)[number]
export type { AggregateFn }

/** Tracks at the type level whether a dataset declares `currencyColumn` without adding a positional generic parameter. */
export type CurrencyMarker<HasCol extends boolean = boolean> = {
	readonly __hasCurrencyColumn?: HasCol | undefined
}

/** Tracks at the type level whether a dataset declares a non-null `tenantColumn`. */
export type TenantMarker<HasTenant extends boolean = boolean> = {
	readonly __hasTenantColumn?: HasTenant | undefined
}

/** Whether dataset `D` declares a non-null `tenantColumn` (`true` by default when unmarked). */
export type HasTenantColumn<D> = D extends {
	readonly __hasTenantColumn?: infer H | undefined
}
	? [Exclude<H, undefined>] extends [false]
		? false
		: true
	: true

type Described<Access extends string = string> = {
	label: string
	description?: string | undefined
	/**
	 * Restricts the field to callers `authorizeField` allows for this access key (a string the
	 * app defines, such as `'staff'`). Unmarked fields are open to everyone who may query the
	 * dataset.
	 */
	access?: Access | undefined
}

/** Keeps a field's access key literal, so `authorizeField` is typed with the keys in use. */
export type Marked<Access extends string> = {
	readonly access: Access | undefined
}

// ---------------------------------------------------------------------------------------------
// Measures

/**
 * `count` results are never null. `number` results (sum, avg, median) are null for an empty
 * group. `ratio` results (share, ratio) are a 0-1 `Ratio`, null when the base is zero.
 * `money` results carry a currency unit (`'minor'` or `'major'`) and enforce single-currency safety.
 */
export const MEASURE_RESULTS = ['count', 'number', 'ratio', 'money'] as const
export type MeasureResult = (typeof MEASURE_RESULTS)[number]

export type AggregateMeasure<
	R extends 'count' | 'number' | 'money' = 'count' | 'number' | 'money',
	Fn extends AggregateFn = AggregateFn,
	U extends MoneyUnit | undefined = MoneyUnit | undefined
> = {
	readonly kind: 'aggregate'
	readonly result: R
	readonly fn: Fn
	readonly moneyUnit: U
	readonly label: string
	readonly description: string | undefined
	readonly access: string | undefined
	readonly node: Extract<ExprNode, { kind: 'aggregate' }>
	/** Internal re-aggregation expression substituted when routing a query to a rollup table. */
	readonly rollupNode?: ExprNode | undefined
}

export type ShareMeasure = {
	readonly kind: 'share'
	readonly result: 'ratio'
	readonly label: string
	readonly description: string | undefined
	readonly access: string | undefined
	readonly numerator: ExprNode
	readonly denominator: ExprNode | null
	/** Internal re-aggregation expression substituted when routing a query to a rollup table. */
	readonly rollupNode?: ExprNode | undefined
}

export type RatioMeasure<
	A extends string = string,
	B extends string = string
> = {
	readonly kind: 'ratio'
	readonly result: 'ratio'
	readonly label: string
	readonly description: string | undefined
	/** A ratio also needs the access of the measures it divides. */
	readonly access: string | undefined
	readonly numerator: A
	readonly denominator: B
}

/** Post-aggregation arithmetic tree built by `measure.formula`. */
export type FormulaExpr<Key extends string = string> =
	| { readonly kind: 'ref'; readonly key: Key }
	| { readonly kind: 'const'; readonly value: number }
	| {
			readonly kind: 'op'
			readonly op: '+' | '-' | '*' | '/'
			readonly left: FormulaExpr<Key>
			readonly right: FormulaExpr<Key>
	  }

/** Fluent builder value inside `measure.formula((m) => ...)`. */
export class FormulaTerm<Refs extends string = never> {
	readonly refs!: Refs

	constructor(
		readonly expr: FormulaExpr<Refs>,
		readonly used: readonly Refs[]
	) {}

	private combine<Other extends string>(
		op: '+' | '-' | '*' | '/',
		other: FormulaTerm<Other> | number
	): FormulaTerm<Refs | Other> {
		if (typeof other === 'number') {
			if (!Number.isFinite(other)) {
				throw new Error(
					`Formula constant must be a finite number (got ${other})`
				)
			}
			return new FormulaTerm<Refs | Other>(
				{
					kind: 'op',
					op,
					left: this.expr,
					right: { kind: 'const', value: other }
				},
				this.used
			)
		}
		return new FormulaTerm<Refs | Other>(
			{ kind: 'op', op, left: this.expr, right: other.expr },
			[...this.used, ...other.used]
		)
	}

	add<Other extends string = never>(
		other: FormulaTerm<Other> | number
	): FormulaTerm<Refs | Other> {
		return this.combine('+', other)
	}

	sub<Other extends string = never>(
		other: FormulaTerm<Other> | number
	): FormulaTerm<Refs | Other> {
		return this.combine('-', other)
	}

	mul<Other extends string = never>(
		other: FormulaTerm<Other> | number
	): FormulaTerm<Refs | Other> {
		return this.combine('*', other)
	}

	div<Other extends string = never>(
		other: FormulaTerm<Other> | number
	): FormulaTerm<Refs | Other> {
		return this.combine('/', other)
	}
}

export type FormulaMeasure<
	R extends 'number' | 'ratio' | 'money' = 'number' | 'ratio' | 'money',
	Refs extends string = string,
	U extends MoneyUnit | undefined = MoneyUnit | undefined
> = {
	readonly kind: 'formula'
	readonly result: R
	readonly moneyUnit: U
	readonly label: string
	readonly description: string | undefined
	/** A formula also needs the access of every measure it references. */
	readonly access: string | undefined
	readonly expr: FormulaExpr<Refs>
	readonly refs: readonly Refs[]
}

/**
 * A value the app computes after the query runs, from the measures it `uses` in each row and
 * from anything else it can reach (another database, a forecast). The `resolvers` option of
 * `createAnalytics` supplies the code.
 */
export type ResolvedMeasure<
	R extends MeasureResult = MeasureResult,
	U extends string = string,
	MU extends MoneyUnit | undefined = MoneyUnit | undefined
> = {
	readonly kind: 'resolved'
	readonly result: R
	readonly moneyUnit: MU
	readonly label: string
	readonly description: string | undefined
	/** A resolved measure also needs the access of the measures it uses. */
	readonly access: string | undefined
	readonly uses: readonly U[]
}

/**
 * `of / per / days`: a rate per day, where `days` is the calendar length of the period, or of a
 * row's time bucket inside the period. The database reads `of` and `per`; the division happens
 * after the query, so shared statements, comparisons, grouping sets and rollups keep working.
 * A money `of` makes it money too, with the same currency checks.
 */
export type PerDayMeasure<
	Of extends string = string,
	Per extends string | undefined = string | undefined,
	R extends 'number' | 'money' = 'number' | 'money',
	U extends MoneyUnit | undefined = MoneyUnit | undefined
> = {
	readonly kind: 'perDay'
	readonly result: R
	readonly moneyUnit: U
	readonly label: string
	readonly description: string | undefined
	/** A per-day measure also needs the access of `of` and `per`. */
	readonly access: string | undefined
	readonly of: Of
	readonly per: Per
}

export type AnyMeasure =
	| AggregateMeasure
	| ShareMeasure
	| RatioMeasure
	| FormulaMeasure
	| ResolvedMeasure
	| PerDayMeasure

/** The TypeScript type of a measure's value in a result row. */
export type MeasureValue<M> = M extends { result: 'count' }
	? number
	: M extends { result: 'money'; moneyUnit: 'minor' }
		? MinorUnits | null
		: M extends { result: 'number' | 'money' }
			? number | null
			: Ratio | null

type Filtered<Access extends string> = Described<Access> & {
	where?: Expr<'boolean'> | undefined
}

type NumericFiltered<Access extends string> = Filtered<Access> & {
	money?: { readonly unit: MoneyUnit } | undefined
}

function aggregate<
	R extends 'count' | 'number' | 'money',
	Fn extends AggregateFn,
	U extends MoneyUnit | undefined,
	Access extends string
>(
	result: R,
	fn: Fn,
	arg: Expr<SqlType> | null,
	options: NumericFiltered<Access>,
	moneyUnit: U,
	percentile?: number
): AggregateMeasure<R, Fn, U> & Marked<NoInfer<Access>> {
	return {
		kind: 'aggregate',
		result,
		fn,
		moneyUnit,
		label: options.label,
		description: options.description,
		access: options.access,
		node: {
			kind: 'aggregate',
			fn,
			arg: arg?.node ?? null,
			where: options.where?.node ?? null,
			...(percentile !== undefined && { percentile })
		}
	}
}

type NumericAggregateBuilder<Fn extends AggregateFn> = {
	<Access extends string = never>(
		expr: Expr<'number'>,
		options: Filtered<Access> & { money: { readonly unit: 'minor' } }
	): AggregateMeasure<'money', Fn, 'minor'> & Marked<NoInfer<Access>>
	<Access extends string = never>(
		expr: Expr<'number'>,
		options: Filtered<Access> & { money: { readonly unit: 'major' } }
	): AggregateMeasure<'money', Fn, 'major'> & Marked<NoInfer<Access>>
	<Access extends string = never>(
		expr: Expr<'number'>,
		options: Filtered<Access> & { money?: undefined }
	): AggregateMeasure<'number', Fn, undefined> & Marked<NoInfer<Access>>
}

type PercentileAggregateBuilder<Fn extends AggregateFn> = {
	<Access extends string = never>(
		expr: Expr<'number'>,
		p: number,
		options: Filtered<Access> & { money: { readonly unit: 'minor' } }
	): AggregateMeasure<'money', Fn, 'minor'> & Marked<NoInfer<Access>>
	<Access extends string = never>(
		expr: Expr<'number'>,
		p: number,
		options: Filtered<Access> & { money: { readonly unit: 'major' } }
	): AggregateMeasure<'money', Fn, 'major'> & Marked<NoInfer<Access>>
	<Access extends string = never>(
		expr: Expr<'number'>,
		p: number,
		options: Filtered<Access> & { money?: undefined }
	): AggregateMeasure<'number', Fn, undefined> & Marked<NoInfer<Access>>
}

function numericAggregate<Fn extends AggregateFn>(
	fn: Fn
): NumericAggregateBuilder<Fn> {
	return ((expr: Expr<'number'>, options: NumericFiltered<string>) =>
		aggregate(
			options.money ? 'money' : 'number',
			fn,
			expr,
			options,
			options.money?.unit
		)) as NumericAggregateBuilder<Fn>
}

function percentileAggregate<Fn extends AggregateFn>(
	fn: Fn
): PercentileAggregateBuilder<Fn> {
	return ((
		expr: Expr<'number'>,
		p: number,
		options: NumericFiltered<string>
	) => {
		if (!Number.isFinite(p) || p <= 0 || p >= 1) {
			throw new Error(
				`${fn} ${options.label}: p must be strictly between 0 and 1 (got ${p})`
			)
		}
		return aggregate(
			options.money ? 'money' : 'number',
			fn,
			expr,
			options,
			options.money?.unit,
			p
		)
	}) as PercentileAggregateBuilder<Fn>
}

type FormulaRef<Base extends string> = {
	<const K extends Base>(key: K): FormulaTerm<K>
	(value: number): FormulaTerm<never>
}

function formulaRef<const K extends string>(key: K): FormulaTerm<K>
function formulaRef(value: number): FormulaTerm<never>
function formulaRef(input: string | number): FormulaTerm<string> {
	if (typeof input === 'number') {
		if (!Number.isFinite(input)) {
			throw new Error(`Formula constant must be a finite number (got ${input})`)
		}
		return new FormulaTerm<never>({ kind: 'const', value: input }, [])
	}
	return new FormulaTerm({ kind: 'ref', key: input }, [input])
}

/**
 * `ratio`, `formula` and `resolved` scoped to measure keys `Base`: `string` on `measure`, the
 * dataset's SQL measure keys in `derivedMeasures`.
 */
export type DerivedMeasureHelpers<
	Base extends string,
	PerBase extends Base = Base
> = {
	/**
	 * One measure of this dataset over another, computed after aggregation. Both keys must be
	 * measures of the same dataset; `defineDataset` checks them.
	 */
	ratio<
		const A extends Base,
		const B extends Base,
		Access extends string = never
	>(
		numerator: A,
		denominator: B,
		options: Described<Access>
	): RatioMeasure<A, B> & Marked<NoInfer<Access>>
	/**
	 * Post-aggregation arithmetic over other SQL measures of this dataset (`+`, `-`, `*`, `/`).
	 * `defineDataset` checks that every referenced measure exists without cycles.
	 */
	formula: {
		<Refs extends Base, Access extends string = never>(
			build: (ref: FormulaRef<Base>) => FormulaTerm<Refs>,
			options: Described<Access> & { result: 'money'; unit: 'minor' }
		): FormulaMeasure<'money', Refs, 'minor'> & Marked<NoInfer<Access>>
		<Refs extends Base, Access extends string = never>(
			build: (ref: FormulaRef<Base>) => FormulaTerm<Refs>,
			options: Described<Access> & { result: 'money'; unit: 'major' }
		): FormulaMeasure<'money', Refs, 'major'> & Marked<NoInfer<Access>>
		<Refs extends Base, Access extends string = never>(
			build: (ref: FormulaRef<Base>) => FormulaTerm<Refs>,
			options: Described<Access> & { result?: 'number' | undefined }
		): FormulaMeasure<'number', Refs, undefined> & Marked<NoInfer<Access>>
		<Refs extends Base, Access extends string = never>(
			build: (ref: FormulaRef<Base>) => FormulaTerm<Refs>,
			options: Described<Access> & { result: 'ratio' }
		): FormulaMeasure<'ratio', Refs, undefined> & Marked<NoInfer<Access>>
	}
	/**
	 * `of` per day, or per `per` per day (sprays per unit per day): `of / per / days`, where
	 * `days` is the calendar length of the period, or, in a row grouped by a time bucket of the
	 * query's time field, the days of that bucket inside the period (the finest bucket, when
	 * there are several). Filters do not shrink `days`: a weekday filter still divides by every
	 * day. A period ending today counts today as a whole day. All time gives null, as does a
	 * zero `per`. `per` is an aggregate (`count`, `countDistinct`, `sum`) or a formula; a money `of`
	 * makes the measure money. Sorting by it is refused when the rows are grouped by weeks,
	 * months, quarters or years of the query's time field, whose lengths differ.
	 */
	perDay<
		const Of extends Base,
		const Per extends PerBase | undefined = undefined,
		Access extends string = never
	>(
		of: Of,
		options: Described<Access> & { per?: Per }
	): PerDayMeasure<Of, Per, 'number', undefined> & Marked<NoInfer<Access>>
	/**
	 * A value the app computes after the query runs, for numbers one statement cannot give:
	 * another database, a forecast. `uses` names the measures of this
	 * dataset the resolver reads from each row; they are fetched even when the query does not
	 * ask for them. The code goes in `createAnalytics({ resolvers })`. Queries cannot sort by
	 * it, since the database limits the rows before the value exists.
	 */
	resolved: {
		<const U extends Base = never, Access extends string = never>(
			options: Described<Access> & {
				result: 'money'
				unit: 'minor'
				uses?: readonly U[] | undefined
			}
		): ResolvedMeasure<'money', U, 'minor'> & Marked<NoInfer<Access>>
		<const U extends Base = never, Access extends string = never>(
			options: Described<Access> & {
				result: 'money'
				unit: 'major'
				uses?: readonly U[] | undefined
			}
		): ResolvedMeasure<'money', U, 'major'> & Marked<NoInfer<Access>>
		<
			R extends 'count' | 'number' | 'ratio',
			const U extends Base = never,
			Access extends string = never
		>(
			options: Described<Access> & {
				result: R
				uses?: readonly U[] | undefined
			}
		): ResolvedMeasure<R, U, undefined> & Marked<NoInfer<Access>>
	}
}

const derivedMeasureHelpers: DerivedMeasureHelpers<string> = {
	perDay: (of, options) => ({
		kind: 'perDay',
		result: 'number',
		moneyUnit: undefined,
		label: options.label,
		description: options.description,
		access: options.access,
		of,
		per: options.per as never
	}),
	ratio: (numerator, denominator, options) => ({
		kind: 'ratio',
		result: 'ratio',
		label: options.label,
		description: options.description,
		access: options.access,
		numerator,
		denominator
	}),
	formula: ((
		build: (ref: FormulaRef<string>) => FormulaTerm<string>,
		options: Described & {
			result?: 'number' | 'ratio' | 'money' | undefined
			unit?: MoneyUnit | undefined
		}
	): FormulaMeasure => {
		const built = build(formulaRef)
		return {
			kind: 'formula',
			result: options.result ?? 'number',
			moneyUnit:
				options.result === 'money' ? (options.unit ?? 'major') : undefined,
			label: options.label,
			description: options.description,
			access: options.access,
			expr: built.expr,
			refs: [...new Set(built.used)]
		}
	}) as DerivedMeasureHelpers<string>['formula'],
	resolved: ((
		options: Described & {
			result: MeasureResult
			unit?: MoneyUnit | undefined
			uses?: readonly string[] | undefined
		}
	): ResolvedMeasure => ({
		kind: 'resolved',
		result: options.result,
		moneyUnit:
			options.result === 'money' ? (options.unit ?? 'major') : undefined,
		label: options.label,
		description: options.description,
		access: options.access,
		uses: options.uses ?? []
	})) as DerivedMeasureHelpers<string>['resolved']
}

export const measure = {
	/** Number of rows, optionally only those matching `where`. */
	count<Access extends string = never>(
		options: Filtered<Access>
	): AggregateMeasure<'count', 'count', undefined> & Marked<NoInfer<Access>> {
		return aggregate('count', 'count', null, options, undefined)
	},

	/** Number of rows matching `condition`. */
	countWhere<Access extends string = never>(
		condition: Expr<'boolean'>,
		options: Described<Access>
	): AggregateMeasure<'count', 'count', undefined> & Marked<NoInfer<Access>> {
		return aggregate(
			'count',
			'count',
			null,
			{ ...options, where: condition },
			undefined
		)
	},

	/** Number of distinct non-null values of `expr`. */
	countDistinct<Access extends string = never>(
		expr: Expr<SqlType>,
		options: Filtered<Access>
	): AggregateMeasure<'count', 'countDistinct', undefined> &
		Marked<NoInfer<Access>> {
		return aggregate('count', 'countDistinct', expr, options, undefined)
	},

	/**
	 * Approximate count of distinct non-null values of `expr`: compiles to `uniq()` / `uniqIf()`
	 * on ClickHouse (much faster and lighter on memory than `uniqExact`), and falls back to exact
	 * `count(DISTINCT ...)` on Postgres and `measurr/rows`.
	 */
	approxCountDistinct<Access extends string = never>(
		expr: Expr<SqlType>,
		options: Filtered<Access>
	): AggregateMeasure<'count', 'approxCountDistinct', undefined> &
		Marked<NoInfer<Access>> {
		return aggregate('count', 'approxCountDistinct', expr, options, undefined)
	},

	sum: numericAggregate('sum'),
	avg: numericAggregate('avg'),
	min: numericAggregate('min'),
	max: numericAggregate('max'),
	median: numericAggregate('median'),

	/** Interpolated percentile `p` strictly between 0 and 1 (e.g. `0.95` for p95). */
	percentile: percentileAggregate('percentile'),

	/**
	 * Approximate percentile `p` strictly between 0 and 1: compiles to `quantileOrNull(p)` /
	 * `quantileIfOrNull(p)` on ClickHouse, and falls back to `percentile_cont(p)` on Postgres
	 * and exact linear interpolation on `measurr/rows`.
	 */
	approxPercentile: percentileAggregate('approxPercentile'),

	/**
	 * The share of rows matching `numerator` among rows matching `denominator` (all rows when
	 * omitted). A `Ratio` from 0 to 1.
	 */
	share<Access extends string = never>(
		options: Described<Access> & {
			numerator: Expr<'boolean'>
			denominator?: Expr<'boolean'> | undefined
		}
	): ShareMeasure & Marked<NoInfer<Access>> {
		return {
			kind: 'share',
			result: 'ratio',
			label: options.label,
			description: options.description,
			access: options.access,
			numerator: options.numerator.node,
			denominator: options.denominator?.node ?? null
		}
	},

	...derivedMeasureHelpers
}

// ---------------------------------------------------------------------------------------------
// Dimensions

/**
 * How a dimension filters:
 * - `closed`: a fixed set of keys (enum, computed) - `in`, `notIn`, `isEmpty`, `isNotEmpty`;
 * - `open`: keys from the data (relation, many-to-many) - the same operators, with values given
 *   as keys or labels and resolved at query time;
 * - `numeric`: numbers (numeric columns, weekday, hour) - `between`, `isEmpty`, `isNotEmpty`;
 * - `time`: time buckets keyed by ISO date - `between`, `isEmpty`, `isNotEmpty`.
 */
export type DimensionCategory = 'closed' | 'open' | 'numeric' | 'time'

type RoleOption<G extends boolean, F extends boolean> =
	| {
			/** Only offered for grouping. */
			groupOnly?: G | undefined
			filterOnly?: false | undefined
	  }
	| {
			groupOnly?: false | undefined
			/** Only offered for filtering. */
			filterOnly?: F | undefined
	  }

type DimensionOptions<
	G extends boolean = boolean,
	F extends boolean = boolean,
	Access extends string = string
> = Described<Access> & RoleOption<G, F>

/** Time dimensions name themselves after their unit unless given a label. */
type TimeDimensionOptions<
	G extends boolean,
	F extends boolean,
	Key,
	Access extends string
> = Omit<Described<Access>, 'label'> &
	RoleOption<G, F> & {
		label?: string | undefined
		labelFor?: ((key: Key) => string) | undefined
	}

/**
 * `groupOnly: true` makes `filterable` the literal `false` (and `filterOnly`, `groupable`), so
 * queries cannot filter or group by what the dimension does not offer. `access` stays literal.
 */
export type DimensionAccess<
	G extends boolean,
	F extends boolean,
	Access extends string = never
> = Marked<Access> & {
	readonly groupable: [F] extends [true] ? false : boolean
	readonly filterable: [G] extends [true] ? false : boolean
}

type DimensionBase<C extends DimensionCategory, Key> = {
	readonly category: C
	readonly label: string
	readonly description: string | undefined
	readonly access: string | undefined
	readonly groupable: boolean
	readonly filterable: boolean
	/** Phantom: the key type in result rows. */
	readonly keyType?: Key
}

/** `Empty` is `null` when the expression can be null, `never` when it cannot. */
export type EnumDimension<
	K extends string = string,
	Empty extends null = null
> = DimensionBase<'closed', K | Empty> & {
	readonly kind: 'enum' | 'computed'
	readonly expr: ExprNode
	readonly values: Readonly<Record<K, string>>
	readonly empty: string | undefined
}

/** Where an open dimension's values are looked up: their own table, scoped by its column. */
export type DimensionLookup = {
	readonly table: TableRef
	/** Null for a table every tenant shares. */
	readonly tenantColumn: ExprNode | null
	/** Optional base-to-lookup column mappings so lookups stay on `table` when `rowScope` is active. */
	readonly scopeColumns?: readonly ColumnMapping[] | undefined
}

export type RelationDimension<K = unknown> = DimensionBase<'open', K> & {
	readonly kind: 'relation'
	readonly key: ExprNode
	readonly name: ExprNode
	readonly empty: string | undefined
	readonly lookup: DimensionLookup | undefined
}

export type ManyToManyDimension<K = unknown> = DimensionBase<'open', K> & {
	readonly kind: 'manyToMany'
	readonly table: TableRef
	readonly on: ExprNode
	readonly key: ExprNode
	readonly name: ExprNode
	readonly empty: string | undefined
	readonly note: string | undefined
	readonly lookup: DimensionLookup | undefined
}

export type NumberDimension = DimensionBase<'numeric', number> & {
	readonly kind: 'number'
	readonly expr: ExprNode
	readonly labelFor: ((key: number) => string) | undefined
}

export type TimePartDimension<T extends string = string> = DimensionBase<
	'numeric',
	number
> & {
	readonly kind: 'timePart'
	readonly time: T
	readonly part: TimePartName
	readonly labelFor: ((key: number) => string) | undefined
}

type BucketKeyOf<U extends TimeBucketUnit> = U extends 'hour'
	? IsoHour
	: IsoDate

type BucketLabelFor<K> = { fn(key: K): string }['fn']

export type TimeBucketDimension<
	T extends string = string,
	U extends TimeBucketUnit = TimeBucketUnit
> = DimensionBase<'time', BucketKeyOf<U>> & {
	readonly kind: 'timeBucket'
	readonly time: T
	readonly unit: U
	readonly labelFor: BucketLabelFor<BucketKeyOf<U>> | undefined
}

export type AnyDimension =
	| EnumDimension
	| RelationDimension
	| ManyToManyDimension
	| NumberDimension
	| TimePartDimension
	| TimeBucketDimension

/**
 * `{ key, label }` as it appears in a result row for this dimension. Enum and computed keys
 * are null only when their expression can be null; any other key is null when the row has no
 * value (no related row, a null column, a time field the period does not apply to).
 */
export type DimensionValue<Dim> = Dim extends {
	kind: 'enum' | 'computed'
	keyType?: infer K
}
	? { key: K; label: string }
	: Dim extends { keyType?: infer K }
		? { key: K | null; label: string }
		: never

/** `null` when an expression's values `V` include null, otherwise `never`. */
type EmptyOf<V> = null extends V ? null : never

/**
 * Makes `expr` fail typecheck when it can produce a value `Allowed` does not list, naming the
 * missing values. Expressions typed only as `string` pass; for a computed dimension
 * `defineDataset` checks those.
 */
type CoversValues<V, Allowed> =
	string extends NonNullable<V>
		? unknown
		: [Exclude<NonNullable<V>, Allowed>] extends [never]
			? unknown
			: { readonly missingFromValues: Exclude<NonNullable<V>, Allowed> }

/** What a closed dimension's null key is called. */
type EmptyOption = {
	/** The label of rows whose value is null. "None" when omitted. */
	empty?: string | undefined
}

function base(options: DimensionOptions) {
	const { label, groupOnly, filterOnly } = options
	if (groupOnly && filterOnly) {
		throw new Error(
			`Dimension ${label} cannot be both groupOnly and filterOnly`
		)
	}
	return {
		label,
		description: options.description,
		access: options.access,
		groupable: filterOnly !== true,
		filterable: groupOnly !== true
	}
}

/**
 * Narrows `groupable`, `filterable` and `access` (which `base` copied) to what the options
 * say.
 */
function withAccess<
	G extends boolean,
	F extends boolean,
	Access extends string,
	D extends AnyDimension
>(dimension: D): D & DimensionAccess<G, F, NoInfer<Access>> {
	return dimension as D & DimensionAccess<G, F, Access>
}

/**
 * Reads a filter's names from the dimension's own table instead of from every fact row of
 * the tenant. `tenantColumn` scopes that table; null when every tenant shares it. The key and
 * the name must be columns of that table.
 */
type LookupOption =
	| {
			tenantColumn: Expr<SqlType> | null
			scopeColumns?: readonly ColumnMapping[] | undefined
	  }
	| undefined

function lookupOf(
	label: string,
	key: Expr<SqlType>,
	name: Expr<SqlType>,
	option: LookupOption
): DimensionLookup | undefined {
	if (!option) return undefined
	const tenantColumn = option.tenantColumn?.node ?? null
	const columns = [key.node, name.node, ...(tenantColumn ? [tenantColumn] : [])]
	const [first] = columns
	const table = first?.kind === 'column' ? first.table : undefined
	if (
		!table ||
		columns.some((node) => node.kind !== 'column' || node.table !== table)
	) {
		throw new Error(
			`${label}: lookup needs the key, the name and the tenant column to be columns of one table`
		)
	}
	if (option.scopeColumns) {
		for (const [, target] of option.scopeColumns) {
			if (target.table !== table) {
				throw new Error(
					`${label}: lookup scopeColumns target ${target.table.name}.${target.column} must be a column of ${table.name}`
				)
			}
		}
	}
	return {
		table,
		tenantColumn,
		...(option.scopeColumns && { scopeColumns: option.scopeColumns })
	}
}

type EnumLabelsFor<V, K extends string> = [NonNullable<V>] extends [never]
	? Record<K, string>
	: string extends NonNullable<V>
		? Record<K, string>
		: Record<NonNullable<V> & string, string>

type EnumKeyFor<V, K extends string> = [NonNullable<V>] extends [never]
	? K
	: string extends NonNullable<V>
		? K
		: NonNullable<V> & string

/**
 * `timeBucket` and `timePart` scoped to time fields `T`. On a day-grain field (one of `Day`)
 * an hour bucket or the hour of day fails typecheck: the column holds no hours.
 */
type TimeDimensionHelpers<T extends string, Day extends string = never> = {
	/**
	 * Hour, day, ISO week (starting Monday), month, quarter or year of a time field, in the
	 * tenant's timezone (a day-grain field's own timezone). A day-grain field has no hours.
	 */
	timeBucket<
		const Time extends T,
		const U extends Time extends Day ? DayGrainUnit : TimeBucketUnit,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		time: Time,
		unit: U,
		options?: TimeDimensionOptions<G, F, BucketKeyOf<U>, Access>
	): TimeBucketDimension<Time, U> & DimensionAccess<G, F, NoInfer<Access>>
	/**
	 * ISO weekday (1 = Monday) or hour (0-23) of a time field, in the tenant's timezone (a
	 * day-grain field's own timezone). A day-grain field has no hour of day.
	 */
	timePart<
		const Time extends T,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		time: Time,
		part: Time extends Day ? 'isodow' : TimePartName,
		options?: TimeDimensionOptions<G, F, number, Access>
	): TimePartDimension<Time> & DimensionAccess<G, F, NoInfer<Access>>
}

/** The buckets a day-grain time field offers: every unit but `hour`. */
export type DayGrainUnit = Exclude<TimeBucketUnit, 'hour'>

const timeDimensions = {
	timeBucket: (
		time: string,
		unit: TimeBucketUnit,
		options?: TimeDimensionOptions<boolean, boolean, TimeBucketKey, string>
	): TimeBucketDimension => ({
		...base({
			...options,
			label: options?.label ?? unit[0]?.toUpperCase() + unit.slice(1)
		}),
		category: 'time',
		kind: 'timeBucket',
		time,
		unit,
		labelFor: options?.labelFor
	}),
	timePart: (
		time: string,
		part: TimePartName,
		options?: TimeDimensionOptions<boolean, boolean, number, string>
	): TimePartDimension => ({
		...base({
			...options,
			label: options?.label ?? (part === 'isodow' ? 'Weekday' : 'Hour')
		}),
		category: 'numeric',
		kind: 'timePart',
		time,
		part,
		labelFor: options?.labelFor
	})
} as TimeDimensionHelpers<string>

export const dimension = {
	/**
	 * A column holding one value of a closed set, such as a Prisma enum. `labels` autocompletes
	 * and requires every value the column's union type can hold, so adding an enum value fails
	 * typecheck directly on `labels`. A nullable column gives null keys.
	 */
	enum<
		V extends string | null,
		const K extends string = string,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		expr: Expr<'string', V>,
		options: DimensionOptions<G, F, Access> &
			EmptyOption & { labels: EnumLabelsFor<NoInfer<V>, K> }
	): EnumDimension<EnumKeyFor<V, K>, EmptyOf<V>> &
		DimensionAccess<G, F, NoInfer<Access>> {
		return withAccess<
			G,
			F,
			Access,
			EnumDimension<EnumKeyFor<V, K>, EmptyOf<V>>
		>({
			...base(options),
			category: 'closed',
			kind: 'enum',
			expr: expr.node,
			values: options.labels as Readonly<Record<EnumKeyFor<V, K>, string>>,
			empty: options.empty
		})
	},

	/**
	 * A value computed from other columns with the expression builders, usually `caseWhen`.
	 * `values` lists every value the expression can produce, with its label; a plain value of
	 * the expression missing from `values` fails typecheck. A `caseWhen` without `otherwise`
	 * gives null keys.
	 */
	computed<
		V extends string | null,
		const K extends string,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		options: DimensionOptions<G, F, Access> &
			EmptyOption & {
				expr: Expr<'string', V> & CoversValues<V, NoInfer<K>>
				values: Record<K, string>
			}
	): EnumDimension<K, EmptyOf<V>> & DimensionAccess<G, F, NoInfer<Access>> {
		return withAccess<G, F, Access, EnumDimension<K, EmptyOf<V>>>({
			...base(options),
			category: 'closed',
			kind: 'computed',
			expr: options.expr.node,
			values: options.values,
			empty: options.empty
		})
	},

	/**
	 * A boolean column or predicate as a closed `'true' | 'false'` dimension. Labels default to
	 * `'Yes'` and `'No'`; a nullable expression yields null keys.
	 */
	boolean<
		V extends boolean | null,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		expr: Expr<'boolean', V>,
		options: DimensionOptions<G, F, Access> &
			EmptyOption & {
				labels?: { true: string; false: string } | undefined
			}
	): EnumDimension<'true' | 'false', EmptyOf<V>> &
		DimensionAccess<G, F, NoInfer<Access>> {
		const computed = caseWhen([
			[expr, 'true'],
			[not(expr), 'false']
		])
		return withAccess<
			G,
			F,
			Access,
			EnumDimension<'true' | 'false', EmptyOf<V>>
		>({
			...base(options),
			category: 'closed',
			kind: 'computed',
			expr: computed.node,
			values: {
				true: options.labels?.true ?? 'Yes',
				false: options.labels?.false ?? 'No'
			},
			empty: options.empty
		})
	},

	/**
	 * A to-one relation such as a team. The key type comes from the `key` column, so a branded
	 * id column types the key in filters and rows. Rows without a related record get the
	 * `empty` label and a null key.
	 */
	relation<
		Key extends string | number,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		options: DimensionOptions<G, F, Access> & {
			key: Expr<Key extends number ? 'number' : 'string', Key | null>
			name: Expr<'string'>
			empty?: string | undefined
			lookup?: LookupOption
		}
	): RelationDimension<Key> & DimensionAccess<G, F, NoInfer<Access>> {
		return withAccess<G, F, Access, RelationDimension<Key>>({
			...base(options),
			category: 'open',
			kind: 'relation',
			key: options.key.node,
			name: options.name.node,
			empty: options.empty,
			lookup: lookupOf(options.label, options.key, options.name, options.lookup)
		})
	},

	/**
	 * A to-many relation through a link table, such as tags. Grouping counts a row once per
	 * related value, so totals for such a grouping come from a separate query. Filtering
	 * compiles to `EXISTS`, so it never multiplies rows.
	 *
	 * `through.table` is the link table as a standalone `table()` (further joins hang off it),
	 * and `through.on` links it to the dataset's table.
	 */
	manyToMany<
		Row,
		Key extends string | number,
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		options: DimensionOptions<G, F, Access> & {
			through: {
				table: Table<Row>
				on: Expr<'boolean'>
				key: Expr<Key extends number ? 'number' : 'string', Key | null>
				name: Expr<'string'>
			}
			/** Explains the overlap to the reader of a grouped result. */
			note?: string | undefined
			empty?: string | undefined
			lookup?: LookupOption
		}
	): ManyToManyDimension<Key> & DimensionAccess<G, F, NoInfer<Access>> {
		return withAccess<G, F, Access, ManyToManyDimension<Key>>({
			...base(options),
			category: 'open',
			kind: 'manyToMany',
			table: options.through.table.ref,
			on: options.through.on.node,
			key: options.through.key.node,
			name: options.through.name.node,
			empty: options.empty,
			note: options.note,
			lookup: lookupOf(
				options.label,
				options.through.key,
				options.through.name,
				options.lookup
			)
		})
	},

	/** A numeric column, grouped by its exact values and filtered with `between`. */
	number<
		G extends boolean = boolean,
		F extends boolean = boolean,
		Access extends string = never
	>(
		expr: Expr<'number'>,
		options: DimensionOptions<G, F, Access> & {
			labelFor?: ((key: number) => string) | undefined
		}
	): NumberDimension & DimensionAccess<G, F, NoInfer<Access>> {
		return withAccess<G, F, Access, NumberDimension>({
			...base(options),
			category: 'numeric',
			kind: 'number',
			expr: expr.node,
			labelFor: options.labelFor
		})
	},

	...timeDimensions
}

// ---------------------------------------------------------------------------------------------
// Drill-down row columns

export type RowColumn<
	V = unknown,
	Access extends string = string,
	Searchable extends boolean = boolean
> = {
	readonly kind: 'column'
	readonly expr: ExprNode
	readonly sqlType: SqlType | undefined
	readonly label: string
	readonly access: Access | undefined
	readonly moneyUnit: MoneyUnit | undefined
	readonly searchable: Searchable
	readonly rowValuePhantom?: V
}

// biome-ignore lint/suspicious/noExplicitAny: contravariant phantom variance in records of heterogeneous row columns.
export type AnyRowColumn = RowColumn<any, string, boolean>

/** Tracks at the type level the drill-down `rows.columns` record without adding a positional generic parameter. */
export type RowsMarker<
	RC extends Record<string, AnyRowColumn> = Record<string, AnyRowColumn>
> = {
	readonly __rowsColumns?: RC | undefined
}

export type RowSortSpec<Key extends string = string> = {
	readonly by: Key
	readonly direction?: 'asc' | 'desc' | undefined
	readonly nulls?: 'first' | 'last' | undefined
}

export type DatasetRows<
	RC extends Record<string, AnyRowColumn> = Record<string, AnyRowColumn>
> = {
	/** Unique tiebreak expression appended to ORDER BY for deterministic offset paging. */
	readonly key: ExprNode
	readonly columns: RC
	readonly defaultSort: readonly RowSortSpec<keyof RC & string>[]
}

function inferNodeSqlType(node: ExprNode): SqlType | undefined {
	switch (node.kind) {
		case 'duration':
		case 'arithmetic':
		case 'timePart':
		case 'aggregate':
			return 'number'
		case 'toText':
		case 'lower':
		case 'timeBucket':
			return 'string'
		case 'compare':
		case 'logical':
		case 'not':
		case 'isNull':
		case 'in':
		case 'like':
		case 'exists':
		case 'arrayOp':
			return 'boolean'
		case 'minutesAgo':
			return 'timestamp'
		case 'jsonField':
			return node.type
		case 'param':
			if (typeof node.value === 'number') return 'number'
			if (typeof node.value === 'string') return 'string'
			if (typeof node.value === 'boolean') return 'boolean'
			if (node.value instanceof Date) return 'timestamp'
			return undefined
		default:
			return undefined
	}
}

/** Declares one selectable column for drill-down `analytics.rows` queries. */
export function rowColumn<
	V extends number | null,
	Access extends string = never
>(
	expr: Expr<'number', V>,
	options: {
		label: string
		access?: Access | undefined
		money: { readonly unit: 'minor' }
	}
): RowColumn<
	null extends V ? MinorUnits | null : MinorUnits,
	NoInfer<Access>,
	false
>
export function rowColumn<
	V extends number | null,
	Access extends string = never
>(
	expr: Expr<'number', V>,
	options: {
		label: string
		access?: Access | undefined
		money: { readonly unit: 'major' }
	}
): RowColumn<V, NoInfer<Access>, false>
export function rowColumn<
	V extends string | null,
	Access extends string = never,
	const Searchable extends boolean = false
>(
	expr: Expr<'string', V>,
	options: {
		label: string
		access?: Access | undefined
		searchable?: Searchable | undefined
	}
): RowColumn<V, NoInfer<Access>, Searchable>
export function rowColumn<
	T extends Exclude<SqlType, 'string'>,
	V,
	Access extends string = never
>(
	expr: Expr<T, V>,
	options: {
		label: string
		access?: Access | undefined
		type?: T | undefined
	}
): RowColumn<V, NoInfer<Access>, false>
export function rowColumn(
	expr: Expr<SqlType, unknown>,
	options: {
		label: string
		access?: string | undefined
		money?: { readonly unit: MoneyUnit } | undefined
		searchable?: boolean | undefined
		type?: SqlType | undefined
	}
): AnyRowColumn {
	const inferredType =
		options.type ??
		(options.money
			? 'number'
			: options.searchable
				? 'string'
				: inferNodeSqlType(expr.node))
	if (
		options.searchable &&
		inferredType !== undefined &&
		inferredType !== 'string'
	) {
		throw new Error(
			`rowColumn "${options.label}": searchable is only valid for string columns`
		)
	}
	return {
		kind: 'column',
		expr: expr.node,
		sqlType: inferredType,
		label: options.label,
		access: options.access,
		moneyUnit: options.money?.unit,
		searchable: Boolean(options.searchable)
	}
}

// ---------------------------------------------------------------------------------------------
// Datasets

export type TimeField = {
	readonly column: ExprNode
	readonly label: string
	readonly columnType?: 'timestamp' | 'date' | undefined
	/** `'day'` when the column holds whole days; finer buckets than a day are refused. */
	readonly grain?: 'day' | undefined
	/**
	 * Whose days a day-grain column holds. Periods and buckets on it read its days by calendar
	 * date, whatever the caller's timezone. Set only with `grain: 'day'`.
	 */
	readonly timezone?: string | undefined
	/** The `DATE` column the table is partitioned by, holding each row's day of `column`. */
	readonly partitionDate?: ExprNode | undefined
}

export type Dataset<
	K extends string = string,
	M extends Record<string, AnyMeasure> = Record<string, AnyMeasure>,
	Dm extends Record<string, AnyDimension> = Record<string, AnyDimension>,
	T extends string = string,
	P extends PeriodInput = PeriodInput,
	S extends string | undefined = string | undefined
> = {
	readonly key: K
	readonly label: string
	readonly description: string
	readonly from: TableRef
	readonly source: S
	/** Null for a dataset without tenants, which only `allTenants` may query. */
	readonly tenantColumn: ExprNode | null
	/** Optional ISO 4217 currency code column for per-row multi-currency enforcement. */
	readonly currencyColumn: ExprNode | null
	readonly scope: ExprNode | null
	readonly time: Readonly<Record<T, TimeField>>
	readonly defaultTime: [T] extends [never]
		? null
		: string extends T
			? string | null
			: T
	/** Kept as a type, so results know whether a query without a period covers all time. */
	readonly defaultPeriod: P
	/** The days a label lookup on the fact table reads; all of them when absent. */
	readonly lookupPeriod?: PeriodRange | undefined
	/** How long what was counted over finished days is reused, in milliseconds. */
	readonly historyTtlMs?: number | undefined
	readonly measures: M
	readonly dimensions: Dm
	/** Optional drill-down row configuration for `analytics.rows`. */
	readonly rows: DatasetRows | null
	/** Optional declarative rollups attached via `withRollups`. */
	readonly rollups?: readonly AnyRollup[] | undefined
}

export type AnyDataset = Dataset<
	string,
	Readonly<Record<string, AnyMeasure>>,
	Readonly<Record<string, AnyDimension>>,
	string
>

/**
 * `dimension` with `timeBucket` and `timePart` scoped to time fields `T`, without hours on the
 * day-grain fields `Day`.
 */
export type DimensionHelpers<
	T extends string,
	Day extends string = never
> = Omit<typeof dimension, keyof TimeDimensionHelpers<string>> &
	TimeDimensionHelpers<T, Day>

type MergeMeasures<M, DM> = [keyof DM] extends [never]
	? M
	: { [K in keyof (M & DM)]: (M & DM)[K] } & {}

/**
 * Keys two records share, or never. A record still typed by its constraint (a definition whose
 * `dimensions` or `derivedMeasures` callback is not inferred yet) shares nothing.
 */
type SharedKeys<A, B> = string extends keyof A
	? never
	: string extends keyof B
		? never
		: keyof A & keyof B & string

/** A derived measure may not reuse a measure's key. */
type CheckDerivedCollision<M, DM> = [SharedKeys<M, DM>] extends [never]
	? unknown
	: { readonly duplicateDerivedMeasure: SharedKeys<M, DM> }

/** A dimension may not reuse a measure's key: result rows hold both by key. */
type CheckMeasureDimensionCollision<M, Dm> = [SharedKeys<M, Dm>] extends [never]
	? unknown
	: { readonly duplicateMeasureAndDimension: SharedKeys<M, Dm> }

/** Measures the database computes: everything but resolved measures. */
export type SqlMeasureKey<M> = {
	[Key in keyof M & string]: M[Key] extends { kind: 'resolved' } ? never : Key
}[keyof M & string]

/**
 * SQL measures another measure may build on: not a per-day measure, whose division by days
 * happens after the query.
 */
export type ComposableMeasureKey<M> = {
	[Key in keyof M & string]: M[Key] extends { kind: 'resolved' | 'perDay' }
		? never
		: Key
}[keyof M & string]

/** Measures a per-day measure may divide by: aggregates and formulas, not a ratio or share. */
type PerMeasureKey<M> = {
	[Key in keyof M & string]: M[Key] extends { kind: 'aggregate' | 'formula' }
		? Key
		: never
}[keyof M & string]

/**
 * Ratio, formula and per-day measures may only name other SQL measures of the same dataset
 * (not per-day ones), and resolved measures may only use those.
 */
type CheckMeasures<M> = {
	[Key in keyof M]: M[Key] extends { kind: 'ratio' }
		? {
				numerator: Exclude<ComposableMeasureKey<M>, Key>
				denominator: Exclude<ComposableMeasureKey<M>, Key>
			}
		: M[Key] extends { kind: 'formula' }
			? { refs: readonly Exclude<ComposableMeasureKey<M>, Key>[] }
			: M[Key] extends { kind: 'resolved' }
				? { uses: readonly ComposableMeasureKey<M>[] }
				: M[Key] extends { kind: 'perDay' }
					? {
							of: Exclude<ComposableMeasureKey<M>, Key>
							per: Exclude<PerMeasureKey<M>, Key> | undefined
						}
					: unknown
}

/** A per-day measure of a money measure is money in the same unit. */
type WithPerDayResults<M extends Record<string, AnyMeasure>> = [
	Extract<M[keyof M], { readonly kind: 'perDay' }>
] extends [never]
	? M
	: Extract<
			{
				[Key in keyof M]: M[Key] extends PerDayMeasure<infer Of, infer Per> &
					Marked<infer Access>
					? M[Of] extends {
							readonly result: 'money'
							readonly moneyUnit: infer U extends MoneyUnit
						}
						? PerDayMeasure<Of, Per, 'money', U> & Marked<Access>
						: M[Key]
					: M[Key]
			},
			Record<string, AnyMeasure>
		>

/** Time dimensions may only name declared time fields, and no hours of a day-grain one. */
type CheckDimensions<Dm, T extends string, Day extends string = never> = {
	[Key in keyof Dm]: Dm[Key] extends { kind: 'timeBucket' | 'timePart' }
		? Dm[Key] extends { time: Day }
			? Dm[Key] extends { kind: 'timeBucket' }
				? { time: T; unit: DayGrainUnit }
				: { time: T; part: 'isodow' }
			: { time: T }
		: unknown
}

/** A time field as `defineDataset` takes it. */
export type TimeFieldInput =
	| {
			column: Expr<'timestamp'>
			label: string
			/**
			 * The `DATE` column the table is partitioned by, when that is not `column` itself (a
			 * BigQuery table partitioned by `event_date`), typed as a `YYYY-MM-DD` string. Every
			 * period on `column` also bounds it, a day wider on each side so the partition's
			 * timezone does not matter, and the database reads only those partitions.
			 */
			partitionDate?: Expr<'string'> | undefined
			grain?: undefined
			timezone?: undefined
			columnType?: undefined
	  }
	| DayGrainTimeFieldInput

/**
 * A column holding whole days, such as a daily summary table's day: a `date`, or a timestamp
 * at midnight in `timezone`. A period reads its days by calendar date (a caller's 1 December
 * reads the rows of 1 December, whatever the caller's timezone), buckets are whole days of
 * `timezone`, and hour buckets are refused.
 */
export type DayGrainTimeFieldInput = {
	label: string
	grain: 'day'
	/** Whose days the column holds, as an IANA name: `'UTC'` for a table summed per UTC day. */
	timezone: string
	partitionDate?: Expr<'string'> | undefined
} & (
	| {
			/** A timestamp at midnight in `timezone` (the default). */
			columnType?: 'timestamp' | undefined
			column: Expr<'timestamp'>
	  }
	| {
			/** A `DATE` column. */
			columnType: 'date'
			column: Expr<'timestamp'> | Expr<'string'>
	  }
)

/** The keys of the day-grain fields among time fields `TR`. */
export type DayGrainKeys<TR> = {
	[Key in keyof TR & string]: TR[Key] extends { grain: 'day' } ? Key : never
}[keyof TR & string]

type TimelessPeriod = { readonly all: true }

type DatasetDefinitionBase<
	K extends string,
	M extends Record<string, AnyMeasure>,
	Dm extends Record<string, AnyDimension>,
	T extends string,
	S extends string | undefined = undefined,
	DM extends Record<string, AnyMeasure> = Record<never, never>,
	Cur extends Expr<'string'> | undefined = undefined,
	RC extends Record<string, AnyRowColumn> = Record<never, never>,
	TenantCol extends Expr<SqlType> | null = Expr<SqlType> | null,
	Day extends string = never
> = {
	key: K
	label: string
	/** Tells a reader (and a model) what one row of the dataset is. */
	description: string
	from: { readonly ref: TableRef }
	/** Which source (database) the dataset runs on; the default when there is one source. */
	source?: S
	/**
	 * The column every query is filtered by; the value comes from `tenant(ctx)`. `null` for a
	 * dataset whose rows belong to no tenant (staff work, platform-wide records): only a caller
	 * whose `tenant(ctx)` is `allTenants` may query it, and everyone else is refused.
	 */
	tenantColumn: TenantCol
	/**
	 * Optional column holding each row's ISO 4217 currency code. When declared, money measures
	 * verify single-currency consistency dynamically in SQL (including across grouped rows and
	 * comparisons) without requiring `createAnalytics({ currency })`.
	 */
	currencyColumn?: Cur
	/** Always applied, for example excluding test rows. */
	scope?: Expr<'boolean'> | undefined
	measures: M & CheckMeasures<M>
	/**
	 * Optional ratio and resolved measures built with helpers scoped to `measures`' SQL keys,
	 * giving IDE completion while typing. Merged into `dataset.measures`.
	 */
	derivedMeasures?:
		| ((
				helpers: DerivedMeasureHelpers<
					ComposableMeasureKey<NoInfer<M>>,
					Extract<PerMeasureKey<NoInfer<M>>, ComposableMeasureKey<NoInfer<M>>>
				>
		  ) => DM)
		| undefined
	dimensions:
		| (Dm & CheckDimensions<Dm, NoInfer<T>, NoInfer<Day>>)
		| ((helpers: DimensionHelpers<NoInfer<T>, NoInfer<Day>>) => Dm)
	/** Optional drill-down configuration enabling `analytics.rows` on this dataset. */
	rows?:
		| {
				/** Unique tiebreak expression appended to `ORDER BY` for deterministic paging. */
				key: Expr<SqlType>
				columns: RC
				defaultSort?:
					| readonly RowSortSpec<keyof NoInfer<RC> & string>[]
					| undefined
		  }
		| undefined
} & CheckDerivedCollision<NoInfer<M>, NoInfer<DM>> &
	CheckMeasureDimensionCollision<
		MergeMeasures<NoInfer<M>, NoInfer<DM>>,
		NoInfer<Dm>
	>

export type DatasetDefinition<
	K extends string,
	M extends Record<string, AnyMeasure>,
	Dm extends Record<string, AnyDimension>,
	T extends string,
	P extends PeriodInput,
	S extends string | undefined = undefined,
	DM extends Record<string, AnyMeasure> = Record<never, never>,
	Cur extends Expr<'string'> | undefined = undefined,
	RC extends Record<string, AnyRowColumn> = Record<never, never>,
	TenantCol extends Expr<SqlType> | null = Expr<SqlType> | null,
	TR extends Record<string, TimeFieldInput> = Record<T, TimeFieldInput>
> = DatasetDefinitionBase<
	K,
	M,
	Dm,
	T,
	S,
	DM,
	Cur,
	RC,
	TenantCol,
	DayGrainKeys<TR>
> & {
	time: Record<T, TimeFieldInput> & TR
	/**
	 * The days a label lookup reads when it runs on the fact table: a filter by name, the valid
	 * values an unknown value lists, `listValues`. All of them when absent, which on a warehouse
	 * billed by bytes (BigQuery) is a full scan each time, and fails on a table that requires a
	 * partition filter. `{ last: { days: 90 } }` finds the names seen in the last 90 days. A
	 * dimension with its own `lookup` table is read there instead and ignores this.
	 */
	lookupPeriod?: PeriodRange | undefined
	/**
	 * For facts that stop changing once their day is over (events, readings, a ledger): keep
	 * what was counted over finished days in memory for this many milliseconds, so a query up to
	 * today reads only today's rows again. A late change to an earlier day shows after this time
	 * at the latest. Leave it out for rows that change later, such as orders with a status.
	 */
	historyTtlMs?: number | undefined
	/** The time field periods apply to when a query names none; the first one by default. */
	defaultTime?: NoInfer<T> | undefined
	/**
	 * The period of a query that names none; the last 30 days by default. A dataset of current
	 * state (units, organizations) sets `{ all: true }`.
	 */
	defaultPeriod?: P | undefined
}

/** Definition for a timeless current-state dataset (`time: null`, always counting all rows). */
export type TimelessDatasetDefinition<
	K extends string,
	M extends Record<string, AnyMeasure>,
	Dm extends Record<string, AnyDimension>,
	S extends string | undefined = undefined,
	DM extends Record<string, AnyMeasure> = Record<never, never>,
	Cur extends Expr<'string'> | undefined = undefined,
	RC extends Record<string, AnyRowColumn> = Record<never, never>,
	TenantCol extends Expr<SqlType> | null = Expr<SqlType> | null
> = DatasetDefinitionBase<K, M, Dm, never, S, DM, Cur, RC, TenantCol> & {
	/** `null` for a current-state dataset without a time column (defaults to `{ all: true }`). */
	time: null
	defaultTime?: undefined
	defaultPeriod?: TimelessPeriod | undefined
	lookupPeriod?: undefined
	historyTtlMs?: undefined
}

/**
 * Declares a dataset: one fact table with its tenant column, time fields (or `time: null` for
 * a current-state dataset), measures and dimensions. Keys stay literal types, so queries and
 * result rows are typed from it.
 */
export function defineDataset<
	const K extends string,
	const M extends Record<string, AnyMeasure>,
	const Dm extends Record<string, AnyDimension>,
	const S extends string | undefined = undefined,
	const DM extends Record<string, AnyMeasure> = Record<never, never>,
	const Cur extends Expr<'string'> | undefined = undefined,
	const RC extends Record<string, AnyRowColumn> = Record<never, never>,
	const TenantCol extends Expr<SqlType> | null = Expr<SqlType> | null
>(
	definition: TimelessDatasetDefinition<K, M, Dm, S, DM, Cur, RC, TenantCol>
): Dataset<
	K,
	WithPerDayResults<MergeMeasures<M, NoInfer<DM>>>,
	Dm,
	never,
	TimelessPeriod,
	S
> &
	CurrencyMarker<[Exclude<Cur, undefined>] extends [never] ? false : true> &
	RowsMarker<RC> &
	TenantMarker<[TenantCol] extends [null] ? false : true>
export function defineDataset<
	const K extends string,
	const M extends Record<string, AnyMeasure>,
	const Dm extends Record<string, AnyDimension>,
	const T extends string,
	const P extends PeriodInput = typeof DEFAULT_PERIOD,
	const S extends string | undefined = undefined,
	const DM extends Record<string, AnyMeasure> = Record<never, never>,
	const Cur extends Expr<'string'> | undefined = undefined,
	const RC extends Record<string, AnyRowColumn> = Record<never, never>,
	const TenantCol extends Expr<SqlType> | null = Expr<SqlType> | null,
	const TR extends Record<string, TimeFieldInput> = Record<T, TimeFieldInput>
>(
	definition: DatasetDefinition<K, M, Dm, T, P, S, DM, Cur, RC, TenantCol, TR>
): Dataset<K, WithPerDayResults<MergeMeasures<M, NoInfer<DM>>>, Dm, T, P, S> &
	CurrencyMarker<[Exclude<Cur, undefined>] extends [never] ? false : true> &
	RowsMarker<RC> &
	TenantMarker<[TenantCol] extends [null] ? false : true>
export function defineDataset(
	definition:
		| DatasetDefinition<
				string,
				Record<string, AnyMeasure>,
				Record<string, AnyDimension>,
				string,
				PeriodInput,
				string | undefined,
				Record<string, AnyMeasure>,
				Expr<'string'> | undefined,
				Record<string, AnyRowColumn>
		  >
		| TimelessDatasetDefinition<
				string,
				Record<string, AnyMeasure>,
				Record<string, AnyDimension>,
				string | undefined,
				Record<string, AnyMeasure>,
				Expr<'string'> | undefined,
				Record<string, AnyRowColumn>
		  >
): AnyDataset {
	const isTimeless = definition.time === null
	const timeEntries = isTimeless ? [] : Object.entries(definition.time)
	const firstTime = timeEntries[0]
	if (!isTimeless && !firstTime) {
		throw new Error(
			`Dataset ${definition.key}: declare at least one time field (or pass time: null for a snapshot dataset)`
		)
	}

	// A JavaScript caller that leaves it out must not get a dataset without tenants.
	if (definition.tenantColumn === undefined) {
		throw new Error(
			`Dataset ${definition.key}: declare tenantColumn, or null for a dataset without tenants`
		)
	}

	const time = Object.fromEntries(
		timeEntries.map(([key, field]): [string, TimeField] => {
			if (field.grain === undefined) {
				return [
					key,
					{
						column: field.column.node,
						label: field.label,
						...(field.partitionDate && {
							partitionDate: field.partitionDate.node
						})
					}
				]
			}
			if (field.grain !== 'day') {
				throw new Error(
					`Dataset ${definition.key}: time field ${key} has grain ${String((field as { grain: unknown }).grain)}; only 'day' is supported`
				)
			}
			if (
				typeof field.timezone !== 'string' ||
				!isValidTimezone(field.timezone)
			) {
				throw new Error(
					`Dataset ${definition.key}: time field ${key} declares grain 'day' and needs the IANA timezone its days belong to, got ${String(field.timezone)}`
				)
			}
			return [
				key,
				{
					column: field.column.node,
					label: field.label,
					columnType: field.columnType ?? 'timestamp',
					grain: 'day',
					timezone: field.timezone,
					...(field.partitionDate && {
						partitionDate: field.partitionDate.node
					})
				}
			]
		})
	)

	if (
		definition.defaultTime !== undefined &&
		!Object.hasOwn(time, definition.defaultTime)
	) {
		throw new Error(
			`Dataset ${definition.key}: defaultTime names unknown time field ${definition.defaultTime}${didYouMeanSuffix(definition.defaultTime, Object.keys(time))}`
		)
	}
	if (
		isTimeless &&
		definition.defaultPeriod &&
		!('all' in definition.defaultPeriod)
	) {
		throw new Error(
			`Dataset ${definition.key}: a timeless dataset (time: null) can only use defaultPeriod { all: true }`
		)
	}

	if (definition.lookupPeriod) {
		// Typed out on a timeless dataset; a JavaScript caller may still pass it.
		if (isTimeless) {
			throw new Error(
				`Dataset ${String((definition as { key: unknown }).key)}: a timeless dataset (time: null) has no time field for lookupPeriod`
			)
		}
		try {
			resolvePeriod(definition.lookupPeriod, 'UTC', new Date())
		} catch (error) {
			throw new Error(
				`Dataset ${definition.key}: lookupPeriod is not a period: ${error instanceof Error ? error.message : String(error)}`
			)
		}
	}

	const { historyTtlMs } = definition
	if (historyTtlMs !== undefined) {
		// Typed out on a timeless dataset; a JavaScript caller may still pass it.
		if (isTimeless) {
			throw new Error(
				`Dataset ${String((definition as { key: unknown }).key)}: a timeless dataset (time: null) has no finished days for historyTtlMs`
			)
		}
		if (!Number.isFinite(historyTtlMs) || historyTtlMs <= 0) {
			throw new Error(
				`Dataset ${definition.key}: historyTtlMs must be a positive number of milliseconds (got ${historyTtlMs})`
			)
		}
	}

	const derived = definition.derivedMeasures?.(derivedMeasureHelpers)
	if (derived) {
		for (const key of Object.keys(derived)) {
			if (Object.hasOwn(definition.measures, key)) {
				throw new Error(
					`Dataset ${definition.key}: derived measure ${key} duplicates a measure`
				)
			}
		}
	}
	const merged: Record<string, AnyMeasure> = derived
		? { ...definition.measures, ...derived }
		: definition.measures
	// A per-day measure of money is money: its values and its currency checks follow `of`.
	const measures = Object.fromEntries(
		Object.entries(merged).map(([key, entry]) => {
			const of = entry.kind === 'perDay' ? merged[entry.of] : undefined
			return [
				key,
				entry.kind === 'perDay' && of?.result === 'money'
					? { ...entry, result: 'money' as const, moneyUnit: of.moneyUnit }
					: entry
			]
		})
	)
	const dimensions =
		typeof definition.dimensions === 'function'
			? definition.dimensions(dimension as DimensionHelpers<string>)
			: definition.dimensions

	const dataset: AnyDataset = {
		key: definition.key,
		label: definition.label,
		description: definition.description,
		from: definition.from.ref,
		source: definition.source,
		tenantColumn: definition.tenantColumn?.node ?? null,
		currencyColumn: definition.currencyColumn?.node ?? null,
		scope: definition.scope?.node ?? null,
		time,
		defaultTime: isTimeless
			? null
			: (definition.defaultTime ?? (firstTime?.[0] as string)),
		defaultPeriod:
			definition.defaultPeriod ?? (isTimeless ? { all: true } : DEFAULT_PERIOD),
		...(definition.lookupPeriod && { lookupPeriod: definition.lookupPeriod }),
		...(historyTtlMs !== undefined && { historyTtlMs }),
		measures,
		dimensions,
		rows: definition.rows
			? {
					key: definition.rows.key.node,
					columns: definition.rows.columns,
					defaultSort: definition.rows.defaultSort ?? []
				}
			: null
	}

	return validateDataset(dataset)
}

/** An expression a dataset reads, where it sits (for messages), and the tables besides the dataset's own that are in scope for it. */
export type DatasetExpression = {
	readonly node: ExprNode
	readonly where: string
	readonly roots: readonly TableRef[]
}

/**
 * Every expression `dataset` reads: its tenant, currency, scope and time columns, measures,
 * dimensions with their lookups, and drill-down rows.
 */
export function* datasetExpressions(
	dataset: AnyDataset
): Generator<DatasetExpression> {
	const own: readonly TableRef[] = []
	const at = (where: string, node: ExprNode, roots = own) => ({
		node,
		where,
		roots
	})
	if (dataset.tenantColumn) yield at('tenantColumn', dataset.tenantColumn)
	if (dataset.currencyColumn) yield at('currencyColumn', dataset.currencyColumn)
	if (dataset.scope) yield at('scope', dataset.scope)
	for (const [key, field] of Object.entries<TimeField>(dataset.time)) {
		yield at(`time field ${key}`, field.column)
		if (field.partitionDate) {
			yield at(`partitionDate of time field ${key}`, field.partitionDate)
		}
	}
	for (const [key, entry] of Object.entries<AnyMeasure>(dataset.measures)) {
		if (entry.kind === 'aggregate') yield at(`measure ${key}`, entry.node)
		if (entry.kind === 'share') {
			yield at(`measure ${key}`, entry.numerator)
			if (entry.denominator) yield at(`measure ${key}`, entry.denominator)
		}
	}
	for (const [key, entry] of Object.entries<AnyDimension>(dataset.dimensions)) {
		const roots = entry.kind === 'manyToMany' ? [entry.table] : own
		for (const node of dimensionExpressions(entry)) {
			yield at(`dimension ${key}`, node, roots)
		}
	}
	if (dataset.rows) {
		yield at('rows.key', dataset.rows.key)
		for (const [key, column] of Object.entries(dataset.rows.columns)) {
			yield at(`rows.columns.${key}`, column.expr)
		}
	}
}

function dimensionExpressions(entry: AnyDimension): ExprNode[] {
	switch (entry.kind) {
		case 'enum':
		case 'computed':
		case 'number':
			return [entry.expr]
		case 'relation':
			return [entry.key, entry.name, ...lookupExpressions(entry.lookup)]
		case 'manyToMany':
			return [
				entry.on,
				entry.key,
				entry.name,
				...lookupExpressions(entry.lookup)
			]
		case 'timeBucket':
		case 'timePart':
			return []
	}
}

function lookupExpressions(lookup: DimensionLookup | undefined): ExprNode[] {
	return [
		...(lookup?.tenantColumn ? [lookup.tenantColumn] : []),
		...(lookup?.scopeColumns?.flat() ?? [])
	]
}

/**
 * Checks what the types cannot: every column is reachable from the dataset's table, ratio
 * bases exist without cycles, and computed values cover the expression's plain values.
 */
function validateDataset<DS extends AnyDataset>(dataset: DS): DS {
	const fail = (message: string): never => {
		throw new Error(`Dataset ${dataset.key}: ${message}`)
	}
	const measures: Record<string, AnyMeasure> = dataset.measures
	const dimensions: Record<string, AnyDimension> = dataset.dimensions

	for (const [key, entry] of Object.entries(dimensions)) {
		if (Object.hasOwn(measures, key)) {
			fail(`"${key}" cannot be both a measure and a dimension`)
		}
		if (entry.kind === 'manyToMany' && entry.table.join) {
			fail(
				`dimension ${key}: through.table must be a standalone table(), not a join`
			)
		}
	}

	for (const { node, where, roots } of datasetExpressions(dataset)) {
		validateExprColumns(
			node,
			dataset.from,
			`Dataset ${dataset.key}: ${where}`,
			roots
		)
	}

	const measureKeys = Object.keys(measures)
	for (const [key, entry] of Object.entries(measures)) {
		if (entry.kind === 'ratio' || entry.kind === 'formula')
			checkDerivedRefs(measures, key, [], fail)
		if (entry.kind === 'perDay') {
			const of = ownValue(measures, entry.of)
			if (!of)
				fail(
					`per-day measure ${key} names unknown measure ${entry.of}${didYouMeanSuffix(entry.of, measureKeys)}`
				)
			if (of?.kind === 'resolved' || of?.kind === 'perDay')
				fail(
					`per-day measure ${key} names ${entry.of}, which is ${of.kind === 'resolved' ? 'resolved' : 'per day too'}`
				)
			if (of?.kind === 'ratio' || of?.kind === 'formula')
				checkDerivedRefs(measures, entry.of, [key], fail)
			if (entry.per !== undefined) {
				const per = ownValue(measures, entry.per)
				if (!per)
					fail(
						`per-day measure ${key} divides by unknown measure ${entry.per}${didYouMeanSuffix(entry.per, measureKeys)}`
					)
				if (per?.kind !== 'aggregate' && per?.kind !== 'formula')
					fail(
						`per-day measure ${key} divides by ${entry.per}, a ${per?.kind} measure; per takes an aggregate such as count, countDistinct or sum, or a formula`
					)
				if (per?.kind === 'formula')
					checkDerivedRefs(measures, entry.per, [key], fail)
			}
		}
		if (entry.kind === 'resolved') {
			for (const used of entry.uses) {
				const usedEntry = ownValue(measures, used)
				if (!usedEntry)
					fail(
						`measure ${key} uses unknown measure ${used}${didYouMeanSuffix(used, measureKeys)}`
					)
				if (usedEntry?.kind === 'resolved')
					fail(`measure ${key} uses ${used}, which is resolved too`)
				if (usedEntry?.kind === 'perDay')
					fail(
						`measure ${key} uses ${used}, which is per day: its days are applied after the query`
					)
			}
		}
	}

	const timeKeys = Object.keys(dataset.time)
	for (const [key, entry] of Object.entries(dimensions)) {
		if (entry.kind === 'computed') {
			for (const value of plainCaseValues(entry.expr)) {
				if (!Object.hasOwn(entry.values, value)) {
					fail(
						`dimension ${key} can produce "${value}", which is missing from its values`
					)
				}
			}
		}
		if (entry.kind === 'timeBucket' || entry.kind === 'timePart') {
			const field: TimeField | undefined = ownValue(dataset.time, entry.time)
			if (!field) {
				fail(
					`dimension ${key} names unknown time field ${entry.time}${didYouMeanSuffix(entry.time, timeKeys)}`
				)
			}
			if (
				field?.grain === 'day' &&
				(entry.kind === 'timeBucket' ? entry.unit : entry.part) === 'hour'
			) {
				fail(
					`dimension ${key} reads hours of ${entry.time}, which holds whole days (grain 'day')`
				)
			}
		}
	}

	if (dataset.rows) {
		const columnKeys = Object.keys(dataset.rows.columns)
		if (columnKeys.length === 0) {
			fail('rows.columns must declare at least one column')
		}
		for (const sortItem of dataset.rows.defaultSort) {
			if (!columnKeys.includes(sortItem.by)) {
				fail(
					`rows.defaultSort names unknown column ${sortItem.by}${didYouMeanSuffix(sortItem.by, columnKeys)}`
				)
			}
		}
	}

	return dataset
}

function checkDerivedRefs(
	measures: Record<string, AnyMeasure>,
	key: string,
	path: string[],
	fail: (message: string) => never
): void {
	if (path.includes(key))
		fail(`ratio measures form a cycle: ${[...path, key].join(' -> ')}`)

	const entry = ownValue(measures, key)
	const parent = path.at(-1)
	const parentEntry = parent ? measures[parent] : undefined
	const parentKind =
		parentEntry?.kind === 'formula'
			? 'formula'
			: parentEntry?.kind === 'perDay'
				? 'per-day'
				: 'ratio'
	if (!entry)
		fail(
			`${parentKind} measure ${parent} names unknown measure ${key}${didYouMeanSuffix(key, Object.keys(measures))}`
		)
	if (entry?.kind === 'resolved')
		fail(`${parentKind} measure ${parent} names ${key}, which is resolved`)
	if (entry?.kind === 'perDay')
		fail(
			`${parentKind} measure ${parent} names ${key}, which is per day: its days are applied after the query`
		)
	const refs =
		entry?.kind === 'ratio'
			? [entry.numerator, entry.denominator]
			: entry?.kind === 'formula'
				? entry.refs
				: []
	for (const ref of refs) checkDerivedRefs(measures, ref, [...path, key], fail)
}

/**
 * Checks that every column in `node` is reachable from `root` or one of `extraRoots`. An
 * `exists` subquery brings its own table into scope for its condition, and a joined column's
 * `ON` clause is checked too.
 */
export function validateExprColumns(
	node: ExprNode,
	root: TableRef,
	where: string,
	extraRoots: readonly TableRef[] = []
): void {
	// An ON clause reads its own table, so visit each one once.
	const seenJoins = new Set<TableRef>()
	const visit = (inner: ExprNode, roots: readonly TableRef[]): void => {
		if (inner.kind === 'exists') {
			visit(inner.where, [...roots, inner.table])
		} else if (inner.kind !== 'column') {
			forEachChild(inner, (child) => visit(child, roots))
		} else if (!roots.includes(rootOf(inner.table))) {
			throw new Error(
				`${where} reads ${inner.table.name}.${inner.column}, which is not joined to ${root.name}`
			)
		} else if (inner.table.join && !seenJoins.has(inner.table)) {
			seenJoins.add(inner.table)
			visit(inner.table.join.on, roots)
		}
	}
	visit(node, [root, ...extraRoots])
}

/** The plain string values a computed expression can produce. */
function plainCaseValues(node: ExprNode): string[] {
	if (node.kind === 'param' && typeof node.value === 'string')
		return [node.value]
	if (node.kind === 'case') {
		return [
			...node.branches.flatMap((branch) => plainCaseValues(branch.result)),
			...(node.otherwise ? plainCaseValues(node.otherwise) : [])
		]
	}
	if (node.kind === 'coalesce') return node.items.flatMap(plainCaseValues)

	return []
}

/** Bucket units from the finest. */
const BUCKET_UNITS = [
	'hour',
	'day',
	'week',
	'month',
	'quarter',
	'year'
] as const

/**
 * The finest time bucket of time field `time` among dimensions `dims`: where a per-day
 * measure's days come from. Buckets of another time field do not clip the period.
 */
export function finestTimeBucket(
	dataset: AnyDataset,
	time: string,
	dims: readonly string[]
): { key: string; unit: TimeBucketUnit } | null {
	let finest: { key: string; unit: TimeBucketUnit } | null = null
	for (const key of dims) {
		const entry: AnyDimension | undefined = dataset.dimensions[key]
		if (entry?.kind !== 'timeBucket' || entry.time !== time) continue
		if (
			!finest ||
			BUCKET_UNITS.indexOf(entry.unit) < BUCKET_UNITS.indexOf(finest.unit)
		) {
			finest = { key, unit: entry.unit }
		}
	}
	return finest
}

/**
 * Whether rows grouped by `dims` can be sorted by a per-day measure: when every row has as
 * many days (no bucket of `time`, or a finest bucket of a day or an hour), `of / per` sorts
 * them alike.
 */
export function perDaySortable(
	dataset: AnyDataset,
	time: string,
	dims: readonly string[]
): boolean {
	const bucket = finestTimeBucket(dataset, time, dims)
	return !bucket || bucket.unit === 'hour' || bucket.unit === 'day'
}
