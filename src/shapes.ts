/**
 * Chart-ready shapes of a query result: a KPI, a time series, a distribution, a pivot and a
 * leaderboard. Pure functions over `analytics.query` results, with the previous period when the
 * query compared with it. They add no numbers the result does not hold.
 */
import type { MoneyUnit } from './dataset.js'
import type { TimeBucketUnit } from './expr.js'
import { type TimeBucketKey, bucketStarts } from './period.js'
import type { IsUnion, ResultFields } from './query.js'

type DimensionValue = { key: string | number | null; label: string }
type Measures = Record<string, number | null>
type Key = string | number | null

type LoosePeriod =
	| { from: string; to: string; timezone: string }
	| { all: true; timezone: string }

/** Any `analytics.query` result, with or without totals (`totals: false`). */
type AnyResult = {
	period: LoosePeriod
	rows: readonly Record<string, unknown>[]
	totals?: Measures
	previous?: {
		period: LoosePeriod
		rows: readonly Record<string, unknown>[]
		totals?: Measures
	}
	truncated: boolean
	fields?: ResultFields
	/** Each grouping set's rows, for a query with `groupingSets`. */
	groupingSets?: readonly {
		groupBy: readonly string[]
		rows: readonly Record<string, unknown>[]
	}[]
}

type RowOf<R extends AnyResult> = R['rows'][number]
/**
 * The measures: the totals' keys, or the row keys that hold numbers when there are none. A
 * key the query may not have asked for (a list of measures built at runtime) counts too.
 */
type MeasureOf<R extends AnyResult> = R extends { totals: infer T }
	? keyof T & string
	: {
			[K in keyof RowOf<R> & string]-?: [NonNullable<RowOf<R>[K]>] extends [
				number
			]
				? K
				: never
		}[keyof RowOf<R> & string]
type DimensionOf<R extends AnyResult> = Exclude<
	keyof RowOf<R> & string,
	MeasureOf<R>
>

/** `{ [Name]?: Keys }` when `Keys` is one key, so a presenter can leave it out; required otherwise. */
type SoleOrRequired<Name extends string, Keys> = [Keys] extends [never]
	? { [N in Name]: Keys }
	: IsUnion<Keys> extends true
		? { [N in Name]: Keys }
		: { [N in Name]?: Keys | undefined }

/** The one measure of a result, for a presenter called without `measure`. */
function soleMeasure(result: AnyResult): string {
	const keys = result.totals
		? Object.keys(result.totals)
		: (result.fields?.measures.map((field) => field.key) ??
			Object.entries(result.rows[0] ?? {})
				.filter(([, value]) => typeof value === 'number' || value === null)
				.map(([key]) => key))
	const [only] = keys
	if (keys.length === 1 && only !== undefined) return only
	// Nothing to read from: an empty result without totals draws nothing either way.
	if (keys.length === 0 && result.rows.length === 0) return ''
	throw new Error(
		`Name the measure to present: the result has ${keys.length > 0 ? keys.join(', ') : 'none'}`
	)
}

/** The one grouped dimension of a result, for a presenter called without `by`. */
function soleDimension(result: AnyResult, measure: string): string {
	const keys =
		result.fields?.groupBy.map((field) => field.key) ??
		Object.entries(result.rows[0] ?? {})
			// Measures are numbers; a dimension value is `{ key, label }`.
			.filter(
				([key, value]) =>
					key !== measure && typeof value === 'object' && value !== null
			)
			.map(([key]) => key)
	const [only] = keys
	if (keys.length === 1 && only !== undefined) return only
	if (keys.length === 0 && result.rows.length === 0) return ''
	throw new Error(
		`Name the dimension to present by: the result has ${keys.length > 0 ? keys.join(', ') : 'none'}`
	)
}

/** The key type of grouped dimension `D` in result `R`, or `Key` for an untyped row. */
type DimensionKeyOf<R extends AnyResult, D extends DimensionOf<R>> =
	NonNullable<RowOf<R>[D]> extends { key: infer K extends Key } ? K : Key

type TimeBucketCandidates<R extends AnyResult> = {
	[D in DimensionOf<R>]: NonNullable<DimensionKeyOf<R, D>> extends TimeBucketKey
		? D
		: never
}[DimensionOf<R>]

/** Time-bucket dimensions in `R` (falls back to all dimensions for untyped hand-built results). */
type TimeBucketOf<R extends AnyResult> = [TimeBucketCandidates<R>] extends [
	never
]
	? DimensionOf<R>
	: TimeBucketCandidates<R>

/** Excludes `Chosen` when it is a single literal dimension, preventing duplicate axes. */
type OtherDimension<All, Chosen> = [Chosen] extends [never]
	? All
	: IsUnion<Chosen> extends true
		? All
		: Exclude<All, Chosen>

type HasPrevious<R extends AnyResult> = R extends { previous: object }
	? true
	: false

/** True only for closed string-literal key unions (rejects open `string`, branded IDs, numbers and ISO time keys). */
type IsClosedLiteralMember<T> = T extends string
	? string extends T
		? false
		: `${T}` extends T
			? T extends TimeBucketKey
				? false
				: true
			: false
	: false

type IsClosedKey<K extends Key> = [NonNullable<K>] extends [never]
	? false
	: [Exclude<IsClosedLiteralMember<NonNullable<K>>, true>] extends [never]
		? true
		: false

type WireKeyOf<K extends Key> = K extends null
	? 'null'
	: K extends string | number
		? `${K}`
		: string

type KeysMap<Raw extends string> = Partial<Record<Raw, string>>

type RenamedWireKey<
	Raw extends string,
	KM extends Readonly<Record<string, string | undefined>> | undefined
> =
	KM extends Readonly<Record<string, string | undefined>>
		?
				| Exclude<Raw, keyof KM & string>
				| Exclude<KM[keyof KM & string], undefined>
		: Raw

/**
 * The keys a series can have before `keys` renames them: the series dimension's keys, and the
 * measure, which names the one series drawn without `series`. The measure stays in even when
 * `S` names a dimension: without `exactOptionalPropertyTypes`, a `series` that may be undefined
 * infers `S` without `undefined`, so the type cannot tell that the measure may be the key.
 */
type SeriesRawKey<R extends AnyResult, M extends string, S> =
	| M
	| ([NonNullable<S>] extends [never]
			? never
			: [NonNullable<S>] extends [DimensionOf<R>]
				? WireKeyOf<DimensionKeyOf<R, NonNullable<S>>>
				: never)

type SeriesKeysOf<R extends AnyResult, S> = [NonNullable<S>] extends [never]
	? Key
	: [NonNullable<S>] extends [DimensionOf<R>]
		? DimensionKeyOf<R, NonNullable<S>>
		: Key

type TableCellOf<R extends AnyResult, K extends string> =
	K extends MeasureOf<R>
		? K extends keyof RowOf<R>
			? [RowOf<R>[K]] extends [number]
				? number
				: number | null
			: number | null
		: K extends DimensionOf<R>
			? NonNullable<DimensionKeyOf<R, K>> extends number
				? number | null
				: NonNullable<DimensionKeyOf<R, K>> extends TimeBucketKey
					? NonNullable<DimensionKeyOf<R, K>> | null
					: string
			: string | number | null

type TableRowOf<R extends AnyResult, Col extends string> = [string] extends [
	Col
]
	? Record<string, string | number | null>
	: { [K in Col]: TableCellOf<R, K> }

/** The measures present on a row of `R`, typed by key so typos in `meta` fail typecheck. */
type MeasureValuesOf<R extends AnyResult> = {
	[K in MeasureOf<R> & keyof RowOf<R>]: [RowOf<R>[K]] extends [
		number | null | undefined
	]
		? RowOf<R>[K]
		: number | null
} & {
	[K in Exclude<MeasureOf<R>, keyof RowOf<R>>]: number | null
}

/**
 * Keys to give a series or segment even when no row has them, in this order before any
 * other. `'all'` lists a closed dimension's values from the result's `fields`.
 */
export type IncludeKeys<K extends Key = Key> = readonly K[] | 'all'

/** Allows `'all'` only when `K` is a closed dimension key union (or completely untyped `Key`). */
type IncludeKeysFor<K extends Key> = Key extends K
	? IncludeKeys<K>
	: IsClosedKey<K> extends true
		? IncludeKeys<K>
		: readonly K[]

export type KpiShape<Compared extends boolean = boolean> = {
	kind: 'kpi'
	value: number | null
} & ([Compared] extends [true]
	? {
			previous: number | null
			/** `(value - previous) / |previous|`; null when either is null or previous is 0. */
			change: number | null
		}
	: {
			/** Only when the query compared with the previous period. */
			previous?: number | null
			/** `(value - previous) / |previous|`; null when either is null or previous is 0. */
			change?: number | null
		})

export type SeriesPoint = {
	/** The bucket's start date, `YYYY-MM-DD`. */
	bucket: string
	value: number | null
}

export type TimeseriesShape<Compared extends boolean = boolean> = {
	kind: 'timeseries'
	unit: TimeBucketUnit
	series: ({
		key: string | number | null
		label: string
		points: SeriesPoint[]
	} & ([Compared] extends [true]
		? {
				/** The previous period's points, its own buckets; compare them by position. */
				previous: SeriesPoint[]
			}
		: {
				/** The previous period's points, its own buckets; compare them by position. */
				previous?: SeriesPoint[]
			}))[]
	truncated: boolean
}

export type DistributionShape<Compared extends boolean = boolean> = {
	kind: 'distribution'
	/**
	 * The measure over every row, so a many-to-many split can add up to more. Null for a
	 * result without totals.
	 */
	total: number | null
	segments: (DimensionValue & {
		value: number | null
		/** `value / total`, 0-1. */
		share: number | null
	} & ([Compared] extends [true]
			? { previous: number | null }
			: { previous?: number | null }))[]
	truncated: boolean
}

export type PivotShape = {
	kind: 'pivot'
	rows: DimensionValue[]
	columns: DimensionValue[]
	/** `values[row][column]`. */
	values: (number | null)[][]
	/** Null for a result without totals. */
	total: number | null
	truncated: boolean
}

export type LeaderboardShape = {
	kind: 'leaderboard'
	items: (DimensionValue & {
		rank: number
		value: number | null
		/** Every measure the query asked for. */
		values: Measures
	})[]
	truncated: boolean
}

export function toKpi<R extends AnyResult>(
	result: R,
	measure: MeasureOf<R>
): KpiShape<HasPrevious<R>> {
	const totalOf = (period: { rows: AnyResult['rows']; totals?: Measures }) =>
		period.totals
			? (period.totals[measure] ?? null)
			: period.rows[0]
				? measureValue(period.rows[0], measure)
				: null
	const value = totalOf(result)
	if (!result.previous)
		return { kind: 'kpi', value } as KpiShape<HasPrevious<R>>

	const previous = totalOf(result.previous)
	const change =
		value === null || previous === null || previous === 0
			? null
			: (value - previous) / Math.abs(previous)

	return { kind: 'kpi', value, previous, change } as KpiShape<HasPrevious<R>>
}

/**
 * One series per value of `series` (or one series named after the measure, even for a period
 * without rows), with a point for every bucket of the period: buckets without rows get `fill`
 * (0 by default; pass null for averages). Series come in the order they first appear in the
 * rows, after `seriesKeys`. Group by the bucket dimension and set a `limit` that covers every
 * bucket and series, or the result is truncated.
 */
export function toTimeseries<
	R extends AnyResult,
	B extends TimeBucketOf<R> = TimeBucketOf<R>,
	S extends OtherDimension<DimensionOf<R>, B> | undefined = undefined
>(
	result: R,
	options: {
		/** The time-bucket dimension the query grouped by. */
		bucket: B
		/**
		 * What one bucket is. Read from the result's `fields` when omitted; only a result built
		 * by hand, without `fields`, needs it.
		 */
		unit?: TimeBucketUnit | undefined
		measure: MeasureOf<R>
		series?: S
		/** Series to draw even without rows (zero lanes), first. */
		seriesKeys?: IncludeKeysFor<SeriesKeysOf<R, S>> | undefined
		fill?: number | null
	}
): TimeseriesShape<HasPrevious<R>> {
	const { bucket, measure, series } = options
	const unit = bucketUnit(result, bucket, options.unit)
	const fill = options.fill === undefined ? 0 : options.fill

	// Each lane's values by bucket start, in one pass over the rows.
	const indexRows = (rows: readonly Record<string, unknown>[]) => {
		const byLane = new Map<Key, Map<string, number | null>>()
		for (const row of rows) {
			const lane = series ? dimensionValue(row, series).key : measure
			const start = dimensionValue(row, bucket).key
			if (start === null) continue
			let values = byLane.get(lane)
			if (!values) {
				values = new Map()
				byLane.set(lane, values)
			}
			values.set(String(start), measureValue(row, measure))
		}
		return byLane
	}
	// The period's buckets, shared by every lane; null for all time.
	const startsOf = (period: LoosePeriod) =>
		'all' in period
			? null
			: bucketStarts(period.from, period.to, unit, period.timezone)

	const { previous } = result
	const current = {
		byLane: indexRows(result.rows),
		starts: startsOf(result.period)
	}
	const before = previous && {
		byLane: indexRows(previous.rows),
		starts: startsOf(previous.period)
	}

	const buildPoints = (
		starts: readonly string[] | null,
		values: Map<string, number | null> | undefined
	): SeriesPoint[] => {
		const buckets = starts ?? (values ? [...values.keys()].sort() : [])
		const points = new Array<SeriesPoint>(buckets.length)
		for (let i = 0; i < buckets.length; i++) {
			const start = buckets[i] as string
			points[i] = {
				bucket: start,
				value: values?.has(start) ? (values.get(start) ?? null) : fill
			}
		}
		return points
	}

	const lanes = series
		? withKeys(
				result,
				series,
				distinct(result.rows.map((row) => dimensionValue(row, series))),
				options.seriesKeys
			)
		: [{ key: measure, label: measure }]
	return {
		kind: 'timeseries',
		unit,
		series: lanes.map(({ key, label }) => ({
			key,
			label,
			points: buildPoints(current.starts, current.byLane.get(key)),
			...(before && {
				previous: buildPoints(before.starts, before.byLane.get(key))
			})
		})),
		truncated: result.truncated
	} as TimeseriesShape<HasPrevious<R>>
}

export function toDistribution<R extends AnyResult, By extends DimensionOf<R>>(
	result: R,
	options: {
		by: By
		measure: MeasureOf<R>
		/** Segments to list even without rows (value 0), first. */
		segmentKeys?: IncludeKeysFor<DimensionKeyOf<R, By>> | undefined
	}
): DistributionShape<HasPrevious<R>> {
	const { by, measure } = options
	const total = result.totals ? (result.totals[measure] ?? null) : null
	const valuesOf = (rows: AnyResult['rows']) =>
		new Map(
			rows.map((row) => [
				dimensionValue(row, by).key,
				measureValue(row, measure)
			])
		)
	const previous = result.previous && valuesOf(result.previous.rows)
	const values = valuesOf(result.rows)
	const found = result.rows.map((row) => dimensionValue(row, by))
	const segments = options.segmentKeys
		? withKeys(result, by, found, options.segmentKeys)
		: found

	return {
		kind: 'distribution',
		total,
		segments: segments.map(({ key, label }) => {
			const value = values.has(key) ? (values.get(key) ?? null) : 0
			return {
				key,
				label,
				value,
				share: value === null || !total ? null : value / total,
				...(previous && { previous: previous.get(key) ?? null })
			}
		}),
		truncated: result.truncated
	} as DistributionShape<HasPrevious<R>>
}

/**
 * A grid of `measure` by two grouped dimensions. Numeric keys (weekdays, hours) are sorted;
 * other keys keep the order they first appear in. Cells without a row get `fill` (0 by
 * default; pass null for averages).
 */
export function toPivot<
	R extends AnyResult,
	Rows extends DimensionOf<R> = DimensionOf<R>,
	Cols extends OtherDimension<DimensionOf<R>, NoInfer<Rows>> = OtherDimension<
		DimensionOf<R>,
		NoInfer<Rows>
	>
>(
	result: R,
	options: {
		rows: Rows
		columns: Cols
		measure: MeasureOf<R>
		fill?: number | null
		/** Rows to list even without cells (`'all'` for every value of a closed dimension), first. */
		rowKeys?: IncludeKeysFor<DimensionKeyOf<R, Rows>> | undefined
		/** Columns to list even without cells, first. */
		columnKeys?: IncludeKeysFor<DimensionKeyOf<R, Cols>> | undefined
	}
): PivotShape {
	const fill = options.fill === undefined ? 0 : options.fill
	const rowsOf = (dimension: string, include: IncludeKeys | undefined) => {
		const found = distinct(
			result.rows.map((row) => dimensionValue(row, dimension))
		)
		return include
			? withKeys(result, dimension, found, include)
			: sortNumeric(found)
	}
	const rows = rowsOf(options.rows, options.rowKeys)
	const columns = rowsOf(options.columns, options.columnKeys)
	const rowIndex = new Map(rows.map((entry, i) => [entry.key, i]))
	const colIndex = new Map(columns.map((entry, i) => [entry.key, i]))
	const values = rows.map(() => columns.map(() => fill))

	for (const row of result.rows) {
		const r = rowIndex.get(dimensionValue(row, options.rows).key)
		const c = colIndex.get(dimensionValue(row, options.columns).key)
		if (r === undefined || c === undefined) continue
		const cells = values[r]
		if (cells) cells[c] = measureValue(row, options.measure)
	}

	return {
		kind: 'pivot',
		rows,
		columns,
		values,
		total: result.totals ? (result.totals[options.measure] ?? null) : null,
		truncated: result.truncated
	}
}

/** The rows in query order (sort the query by `measure`), ranked from 1. */
export function toLeaderboard<R extends AnyResult>(
	result: R,
	options: { by: DimensionOf<R>; measure: MeasureOf<R> }
): LeaderboardShape {
	return {
		kind: 'leaderboard',
		items: result.rows.map((row, index) => {
			return {
				...dimensionValue(row, options.by),
				rank: index + 1,
				value: measureValue(row, options.measure),
				// Every measure of the row: dimension values are `{ key, label }` objects.
				values: measureValues(row)
			}
		}),
		truncated: result.truncated
	}
}

/** What one bucket of the grouped dimension `bucket` is: `unit`, or what `fields` says. */
function bucketUnit(
	result: AnyResult,
	bucket: string,
	unit: TimeBucketUnit | undefined
): TimeBucketUnit {
	const known =
		unit ?? result.fields?.groupBy.find((field) => field.key === bucket)?.unit
	if (known) return known
	// A result from before `fields`: a dimension named after its unit says enough.
	if (
		bucket === 'hour' ||
		bucket === 'day' ||
		bucket === 'week' ||
		bucket === 'month' ||
		bucket === 'quarter' ||
		bucket === 'year'
	) {
		return bucket
	}
	throw new Error(
		`${bucket} is not a time bucket the result describes; pass its unit`
	)
}

function dimensionValue(
	row: Record<string, unknown>,
	key: string
): DimensionValue {
	const value = row[key]
	if (typeof value === 'object' && value !== null && 'label' in value) {
		return value as DimensionValue
	}
	throw new Error(`The rows are not grouped by ${key}`)
}

function measureValue(row: Record<string, unknown>, key: string) {
	const value = row[key]
	return typeof value === 'number' ? value : null
}

/**
 * `found` with the keys `include` names first, in its order; a key no row has gets its label
 * from `fields`, or the key itself.
 */
function withKeys(
	result: AnyResult,
	dimension: string,
	found: DimensionValue[],
	include: IncludeKeys | undefined
): DimensionValue[] {
	if (!include) return found
	const field = result.fields?.groupBy.find((entry) => entry.key === dimension)
	const known = field?.values
	if (include === 'all' && !known) {
		throw new Error(
			`'all' needs the closed values of ${dimension}; pass the keys instead`
		)
	}
	const keys =
		include === 'all' ? (known ?? []).map((value) => value.key) : include
	const foundLabel = new Map<Key, string>()
	for (const value of found) {
		if (!foundLabel.has(value.key)) foundLabel.set(value.key, value.label)
	}
	const knownLabel = known && new Map(known.map((v) => [v.key, v.label]))
	const labelOf = (key: Key) =>
		foundLabel.get(key) ??
		knownLabel?.get(String(key)) ??
		(key === null ? 'None' : String(key))

	return distinct([
		...keys.map((key) => ({ key, label: labelOf(key) })),
		...found
	])
}

/** The values by key, first one first. */
function distinct(values: DimensionValue[]): DimensionValue[] {
	const byKey = new Map<string | number | null, DimensionValue>()
	for (const value of values) {
		if (!byKey.has(value.key))
			byKey.set(value.key, { key: value.key, label: value.label })
	}
	return [...byKey.values()]
}

function sortNumeric(values: DimensionValue[]): DimensionValue[] {
	return values.every((value) => typeof value.key === 'number')
		? [...values].sort((a, b) => Number(a.key) - Number(b.key))
		: values
}

// ---------------------------------------------------------------------------------------------
// Currency & money helpers

/** Structured currency metadata attached to presented outputs of `money` measures. */
export type MoneyMeta = {
	currency: string | null
	minorUnits: number | null
	unit: MoneyUnit
}

const minorUnitsCache = new Map<string, number>()

/**
 * Returns the ISO 4217 minor-unit exponent for `currency` (e.g. `2` for `'USD'`/`'EUR'`/`'DKK'`,
 * `0` for `'JPY'`, `3` for `'KWD'`). Checks `overrides` first for custom or non-ISO codes.
 */
export function minorUnitsOf(
	currency: string,
	overrides?: Readonly<Record<string, number>>
): number {
	const override = overrides?.[currency] ?? overrides?.[currency.toUpperCase()]
	if (override !== undefined) {
		if (!Number.isInteger(override) || override < 0) {
			throw new Error(
				`minorUnits override for ${currency} must be a non-negative integer, not ${override}`
			)
		}
		return override
	}
	const upper = currency.toUpperCase()
	const cached = minorUnitsCache.get(upper)
	if (cached !== undefined) return cached
	try {
		const digits =
			new Intl.NumberFormat('en-US', {
				style: 'currency',
				currency: upper
			}).resolvedOptions().maximumFractionDigits ?? 2
		minorUnitsCache.set(upper, digits)
		return digits
	} catch {
		throw new Error(
			`Unknown currency code "${currency}": pass minorUnits: { ${currency}: <digits> } if this is a custom currency`
		)
	}
}

/** Formats a monetary value using `Intl.NumberFormat` (scaling from minor units when `unit === 'minor'`). */
export function formatMoney(
	value: number,
	options: {
		currency: string
		unit?: MoneyUnit | undefined
		minorUnits?: number | undefined
		locale?: string | undefined
	}
): string {
	const digits = options.minorUnits ?? minorUnitsOf(options.currency)
	const major = options.unit === 'minor' ? value / 10 ** digits : value
	return new Intl.NumberFormat(options.locale ?? 'en-US', {
		style: 'currency',
		currency: options.currency,
		minimumFractionDigits: digits,
		maximumFractionDigits: digits
	}).format(major)
}

function moneyScaling(
	result: AnyResult,
	measureKey: string,
	scale: MoneyUnit = 'major'
): { divisor: number; meta: MoneyMeta | undefined } {
	const money = result.fields?.measures.find(
		(field) => field.key === measureKey
	)?.money
	if (!money) return { divisor: 1, meta: undefined }
	if (
		money.unit === 'minor' &&
		scale === 'major' &&
		money.currency !== null &&
		money.minorUnits !== null
	) {
		return {
			divisor: 10 ** money.minorUnits,
			meta: {
				currency: money.currency,
				minorUnits: money.minorUnits,
				unit: 'major'
			}
		}
	}
	return {
		divisor: 1,
		meta: {
			currency: money.currency,
			minorUnits: money.minorUnits,
			unit: money.unit
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Presentation: what a dashboard draws. Keys are strings, a missing value is 0, a share is
// 0-100, and labels, units and chart types are the caller's to choose.

export type TimeGranularity = TimeBucketUnit

/** Scalar values a series or a leaderboard row can carry along. */
export type ScalarMeta = Record<string, string | number | boolean | null>

export type KpiOutput = {
	kind: 'kpi'
	value: number
	label?: string | undefined
	/** A currency code, or `'PERCENTAGE'` for a share (`percent: true`). */
	unit?: string | undefined
	prefix?: string | undefined
	suffix?: string | undefined
	trend?: 'up' | 'down' | 'flat' | undefined
	/** Present for `money` measures; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
}

export type TimeSeriesPoint = {
	/** The bucket's local start date as UTC midnight (`2026-10-01T00:00:00.000Z`). */
	ts: Date
	/**
	 * The bucket's local start date, `YYYY-MM-DD`. Format this, not `ts` in the viewer's
	 * timezone, which shows the day before west of UTC.
	 */
	bucket?: string | undefined
	value: number
	label?: string | undefined
}

export type TimeSeriesSeries<
	SeriesKey extends string = string,
	Meta = ScalarMeta | undefined
> = {
	key: SeriesKey
	label?: string | undefined
	points: TimeSeriesPoint[]
	chartType?: 'line' | 'bar' | undefined
	axis?: 'left' | 'right' | undefined
	meta?: Meta | undefined
}

export type TimeSeriesOutput<
	SeriesKey extends string = string,
	Meta = ScalarMeta | undefined
> = {
	kind: 'timeseries'
	granularity: TimeGranularity
	series: TimeSeriesSeries<SeriesKey, Meta>[]
	/** Present for `money` measures; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
	/** Set when the query's rows were cut at its `limit`: the newest buckets are missing. */
	truncated?: true | undefined
}

export type DistributionSegment<Key extends string = string> = {
	key: Key
	label: string
	value: number
	/** 0-100. */
	percent?: number | undefined
}

export type DistributionChartType = 'bar' | 'donut' | 'pie' | 'funnel'

export type DistributionOutput<Key extends string = string> = {
	kind: 'distribution'
	total: number
	segments: DistributionSegment<Key>[]
	chartType?: DistributionChartType | undefined
	/** Present for `money` measures; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
	/** Set when the query's rows were cut at its `limit`. */
	truncated?: true | undefined
}

export type TableColumn<Key extends string = string> = {
	key: Key
	label: string
	type?: 'string' | 'number' | 'date' | 'boolean' | undefined
	nullable?: boolean | undefined
	/** Present for `money` measure columns; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
}

export type TableOutput<
	Row = Record<string, unknown>,
	ColumnKey extends string = string
> = {
	kind: 'table'
	columns: TableColumn<ColumnKey>[]
	rows: Row[]
	total?: number | undefined
	/** Set when the query's rows were cut at its `limit`. */
	truncated?: true | undefined
}

export type PivotOutput = {
	kind: 'pivot'
	rowDimension: { key: string; label: string }
	columnDimension: { key: string; label: string }
	rows: string[]
	columns: string[]
	/** `values[row][column]`. */
	values: number[][]
	/** Same shape as `values`; empty strings for cells without one. */
	cellTooltips?: string[][] | undefined
	totals?:
		| {
				rowTotals?: number[] | undefined
				columnTotals?: number[] | undefined
				grandTotal?: number | undefined
		  }
		| undefined
	/** Present for `money` measures; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
	/** Set when the query's rows were cut at its `limit`. */
	truncated?: true | undefined
}

export type LeaderboardItem<Meta = ScalarMeta | undefined> = {
	rank: number
	id: string
	label: string
	value: number
	meta?: Meta | undefined
}

export type LeaderboardOutput<Meta = ScalarMeta | undefined> = {
	kind: 'leaderboard'
	items: LeaderboardItem<Meta>[]
	total?: number | undefined
	/** Present for `money` measures; carries currency code, exponent and emitted unit. */
	money?: MoneyMeta | undefined
	/** Set when the query's rows were cut at its `limit`. */
	truncated?: true | undefined
}

export interface OutputKindMap {
	kpi: KpiOutput
	timeseries: TimeSeriesOutput
	distribution: DistributionOutput
	table: TableOutput
	leaderboard: LeaderboardOutput
	pivot: PivotOutput
}

export type OutputKind = keyof OutputKindMap

export type OutputForKind<K extends OutputKind> = OutputKindMap[K]

export type MetricOutput = OutputKindMap[OutputKind]

/** Every output kind, for a select, a schema or a renderer map. */
export const OUTPUT_KINDS = [
	'kpi',
	'timeseries',
	'distribution',
	'table',
	'leaderboard',
	'pivot'
] as const satisfies readonly OutputKind[]

// A kind added to `OutputKindMap` and missing above fails here.
const everyKind: [Exclude<OutputKind, (typeof OUTPUT_KINDS)[number]>] extends [
	never
]
	? true
	: never = true
void everyKind

/**
 * The renderer for `output`'s kind. `map` must name every kind, so a new kind fails typecheck
 * until it has one; a kind the client does not know yet (a newer server) gets `fallback`.
 */
export function pickRenderer<R>(
	map: Readonly<Record<OutputKind, R>>,
	output: { kind: string },
	fallback: R
): R {
	return Object.hasOwn(map, output.kind)
		? map[output.kind as OutputKind]
		: fallback
}

/** Exhaustive per-kind handlers for `renderOutput`, each narrowed to its output type. */
export type OutputHandlers<R> = {
	readonly [K in OutputKind]: (output: OutputKindMap[K]) => R
}

/**
 * Calls the handler for `output`'s kind with `output` narrowed to that kind. `handlers` must
 * cover every `OutputKind`, so a new kind fails typecheck until handled; an unknown kind from
 * a newer server calls `fallback`.
 */
export function renderOutput<R>(
	output: MetricOutput | { kind: string },
	handlers: OutputHandlers<R>,
	fallback: (output: { kind: string }) => R
): R {
	if (Object.hasOwn(handlers, output.kind)) {
		const handler = handlers[output.kind as OutputKind] as (
			output: MetricOutput
		) => R
		return handler(output as MetricOutput)
	}
	return fallback(output)
}

export const isKpi = (output: MetricOutput): output is KpiOutput =>
	output.kind === 'kpi'
export const isTimeSeries = (
	output: MetricOutput
): output is TimeSeriesOutput => output.kind === 'timeseries'
export const isDistribution = (
	output: MetricOutput
): output is DistributionOutput => output.kind === 'distribution'
export const isTable = (output: MetricOutput): output is TableOutput =>
	output.kind === 'table'
export const isLeaderboard = (
	output: MetricOutput
): output is LeaderboardOutput => output.kind === 'leaderboard'
export const isPivot = (output: MetricOutput): output is PivotOutput =>
	output.kind === 'pivot'

/** Wire keys by key (`String(key)`, so `'null'` names the empty group). */
type Renames = Readonly<Record<string, string>>

const rename = (renames: Renames | undefined, key: string | number | null) =>
	renames?.[String(key)] ?? String(key)

const truncation = (result: AnyResult) =>
	result.truncated ? { truncated: true as const } : {}

const fieldLabel = (result: AnyResult, key: string) =>
	result.fields?.groupBy.find((field) => field.key === key)?.label ??
	result.fields?.measures.find((field) => field.key === key)?.label ??
	key

type KpiDisplay = Omit<KpiOutput, 'kind' | 'value' | 'money'> & {
	/** A 0-1 share, drawn as 0-100 with the unit `'PERCENTAGE'`. */
	percent?: boolean | undefined
	/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
	scale?: MoneyUnit | undefined
}

/** `R` when it has exactly one measure; otherwise a type that names why `measure` is needed. */
type WithSoleMeasure<R extends AnyResult> = [MeasureOf<R>] extends [never]
	? { readonly 'presentKpi: the result has no measure': never }
	: IsUnion<MeasureOf<R>> extends true
		? { readonly 'presentKpi: name the measure, the result has several': never }
		: unknown

/** The KPI of the result's only measure. */
export function presentKpi<R extends AnyResult>(
	result: R & WithSoleMeasure<R>,
	display?: KpiDisplay
): KpiOutput
export function presentKpi<R extends AnyResult>(
	result: R,
	measure: MeasureOf<R>,
	display?: KpiDisplay
): KpiOutput
export function presentKpi(
	result: AnyResult,
	measureOrDisplay?: string | KpiDisplay,
	display: KpiDisplay = {}
): KpiOutput {
	const measure =
		typeof measureOrDisplay === 'string'
			? measureOrDisplay
			: soleMeasure(result)
	const { percent, scale, ...rest } =
		typeof measureOrDisplay === 'object' ? measureOrDisplay : display
	const { divisor, meta } = moneyScaling(result, measure, scale)
	const value = (toKpi(result, measure as never).value ?? 0) / divisor

	return {
		kind: 'kpi',
		value: percent ? value * 100 : value,
		...(percent && { unit: 'PERCENTAGE' }),
		...rest,
		...(meta && { money: meta })
	}
}

/** One series of a multi-measure time series: a measure, or a measure with how to draw it. */
export type TimeseriesMeasure<M extends string = string> =
	| M
	| {
			measure: M
			/** The wire key; the measure's key by default. */
			key?: string | undefined
			/** The measure's label by default. */
			label?: string | undefined
			axis?: 'left' | 'right' | undefined
			chartType?: 'line' | 'bar' | undefined
	  }

/**
 * One series per measure, in order, each with its own axis and chart type: a bar of sprays
 * with a line of battery on the right axis. Money measures scale by their own minor units, and
 * the output's `money` is set when every measure shares one.
 */
export function presentTimeseries<
	R extends AnyResult,
	B extends TimeBucketOf<R> = TimeBucketOf<R>
>(
	result: R,
	options: {
		/** The time-bucket dimension the query grouped by, whatever it is called. */
		bucket: B
		measures: readonly TimeseriesMeasure<MeasureOf<R>>[]
		/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
		scale?: MoneyUnit | undefined
	}
): TimeSeriesOutput
export function presentTimeseries<
	R extends AnyResult,
	B extends TimeBucketOf<R> = TimeBucketOf<R>,
	M extends MeasureOf<R> = MeasureOf<R>,
	S extends OtherDimension<DimensionOf<R>, B> | undefined = undefined,
	const KM extends KeysMap<SeriesRawKey<R, M, S>> | undefined = undefined
>(
	result: R,
	options: {
		/** The time-bucket dimension the query grouped by, whatever it is called. */
		bucket: B
		measure: M
		/** The dimension each series is; one series named after the measure without it. */
		series?: S
		/** Series keys (before `keys` renames them) to draw even without rows, first. */
		seriesKeys?: IncludeKeysFor<SeriesKeysOf<R, S>> | undefined
		/** Wire keys for series keys (or the measure). */
		keys?: KM
		/** Labels by wire key, where the dataset's are not the ones to show. */
		labels?:
			| Partial<
					Record<RenamedWireKey<SeriesRawKey<R, M, S>, NoInfer<KM>>, string>
			  >
			| undefined
		chartType?: 'line' | 'bar' | undefined
		/** Keep at most this many series (pinned `seriesKeys` plus top by sum); fold the rest into one "Other" series. */
		maxSeries?: number | undefined
		/** Label for the folded series when `maxSeries` cuts the list. Defaults to `'Other'`. */
		otherLabel?: string | undefined
		/** Wire key for the folded series. Defaults to `'other'`. */
		otherKey?: string | undefined
		/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
		scale?: MoneyUnit | undefined
	}
): TimeSeriesOutput
export function presentTimeseries(
	result: AnyResult,
	options: {
		bucket: string
		measure?: string
		measures?: readonly TimeseriesMeasure[]
		series?: string | undefined
		seriesKeys?: IncludeKeys | undefined
		keys?: Readonly<Partial<Record<string, string>>> | undefined
		labels?: Readonly<Partial<Record<string, string>>> | undefined
		chartType?: 'line' | 'bar' | undefined
		maxSeries?: number | undefined
		otherLabel?: string | undefined
		otherKey?: string | undefined
		scale?: MoneyUnit | undefined
	}
): TimeSeriesOutput {
	// The previous period is drawn by its own call, as `shape` is in a metric.
	const { previous: _, ...current } = result
	// Each bucket date or hour parsed once across all series.
	const bucketMs = new Map<string, number>()
	const tsOf = (bucket: string) => {
		let ms = bucketMs.get(bucket)
		if (ms === undefined) {
			// `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, as UTC.
			ms = Date.UTC(
				Number(bucket.slice(0, 4)),
				Number(bucket.slice(5, 7)) - 1,
				Number(bucket.slice(8, 10)),
				Number(bucket.slice(11, 13)),
				Number(bucket.slice(14, 16))
			)
			bucketMs.set(bucket, ms)
		}
		return new Date(ms)
	}

	if (options.measures) {
		const drawn = options.measures.map((entry) => {
			const spec = typeof entry === 'string' ? { measure: entry } : entry
			const { divisor, meta } = moneyScaling(
				result,
				spec.measure,
				options.scale
			)
			const [lane] = toTimeseries(
				current as AnyResult,
				{
					bucket: options.bucket,
					measure: spec.measure
				} as never
			).series
			return {
				meta,
				unit: bucketUnit(result, options.bucket, undefined),
				series: {
					key: spec.key ?? spec.measure,
					label: spec.label ?? fieldLabel(result, spec.measure),
					points: (lane?.points ?? []).map((point) => ({
						ts: tsOf(point.bucket),
						bucket: point.bucket,
						value: (point.value ?? 0) / divisor
					})),
					...(spec.chartType && { chartType: spec.chartType }),
					...(spec.axis && { axis: spec.axis })
				}
			}
		})
		// One currency for the chart only when every measure is money in the same one.
		const [first] = drawn
		const shared =
			first?.meta &&
			drawn.every(
				({ meta }) => JSON.stringify(meta) === JSON.stringify(first.meta)
			)
				? first.meta
				: undefined
		return {
			kind: 'timeseries',
			granularity: first?.unit ?? bucketUnit(result, options.bucket, undefined),
			series: drawn.map((entry) => entry.series),
			...(shared && { money: shared }),
			...truncation(result)
		}
	}

	const measure = options.measure ?? soleMeasure(result)
	const { divisor, meta } = moneyScaling(result, measure, options.scale)
	const shape = toTimeseries(
		current as AnyResult,
		{
			bucket: options.bucket,
			measure,
			series: options.series,
			seriesKeys: options.seriesKeys
		} as never
	)
	const keys = options.keys as Renames | undefined
	const labels = options.labels as Renames | undefined
	let seriesList = shape.series.map((series) => {
		const key = rename(keys, series.key)
		return {
			key,
			label: labels?.[key] ?? series.label,
			points: series.points.map((point) => ({
				ts: tsOf(point.bucket),
				bucket: point.bucket,
				value: (point.value ?? 0) / divisor
			})),
			...(options.chartType && { chartType: options.chartType })
		}
	})

	if (options.maxSeries !== undefined) {
		if (!Number.isInteger(options.maxSeries) || options.maxSeries < 1) {
			throw new Error(
				`maxSeries must be a positive integer (got ${options.maxSeries})`
			)
		}
		if (seriesList.length > options.maxSeries) {
			const pinnedKeys = new Set<Key>(
				Array.isArray(options.seriesKeys) ? options.seriesKeys : []
			)
			// Pinned `seriesKeys` first in their order, then the rest by sum.
			const ranked = seriesList
				.map((entry, index) => ({
					entry,
					index,
					pinned: pinnedKeys.has(shape.series[index]?.key ?? null),
					total: entry.points.reduce((sum, point) => sum + point.value, 0)
				}))
				.sort(
					(a, b) =>
						Number(b.pinned) - Number(a.pinned) ||
						(a.pinned ? 0 : b.total - a.total) ||
						a.index - b.index
				)
				.map(({ entry }) => entry)
			const kept = ranked.slice(0, options.maxSeries)
			const summed = new Map<string, { ts: Date; value: number }>()
			for (const point of kept[0]?.points ?? []) {
				summed.set(point.bucket, { ts: point.ts, value: 0 })
			}
			for (const entry of ranked.slice(options.maxSeries)) {
				for (const point of entry.points) {
					const existing = summed.get(point.bucket)
					if (existing) existing.value += point.value
					else summed.set(point.bucket, { ts: point.ts, value: point.value })
				}
			}
			seriesList = [
				...kept,
				{
					key: options.otherKey ?? 'other',
					label: options.otherLabel ?? 'Other',
					points: [...summed.entries()]
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
						.map(([bucket, { ts, value }]) => ({ ts, bucket, value })),
					...(options.chartType && { chartType: options.chartType })
				}
			]
		}
	}

	return {
		kind: 'timeseries',
		granularity: shape.unit,
		series: seriesList,
		...(meta && { money: meta }),
		...truncation(result)
	}
}

/**
 * Segments in query order (or `order`), with a `total` the segments add up to, so a
 * many-to-many split still has percentages that sum to 100.
 */
export function presentDistribution<
	R extends AnyResult,
	By extends DimensionOf<R> = DimensionOf<R>,
	const KM extends
		| KeysMap<WireKeyOf<DimensionKeyOf<R, By>>>
		| undefined = undefined
>(
	result: R,
	options: SoleOrRequired<'by', By> &
		SoleOrRequired<'measure', MeasureOf<R>> & {
			/** Segment keys (before `keys` renames them) to list even without rows, first. */
			segmentKeys?: IncludeKeysFor<DimensionKeyOf<R, By>> | undefined
			chartType?: DistributionChartType | undefined
			keys?: KM
			labels?:
				| Partial<
						Record<
							RenamedWireKey<WireKeyOf<DimensionKeyOf<R, By>>, NoInfer<KM>>,
							string
						>
				  >
				| undefined
			/** Segment order by wire key; keys it does not list go last. */
			order?:
				| readonly RenamedWireKey<
						WireKeyOf<DimensionKeyOf<R, By>>,
						NoInfer<KM>
				  >[]
				| undefined
			/** Keep at most this many segments; fold the rest into one "Other" segment. */
			maxSegments?: number | undefined
			/** Label for the folded segment when `maxSegments` cuts the list. Defaults to `'Other'`. */
			otherLabel?: string | undefined
			/** Wire key for the folded segment. Defaults to `'other'`. */
			otherKey?: string | undefined
			/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
			scale?: MoneyUnit | undefined
		}
): DistributionOutput {
	const keys = options.keys as Renames | undefined
	const labels = options.labels as Renames | undefined
	const measure = options.measure ?? soleMeasure(result)
	const by = options.by ?? soleDimension(result, measure)
	const { divisor, meta } = moneyScaling(result, measure, options.scale)
	let segments = toDistribution(result, {
		...options,
		by: by as By,
		measure: measure as MeasureOf<R>
	}).segments.map((segment) => {
		const key = rename(keys, segment.key)
		return {
			key,
			label: labels?.[key] ?? segment.label,
			value: (segment.value ?? 0) / divisor
		}
	})
	const { order } = options
	if (order) {
		const rank = (key: string) => {
			const index = (order as readonly string[]).indexOf(key)
			return index < 0 ? order.length : index
		}
		segments.sort((a, b) => rank(a.key) - rank(b.key))
	}
	if (options.maxSegments !== undefined) {
		if (!Number.isInteger(options.maxSegments) || options.maxSegments < 1) {
			throw new Error(
				`maxSegments must be a positive integer (got ${options.maxSegments})`
			)
		}
		if (segments.length > options.maxSegments) {
			segments = [
				...segments.slice(0, options.maxSegments),
				{
					key: options.otherKey ?? 'other',
					label: options.otherLabel ?? 'Other',
					value: segments
						.slice(options.maxSegments)
						.reduce((sum, segment) => sum + segment.value, 0)
				}
			]
		}
	}
	const total = segments.reduce((sum, segment) => sum + segment.value, 0)

	return {
		kind: 'distribution',
		total,
		segments: segments.map((segment) => ({
			...segment,
			percent: total > 0 ? (segment.value / total) * 100 : 0
		})),
		...(options.chartType && { chartType: options.chartType }),
		...(meta && { money: meta }),
		...truncation(result)
	}
}

export function presentLeaderboard<R extends AnyResult>(
	result: R,
	options: SoleOrRequired<'by', DimensionOf<R>> &
		SoleOrRequired<'measure', MeasureOf<R>> & {
			/** What each row carries besides its value, from every measure of the row. */
			meta?: ((values: MeasureValuesOf<R>) => ScalarMeta) | undefined
			/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
			scale?: MoneyUnit | undefined
		}
): LeaderboardOutput {
	const measure = options.measure ?? soleMeasure(result)
	const by = options.by ?? soleDimension(result, measure)
	const { divisor, meta } = moneyScaling(result, measure, options.scale)
	const measureDivisors = new Map<string, number>()
	for (const field of result.fields?.measures ?? []) {
		const scaling = moneyScaling(result, field.key, options.scale)
		if (scaling.divisor !== 1) measureDivisors.set(field.key, scaling.divisor)
	}
	return {
		kind: 'leaderboard',
		items: toLeaderboard(result, {
			by: by as DimensionOf<R>,
			measure: measure as MeasureOf<R>
		}).items.map((item) => {
			let scaledValues = item.values
			if (options.meta && measureDivisors.size > 0) {
				scaledValues = { ...item.values }
				for (const [mKey, mDiv] of measureDivisors) {
					const rawVal = scaledValues[mKey]
					if (typeof rawVal === 'number') scaledValues[mKey] = rawVal / mDiv
				}
			}
			return {
				rank: item.rank,
				id: String(item.key),
				label: item.label,
				value: (item.value ?? 0) / divisor,
				...(options.meta && {
					meta: options.meta(scaledValues as MeasureValuesOf<R>)
				})
			}
		}),
		...(meta && { money: meta }),
		...truncation(result)
	}
}

/** What a pivot cell's tooltip is made from. */
export type PivotCell<R extends AnyResult = AnyResult> = {
	row: DimensionValue
	column: DimensionValue
	/** The cell's value, scaled like the grid. */
	value: number
	/** Every measure of the cell's row, as the result holds them. */
	values: MeasureValuesOf<R>
}

/**
 * A grid of `measure` by two grouped dimensions, rows and columns by label. Missing cells
 * are 0.
 * - `totals: true` adds row, column and grand totals that are sums of the cells, so leave it
 *   off for a measure that does not add up (an average, a share, a many-to-many split).
 * - `totals: 'groupingSets'` reads them from the query's grouping sets instead, which holds for
 *   any measure: group by both dimensions with `groupingSets` holding `[rows]`, `[columns]` and
 *   `[]` besides `[rows, columns]` (`crossGroupingSets([[rows], []], [[columns], []])`).
 * - `rowKeys` and `columnKeys` list rows and columns without cells (`'all'` for every value of
 *   a closed dimension), first.
 * - `cellTooltip` writes each cell's tooltip; cells without a row get `''`.
 */
export function presentPivot<
	R extends AnyResult,
	Rows extends DimensionOf<R> = DimensionOf<R>,
	Cols extends OtherDimension<DimensionOf<R>, NoInfer<Rows>> = OtherDimension<
		DimensionOf<R>,
		NoInfer<Rows>
	>
>(
	result: R,
	options: {
		rows: Rows
		columns: Cols
		measure: MeasureOf<R>
		totals?: boolean | 'groupingSets' | undefined
		rowKeys?: IncludeKeysFor<DimensionKeyOf<R, Rows>> | undefined
		columnKeys?: IncludeKeysFor<DimensionKeyOf<R, Cols>> | undefined
		cellTooltip?: ((cell: PivotCell<R>) => string | undefined) | undefined
		/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
		scale?: MoneyUnit | undefined
	}
): PivotOutput {
	const { divisor, meta } = moneyScaling(result, options.measure, options.scale)
	const shape = toPivot(result, options)
	const values = shape.values.map((cells) =>
		cells.map((cell) => (cell ?? 0) / divisor)
	)
	let totals: PivotOutput['totals']
	if (options.totals === 'groupingSets') {
		totals = groupingSetTotals(result, options.rows, options.columns, {
			measure: options.measure,
			divisor,
			rows: shape.rows,
			columns: shape.columns
		})
	} else if (options.totals) {
		const sum = (cells: number[]) => cells.reduce((a, b) => a + b, 0)
		const rowTotals = values.map(sum)
		totals = {
			rowTotals,
			columnTotals: shape.columns.map((_, c) =>
				sum(values.map((cells) => cells[c] ?? 0))
			),
			grandTotal: sum(rowTotals)
		}
	}

	let cellTooltips: string[][] | undefined
	if (options.cellTooltip) {
		const tooltip = options.cellTooltip
		const rowIndex = new Map(shape.rows.map((entry, i) => [entry.key, i]))
		const colIndex = new Map(shape.columns.map((entry, i) => [entry.key, i]))
		cellTooltips = shape.rows.map(() => shape.columns.map(() => ''))
		for (const row of result.rows) {
			const r = rowIndex.get(dimensionValue(row, options.rows).key)
			const c = colIndex.get(dimensionValue(row, options.columns).key)
			if (r === undefined || c === undefined) continue
			const rowEntry = shape.rows[r]
			const colEntry = shape.columns[c]
			const cells = cellTooltips[r]
			if (!rowEntry || !colEntry || !cells) continue
			cells[c] =
				tooltip({
					row: rowEntry,
					column: colEntry,
					value: values[r]?.[c] ?? 0,
					values: measureValues(row) as MeasureValuesOf<R>
				}) ?? ''
		}
	}

	return {
		kind: 'pivot',
		rowDimension: {
			key: options.rows,
			label: fieldLabel(result, options.rows)
		},
		columnDimension: {
			key: options.columns,
			label: fieldLabel(result, options.columns)
		},
		rows: shape.rows.map((row) => row.label),
		columns: shape.columns.map((column) => column.label),
		values,
		...(cellTooltips && { cellTooltips }),
		...(totals && { totals }),
		...(meta && { money: meta }),
		...truncation(result)
	}
}

/**
 * A pivot's totals from the result's grouping sets: each row's from the `[rows]` set, each
 * column's from `[columns]`, the grand total from `[]` (or the result's totals).
 */
function groupingSetTotals(
	result: AnyResult,
	rowsKey: string,
	columnsKey: string,
	grid: {
		measure: string
		divisor: number
		rows: readonly DimensionValue[]
		columns: readonly DimensionValue[]
	}
): NonNullable<PivotOutput['totals']> {
	const setOf = (dims: readonly string[]) =>
		result.groupingSets?.find(
			(set) =>
				set.groupBy.length === dims.length &&
				dims.every((dim) => set.groupBy.includes(dim))
		)
	const byRow = setOf([rowsKey])
	const byColumn = setOf([columnsKey])
	const grand = setOf([])
	const missing = [
		...(byRow ? [] : [`[${rowsKey}]`]),
		...(byColumn ? [] : [`[${columnsKey}]`]),
		...(grand || result.totals ? [] : ['[]'])
	]
	if (!byRow || !byColumn || missing.length > 0) {
		throw new Error(
			`totals: 'groupingSets' needs the grouping sets ${missing.join(', ')}; group with crossGroupingSets([['${rowsKey}'], []], [['${columnsKey}'], []])`
		)
	}
	const value = (row: Record<string, unknown> | undefined) =>
		(row ? (measureValue(row, grid.measure) ?? 0) : 0) / grid.divisor
	const totalsBy = (
		set: NonNullable<typeof byRow>,
		dimension: string,
		entries: readonly DimensionValue[]
	) => {
		const byKey = new Map(
			set.rows.map((row) => [dimensionValue(row, dimension).key, row])
		)
		return entries.map((entry) => value(byKey.get(entry.key)))
	}
	return {
		rowTotals: totalsBy(byRow, rowsKey, grid.rows),
		columnTotals: totalsBy(byColumn, columnsKey, grid.columns),
		grandTotal: grand
			? value(grand.rows[0])
			: (result.totals?.[grid.measure] ?? 0) / grid.divisor
	}
}

/** The numbers of a row: its measures. */
function measureValues(row: Record<string, unknown>): Measures {
	const values: Measures = {}
	for (const key in row) {
		const raw = row[key]
		if (typeof raw !== 'object' || raw === null) {
			values[key] = typeof raw === 'number' ? raw : null
		}
	}
	return values
}

/** The columns a table has: the ones named, or every dimension and measure. */
type ColumnKeyOf<
	R extends AnyResult,
	Cols
> = Cols extends readonly (infer C extends string)[]
	? C
	: DimensionOf<R> | MeasureOf<R>

/**
 * The rows as a table: a column per grouped dimension (its label; a time bucket's date) and
 * per measure, in query order, or the `columns` named. Labels come from `fields`.
 */
export function presentTable<
	R extends AnyResult,
	const Cols extends
		| readonly (DimensionOf<R> | MeasureOf<R>)[]
		| undefined = undefined
>(
	result: R,
	options: {
		columns?: Cols
		/** Column labels by key, where the dataset's are not the ones to show. */
		labels?: Partial<Record<ColumnKeyOf<R, Cols>, string>> | undefined
		/**
		 * For a result grouped by one dimension: rows to list even without one (`'all'` for every
		 * value of a closed dimension), first. Their counts are 0 and other measures null.
		 */
		rowKeys?: IncludeKeysFor<DimensionKeyOf<R, DimensionOf<R>>> | undefined
		/** For `money` measures stored in minor units: `'major'` (default) divides by `10 ** minorUnits`; `'minor'` keeps raw minor units. */
		scale?: MoneyUnit | undefined
	} = {}
): TableOutput<TableRowOf<R, ColumnKeyOf<R, Cols>>, ColumnKeyOf<R, Cols>> {
	const labels = options.labels as Renames | undefined
	const [first] = result.rows
	const fields = result.fields
	const columnDivisors = new Map<string, number>()
	const all: TableColumn[] = fields
		? [
				...fields.groupBy.map(
					(field): TableColumn => ({
						key: field.key,
						label: field.label,
						type:
							field.kind === 'timeBucket'
								? 'date'
								: field.kind === 'number' || field.kind === 'timePart'
									? 'number'
									: 'string'
					})
				),
				...fields.measures.map((field): TableColumn => {
					const scaling = moneyScaling(result, field.key, options.scale)
					if (scaling.divisor !== 1) {
						columnDivisors.set(field.key, scaling.divisor)
					}
					return {
						key: field.key,
						label: field.label,
						type: 'number',
						nullable: field.valueType !== 'count',
						...(scaling.meta && { money: scaling.meta })
					}
				})
			]
		: Object.entries(first ?? {}).map(([key, value]) => ({
				key,
				label: key,
				type: typeof value === 'object' && value !== null ? 'string' : 'number'
			}))
	const byKey = new Map(all.map((column) => [column.key, column]))
	const picked = options.columns
		? options.columns.flatMap((key) => byKey.get(key) ?? [])
		: all
	const columns = picked.map((column) => ({
		...column,
		label: labels?.[column.key] ?? column.label
	}))

	return {
		kind: 'table',
		columns,
		rows: withRowKeys(result, options.rowKeys).map((row) => {
			const record: Record<string, string | number | null> = {}
			for (let i = 0; i < columns.length; i++) {
				const column = columns[i]
				if (!column) continue
				const { key, type } = column
				const value = row[key]
				if (typeof value !== 'object' || value === null) {
					const divisor = columnDivisors.get(key) ?? 1
					record[key] = typeof value === 'number' ? value / divisor : null
				} else {
					const { key: groupKey, label } = value as DimensionValue
					record[key] = type === 'string' ? label : groupKey
				}
			}
			return record
		}),
		...truncation(result)
	} as TableOutput<TableRowOf<R, ColumnKeyOf<R, Cols>>, ColumnKeyOf<R, Cols>>
}

/**
 * The rows of a result grouped by one dimension with a row for each of `include` first, in
 * its order: counts 0 and other measures null where the result has no row.
 */
function withRowKeys(
	result: AnyResult,
	include: IncludeKeys | undefined
): readonly Record<string, unknown>[] {
	if (!include) return result.rows
	const dimensions =
		result.fields?.groupBy.map((field) => field.key) ??
		Object.entries(result.rows[0] ?? {})
			.filter(([, value]) => typeof value === 'object' && value !== null)
			.map(([key]) => key)
	const [dimension] = dimensions
	if (dimensions.length !== 1 || dimension === undefined) {
		throw new Error(
			`rowKeys needs a result grouped by one dimension; it has ${dimensions.length > 0 ? dimensions.join(', ') : 'none'}`
		)
	}
	const byKey = new Map(
		result.rows.map((row) => [dimensionValue(row, dimension).key, row])
	)
	const found = result.rows.map((row) => dimensionValue(row, dimension))
	const empty = (value: DimensionValue): Record<string, unknown> => ({
		[dimension]: value,
		...Object.fromEntries(
			(result.fields?.measures ?? []).map((field) => [
				field.key,
				field.valueType === 'count' ? 0 : null
			])
		)
	})
	return withKeys(result, dimension, found, include).map(
		(value) => byKey.get(value.key) ?? empty(value)
	)
}
