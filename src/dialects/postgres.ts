import type { AnalyticsSource, Row } from '../analytics.js'
import {
	type Dialect,
	SECONDS_PER,
	type SqlRenderer,
	decodeNumber,
	renderStatement
} from '../compile.js'
import {
	type IsoDate,
	dstOffsetSegments,
	timeBucketIntervals
} from '../period.js'
import { raceWithAbort, resolveStatementTimeout } from '../share.js'

/** A Postgres string literal. */
const stringLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`

function formatInterval(offsetSeconds: number): string {
	return offsetSeconds % 60 === 0
		? `INTERVAL '${offsetSeconds / 60} minutes'`
		: `INTERVAL '${offsetSeconds} seconds'`
}

function buildBucketCaseTree(
	expr: string,
	buckets: readonly { readonly key: IsoDate; readonly start: Date }[],
	lo: number,
	hi: number,
	fmtTs: (d: Date) => string,
	asText: boolean
): string {
	if (lo === hi) {
		const key = buckets[lo]?.key as string
		return asText ? `${stringLiteral(key)}::text` : `DATE ${stringLiteral(key)}`
	}
	const mid = (lo + hi) >> 1
	const split = fmtTs((buckets[mid + 1] as { readonly start: Date }).start)
	const left = buildBucketCaseTree(expr, buckets, lo, mid, fmtTs, asText)
	const right = buildBucketCaseTree(expr, buckets, mid + 1, hi, fmtTs, asText)
	return `(CASE WHEN ${expr} < ${split} THEN ${left} ELSE ${right} END)`
}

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
	 * - `utc`: `timestamp without time zone` holding UTC wall-clock time, which is what a plain
	 *   `DateTime` creates in Prisma 7 and older. In a new Prisma 8 schema it is `timestamptz`.
	 */
	timestamps?: 'timestamptz' | 'utc'
	/**
	 * Inline internally-resolved period and partition time bounds as SQL string literals so
	 * Postgres always uses exact column histograms and plan-time partition pruning even on
	 * generic prepared plans. Bounded time buckets can then use the runtime's timezone offsets
	 * directly. Set to `false` to keep parameterized bounds and named zones in SQL. Defaults to `true`.
	 */
	inlineTimeBounds?: boolean
}

/**
 * Postgres: `$n` parameters, double-quoted identifiers, `FILTER (WHERE ...)` aggregates and
 * buckets with `AT TIME ZONE`. Values are passed untyped so Postgres infers them from the
 * column they meet, which keeps enum columns working.
 */
export function postgresDialect(options: PostgresDialectOptions = {}): Dialect {
	const timestamps = options.timestamps ?? 'timestamptz'
	const inlineTimeBounds = options.inlineTimeBounds ?? true

	const fmtBoundTs = (d: Date) => {
		const iso = d.toISOString()
		return stringLiteral(
			timestamps === 'utc' ? iso.replace('T', ' ').replace('Z', '') : iso
		)
	}

	const local = (
		expr: string,
		timezone: string,
		bounds?: { readonly start: Date; readonly end: Date }
	) => {
		if (timezone === 'UTC' && timestamps === 'utc') return `(${expr})`

		// With exact bounds, resolve the zone once per constant-offset segment.
		// AT TIME ZONE with an interval avoids a named-zone lookup on every row
		// and converts timestamptz directly to a session-independent local timestamp.
		if (inlineTimeBounds && bounds) {
			const segments = dstOffsetSegments(bounds.start, bounds.end, timezone)
			if (segments) {
				const whens: string[] = []
				for (const { until, offsetSeconds } of segments) {
					const interval = formatInterval(offsetSeconds)
					if (until) {
						whens.push(`WHEN (${expr}) < ${fmtBoundTs(until)} THEN ${interval}`)
						continue
					}
					const offset = whens.length
						? `(CASE ${whens.join(' ')} ELSE ${interval} END)`
						: interval
					if (timestamps === 'timestamptz') {
						return `((${expr}) AT TIME ZONE ${offset})`
					}
					return whens.length === 0 && offsetSeconds === 0
						? `(${expr})`
						: `((${expr}) + ${offset})`
				}
			}
		}

		return timestamps === 'utc'
			? `((${expr}) AT TIME ZONE 'UTC' AT TIME ZONE ${stringLiteral(timezone)})`
			: `((${expr}) AT TIME ZONE ${stringLiteral(timezone)})`
	}

	const coarseBucketTree = (
		unit: string,
		expr: string,
		timezone: string,
		bounds: { readonly start: Date; readonly end: Date } | undefined,
		asText: boolean
	): string | null => {
		if (
			!inlineTimeBounds ||
			!bounds ||
			(unit !== 'week' &&
				unit !== 'month' &&
				unit !== 'quarter' &&
				unit !== 'year')
		) {
			return null
		}
		const buckets = timeBucketIntervals(
			bounds.start,
			bounds.end,
			unit,
			timezone
		)
		if (!buckets) return null
		return buildBucketCaseTree(
			`(${expr})`,
			buckets,
			0,
			buckets.length - 1,
			fmtBoundTs,
			asText
		)
	}

	const renderer: SqlRenderer = {
		name: 'postgres',
		hashCountDistinct: true,
		parallelGroupingSets: true,
		deferLeafLeftJoins: true,
		quote: (identifier) =>
			identifier.includes('"')
				? `"${identifier.replaceAll('"', '""')}"`
				: `"${identifier}"`,
		param(value, index, inline) {
			if (inline && inlineTimeBounds) {
				if (value instanceof Date) {
					const iso = value.toISOString()
					return {
						literal: stringLiteral(
							timestamps === 'utc'
								? iso.replace('T', ' ').replace('Z', '')
								: iso
						)
					}
				}
				if (typeof value === 'string') {
					return { literal: stringLiteral(value) }
				}
			}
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
		distinctKeys(arg, where, max, repeats) {
			const filter = ` FILTER (WHERE ${arg} IS NOT NULL${where ? ` AND ${where}` : ''})`
			// As text: a 64-bit integer is not exact as a JSON number.
			const keys = `${repeats ? '' : 'DISTINCT '}(${arg})::text`
			return `CASE WHEN count(${keys})${filter} <= ${max} THEN coalesce(to_json(array_agg(${keys})${filter})::text, '[]') END`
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
		timeBucket: (unit, expr, timezone, dateOnly, bounds) => {
			if (dateOnly) {
				return unit === 'day'
					? `to_char((${expr})::date, 'YYYY-MM-DD')`
					: `to_char(date_trunc('${unit}', (${expr})::date::timestamp), 'YYYY-MM-DD')`
			}
			const tree = coarseBucketTree(unit, expr, timezone, bounds, true)
			if (tree) return tree
			return unit === 'hour'
				? `to_char(date_trunc('hour', ${local(expr, timezone, bounds)}), 'YYYY-MM-DD"T"HH24:00')`
				: unit === 'day'
					? `to_char((${local(expr, timezone, bounds)})::date, 'YYYY-MM-DD')`
					: `to_char(date_trunc('${unit}', ${local(expr, timezone, bounds)}), 'YYYY-MM-DD')`
		},
		timeBucketRaw: (unit, expr, timezone, dateOnly, bounds) => {
			if (dateOnly) {
				return unit === 'day'
					? `(${expr})::date`
					: `(date_trunc('${unit}', (${expr})::date::timestamp))::date`
			}
			const tree = coarseBucketTree(unit, expr, timezone, bounds, false)
			if (tree) return tree
			return unit === 'hour'
				? `date_trunc('hour', ${local(expr, timezone, bounds)})`
				: unit === 'day'
					? `(${local(expr, timezone, bounds)})::date`
					: `(date_trunc('${unit}', ${local(expr, timezone, bounds)}))::date`
		},
		formatTimeBucket: (unit, col) =>
			unit === 'hour'
				? `to_char(${col}, 'YYYY-MM-DD"T"HH24:00')`
				: `to_char(${col}, 'YYYY-MM-DD')`,
		bucketIndex: (unit, expr, firstBucket, timezone, dateOnly, bounds) => {
			const localDateExpr = dateOnly
				? `(${expr})::date`
				: `(${local(expr, timezone, bounds)})::date`
			switch (unit) {
				case 'day':
					return `(${localDateExpr} - DATE ${stringLiteral(firstBucket)})`
				case 'week':
					return `((${localDateExpr} - DATE ${stringLiteral(firstBucket)}) / 7)`
				case 'month': {
					const year = Number(firstBucket.slice(0, 4))
					const month = Number(firstBucket.slice(5, 7))
					const startYm = year * 12 + month
					return `((EXTRACT(YEAR FROM ${localDateExpr})::integer * 12 + EXTRACT(MONTH FROM ${localDateExpr})::integer) - ${startYm})`
				}
			}
		},
		timePart: (part, expr, timezone, dateOnly, bounds) =>
			dateOnly
				? `CAST(date_part('${part}', (${expr})::date) AS integer)`
				: `CAST(date_part('${part}', ${local(expr, timezone, bounds)}) AS integer)`
	}

	return {
		name: 'postgres',
		capabilities: {
			groupingSets: true,
			coalesceMultiPass: false,
			pivotExistsFilters: true,
			comparisonUnion: true,
			hashCountDistinct: true,
			distinctKeys: true,
			bucketDistinctBitmask: true,
			semiJoinLookup: true
		},
		compile: (statement) => renderStatement(statement, renderer),
		decodeNumber
	}
}

/** A connection checked out of a `PostgresPoolLike`. */
export type PostgresPoolClientLike = {
	query(text: string, values?: unknown[]): Promise<{ rows: Row[] }>
	/** Returns the connection to the pool; with an error, the pool closes it instead. */
	release(error?: Error): void
	on(event: 'error', listener: (error: Error) => void): unknown
	removeListener(event: 'error', listener: (error: Error) => void): unknown
}

/** The part of a `pg` `Pool` that `postgresSource` uses. */
export type PostgresPoolLike = {
	connect(): Promise<PostgresPoolClientLike>
}

export type PostgresSourceOptions = PostgresDialectOptions & {
	/**
	 * Run each statement in its own read-only transaction. Defaults to `true`. Set `false` for a
	 * single round trip when the pool connects as a role that sets `default_transaction_read_only`
	 * and `statement_timeout` itself.
	 */
	readOnly?: boolean | undefined
	/**
	 * Postgres `statement_timeout` in milliseconds (applied when `readOnly` is true). Defaults to
	 * `5_000`. Set `null` to keep the connection's own.
	 */
	statementTimeoutMs?: number | null | undefined
}

/**
 * An `AnalyticsSource` over a `pg` `Pool`, whichever ORM the app uses. Prisma 8 accepts the same
 * pool (`postgres({ contract, pg: pool })`), so both can share its connections.
 *
 * Aborting rejects the query at once. Its connection goes back to the pool when Postgres has
 * finished or timed out the statement.
 *
 * Pass a getter (`() => pool`) to read the pool on each query instead of when the source is built.
 */
export function postgresSource(
	pool: PostgresPoolLike | (() => PostgresPoolLike),
	options: PostgresSourceOptions = {}
): AnalyticsSource {
	const { readOnly = true, statementTimeoutMs, ...dialectOptions } = options
	const timeoutMs = resolveStatementTimeout(statementTimeoutMs)
	// One round trip: pg sends a text without values as a simple query, which may hold several.
	const begin =
		timeoutMs === null
			? 'BEGIN READ ONLY'
			: `BEGIN READ ONLY; SET LOCAL statement_timeout = ${timeoutMs}`

	const run = async (
		text: string,
		values: readonly unknown[],
		signal: AbortSignal | undefined
	): Promise<Row[]> => {
		const client = await (typeof pool === 'function' ? pool() : pool).connect()
		let broken: Error | undefined
		// The pool listens only to idle connections: without this, one that drops here emits an
		// unhandled 'error' event, which ends the process.
		const onError = (error: Error) => {
			broken = error
		}
		client.on('error', onError)
		try {
			signal?.throwIfAborted()
			if (readOnly) await client.query(begin)
			signal?.throwIfAborted()
			const { rows } = await client.query(text, [...values])
			if (readOnly) await client.query('COMMIT')
			return rows
		} catch (error) {
			// Without a transaction this only proves that the connection still answers.
			await client.query('ROLLBACK').catch(onError)
			throw error
		} finally {
			client.removeListener('error', onError)
			client.release(broken)
		}
	}

	return {
		dialect: postgresDialect(dialectOptions),
		execute: async ({ text, values }, { signal } = {}) => {
			signal?.throwIfAborted()
			return raceWithAbort(run(text, values, signal), signal)
		}
	}
}
