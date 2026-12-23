/**
 * Work shared between callers: one run for identical queries in flight, and one statement for
 * the queries of a batch that count the same rows.
 */

/** Appends `value` to `key`'s list in `map`, starting the list when there is none. */
export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key)
	if (list) list.push(value)
	else map.set(key, [value])
}

export type Shared<T> = {
	promise: Promise<T>
	controller: AbortController
	waiting: number
}

/**
 * Waits for `shared`. Aborting `signal` rejects only this wait; when every waiter has aborted,
 * `abandoned` is called and the run is aborted.
 */
function wait<T>(
	shared: Shared<T>,
	signal: AbortSignal | undefined,
	abandoned: () => void
): Promise<T> {
	shared.waiting++
	if (!signal) return shared.promise

	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			if (--shared.waiting === 0) {
				abandoned()
				shared.controller.abort(signal.reason)
			}
			reject(signal.reason)
		}
		// Keeps a rejection of the run handled when this was its only waiter.
		const settled = shared.promise.then(resolve, reject)
		if (signal.aborted) return onAbort()

		signal.addEventListener('abort', onAbort, { once: true })
		settled.finally(() => signal.removeEventListener('abort', onAbort))
	})
}

/**
 * One run of `start` for every caller that asks for `key` while it is in flight. A caller's
 * abort rejects only its own wait; the run stops when every caller has aborted.
 */
export function share<T>(
	inFlight: Map<string, Shared<T>>,
	key: string,
	start: (signal: AbortSignal) => Promise<T>,
	signal: AbortSignal | undefined
): Promise<T> {
	let shared = inFlight.get(key)
	if (!shared) {
		const controller = new AbortController()
		const created: Shared<T> = {
			controller,
			waiting: 0,
			promise: start(controller.signal).finally(() => {
				if (inFlight.get(key) === created) inFlight.delete(key)
			})
		}
		inFlight.set(key, created)
		shared = created
	}
	const run = shared

	return wait(run, signal, () => {
		if (inFlight.get(key) === run) inFlight.delete(key)
	})
}

/**
 * Yields each resolved value from `tasks` in completion order in O(N) promise attachments
 * (instead of O(N²) `Promise.race` loops), waking immediately when `signal` aborts.
 */
export async function* streamSettled<T>(
	tasks: readonly Promise<T>[],
	signal?: AbortSignal | undefined
): AsyncGenerator<T, void, undefined> {
	if (tasks.length === 0) return

	const ready: T[] = []
	let head = 0
	let remaining = tasks.length
	let wake: (() => void) | null = null
	const notify = () => {
		const fn = wake
		wake = null
		fn?.()
	}

	for (let i = 0; i < tasks.length; i++) {
		const task = tasks[i]
		if (!task) continue
		void task.then((value) => {
			ready.push(value)
			notify()
		})
	}

	signal?.addEventListener('abort', notify, { once: true })
	try {
		while (remaining > 0) {
			if (head === ready.length) {
				signal?.throwIfAborted()
				await new Promise<void>((resolve) => {
					wake = resolve
				})
				signal?.throwIfAborted()
			}
			while (head < ready.length) {
				signal?.throwIfAborted()
				const item = ready[head++] as T
				remaining--
				yield item
			}
		}
	} finally {
		signal?.removeEventListener('abort', notify)
	}
}

/**
 * Combines a caller's abort signal with a per-call timeout in milliseconds. Call `dispose()` in
 * a `finally` block so finished operations do not leave pending timers behind.
 */
export function createTimeoutSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined
): { signal: AbortSignal | undefined; dispose: () => void } {
	if (timeoutMs === undefined) return { signal, dispose: () => {} }
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(
			`timeoutMs must be a positive finite number (got ${timeoutMs})`
		)
	}
	const controller = new AbortController()
	const timer = setTimeout(() => {
		controller.abort(
			new DOMException(
				`The operation timed out after ${timeoutMs}ms`,
				'TimeoutError'
			)
		)
	}, timeoutMs)
	if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
		;(timer as { unref(): void }).unref()
	}
	const combined = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal
	return {
		signal: combined,
		dispose: () => clearTimeout(timer)
	}
}

/**
 * `promise`, or a rejection with `signal`'s reason as soon as it aborts. The work behind
 * `promise` goes on; a rejection it settles with later stays handled.
 */
export function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined
): Promise<T> {
	if (!signal) return promise

	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason)
		const settled = promise.then(resolve, reject)
		if (signal.aborted) return onAbort()

		signal.addEventListener('abort', onAbort, { once: true })
		settled.finally(() => signal.removeEventListener('abort', onAbort))
	})
}

/** The `statement_timeout` a Postgres source sets: 5 seconds when undefined, none when null. */
export function resolveStatementTimeout(
	timeoutMs: number | null | undefined
): number | null {
	if (timeoutMs === undefined) return 5_000
	if (timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1)) {
		throw new Error(
			`statementTimeoutMs must be a positive integer or null (got ${timeoutMs})`
		)
	}
	return timeoutMs
}

/**
 * The signal a streaming run hands its statements: the caller's, its timeout and the run's own,
 * so a consumer that stops reading stops them too. Call `dispose()` in a `finally` block.
 */
export function createRunSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined
): { signal: AbortSignal; dispose: () => void } {
	signal?.throwIfAborted()
	const bounded = createTimeoutSignal(signal, timeoutMs)
	const controller = new AbortController()
	return {
		signal: bounded.signal
			? AbortSignal.any([bounded.signal, controller.signal])
			: controller.signal,
		dispose: () => {
			controller.abort()
			bounded.dispose()
		}
	}
}
