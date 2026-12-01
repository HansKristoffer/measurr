/**
 * Serving queries from any server framework: several queries in one request (all at once or
 * as each finishes), and engine errors as HTTP errors. Framework-neutral; an oRPC or tRPC
 * procedure wraps these in a few lines.
 */
import {
	type Analytics,
	AnalyticsError,
	type AnalyticsErrorCode,
	type AnalyticsErrorDetails,
	type QueryOptions
} from './analytics.js'
import type { AnyDataset } from './dataset.js'
import type {
	DatasetQuery,
	DefaultQueryCaps,
	QueryCaps,
	QueryRules,
	ResultOf
} from './query.js'
import { createTimeoutSignal, streamSettled } from './share.js'

/** Why one query of a batch failed. Errors other than `AnalyticsError` are not described. */
export type BatchError = {
	code: AnalyticsErrorCode | 'internal'
	message: string
}

export type BatchResult<DS extends readonly AnyDataset[], Q> = {
	results: { [K in keyof Q]?: ResultOf<DS[number], Q[K]> }
	errors: { [K in keyof Q]?: BatchError }
}

export type BatchChunk<DS extends readonly AnyDataset[], Q> = {
	[K in keyof Q & string]:
		| { key: K; result: ResultOf<DS[number], Q[K]>; error?: undefined }
		| { key: K; error: BatchError; result?: undefined }
}[keyof Q & string]

type CheckedQueries<
	DS extends readonly AnyDataset[],
	Q,
	Caps extends QueryCaps = DefaultQueryCaps
> = {
	[K in keyof Q]: QueryRules<DS[number], Q[K], Caps> & DatasetQuery<DS[number]>
}

/**
 * Runs named queries in parallel. One query failing does not fail the others: its error is
 * under its name. Each query is authorized, cached and reported like a single `query`; those
 * that count the same rows without grouping (the same dataset, filters, period and tenant
 * scope) share one statement.
 */
export async function queryBatch<
	DS extends readonly AnyDataset[],
	Ctx,
	const Q extends CheckedQueries<DS, Q, Caps>,
	Caps extends QueryCaps = DefaultQueryCaps
>(
	analytics: Analytics<DS, Ctx, Caps>,
	queries: Q,
	ctx: Ctx,
	options?: BatchOptions
): Promise<BatchResult<DS, Q>> {
	const results: Record<string, unknown> = {}
	const errors: Record<string, BatchError> = {}

	for await (const chunk of streamBatch(analytics, queries, ctx, options)) {
		if (chunk.error !== undefined) errors[chunk.key] = chunk.error
		else results[chunk.key] = chunk.result
	}

	return { results, errors } as BatchResult<DS, Q>
}

/** Aborting `signal` or exceeding `timeoutMs` stops the batch's statements. */
export type BatchOptions = Pick<
	QueryOptions,
	'signal' | 'timeoutMs' | 'bypassCache'
>

/**
 * Runs named queries in parallel and yields each as it finishes, for a streaming endpoint. A
 * consumer that stops reading (a closed stream) stops the statements still running.
 */
export async function* streamBatch<
	DS extends readonly AnyDataset[],
	Ctx,
	const Q extends CheckedQueries<DS, Q, Caps>,
	Caps extends QueryCaps = DefaultQueryCaps
>(
	analytics: Analytics<DS, Ctx, Caps>,
	queries: Q,
	ctx: Ctx,
	options: BatchOptions = {}
): AsyncGenerator<BatchChunk<DS, Q>, void, undefined> {
	options.signal?.throwIfAborted()
	const { signal: boundedSignal, dispose } = createTimeoutSignal(
		options.signal,
		options.timeoutMs
	)
	const controller = new AbortController()
	const signal = boundedSignal
		? AbortSignal.any([boundedSignal, controller.signal])
		: controller.signal

	try {
		const batch = analytics.batch()
		const tasks = Object.entries(queries).map(([key, query]) =>
			// `never` skips the rules for a query written in place, which cannot be shown for a
			// generic `DS`; `query` checks every query when it runs.
			analytics
				.query(query as never, ctx, {
					signal,
					batch,
					...(options.bypassCache !== undefined && {
						bypassCache: options.bypassCache
					})
				})
				.then(
					(result) => ({ key, result }) as unknown as BatchChunk<DS, Q>,
					(error: unknown) =>
						({ key, error: batchError(error) }) as unknown as BatchChunk<DS, Q>
				)
		)

		for await (const chunk of streamSettled(tasks, signal)) {
			yield chunk
		}
	} finally {
		controller.abort()
		dispose()
	}
}

function batchError(error: unknown): BatchError {
	return error instanceof AnalyticsError
		? { code: error.code, message: error.message }
		: { code: 'internal', message: 'The query failed' }
}

type HttpBadRequestCode = Exclude<
	AnalyticsErrorCode,
	'forbidden' | 'missing_tenant' | 'missing_row_scope'
>

/** Correlated error code and details carried on a 400 response. */
export type HttpErrorData = {
	[C in HttpBadRequestCode]: { code: C; details: AnalyticsErrorDetails[C] }
}[HttpBadRequestCode]

export type HttpError =
	| { status: 403; code: 'FORBIDDEN'; message: string; data?: undefined }
	| { status: 401; code: 'UNAUTHORIZED'; message: string; data?: undefined }
	| {
			status: 400
			/** The status name oRPC and tRPC use for it. */
			code: 'BAD_REQUEST'
			message: string
			/** The engine's code and details, so a model can fix its query. */
			data: HttpErrorData
	  }

/**
 * An engine error as an HTTP error: `forbidden` is 403, `missing_tenant` 401, the rest are
 * 400 with the code and details. Messages are safe to show; for `unknown_value` they list the
 * valid values.
 */
export function toHttpError(error: AnalyticsError): HttpError {
	if (error.code === 'forbidden') {
		return { status: 403, code: 'FORBIDDEN', message: error.message }
	}
	if (error.code === 'missing_tenant' || error.code === 'missing_row_scope') {
		return { status: 401, code: 'UNAUTHORIZED', message: error.message }
	}
	return {
		status: 400,
		code: 'BAD_REQUEST',
		message: error.message,
		data: {
			code: error.code,
			details: error.details
		} as HttpErrorData
	}
}
