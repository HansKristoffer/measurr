import type { AnalyticsSource, Row, StatementStats } from '../analytics.js'
import {
	CompileError,
	type CompiledStatement,
	type Dialect,
	type SqlRenderer,
	decodeNumber,
	renderStatement
} from '../compile.js'
import type { ParamValue } from '../expr.js'

const DURATION_DIVISOR_US = {
	seconds: 1e6,
	minutes: 6e7,
	hours: 3.6e9,
	days: 8.64e10
} as const

/** A GoogleSQL string literal. */
const stringLiteral = (value: string) =>
	`'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

/**
 * BigQuery (GoogleSQL): named `@pN` parameters (pass them with `toQueryParams`), backquoted
 * identifiers, `COUNTIF` and `IF(...)` aggregates, `SAFE_DIVIDE`, and buckets in the tenant's
 * timezone. Time columns are `TIMESTAMP`, which holds an instant; cast a `DATETIME` column in a
 * view first.
 *
 * Its `GROUPING` takes one column, so the `GROUPING SETS` bitmask a batch shares a scan with
 * is a sum of them. An exact `median` or `percentile` collects each group's values into an
 * array; prefer `approxPercentile` over large groups.
 */
export function bigqueryDialect(): Dialect {
	const local = (expr: string, timezone: string) =>
		`DATETIME(${expr}, ${stringLiteral(timezone)})`
	const localDate = (expr: string, timezone: string) =>
		`DATE(${expr}, ${stringLiteral(timezone)})`
	const onlyWhere = (arg: string, where: string | null) =>
		where ? `IF(${where}, ${arg}, NULL)` : arg

	const renderer: SqlRenderer = {
		name: 'bigquery',
		quote: (identifier) =>
			`\`${identifier.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``,
		param(value, index) {
			// An untyped NULL fits any column; a typed parameter would have to guess its type.
			if (value === null) return { literal: 'NULL' }
			return { placeholder: `@p${index}`, value }
		},
		groupingMask: (exprs) =>
			`(${exprs
				.map((expr, i) => {
					const bit = 2 ** (exprs.length - 1 - i)
					return bit === 1 ? `GROUPING(${expr})` : `GROUPING(${expr}) * ${bit}`
				})
				.join(' + ')})`,
		aggregate(fn, arg, where, percentile) {
			switch (fn) {
				case 'count':
					return where ? `COUNTIF(${where})` : 'COUNT(*)'
				case 'countDistinct':
					return `COUNT(DISTINCT ${onlyWhere(arg ?? 'NULL', where)})`
				case 'approxCountDistinct':
					return `APPROX_COUNT_DISTINCT(${onlyWhere(arg ?? 'NULL', where)})`
				case 'sum':
				case 'avg':
				case 'min':
				case 'max':
					return `${fn.toUpperCase()}(${onlyWhere(arg ?? 'NULL', where)})`
				case 'median':
					return exactPercentile(onlyWhere(arg ?? 'NULL', where), 0.5)
				case 'percentile':
					return exactPercentile(
						onlyWhere(arg ?? 'NULL', where),
						percentile ?? 0.5
					)
				case 'approxPercentile': {
					// 1000 quantiles: the nearest one to p, as close as BigQuery's sketch allows.
					const offset = Math.round((percentile ?? 0.5) * 1000)
					return `APPROX_QUANTILES(CAST(${onlyWhere(arg ?? 'NULL', where)} AS FLOAT64), 1000)[SAFE_OFFSET(${offset})]`
				}
			}
		},
		divide: (left, right) => `SAFE_DIVIDE(CAST(${left} AS FLOAT64), ${right})`,
		toText: (expr) => `CAST(${expr} AS STRING)`,
		duration: (end, start, unit) =>
			`(TIMESTAMP_DIFF(${end}, ${start}, MICROSECOND) / ${DURATION_DIVISOR_US[unit]})`,
		// GoogleSQL's LIKE escapes with a backslash, as the pattern builders do.
		like: (item, pattern, caseInsensitive) =>
			caseInsensitive
				? `(LOWER(${item}) LIKE LOWER(${pattern}))`
				: `(${item} LIKE ${pattern})`,
		jsonField(item, path, type) {
			const keys = path.map((key) => {
				if (key.includes('"')) {
					throw new CompileError(
						`BigQuery JSON paths cannot hold a double quote: ${key}`
					)
				}
				return `."${key}"`
			})
			const value = `JSON_VALUE(${item}, ${stringLiteral(`$${keys.join('')}`)})`
			if (type === 'number') return `SAFE_CAST(${value} AS FLOAT64)`
			if (type === 'boolean') return `SAFE_CAST(${value} AS BOOL)`
			return value
		},
		arrayOp(op, item, values) {
			if (values.length === 0) return '(1 = 0)'
			if (op === 'contains' || values.length === 1) {
				return `(${values[0]} IN UNNEST(${item}))`
			}
			return `(${values.map((v) => `(${v} IN UNNEST(${item}))`).join(' OR ')})`
		},
		timeBucket(unit, expr, timezone) {
			switch (unit) {
				case 'hour':
					return `FORMAT_DATETIME('%Y-%m-%dT%H:00', ${local(expr, timezone)})`
				case 'day':
					return `CAST(${localDate(expr, timezone)} AS STRING)`
				case 'week':
					return `CAST(DATE_TRUNC(${localDate(expr, timezone)}, ISOWEEK) AS STRING)`
				case 'month':
				case 'quarter':
				case 'year':
					return `CAST(DATE_TRUNC(${localDate(expr, timezone)}, ${unit.toUpperCase()}) AS STRING)`
			}
		},
		timePart: (part, expr, timezone) =>
			part === 'isodow'
				? // DAYOFWEEK counts from Sunday = 1; ISO counts from Monday = 1.
					`(MOD(EXTRACT(DAYOFWEEK FROM ${local(expr, timezone)}) + 5, 7) + 1)`
				: `EXTRACT(HOUR FROM ${local(expr, timezone)})`
	}

	return {
		name: 'bigquery',
		capabilities: { groupingSets: true, coalesceMultiPass: true },
		compile: (statement) => renderStatement(statement, renderer),
		decodeNumber
	}
}

/**
 * BigQuery's `PERCENTILE_CONT` is a window function, and an aggregate cannot feed a subquery,
 * so the group's sorted values go into an array and the percentile is interpolated between
 * its two nearest offsets, like Postgres' `percentile_cont`. An empty group's array is null,
 * and so is the result.
 */
function exactPercentile(arg: string, percentile: number): string {
	const value = `CAST(${arg} AS FLOAT64)`
	const sorted = `ARRAY_AGG(${value} IGNORE NULLS ORDER BY ${value})`
	const position = `(${percentile} * (COUNT(${value}) - 1))`
	const fraction = `(${position} - FLOOR(${position}))`
	const at = (offset: string) =>
		`${sorted}[SAFE_OFFSET(CAST(${offset}(${position}) AS INT64))]`

	return `((1 - ${fraction}) * ${at('FLOOR')} + ${fraction} * ${at('CEIL')})`
}

/** A BigQuery query parameter type, as the client's `types` option takes it. */
export type BigQueryParamType =
	| 'STRING'
	| 'INT64'
	| 'FLOAT64'
	| 'BOOL'
	| 'TIMESTAMP'

/**
 * The compiled values as the named `params` and their `types` the BigQuery client takes.
 * Spread it into the query options:
 *
 * ```ts
 * const [job] = await bigquery.createQueryJob({
 *   query: statement.text,
 *   ...toQueryParams(statement)
 * })
 * ```
 */
export function toQueryParams(statement: CompiledStatement): {
	params: Record<string, unknown>
	types: Record<string, BigQueryParamType>
} {
	const params: Record<string, unknown> = {}
	const types: Record<string, BigQueryParamType> = {}
	statement.values.forEach((value, index) => {
		const name = `p${index + 1}`
		params[name] = value
		types[name] = paramType(value as Exclude<ParamValue, null>)
	})

	return { params, types }
}

function paramType(value: Exclude<ParamValue, null>): BigQueryParamType {
	if (value instanceof Date) return 'TIMESTAMP'
	switch (typeof value) {
		case 'string':
			return 'STRING'
		case 'boolean':
			return 'BOOL'
		case 'number':
			return Number.isSafeInteger(value) ? 'INT64' : 'FLOAT64'
	}
}

/** The query options `bigquerySource` passes to `createQueryJob`. */
export type BigQueryQueryOptions = {
	query: string
	params: Record<string, unknown>
	types: Record<string, BigQueryParamType>
	useLegacySql: false
	defaultDataset?: { datasetId: string; projectId?: string }
	location?: string
	maximumBytesBilled?: string
	jobTimeoutMs?: number
	labels?: Record<string, string>
}

/** Structural subset of a `Job` from `@google-cloud/bigquery`. */
export type BigQueryJobLike = {
	readonly id?: string | undefined
	/** Rows, the next page's query, and the API response (with the bytes processed). */
	// biome-ignore lint/suspicious/noExplicitAny: the client types rows as any[].
	getQueryResults(): Promise<[any[], ...unknown[]]>
	cancel(): Promise<unknown>
}

/** Structural subset of the `BigQuery` client from `@google-cloud/bigquery`. */
export type BigQueryClientLike = {
	createQueryJob(
		options: BigQueryQueryOptions
	): Promise<[BigQueryJobLike, ...unknown[]]>
}

export type BigQuerySourceOptions = {
	/**
	 * The dataset unqualified table names are read from: `'analytics'`, or
	 * `{ projectId, datasetId }` for another project. Without it every table needs a `schema`
	 * (`table('orders', { schema: 'analytics' })`).
	 */
	defaultDataset?:
		| string
		| { datasetId: string; projectId?: string | undefined }
		| undefined
	/** Where the datasets live (`'EU'`, `'US'`, `'europe-west1'`); the client's own otherwise. */
	location?: string | undefined
	/**
	 * Fails a query that would bill more than this many bytes instead of running it. Set it:
	 * BigQuery bills by bytes scanned, and a dashboard over an unpartitioned table scans all of
	 * it every time.
	 */
	maximumBytesBilled?: number | string | undefined
	/** BigQuery stops the job after this many milliseconds. Defaults to `30_000`; `null` skips it. */
	jobTimeoutMs?: number | null | undefined
	/** Job labels, to find the analytics jobs in billing and `INFORMATION_SCHEMA.JOBS`. */
	labels?: Record<string, string> | undefined
}

/**
 * Builds a BigQuery `AnalyticsSource` on a client from `@google-cloud/bigquery` (or anything
 * with its `createQueryJob`). Each statement is one query job; aborting the query cancels the
 * job, so a closed dashboard stops what BigQuery bills.
 *
 * Pass a getter (`() => bigquery`) to read the client on each query instead of when the source
 * is built.
 */
export function bigquerySource(
	client: BigQueryClientLike | (() => BigQueryClientLike),
	options: BigQuerySourceOptions = {}
): AnalyticsSource {
	const jobTimeoutMs =
		options.jobTimeoutMs === undefined ? 30_000 : options.jobTimeoutMs
	if (
		jobTimeoutMs !== null &&
		(!Number.isInteger(jobTimeoutMs) || jobTimeoutMs < 1)
	) {
		throw new Error(
			`jobTimeoutMs must be a positive integer or null (got ${jobTimeoutMs})`
		)
	}

	const settings: Omit<BigQueryQueryOptions, 'query' | 'params' | 'types'> = {
		useLegacySql: false,
		...(options.defaultDataset === undefined
			? {}
			: { defaultDataset: datasetReference(options.defaultDataset) }),
		...(options.location === undefined ? {} : { location: options.location }),
		...(options.maximumBytesBilled === undefined
			? {}
			: { maximumBytesBilled: String(options.maximumBytesBilled) }),
		...(jobTimeoutMs === null ? {} : { jobTimeoutMs }),
		...(options.labels === undefined ? {} : { labels: options.labels })
	}
	const clientOf = () => {
		const resolved = typeof client === 'function' ? client() : client
		if (resolved == null) {
			throw new Error(
				'bigquerySource has no BigQuery client: the client or the getter gave null or undefined'
			)
		}
		return resolved
	}

	return {
		dialect: bigqueryDialect(),
		async execute(statement, executeOptions) {
			const signal = executeOptions?.signal
			signal?.throwIfAborted()

			const [job] = await clientOf().createQueryJob({
				query: statement.text,
				...toQueryParams(statement),
				...settings
			})
			const cancel = () => {
				job.cancel().catch(() => {})
			}
			if (signal?.aborted) {
				cancel()
				throw signal.reason
			}
			signal?.addEventListener('abort', cancel, { once: true })
			try {
				const [rows, , response] = await raceWithAbort(
					job.getQueryResults(),
					signal
				)
				executeOptions?.report?.(statsOf(job, response))
				return rows.map(plainRow)
			} finally {
				signal?.removeEventListener('abort', cancel)
			}
		}
	}
}

/** What the results response says about the job; `onStatement` hears it. */
function statsOf(job: BigQueryJobLike, response: unknown): StatementStats {
	const body = (
		typeof response === 'object' && response !== null ? response : {}
	) as {
		totalBytesProcessed?: unknown
		cacheHit?: unknown
		jobReference?: { jobId?: unknown }
	}
	const bytes = decodeNumber(body.totalBytesProcessed)
	const id = body.jobReference?.jobId ?? job.id
	return {
		...(bytes !== null && { bytesProcessed: bytes }),
		...(typeof body.cacheHit === 'boolean' && { cached: body.cacheHit }),
		...(typeof id === 'string' && { id })
	}
}

function datasetReference(
	dataset: string | { datasetId: string; projectId?: string | undefined }
): { datasetId: string; projectId?: string } {
	if (typeof dataset === 'string') return { datasetId: dataset }
	return dataset.projectId === undefined
		? { datasetId: dataset.datasetId }
		: { datasetId: dataset.datasetId, projectId: dataset.projectId }
}

/**
 * The client wraps `DATE`, `DATETIME`, `TIMESTAMP`, `TIME` and wrapped `INT64` values in
 * objects holding a string `value`; a grouped key or a number needs that string.
 */
function plainRow(row: Record<string, unknown>): Row {
	const plain: Record<string, unknown> = {}
	for (const key in row) {
		const value = row[key]
		plain[key] =
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value) &&
			!(value instanceof Date) &&
			typeof (value as { value?: unknown }).value === 'string'
				? (value as { value: string }).value
				: value
	}
	return plain
}

function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined
): Promise<T> {
	if (!signal) return promise
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason)
		signal.addEventListener('abort', onAbort, { once: true })
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort)
				resolve(value)
			},
			(error) => {
				signal.removeEventListener('abort', onAbort)
				reject(error)
			}
		)
	})
}
