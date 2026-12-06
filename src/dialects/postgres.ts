import {
	type Dialect,
	SECONDS_PER,
	type SqlRenderer,
	decodeNumber,
	renderStatement
} from '../compile.js'

/** A Postgres string literal. */
const stringLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`

/** Formats uniform strings or finite numbers as an untyped Postgres array literal (`{"a","b"}`). */
function pgArrayLiteral(values: readonly (string | number)[]): string {
	return `{${values
		.map((v) =>
			typeof v === 'number'
				? String(v)
				: `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
		)
		.join(',')}}`
}

export type PostgresDialectOptions = {
	/**
	 * How time columns are stored:
	 * - `timestamptz` (default): `timestamp with time zone`;
	 * - `utc`: `timestamp without time zone` holding UTC wall-clock time, which is what Prisma's
	 *   `DateTime` creates.
	 */
	timestamps?: 'timestamptz' | 'utc'
}

/**
 * Postgres: `$n` parameters, double-quoted identifiers, `FILTER (WHERE ...)` aggregates and
 * buckets with `AT TIME ZONE`. Values are passed untyped so Postgres infers them from the
 * column they meet, which keeps enum columns working.
 */
export function postgresDialect(options: PostgresDialectOptions = {}): Dialect {
	const timestamps = options.timestamps ?? 'timestamptz'

	const local = (expr: string, timezone: string) =>
		timestamps === 'utc'
			? timezone === 'UTC'
				? `(${expr})`
				: `((${expr}) AT TIME ZONE 'UTC' AT TIME ZONE ${stringLiteral(timezone)})`
			: `((${expr}) AT TIME ZONE ${stringLiteral(timezone)})`

	const renderer: SqlRenderer = {
		name: 'postgres',
		hashCountDistinct: true,
		parallelGroupingSets: true,
		deferLeafLeftJoins: true,
		quote: (identifier) => `"${identifier.replaceAll('"', '""')}"`,
		param(value, index) {
			const placeholder = `$${index}`
			if (!(value instanceof Date)) return { placeholder, value }

			const iso = value.toISOString()
			return {
				placeholder,
				value:
					timestamps === 'utc' ? iso.replace('T', ' ').replace('Z', '') : iso
			}
		},
		aggregate(fn, arg, where, percentile = 0.5) {
			const filter = where ? ` FILTER (WHERE ${where})` : ''
			switch (fn) {
				case 'count':
					return `count(*)${filter}`
				case 'countDistinct':
				case 'approxCountDistinct':
					return `count(DISTINCT ${arg})${filter}`
				case 'sum':
					return `sum(${arg})${filter}`
				case 'avg':
					return `avg(${arg})${filter}`
				case 'min':
					return `min(${arg})${filter}`
				case 'max':
					return `max(${arg})${filter}`
				case 'median':
				case 'percentile':
				case 'approxPercentile': {
					const p = fn === 'median' ? 0.5 : percentile
					return `percentile_cont(${p}) WITHIN GROUP (ORDER BY (${arg})::double precision)${filter}`
				}
			}
		},
		divide: (left, right) =>
			`((${left})::double precision / NULLIF(${right}, 0))`,
		toText: (expr) => `CAST(${expr} AS text)`,
		duration(end, start, unit) {
			const seconds = `EXTRACT(EPOCH FROM ((${end}) - (${start})))::double precision`
			const divisor = SECONDS_PER[unit]
			return divisor === 1 ? `(${seconds})` : `((${seconds}) / ${divisor})`
		},
		like: (item, pattern, caseInsensitive) =>
			`(${item} ${caseInsensitive ? 'ILIKE' : 'LIKE'} ${pattern} ESCAPE '\\')`,
		jsonField(item, path, type) {
			let expr = item
			for (let i = 0; i < path.length - 1; i++) {
				expr = `(${expr}->${stringLiteral(path[i] as string)})`
			}
			const leaf = path[path.length - 1]
			if (leaf === undefined) return expr
			const extracted = `(${expr}->>${stringLiteral(leaf)})`
			if (type === 'number') return `(${extracted}::double precision)`
			if (type === 'boolean') return `(${extracted}::boolean)`
			return extracted
		},
		arrayOp(op, item, values) {
			if (values.length === 0) return '(1 = 0)'
			if (op === 'contains' || values.length === 1) {
				return `(${values[0]} = ANY(${item}))`
			}
			return `(${values.map((v) => `(${v} = ANY(${item}))`).join(' OR ')})`
		},
		inList(item, values, negated, bindArray, bindScalar) {
			if (values.length === 1) {
				const ph = bindScalar(values[0] as string | number)
				return `(${item} ${negated ? '<>' : '='} ${ph})`
			}
			// Keep small lists (2..5) as IN ($1, ...) so Postgres retains per-element MCV
			// selectivity; fold larger lists (e.g. reseller tenant arrays) into a single array
			// parameter to keep SQL short, bound params tiny, and prepared plans stable.
			if (values.length < 6) return null
			const ph = bindArray(pgArrayLiteral(values))
			return `(${item} ${negated ? '<> ALL' : '= ANY'}(${ph}))`
		},
		timeBucket: (unit, expr, timezone, dateOnly) =>
			dateOnly
				? unit === 'day'
					? `to_char((${expr})::date, 'YYYY-MM-DD')`
					: `to_char(date_trunc('${unit}', (${expr})::date::timestamp), 'YYYY-MM-DD')`
				: unit === 'hour'
					? `to_char(date_trunc('hour', ${local(expr, timezone)}), 'YYYY-MM-DD"T"HH24:00')`
					: unit === 'day'
						? `to_char((${local(expr, timezone)})::date, 'YYYY-MM-DD')`
						: `to_char(date_trunc('${unit}', ${local(expr, timezone)}), 'YYYY-MM-DD')`,
		timeBucketRaw: (unit, expr, timezone, dateOnly) =>
			dateOnly
				? unit === 'day'
					? `(${expr})::date`
					: `(date_trunc('${unit}', (${expr})::date::timestamp))::date`
				: unit === 'hour'
					? `date_trunc('hour', ${local(expr, timezone)})`
					: unit === 'day'
						? `(${local(expr, timezone)})::date`
						: `(date_trunc('${unit}', ${local(expr, timezone)}))::date`,
		formatTimeBucket: (unit, col) =>
			unit === 'hour'
				? `to_char(${col}, 'YYYY-MM-DD"T"HH24:00')`
				: `to_char(${col}, 'YYYY-MM-DD')`,
		timePart: (part, expr, timezone, dateOnly) =>
			dateOnly
				? `CAST(date_part('${part}', (${expr})::date) AS integer)`
				: `CAST(date_part('${part}', ${local(expr, timezone)}) AS integer)`
	}

	return {
		name: 'postgres',
		capabilities: {
			groupingSets: true,
			coalesceMultiPass: false,
			pivotExistsFilters: true,
			comparisonUnion: true,
			semiJoinLookup: true
		},
		compile: (statement) => renderStatement(statement, renderer),
		decodeNumber
	}
}
