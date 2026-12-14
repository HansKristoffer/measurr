import { AsyncLocalStorage } from 'node:async_hooks'
import type { BatchPlanner } from './planner.js'

export type BatchScope = {
	readonly batch: BatchPlanner
	readonly metric?: string | undefined
}

const batchStorage = new AsyncLocalStorage<BatchScope>()

/**
 * Runs `fn` with `batch` (and optional `metric` label) bound to the current async context so
 * nested `analytics.query(...)` calls automatically join the active batch without manual plumbing.
 */
export function runWithBatchScope<T>(
	batch: BatchPlanner,
	metric: string | undefined,
	fn: () => T
): T {
	return batchStorage.run({ batch, metric }, fn)
}

/** Returns the ambient batch scope active in this async context, if any. */
export function currentBatchScope(): BatchScope | undefined {
	return batchStorage.getStore()
}
