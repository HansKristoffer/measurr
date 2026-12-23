/**
 * `postgresSource` over a real `pg` Pool. Runs when ANALYTICS_TEST_DATABASE_URL is set, as the
 * Postgres tests in `engines.integration.test.ts` do.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Pool } from 'pg'
import { type PostgresPoolLike, postgresSource } from './dialects/postgres.js'

const url = process.env.ANALYTICS_TEST_DATABASE_URL
const sql = (text: string, values: unknown[] = []) => ({ text, values })
const BACKEND = sql('SELECT pg_backend_pid() AS pid')

test('a bad timeout throws when the source is built', () => {
	const pool: PostgresPoolLike = {
		connect: () => Promise.reject(new Error('not reached'))
	}
	for (const statementTimeoutMs of [0, -1, 1.5, Number.NaN]) {
		expect(() => postgresSource(pool, { statementTimeoutMs })).toThrow(
			/positive integer/
		)
	}
})

describe.skipIf(!url)('postgresSource', () => {
	// One connection: a statement that left it broken or mid-transaction fails the next one.
	const pool = new Pool({ connectionString: url, max: 1 })
	const admin = new Pool({ connectionString: url, max: 1 })
	const source = postgresSource(pool)

	beforeAll(async () => {
		await admin.query(
			'DROP TABLE IF EXISTS measurr_source_test; CREATE TABLE measurr_source_test (n integer)'
		)
	})
	afterAll(async () => {
		await admin.query('DROP TABLE IF EXISTS measurr_source_test')
		await Promise.all([pool.end(), admin.end()])
	})

	/** Resolves once `pid` runs a statement containing `text`. */
	const running = async (pid: number, text: string) => {
		for (;;) {
			const { rowCount } = await admin.query(
				`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND strpos(query, $2) > 0`,
				[pid, text]
			)
			if (rowCount) return
			await Bun.sleep(10)
		}
	}
	const pidOf = async () =>
		(await source.execute(BACKEND))[0]?.pid as unknown as number
	const settings = sql(
		`SELECT current_setting('transaction_read_only') AS read_only, current_setting('statement_timeout') AS timeout`
	)

	test('runs each statement read-only with a timeout, and leaves neither on the connection', async () => {
		expect(await source.execute(settings)).toEqual([
			{ read_only: 'on', timeout: '5s' }
		])
		expect(await source.execute(sql('SELECT $1::int + 1 AS n', [2]))).toEqual([
			{ n: 3 }
		])
		expect((await pool.query(settings.text)).rows).toEqual([
			{ read_only: 'off', timeout: '0' }
		])
	})

	test('statementTimeoutMs: null and readOnly: false keep the settings of the connection', async () => {
		expect(
			await postgresSource(pool, { statementTimeoutMs: null }).execute(settings)
		).toEqual([{ read_only: 'on', timeout: '0' }])
		expect(
			await postgresSource(pool, { readOnly: false }).execute(settings)
		).toEqual([{ read_only: 'off', timeout: '0' }])
	})

	test('refuses a write, and the connection is reused', async () => {
		const pid = await pidOf()
		await expect(
			source.execute(sql('INSERT INTO measurr_source_test VALUES (1)'))
		).rejects.toThrow(/read-only transaction/)
		expect(await pidOf()).toBe(pid)
		expect(
			(await admin.query('SELECT * FROM measurr_source_test')).rows
		).toEqual([])
	})

	test('Postgres stops a statement at the timeout, and the connection is reused', async () => {
		const pid = await pidOf()
		await expect(
			postgresSource(pool, { statementTimeoutMs: 50 }).execute(
				sql('SELECT pg_sleep(10)')
			)
		).rejects.toThrow(/statement timeout/)
		expect(await pidOf()).toBe(pid)
	})

	test('an abort mid-query rejects at once, and the connection is reused when the statement ends', async () => {
		const pid = await pidOf()
		const controller = new AbortController()
		const reason = new Error('caller left')
		let settled = false
		const pending = postgresSource(pool, { statementTimeoutMs: 1_000 })
			.execute(sql('SELECT pg_sleep(10)'), { signal: controller.signal })
			.catch((error: unknown) => error)
			.finally(() => {
				settled = true
			})
		await running(pid, 'pg_sleep(10)')
		expect(settled).toBe(false)
		controller.abort(reason)
		expect(await pending).toBe(reason)
		// Rejected while Postgres still ran it: the only connection is not back yet.
		expect(pool.idleCount).toBe(0)
		expect(await pidOf()).toBe(pid)
	})

	test('an abort before the query, or while it waits for a connection, runs nothing', async () => {
		const reason = new Error('caller left')
		await expect(
			source.execute(BACKEND, { signal: AbortSignal.abort(reason) })
		).rejects.toBe(reason)

		const held = await pool.connect()
		const controller = new AbortController()
		const waiting = postgresSource(pool, { readOnly: false }).execute(
			sql('INSERT INTO measurr_source_test VALUES (2)'),
			{ signal: controller.signal }
		)
		controller.abort(reason)
		await expect(waiting).rejects.toBe(reason)
		held.release()
		await pidOf()
		expect(
			(await admin.query('SELECT * FROM measurr_source_test')).rows
		).toEqual([])
	})

	test.each([true, false])(
		'a connection that drops mid-query is replaced (readOnly: %p)',
		async (readOnly) => {
			const pid = await pidOf()
			// Bun fails the test on an unhandled 'error' event, from the connection or the pool.
			const pending = postgresSource(pool, { readOnly })
				.execute(sql('SELECT pg_sleep(10)'))
				.catch((error: Error) => error.message)
			await running(pid, 'pg_sleep(10)')
			await admin.query('SELECT pg_terminate_backend($1)', [pid])
			expect(await pending).toMatch(/terminat/)
			expect(await pidOf()).not.toBe(pid)
			expect(pool.totalCount).toBe(1)
		}
	)

	test('a getter reads the pool on each query', async () => {
		let current: Pool | null = null
		const lazy = postgresSource(() => current as Pool)
		await expect(lazy.execute(BACKEND)).rejects.toThrow()
		current = pool
		expect(await lazy.execute(sql('SELECT 1 AS n'))).toEqual([{ n: 1 }])
	})
})
