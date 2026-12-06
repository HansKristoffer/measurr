import {
	CompileError,
	type CompiledStatement,
	type Dialect,
	SECONDS_PER,
	type SelectStatement,
	type SqlRenderer,
	backslashQuoted,
	collectJoins,
	decodeNumber,
	renderStatement
} from '../compile.js'
import { type ParamValue, walk } from '../expr.js'

/**
 * Base settings the statements rely on: SQL NULLs for a left join without a match (ClickHouse
 * fills in default values otherwise, which would turn "no region" into an empty string) and
 * `GROUP BY 1, 2`.
 */
const BASE_SETTINGS = { join_use_nulls: '1', enable_positional_arguments: '1' }

const stringLiteral = (value: string) => backslashQuoted(value, "'")

const SETTING_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

export type ClickHouseDialectOptions = {
	/**
	 * Enable `GROUP BY GROUPING SETS` multi-widget scan sharing (requires ClickHouse 22.9+).
	 * Defaults to `true`.
	 */
	groupingSets?: boolean | undefined
	/**
	 * Extra ClickHouse `SETTINGS` appended to every compiled statement
	 * (e.g. `{ max_execution_time: 10, use_query_cache: 1, max_threads: 4 }`).
	 */
	settings?: Record<string, string | number | boolean> | undefined
}

function formatSettingValue(
	name: string,
	value: string | number | boolean
): string {
	if (!SETTING_NAME.test(name)) {
		throw new CompileError(`Invalid ClickHouse setting name: ${name}`)
	}
	if (typeof value === 'boolean') return value ? '1' : '0'
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			throw new CompileError(`ClickHouse setting ${name} must be finite`)
		}
		return String(value)
	}
	return stringLiteral(value)
}

/**
 * ClickHouse: typed `{pN:Type}` parameters (pass them with `toQueryParams`), backquoted
 * identifiers, `-If` and `-OrNull` aggregates, `FINAL` table modifiers, `GROUPING SETS` scan
 * sharing, and buckets in the tenant's timezone. Time columns are `DateTime` or `DateTime64`,
 * which hold an instant, so no timestamp option is needed.
 *
 * Correlated subqueries are not supported, so `exists` and filters on many-to-many dimensions
 * (mark them `groupOnly`) fail when `createAnalytics` compiles the dataset.
 */
export function clickhouseDialect(
	options: ClickHouseDialectOptions = {}
): Dialect {
	const groupingSets = options.groupingSets ?? true
	const extraSettings = Object.fromEntries(
		Object.entries(options.settings ?? {}).map(([k, v]) => [
			k,
			formatSettingValue(k, v)
		])
	)

	const zone = (expr: string, timezone: string) =>
		`toTimeZone(${expr}, ${stringLiteral(timezone)})`

	const renderer: SqlRenderer = {
		name: 'clickhouse',
		supportsFinal: true,
		limitByGroupingMask: true,
		quote: (identifier) => backslashQuoted(identifier, '`'),
		param(value, index) {
			const { type, bound } = typedParam(value)
			return { placeholder: `{p${index}:${type}}`, value: bound }
		},
		aggregate(fn, arg, where, percentile = 0.5) {
			// -OrNull makes an empty group null, as in Postgres; count stays a number.
			switch (fn) {
				case 'count':
					return where ? `countIf(${where})` : 'count()'
				case 'countDistinct':
					return where ? `uniqExactIf(${arg}, ${where})` : `uniqExact(${arg})`
				case 'approxCountDistinct':
					return where ? `uniqIf(${arg}, ${where})` : `uniq(${arg})`
				case 'sum':
				case 'avg':
				case 'min':
				case 'max': {
					const args = where ? `${arg}, ${where}` : arg
					return `${fn}${where ? 'If' : ''}OrNull(${args})`
				}
				case 'median':
				case 'percentile': {
					// Interpolates between the middle values, like Postgres' percentile_cont.
					const p = fn === 'median' ? 0.5 : percentile
					return where
						? `quantileExactInclusiveIfOrNull(${p})(${arg}, ${where})`
						: `quantileExactInclusiveOrNull(${p})(${arg})`
				}
				case 'approxPercentile':
					return where
						? `quantileIfOrNull(${percentile})(${arg}, ${where})`
						: `quantileOrNull(${percentile})(${arg})`
			}
		},
		divide: (left, right) => `(toFloat64(${left}) / nullIf(${right}, 0))`,
		toText: (expr) => `toString(${expr})`,
		duration: (end, start, unit) =>
			`((toFloat64(toUnixTimestamp64Milli(toDateTime64(${end}, 3))) - toFloat64(toUnixTimestamp64Milli(toDateTime64(${start}, 3)))) / ${1000 * SECONDS_PER[unit]})`,
		like: (item, pattern, caseInsensitive) =>
			`${caseInsensitive ? 'ilike' : 'like'}(${item}, ${pattern})`,
		jsonField(item, path, type) {
			const chType =
				type === 'number'
					? 'Nullable(Float64)'
					: type === 'boolean'
						? 'Nullable(Bool)'
						: 'Nullable(String)'
			const args = [item, ...path.map(stringLiteral), `'${chType}'`]
			return `JSONExtract(${args.join(', ')})`
		},
		arrayOp(op, item, values) {
			if (values.length === 0) return '(1 = 0)'
			if (op === 'contains' || values.length === 1) {
				return `has(${item}, ${values[0]})`
			}
			return `hasAny(${item}, [${values.join(', ')}])`
		},
		timeBucket(unit, expr, timezone, dateOnly) {
			const local = dateOnly ? `toDate(${expr})` : zone(expr, timezone)
			switch (unit) {
				case 'hour':
					return `formatDateTime(toStartOfHour(${local}), '%Y-%m-%dT%H:00')`
				case 'day':
					return `toString(toDate(${local}))`
				case 'week':
					return `toString(toMonday(${local}))`
				case 'month':
					return `toString(toStartOfMonth(${local}))`
				case 'quarter':
					return `toString(toStartOfQuarter(${local}))`
				case 'year':
					return `toString(toStartOfYear(${local}))`
			}
		},
		timePart: (part, expr, timezone, dateOnly) => {
			const local = dateOnly ? `toDate(${expr})` : zone(expr, timezone)
			return part === 'isodow' ? `toDayOfWeek(${local})` : `toHour(${local})`
		}
	}

	const settingsClause = (hasGroupingSets: boolean): string => {
		const settings = {
			...BASE_SETTINGS,
			...(hasGroupingSets && { force_grouping_standard_compatibility: '1' }),
			...extraSettings
		}
		return `SETTINGS ${Object.entries(settings)
			.map(([k, v]) => `${k} = ${v}`)
			.join(', ')}`
	}

	return {
		name: 'clickhouse',
		capabilities: { groupingSets, coalesceMultiPass: true },
		compile(statement) {
			rejectCorrelatedSubqueries(statement)
			const compiled = renderStatement(statement, renderer)
			const hasGroupingSets = Boolean(
				statement.groupingSets && statement.groupingSets.length > 0
			)
			return {
				...compiled,
				text: `${compiled.text}\n${settingsClause(hasGroupingSets)}`
			}
		},
		decodeNumber
	}
}

/**
 * The compiled values as the `query_params` the ClickHouse client takes: `{ p1, p2, ... }`.
 *
 * ```ts
 * execute: async (statement) => {
 *   const result = await clickhouse.query({
 *     query: statement.text,
 *     query_params: toQueryParams(statement),
 *     format: 'JSONEachRow'
 *   })
 *   return result.json()
 * }
 * ```
 */
export function toQueryParams(
	statement: CompiledStatement
): Record<string, unknown> {
	return Object.fromEntries(
		statement.values.map((value, index) => [`p${index + 1}`, value])
	)
}

function typedParam(value: ParamValue): { type: string; bound: unknown } {
	if (value === null) return { type: 'Nullable(String)', bound: null }
	if (value instanceof Date) {
		// The UTC instant; a DateTime column compares by instant whatever its own timezone.
		const utc = value.toISOString().replace('T', ' ').replace('Z', '')
		return { type: "DateTime64(3, 'UTC')", bound: utc }
	}

	switch (typeof value) {
		case 'string':
			return { type: 'String', bound: value }
		case 'boolean':
			return { type: 'Bool', bound: value }
		case 'number':
			return {
				type: Number.isSafeInteger(value) ? 'Int64' : 'Float64',
				bound: value
			}
	}
}

/** Rejects an `exists` anywhere the statement renders, the joins its columns bring included. */
function rejectCorrelatedSubqueries(statement: SelectStatement): void {
	const nodes = [
		...statement.select.map((item) => item.node),
		...statement.where
	]
	const joins = collectJoins(nodes, statement.from, statement.virtualJoins)
	for (const node of [
		...nodes,
		...[...statement.virtualJoins, ...joins].map((join) => join.on)
	]) {
		walk(node, (inner) => {
			if (inner.kind === 'exists') {
				throw new CompileError(
					`ClickHouse cannot run the correlated EXISTS that ${inner.table.name} needs: avoid exists() and mark many-to-many dimensions groupOnly`
				)
			}
		})
	}
}
