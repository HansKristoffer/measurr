import {
	type Dialect,
	type SqlRenderer,
	decodeNumber,
	renderStatement
} from '../compile.js'

const DURATION_DIVISOR = {
	seconds: 1,
	minutes: 60,
	hours: 3600,
	days: 86400
} as const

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
			? `((${expr}) AT TIME ZONE 'UTC' AT TIME ZONE '${timezone}')`
			: `((${expr}) AT TIME ZONE '${timezone}')`

	const renderer: SqlRenderer = {
		name: 'postgres',
		quote: (identifier) =>
			identifier.includes('"')
				? `"${identifier.replaceAll('"', '""')}"`
				: `"${identifier}"`,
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
		aggregate(fn, arg, where, percentile) {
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
					return `percentile_cont(0.5) WITHIN GROUP (ORDER BY (${arg})::double precision)${filter}`
				case 'percentile':
				case 'approxPercentile':
					return `percentile_cont(${percentile ?? 0.5}) WITHIN GROUP (ORDER BY (${arg})::double precision)${filter}`
			}
		},
		divide: (left, right) =>
			`((${left})::double precision / NULLIF(${right}, 0))`,
		toText: (expr) => `CAST(${expr} AS text)`,
		duration(end, start, unit) {
			const seconds = `EXTRACT(EPOCH FROM ((${end}) - (${start})))::double precision`
			const divisor = DURATION_DIVISOR[unit]
			return divisor === 1 ? `(${seconds})` : `((${seconds}) / ${divisor})`
		},
		like: (item, pattern, caseInsensitive) =>
			`(${item} ${caseInsensitive ? 'ILIKE' : 'LIKE'} ${pattern} ESCAPE '\\')`,
		jsonField(item, path, type) {
			const quoteKey = (key: string) => `'${key.replaceAll("'", "''")}'`
			let expr = item
			for (let i = 0; i < path.length - 1; i++) {
				expr = `(${expr}->${quoteKey(path[i] as string)})`
			}
			const leaf = path[path.length - 1]
			if (leaf === undefined) return expr
			const extracted = `(${expr}->>${quoteKey(leaf)})`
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
		timeBucket: (unit, expr, timezone, dateOnly) =>
			dateOnly
				? unit === 'day'
					? `to_char((${expr})::date, 'YYYY-MM-DD')`
					: `to_char(date_trunc('${unit}', (${expr})::date), 'YYYY-MM-DD')`
				: unit === 'hour'
					? `to_char(date_trunc('hour', ${local(expr, timezone)}), 'YYYY-MM-DD"T"HH24:00')`
					: `to_char(date_trunc('${unit}', ${local(expr, timezone)}), 'YYYY-MM-DD')`,
		timePart: (part, expr, timezone, dateOnly) =>
			dateOnly
				? `CAST(extract(${part} FROM (${expr})::date) AS integer)`
				: `CAST(extract(${part} FROM ${local(expr, timezone)}) AS integer)`
	}

	return {
		name: 'postgres',
		capabilities: { groupingSets: true, coalesceMultiPass: false },
		compile: (statement) => renderStatement(statement, renderer),
		decodeNumber
	}
}
