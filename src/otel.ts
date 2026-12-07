/**
 * Optional OpenTelemetry tracing over structural types, so measurr has no dependency on
 * `@opentelemetry/api`. Apps pass their own tracer (`trace.getTracer('app')`) or tracer options
 * to `createAnalytics({ tracer })`. Telemetry failures are swallowed so tracing never fails a
 * query.
 */

export type OtelAttributeValue =
	| string
	| number
	| boolean
	| string[]
	| number[]
	| boolean[]

export type OtelAttributes = Record<string, OtelAttributeValue | undefined>

export type OtelSpanContextLike = {
	traceId: string
	spanId: string
	traceFlags: number
}

export type OtelSpanLinkLike = {
	context: OtelSpanContextLike
	attributes?: OtelAttributes | undefined
}

export type OtelSpanOptionsLike = {
	kind?: number | undefined
	attributes?: OtelAttributes | undefined
	links?: OtelSpanLinkLike[] | undefined
}

export type OtelSpanLike = {
	setAttributes(attributes: OtelAttributes): unknown
	setStatus(status: { code: number; message?: string }): unknown
	recordException(exception: Error | string): unknown
	end(): void
	spanContext?(): OtelSpanContextLike
	addLink?(link: OtelSpanLinkLike): unknown
}

export type OtelTracerLike = {
	startActiveSpan<F extends (span: OtelSpanLike) => unknown>(
		name: string,
		options: OtelSpanOptionsLike,
		fn: F
	): ReturnType<F>
}

export type AnalyticsTraceContext = {
	operation: 'query' | 'rows' | 'list_values' | 'metric'
	dataset?: string | undefined
	metric?: string | undefined
	dimension?: string | undefined
}

export type AnalyticsTracerOptions<Ctx = unknown> = {
	tracer: OtelTracerLike
	/** Extra attributes set when a `query`, `rows`, `listValues`, or `resolve` metric span starts. */
	attributes?:
		| ((context: AnalyticsTraceContext, ctx: Ctx) => OtelAttributes)
		| undefined
	/**
	 * Attach parameterized compiled SQL as `db.query.text` on SQL statement spans
	 * (skipped for `rowSource`/`memorySource`). Parameter values are never included.
	 * Defaults to `false`.
	 */
	includeSql?: boolean | undefined
}

export type AnalyticsTracer<Ctx = unknown> =
	| OtelTracerLike
	| AnalyticsTracerOptions<Ctx>

// ---------------------------------------------------------------------------------------------
// Internal tracing runtime (not part of the public API surface).

// Numeric values from @opentelemetry/api (`SpanKind.INTERNAL`, `SpanStatusCode.ERROR`).
const SPAN_KIND_INTERNAL = 0
const SPAN_STATUS_ERROR = 2

const INVALID_TRACE_ID = '00000000000000000000000000000000'
const INVALID_SPAN_ID = '0000000000000000'

export type StatementStrategy =
	| 'ungrouped'
	| 'grouped'
	| 'grouping_sets'
	| 'comparison_union'
	| 'multi_pass'
	| 'exists_pivot'

export type StatementTraceMeta = {
	kind: 'query' | 'lookup' | 'rows' | 'rows_count'
	rollup?: string | null | undefined
	dimension?: string | undefined
	shared?: boolean | undefined
	queryCount?: number | undefined
	strategy?: StatementStrategy | undefined
	retrySolo?: boolean | undefined
	metrics?: readonly string[] | undefined
	links?: readonly OtelSpanLinkLike[] | undefined
}

/** Runs callbacks inside the AsyncLocalStorage context captured when the dispatcher was created. */
export type ContextDispatcher = (task: () => void) => void

export type AnalyticsTracing<Ctx = unknown> = {
	readonly includeSql: boolean
	inSpan<T>(
		name: string,
		options: OtelSpanOptionsLike,
		fn: (span: OtelSpanLike | undefined) => Promise<T>,
		signal?: AbortSignal | undefined
	): Promise<T>
	startSync<T>(
		name: string,
		options: OtelSpanOptionsLike,
		fn: (span: OtelSpanLike | undefined) => T
	): { value: T; span: OtelSpanLike | undefined }
	callAttributes(context: AnalyticsTraceContext, ctx: Ctx): OtelAttributes
	setAttributes(span: OtelSpanLike | undefined, attrs: OtelAttributes): void
	recordError(
		span: OtelSpanLike | undefined,
		error: unknown,
		signal?: AbortSignal | undefined
	): void
	end(span: OtelSpanLike | undefined): void
}

function isTracerLike(value: unknown): value is OtelTracerLike {
	return (
		typeof value === 'object' &&
		value !== null &&
		'startActiveSpan' in value &&
		typeof (value as { startActiveSpan?: unknown }).startActiveSpan ===
			'function'
	)
}

export function createTracing<Ctx>(
	input: AnalyticsTracer<Ctx> | undefined
): AnalyticsTracing<Ctx> | null {
	if (!input) return null
	const tracer = isTracerLike(input) ? input : input.tracer
	if (!isTracerLike(tracer)) return null
	const attributesHook = isTracerLike(input) ? undefined : input.attributes
	const includeSql = isTracerLike(input) ? false : Boolean(input.includeSql)

	const setAttributes = (
		span: OtelSpanLike | undefined,
		attrs: OtelAttributes
	): void => {
		if (!span) return
		const clean = compactAttributes(attrs)
		if (Object.keys(clean).length === 0) return
		try {
			span.setAttributes(clean)
		} catch {
			// Swallowed: telemetry must never fail a query.
		}
	}

	const end = (span: OtelSpanLike | undefined): void => {
		if (!span) return
		try {
			span.end()
		} catch {
			// Swallowed.
		}
	}

	const recordError = (
		span: OtelSpanLike | undefined,
		error: unknown,
		signal?: AbortSignal | undefined
	): void => {
		if (!span) return
		if (isCallerAbort(error, signal)) {
			setAttributes(span, { 'measurr.cancelled': true })
			return
		}
		const code = measurrErrorCode(error)
		setAttributes(
			span,
			code !== undefined
				? { 'error.type': code, 'measurr.error.code': code }
				: {
						'error.type': error instanceof Error ? error.name : 'unknown'
					}
		)
		try {
			span.recordException(error instanceof Error ? error : String(error))
		} catch {
			// Swallowed.
		}
		try {
			const raw = error instanceof Error ? error.message : String(error)
			const message = raw.split('\n', 1)[0]
			span.setStatus(
				message !== undefined
					? { code: SPAN_STATUS_ERROR, message }
					: { code: SPAN_STATUS_ERROR }
			)
		} catch {
			// Swallowed.
		}
	}

	/**
	 * Runs `run` inside the span the tracer makes active. An error from `run` is rethrown even
	 * when the tracer swallows it. A tracer that fails before calling back gives `null`, so the
	 * caller runs untraced; one that fails after calling back keeps the result `run` produced.
	 */
	const runInSpan = <R>(
		name: string,
		options: OtelSpanOptionsLike,
		run: (span: OtelSpanLike) => R
	): { value: R; span: OtelSpanLike } | null => {
		const spanOpts = cleanSpanOptions(options)
		const outcome: {
			done?: { value: R; span: OtelSpanLike }
			failed?: { error: unknown }
		} = {}
		try {
			tracer.startActiveSpan(name, spanOpts, (span) => {
				try {
					const value = run(span)
					outcome.done = { value, span }
					return value
				} catch (error) {
					outcome.failed = { error }
					throw error
				}
			})
		} catch {
			// The tracer failed; `outcome` says whether `run` already ran.
		}
		if (outcome.failed) throw outcome.failed.error
		return outcome.done ?? null
	}

	const startSync = <T>(
		name: string,
		options: OtelSpanOptionsLike,
		fn: (span: OtelSpanLike | undefined) => T
	): { value: T; span: OtelSpanLike | undefined } => {
		const started = runInSpan(name, options, (span) => {
			try {
				return fn(span)
			} catch (error) {
				recordError(span, error)
				end(span)
				throw error
			}
		})
		return started ?? { value: fn(undefined), span: undefined }
	}

	const inSpan = <T>(
		name: string,
		options: OtelSpanOptionsLike,
		fn: (span: OtelSpanLike | undefined) => Promise<T>,
		signal?: AbortSignal | undefined
	): Promise<T> => {
		const runWithSpan = (span: OtelSpanLike): Promise<T> => {
			let pending: Promise<T>
			try {
				pending = fn(span)
			} catch (error) {
				recordError(span, error, signal)
				end(span)
				throw error
			}
			return pending.then(
				(resolved) => {
					end(span)
					return resolved
				},
				(error: unknown) => {
					recordError(span, error, signal)
					end(span)
					throw error
				}
			)
		}
		const started = runInSpan(name, options, runWithSpan)
		return started ? started.value : fn(undefined)
	}

	const callAttributes = (
		context: AnalyticsTraceContext,
		ctx: Ctx
	): OtelAttributes => {
		if (!attributesHook) return {}
		try {
			return compactAttributes(attributesHook(context, ctx))
		} catch {
			return {}
		}
	}

	return {
		includeSql,
		inSpan,
		startSync,
		callAttributes,
		setAttributes,
		recordError,
		end
	}
}

function compactAttributes(
	attrs: OtelAttributes | undefined
): Record<string, OtelAttributeValue> {
	const out: Record<string, OtelAttributeValue> = {}
	if (!attrs) return out
	for (const [key, value] of Object.entries(attrs)) {
		if (value !== undefined) out[key] = value
	}
	return out
}

function cleanSpanOptions(options: OtelSpanOptionsLike): OtelSpanOptionsLike {
	const out: OtelSpanOptionsLike = {
		kind: options.kind ?? SPAN_KIND_INTERNAL
	}
	if (options.attributes) {
		const clean = compactAttributes(options.attributes)
		if (Object.keys(clean).length > 0) out.attributes = clean
	}
	if (options.links && options.links.length > 0) {
		const clean = dedupeLinks(options.links)
		if (clean.length > 0) out.links = clean
	}
	return out
}

export function spanContextOf(
	span: OtelSpanLike | undefined
): OtelSpanContextLike | undefined {
	if (!span?.spanContext) return undefined
	try {
		const ctx = span.spanContext()
		if (
			!ctx ||
			typeof ctx.traceId !== 'string' ||
			typeof ctx.spanId !== 'string' ||
			typeof ctx.traceFlags !== 'number' ||
			ctx.traceId === '' ||
			ctx.spanId === '' ||
			ctx.traceId === INVALID_TRACE_ID ||
			ctx.spanId === INVALID_SPAN_ID
		) {
			return undefined
		}
		return ctx
	} catch {
		return undefined
	}
}

/** A span link, carrying attributes only when some survive compaction. */
export function spanLink(
	context: OtelSpanContextLike,
	attributes?: OtelAttributes | undefined
): OtelSpanLinkLike {
	const clean = compactAttributes(attributes)
	return Object.keys(clean).length > 0
		? { context, attributes: clean }
		: { context }
}

export function linkSpan(
	span: OtelSpanLike | undefined,
	context: OtelSpanContextLike | undefined,
	attributes?: OtelAttributes | undefined
): void {
	if (!span?.addLink || !context) return
	try {
		span.addLink(spanLink(context, attributes))
	} catch {
		// Swallowed.
	}
}

export function dedupeLinks(
	links: readonly (OtelSpanLinkLike | undefined)[]
): OtelSpanLinkLike[] {
	const seen = new Set<string>()
	const out: OtelSpanLinkLike[] = []
	for (const link of links) {
		if (!link) continue
		const key = `${link.context.traceId}:${link.context.spanId}`
		if (seen.has(key)) continue
		seen.add(key)
		out.push(spanLink(link.context, link.attributes))
	}
	return out
}

function isTimeoutError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'name' in error &&
		(error as { name?: unknown }).name === 'TimeoutError'
	)
}

function isAbortError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'name' in error &&
		(error as { name?: unknown }).name === 'AbortError'
	)
}

function isCallerAbort(
	error: unknown,
	signal: AbortSignal | undefined
): boolean {
	if (!signal?.aborted || isTimeoutError(error)) return false
	return (
		error === signal.reason ||
		(isAbortError(error) && !isTimeoutError(signal.reason))
	)
}

function measurrErrorCode(error: unknown): string | undefined {
	if (
		error instanceof Error &&
		(error.name === 'AnalyticsError' || error.name === 'MetricError') &&
		'code' in error &&
		typeof (error as { code?: unknown }).code === 'string'
	) {
		return (error as { code: string }).code
	}
	return undefined
}

/**
 * Pure-JS AsyncLocalStorage context capture: callbacks queued onto the returned dispatcher
 * run inside the async context that was active when `createContextDispatcher()` was called,
 * with no dependency on `node:async_hooks` or `@opentelemetry/api`.
 */
export function createContextDispatcher(): ContextDispatcher {
	const queue: (() => void)[] = []
	let head = 0
	let wake: (() => void) | null = null
	void (async () => {
		while (true) {
			if (head >= queue.length) {
				queue.length = 0
				head = 0
				await new Promise<void>((resolve) => {
					wake = resolve
				})
			}
			while (head < queue.length) {
				const task = queue[head++]
				if (!task) continue
				try {
					task()
				} catch {
					// Dispatched tasks handle their own rejections; keep the dispatcher alive.
				}
			}
		}
	})()
	return (task) => {
		queue.push(task)
		if (wake) {
			const notify = wake
			wake = null
			notify()
		}
	}
}
