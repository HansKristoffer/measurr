/**
 * The contract test kit: the same checks for every dataset, run against a seeded database,
 * and for every metric of a registry.
 * Framework-free: `checkDatasetContract` returns a report and `assertDatasetContract` throws
 * with every failure listed, so it works from `bun:test`, vitest or a script.
 */
import {
	type AnalyticsSource,
	type CurrencyScope,
	createAnalytics,
	isAnalyticsError
} from './analytics.js'
import {
	type AnyDataset,
	type AnyDimension,
	type AnyMeasure,
	dimension,
	measure
} from './dataset.js'
import type { AnyMetric, MetricRegistry } from './metrics.js'
import {
	type PeriodInput,
	addDays,
	comparisonPeriod,
	isoWeekday,
	localDate,
	resolvePeriod
} from './period.js'
import { type Tenant, type TenantId, allTenants } from './plan.js'
import { MAX_MEASURES } from './query.js'
import {
	grainNests,
	isPeriodAlignedToGrain,
	resolveRollupTimezone
} from './rollup.js'

export type ContractCheck = {
	name: string
	ok: boolean
	message: string | undefined
}
export type ContractReport = { ok: boolean; checks: ContractCheck[] }

export type ContractOptions = {
	dataset: AnyDataset
	source: AnalyticsSource
	/**
	 * A tenant with seeded rows in the period. `allTenants` for a dataset without a tenant
	 * column, which no single tenant may query.
	 */
	tenant: TenantId | typeof allTenants
	/** A tenant with no rows; defaults to a sentinel that no real tenant uses. */
	emptyTenant?: string | number
	/** A timezone far from UTC makes bucketing mistakes visible. Defaults to Pacific/Auckland. */
	timezone?: string
	/** Defaults to the last 365 days. */
	period?: PeriodInput
	now?: () => Date
	/** Currency scope when testing a dataset with money measures and no `currencyColumn`. */
	currency?: CurrencyScope
}

const COUNT = '__contractCount'
const dayKey = (time: string) => `__contractDay_${time}`

type ProbeRow = Record<string, { key: unknown; label: string } | number | null>
type ProbeResult = {
	rows: ProbeRow[]
	totals: Record<string, number | null>
	truncated: boolean
	previous?: { rows: ProbeRow[]; totals?: Record<string, number | null> }
}

/** Runs `body` as the check `name`: a returned message or a throw fails it. */
async function addCheck(
	checks: ContractCheck[],
	name: string,
	body: () => Promise<string | undefined>
): Promise<void> {
	try {
		const problem = await body()
		checks.push({ name, ok: problem === undefined, message: problem })
	} catch (error) {
		checks.push({
			name,
			ok: false,
			message: error instanceof Error ? error.message : String(error)
		})
	}
}

/** Returns `report`, or throws `heading` with every failed check listed. */
function passOrThrow(report: ContractReport, heading: string): ContractReport {
	const failed = report.checks.filter((entry) => !entry.ok)
	if (failed.length > 0) {
		const lines = failed.map((entry) => `- ${entry.name}: ${entry.message}`)
		throw new Error(`${heading}:\n${lines.join('\n')}`)
	}
	return report
}

/**
 * Checks that every measure, grouping and filter compiles and runs, that groups add up to the
 * total, that labels resolve, that another tenant's rows never count (or, for a dataset
 * without a tenant column, that a scoped caller is refused), and that day buckets agree with
 * periods in the timezone, and that a day-grain field reads the same rows on each date in
 * Pacific/Auckland and Pacific/Honolulu. Fields marked with `access` are checked like any other.
 */
export async function checkDatasetContract(
	options: ContractOptions
): Promise<ContractReport> {
	const { dataset } = options
	const timezone = options.timezone ?? 'Pacific/Auckland'
	const period =
		options.period ??
		(Object.keys(dataset.time).length === 0
			? ({ all: true } as const)
			: { last: { days: 365 } })
	const emptyTenant =
		options.emptyTenant ??
		(typeof options.tenant === 'number' ? -1 : '__contract_empty_tenant__')

	// Resolved measures are app code: test them where their resolvers live.
	const sqlMeasures = Object.entries<AnyMeasure>(dataset.measures).filter(
		([, entry]) => entry.kind !== 'resolved'
	)
	const probe: AnyDataset = {
		...dataset,
		measures: {
			...Object.fromEntries(sqlMeasures),
			[COUNT]: measure.count({ label: 'Rows' })
		},
		dimensions: {
			...dataset.dimensions,
			...Object.fromEntries(
				Object.keys(dataset.time).map((time) => [
					dayKey(time),
					dimension.timeBucket(time, 'day')
				])
			)
		}
	}
	const analytics = createAnalytics({
		datasets: [probe],
		sources: { main: options.source },
		tenant: (ctx: { tenant: Tenant; timezone?: string }) => ctx.tenant,
		authorizeField: () => true,
		timezone: (ctx) => ctx.timezone ?? timezone,
		...(options.currency !== undefined && {
			currency: () => options.currency as CurrencyScope
		}),
		...(options.now && { now: options.now })
	})

	const run = async (
		query: Record<string, unknown>,
		tenant: Tenant = options.tenant,
		zone?: string
	): Promise<ProbeResult> => {
		const input = { dataset: dataset.key, period, limit: 100, ...query }
		return (await analytics.query(input as never, {
			tenant,
			...(zone && { timezone: zone })
		})) as unknown as ProbeResult
	}

	const checks: ContractCheck[] = []
	const check = (name: string, body: () => Promise<string | undefined>) =>
		addCheck(checks, name, body)

	const total = (await run({ measures: [COUNT] })).totals[COUNT] ?? 0
	if (total === 0) {
		const scope =
			options.tenant === allTenants ? 'The dataset' : `Tenant ${options.tenant}`
		checks.push({
			name: 'seeded rows',
			ok: false,
			message: `${scope} has no rows in the period; the checks below prove little`
		})
	}

	for (const [key] of sqlMeasures) {
		await check(`measure ${key}`, async () => {
			const value = (await run({ measures: [key] })).totals[key]
			if (value !== null && typeof value !== 'number')
				return `returned ${String(value)}`
			if (typeof value === 'number' && Number.isNaN(value))
				return 'returned NaN'
			return undefined
		})
	}

	// What a period's days are; the same count in any timezone.
	const days =
		'all' in period
			? null
			: await analytics.period(period, { tenant: options.tenant })
	for (const [key, entry] of sqlMeasures) {
		if (entry.kind !== 'perDay') continue
		await check(`per-day ${key} times its days`, async () => {
			const leaves = [entry.of, ...(entry.per === undefined ? [] : [entry.per])]
			const measures = [key, ...leaves]
			const rate = (values: Record<string, unknown>, length: number | null) => {
				const of = values[entry.of]
				const per = entry.per === undefined ? 1 : values[entry.per]
				return typeof of === 'number' &&
					typeof per === 'number' &&
					per !== 0 &&
					length
					? of / per / length
					: null
			}
			const { totals } = await run({ measures })
			const expected = rate(totals, days?.days ?? null)
			if (!numbersMatch(totals[key], expected)) {
				return `the total is ${totals[key]}; ${leaves.join(' / ')} / ${days?.days ?? 'no'} days is ${expected}`
			}
			const time = dataset.defaultTime
			if (!time || !days) return undefined
			// A day bucket has one day.
			const byDay = await run({ measures, groupBy: [dayKey(time)], time })
			for (const row of byDay.rows) {
				if (!numbersMatch(row[key], rate(row, 1))) {
					return `a day bucket gives ${row[key]}, ${leaves.join(' / ')} is ${rate(row, 1)}`
				}
			}
			return undefined
		})
	}

	const dimensions = Object.entries<AnyDimension>(dataset.dimensions)
	for (const [key, entry] of dimensions) {
		if (entry.groupable) {
			await check(`group by ${key}`, async () => {
				const result = await run({ measures: [COUNT], groupBy: [key] })
				if (entry.kind === 'manyToMany' || result.truncated) return undefined

				const sum = result.rows.reduce(
					(acc, row) => acc + Number(row[COUNT] ?? 0),
					0
				)
				return sum === total
					? undefined
					: `groups add up to ${sum}, the total is ${total}`
			})
		}

		if (entry.filterable) {
			await check(`filter ${key} by emptiness`, async () => {
				const empty = await run({
					measures: [COUNT],
					filters: [{ dimension: key, op: 'isEmpty' }]
				})
				const notEmpty = await run({
					measures: [COUNT],
					filters: [{ dimension: key, op: 'isNotEmpty' }]
				})
				const sum = (empty.totals[COUNT] ?? 0) + (notEmpty.totals[COUNT] ?? 0)
				return sum === total
					? undefined
					: `isEmpty + isNotEmpty is ${sum}, the total is ${total}`
			})
		}

		if (entry.filterable && entry.groupable && entry.category === 'open') {
			await check(`filter ${key} by label`, async () => {
				const grouped = await run({ measures: [COUNT], groupBy: [key] })
				const first = grouped.rows.find((row) => {
					const value = row[key]
					return (
						typeof value === 'object' && value !== null && value.key !== null
					)
				})
				const value = first?.[key]
				if (!first || typeof value !== 'object' || value === null)
					return undefined

				const filtered = await run({
					measures: [COUNT],
					filters: [{ dimension: key, op: 'in', values: [value.label] }]
				})
				const expected = Number(first[COUNT])
				const actual = filtered.totals[COUNT]
				return actual === expected
					? undefined
					: `filtering by the label "${value.label}" counts ${actual}, its group counts ${expected}`
			})
		}

		if (entry.filterable && entry.category === 'closed') {
			await check(`filter ${key} by value`, async () => {
				const [first] = Object.keys(
					entry.kind === 'enum' || entry.kind === 'computed' ? entry.values : {}
				)
				if (first === undefined) return 'lists no values'
				await run({
					measures: [COUNT],
					filters: [{ dimension: key, op: 'in', values: [first] }]
				})
				return undefined
			})
		}
	}

	// An empty tenant list is a scope that matches nothing, never a missing filter.
	for (const [name, tenant] of [
		['an empty tenant', emptyTenant],
		['an empty tenant list', []]
	] as const) {
		await check(`tenant isolation: ${name}`, async () => {
			// Rows without a tenant cannot be isolated; a scoped caller must be refused instead.
			if (!dataset.tenantColumn) {
				const refused = await run({ measures: [COUNT] }, tenant).then(
					() => false,
					(error: unknown) => isAnalyticsError(error, 'forbidden')
				)
				return refused
					? undefined
					: `${name} may query a dataset without a tenant column`
			}

			const measures = Object.keys(probe.measures)
			const leaked: [string, number | null][] = []
			for (let start = 0; start < measures.length; start += MAX_MEASURES) {
				const batch = measures.slice(start, start + MAX_MEASURES)
				const result = await run({ measures: batch }, tenant)
				leaked.push(
					...Object.entries(result.totals).filter(
						([, value]) => value !== 0 && value !== null
					)
				)
			}
			if (leaked.length > 0) {
				return `${name} sees ${leaked.map(([key, value]) => `${key}=${value}`).join(', ')}`
			}

			for (const [key, entry] of dimensions) {
				if (!entry.groupable) continue
				const grouped = await run({ measures: [COUNT], groupBy: [key] }, tenant)
				if (grouped.rows.length > 0)
					return `${name} sees ${grouped.rows.length} ${key} groups`
			}
			return undefined
		})
	}

	for (const time of Object.keys(dataset.time)) {
		await check(`day buckets of ${time} in ${timezone}`, async () => {
			const days = await run({
				measures: [COUNT],
				groupBy: [dayKey(time)],
				time,
				sort: { by: COUNT, direction: 'desc' }
			})

			for (const row of days.rows.slice(0, 5)) {
				const bucket = row[dayKey(time)]
				if (
					typeof bucket !== 'object' ||
					bucket === null ||
					typeof bucket.key !== 'string'
				)
					continue

				const day = await run({
					measures: [COUNT],
					time,
					period: { from: bucket.key, to: bucket.key }
				})
				if (day.totals[COUNT] !== row[COUNT]) {
					return `the ${bucket.key} bucket counts ${row[COUNT]}, the period ${bucket.key} counts ${day.totals[COUNT]}`
				}
			}
			return undefined
		})
	}

	// A day-grain field's days are its own: callers a day apart (Auckland and Honolulu) must
	// read the same rows for each date. A check in one timezone passes even when every day is
	// filed a day early, since its buckets and its periods shift alike.
	for (const [time, field] of Object.entries(dataset.time)) {
		if (field.grain !== 'day' || !days) continue
		const zones = ['Pacific/Auckland', 'Pacific/Honolulu'] as const
		await check(`days of ${time} in ${zones.join(' and ')}`, async () => {
			const [east, west] = await Promise.all(
				zones.map(async (zone) => {
					const result = await run(
						{
							measures: [COUNT],
							groupBy: [dayKey(time)],
							time,
							period: { from: days.from, to: days.to },
							limit: analytics.maxLimit
						},
						options.tenant,
						zone
					)
					return new Map(
						result.rows.map((row) => {
							const bucket = row[dayKey(time)]
							const key =
								typeof bucket === 'object' && bucket !== null
									? String(bucket.key)
									: String(bucket)
							return [key, row[COUNT]]
						})
					)
				})
			)
			for (const [day, count] of east ?? []) {
				if (west?.get(day) !== count) {
					return `${zones[0]} counts ${count} on ${day}, ${zones[1]} ${west?.get(day) ?? 0}`
				}
			}
			for (const [day, count] of west ?? []) {
				if (!east?.has(day)) {
					return `${zones[1]} counts ${count} on ${day}, ${zones[0]} 0`
				}
			}
			return undefined
		})
	}

	if (dataset.rollups && dataset.rollups.length > 0) {
		const rollupReport = await checkRollupParity(options)
		checks.push(...rollupReport.checks)
	}

	return { ok: checks.every((entry) => entry.ok), checks }
}

function numbersMatch(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (typeof a === 'number' && typeof b === 'number') {
		return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
	}
	return false
}

function compareProbeRows(
	baseRows: readonly ProbeRow[],
	rollupRows: readonly ProbeRow[],
	groupDims: readonly string[],
	measures: readonly string[]
): string | undefined {
	if (baseRows.length !== rollupRows.length) {
		return `row count mismatch: base returned ${baseRows.length}, rollup returned ${rollupRows.length}`
	}
	const keyOf = (row: ProbeRow) =>
		JSON.stringify(
			groupDims.map((d) => {
				const cell = row[d]
				return typeof cell === 'object' && cell !== null ? cell.key : cell
			})
		)
	const byKey = new Map<string, ProbeRow>()
	for (const row of baseRows) byKey.set(keyOf(row), row)

	for (const rRow of rollupRows) {
		const k = keyOf(rRow)
		const bRow = byKey.get(k)
		if (!bRow) return `rollup returned unexpected group ${k}`
		for (const m of measures) {
			if (!numbersMatch(bRow[m], rRow[m])) {
				return `group ${k} measure ${m}: base=${String(bRow[m])}, rollup=${String(rRow[m])}`
			}
		}
	}
	return undefined
}

function compareTotals(
	baseTotals: Record<string, number | null>,
	rollupTotals: Record<string, number | null>,
	measures: readonly string[]
): string | undefined {
	for (const m of measures) {
		if (!numbersMatch(baseTotals[m], rollupTotals[m])) {
			return `total ${m}: base=${String(baseTotals[m])}, rollup=${String(rollupTotals[m])}`
		}
	}
	return undefined
}

function defaultAlignedPeriodForGrain(
	grain: 'hour' | 'day' | 'week' | 'month',
	timezone: string,
	now: Date
): PeriodInput {
	const today = localDate(now, timezone)
	if (grain === 'month') {
		const monthStart = `${today.slice(0, 8)}01`
		const prevMonthEnd = addDays(monthStart, -1)
		const startYear = Number(prevMonthEnd.slice(0, 4)) - 1
		return {
			from: `${startYear}-${prevMonthEnd.slice(5, 7)}-01` as `${number}-${number}-${number}`,
			to: prevMonthEnd
		}
	}
	if (grain === 'week') {
		const thisMonday = addDays(today, -(isoWeekday(today) - 1))
		const lastSunday = addDays(thisMonday, -1)
		return {
			from: addDays(lastSunday, -7 * 52 + 1),
			to: lastSunday
		}
	}
	return { last: { days: 365 } }
}

/**
 * Verifies every declarative rollup attached to `options.dataset` matches the base table
 * across mapped measures, mapped dimensions, time buckets, and period comparisons.
 */
export async function checkRollupParity(
	options: ContractOptions
): Promise<ContractReport> {
	const { dataset } = options
	const rollups = dataset.rollups ?? []
	const checks: ContractCheck[] = []

	if (rollups.length === 0) {
		return { ok: true, checks }
	}

	const nowFn = options.now ?? (() => new Date())
	const at = nowFn()

	const check = (name: string, body: () => Promise<string | undefined>) =>
		addCheck(checks, name, body)

	for (const rollup of rollups) {
		const rollupTz =
			(await resolveRollupTimezone(rollup, options.tenant)) ??
			options.timezone ??
			'UTC'
		const queryTz = options.timezone ?? rollupTz
		const period =
			options.period ??
			defaultAlignedPeriodForGrain(rollup.time.grain, rollupTz, at)

		// Isolate this rollup on a copy of the dataset so we specifically test parity for `rollup`.
		const singleRollupDataset: AnyDataset = {
			...dataset,
			rollups: [rollup]
		}
		let lastRoutedRollup: string | undefined
		const analytics = createAnalytics({
			datasets: [singleRollupDataset],
			sources: { main: options.source },
			tenant: (ctx: { tenant: Tenant }) => ctx.tenant,
			authorizeField: () => true,
			timezone: () => queryTz,
			...(options.currency !== undefined && {
				currency: () => options.currency as CurrencyScope
			}),
			now: nowFn,
			onQuery: (event) => {
				if (event.outcome === 'success') lastRoutedRollup = event.rollup
			}
		})

		const mappedMeasures = Object.keys(rollup.measures)
		if (mappedMeasures.length === 0) continue

		const runPair = async (
			query: Record<string, unknown>,
			groupDims: readonly string[],
			measures: readonly string[],
			expectComparison = false
		): Promise<string | undefined> => {
			const input = {
				dataset: dataset.key,
				time: rollup.time.field,
				period,
				limit: 100,
				...query
			}
			lastRoutedRollup = undefined
			const rollupRes = (await analytics.query(
				input as never,
				{ tenant: options.tenant },
				{ useRollups: true }
			)) as unknown as ProbeResult
			if (lastRoutedRollup !== rollup.key) {
				return `query did not route to rollup "${rollup.key}" (routed to ${lastRoutedRollup ?? 'base table'})`
			}
			const baseRes = (await analytics.query(
				input as never,
				{ tenant: options.tenant },
				{ useRollups: false }
			)) as unknown as ProbeResult
			const differ = (
				base: NonNullable<ProbeResult['previous']>,
				routed: NonNullable<ProbeResult['previous']>
			) =>
				(base.totals && routed.totals
					? compareTotals(base.totals, routed.totals, measures)
					: undefined) ??
				(groupDims.length > 0
					? compareProbeRows(base.rows, routed.rows, groupDims, measures)
					: undefined)
			const current = differ(baseRes, rollupRes)
			if (current) return current
			if (expectComparison && baseRes.previous && rollupRes.previous) {
				const previous = differ(baseRes.previous, rollupRes.previous)
				if (previous) return `previous ${previous}`
			}
			return undefined
		}

		// 1. Ungrouped totals across all mapped measures (in chunks of MAX_MEASURES).
		for (let i = 0; i < mappedMeasures.length; i += MAX_MEASURES) {
			const batch = mappedMeasures.slice(i, i + MAX_MEASURES)
			await check(`rollup ${rollup.key}: totals (${batch.join(', ')})`, () =>
				runPair({ measures: batch }, [], batch)
			)
		}

		const firstBatch = mappedMeasures.slice(0, MAX_MEASURES)

		// 2. Grouped by each mapped dimension.
		for (const dimKey of Object.keys(rollup.dimensions)) {
			const dim = dataset.dimensions[dimKey]
			if (!dim?.groupable) continue
			await check(`rollup ${rollup.key}: group by ${dimKey}`, () =>
				runPair(
					{ measures: firstBatch, groupBy: [dimKey] },
					[dimKey],
					firstBatch
				)
			)
		}

		// 3. Grouped by a compatible timeBucket dimension if declared.
		for (const [dimKey, dim] of Object.entries<AnyDimension>(
			dataset.dimensions
		)) {
			if (
				dim.kind === 'timeBucket' &&
				dim.groupable &&
				dim.time === rollup.time.field &&
				grainNests(rollup.time.grain, dim.unit)
			) {
				await check(`rollup ${rollup.key}: timeBucket ${dimKey}`, () =>
					runPair(
						{ measures: firstBatch, groupBy: [dimKey] },
						[dimKey],
						firstBatch
					)
				)
				break
			}
		}

		// 4. Period comparison parity when previous period is also aligned.
		if (!('all' in period)) {
			const resolved = resolvePeriod(period, queryTz, at)
			const prev = comparisonPeriod(resolved, 'previousPeriod')
			if (
				isPeriodAlignedToGrain(resolved, rollup.time.grain, rollupTz) &&
				isPeriodAlignedToGrain(prev, rollup.time.grain, rollupTz)
			) {
				await check(`rollup ${rollup.key}: previousPeriod comparison`, () =>
					runPair(
						{ measures: firstBatch, compare: 'previousPeriod' },
						[],
						firstBatch,
						true
					)
				)
			}
		}
	}

	return { ok: checks.every((entry) => entry.ok), checks }
}

/** Runs `checkRollupParity` and throws with every failed check listed. */
export async function assertRollupParity(
	options: ContractOptions
): Promise<ContractReport> {
	return passOrThrow(
		await checkRollupParity(options),
		`Rollups on dataset ${options.dataset.key} break parity`
	)
}

/** Runs `checkDatasetContract` and throws with every failed check listed. */
export async function assertDatasetContract(
	options: ContractOptions
): Promise<ContractReport> {
	return passOrThrow(
		await checkDatasetContract(options),
		`Dataset ${options.dataset.key} breaks the contract`
	)
}

export type MetricContractOptions<
	Ctx,
	M extends readonly AnyMetric[] = readonly AnyMetric[]
> = {
	/** Anything with the registry's `metrics`, `keys` and `run`. */
	registry: Pick<MetricRegistry<M, Ctx>, 'metrics' | 'run'>
	/** A caller `canRun` allows every metric for, with seeded rows in its scope. */
	ctx: Ctx
	/** Defaults to the last 30 days. */
	period?: PeriodInput
}

/**
 * Runs every metric of a registry once, comparing with the previous period, and checks that
 * none fails, that each draws its own `kind`, and that a metric over a time range has a
 * previous period while a snapshot has none.
 */
export async function checkMetricContract<
	Ctx,
	M extends readonly AnyMetric[] = readonly AnyMetric[]
>(options: MetricContractOptions<Ctx, M>): Promise<ContractReport> {
	const { registry } = options
	const chunks = await Array.fromAsync(
		registry.run(
			{
				metrics: registry.metrics.map((metric) => ({
					key: metric.key as M[number]['key']
				})),
				period: options.period ?? { last: { days: 30 } },
				compareToPrevious: true
			},
			options.ctx
		)
	)
	const checks = registry.metrics.map((metric): ContractCheck => {
		const chunk = chunks.find((entry) => entry.key === metric.key)
		const name = `metric ${metric.key}`
		const fail = (message: string) => ({ name, ok: false, message })
		if (!chunk) return fail('gave no result')
		if (chunk.error !== undefined) return fail(`${chunk.code}: ${chunk.error}`)
		const { current, previous } = chunk.result
		if (current.kind !== metric.kind)
			return fail(`drew a ${current.kind}, not a ${metric.kind}`)
		const snapshot = metric.supportsTimeRange === false
		if (!snapshot && previous?.kind !== metric.kind)
			return fail('has no previous period of its kind')
		if (snapshot && previous)
			return fail('is a snapshot but has a previous period')
		return { name, ok: true, message: undefined }
	})

	return { ok: checks.every((entry) => entry.ok), checks }
}

/** Runs `checkMetricContract` and throws with every failed check listed. */
export async function assertMetricContract<
	Ctx,
	M extends readonly AnyMetric[] = readonly AnyMetric[]
>(options: MetricContractOptions<Ctx, M>): Promise<ContractReport> {
	return passOrThrow(
		await checkMetricContract(options),
		'The metrics break the contract'
	)
}
