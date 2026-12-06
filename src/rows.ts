/**
 * Sources whose rows come from a function instead of a database: an API (a CRM, a billing
 * system) or arrays in memory. The planned statement is evaluated here, in JavaScript: the
 * source loads the rows of each table the statement reads, then joins, filters, groups and
 * aggregates them the way the Postgres dialect's SQL would.
 *
 * Every query reads the rows it counts, so this suits thousands of records behind a cache, not
 * millions. Sync larger data to a database and define the dataset there.
 */
import type { AnalyticsSource, SourceExecuteOptions } from './analytics.js'
import {
	CompileError,
	type CompiledStatement,
	type Dialect,
	GROUPING_MASK_ALIAS,
	type JoinClause,
	type SelectStatement,
	collectJoins,
	decodeNumber
} from './compile.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type AggregateFn,
	type ColumnKey,
	type ColumnValueOf,
	type CompareOp,
	type DurationUnit,
	type ExprNode,
	type ParamValue,
	type SqlTypeOf,
	type TableRef,
	type TimeBucketUnit,
	type TimePartName,
	forEachChild,
	someNode,
	walk
} from './expr.js'
import { addDays, isoWeekday, localDate, localHour } from './period.js'
import { type Tenant, allTenants } from './plan.js'
import { type Shared, share } from './share.js'
import { didYouMeanSuffix } from './suggest.js'

type Row = Record<string, unknown>

/** Structural match for `ApiWrapperResponse<T>` from `hanzio/api-wrapper`. */
export type ApiResponseLike<T> = {
	readonly data: T
	readonly httpStatus: number
	readonly headers?: Readonly<Record<string, string>> | undefined
}

/** Structural match for `Result<T, E>` returned by `hanzio/api-wrapper`'s `api.safe.*`. */
export type SafeResultLike<T, E = unknown> =
	| { readonly ok: true; readonly data: T }
	| { readonly ok: false; readonly error: E }

/**
 * Structural match for `ActionCache` from `hanzio/api-wrapper` (`api.cache`).
 * Any synchronous `get`/`set`/`invalidate` cache works here.
 */
export type ActionCacheLike = {
	get<T>(key: string): T | undefined
	set<T>(key: string, value: T, options?: { ttlMs?: number }): void
	invalidate(key: string): void
	clear?(): void
}

/** Options for `collectPages`. */
export type CollectPagesOptions = {
	/** Aborts pagination between pages when signalled. */
	readonly signal?: AbortSignal | undefined
	/** Optional safety cap on total collected rows; throws when exceeded. */
	readonly maxRows?: number | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isApiResponse(value: unknown): value is ApiResponseLike<unknown> {
	return (
		isRecord(value) && 'data' in value && typeof value.httpStatus === 'number'
	)
}

function isSafeResult(value: unknown): value is SafeResultLike<unknown> {
	return (
		isRecord(value) &&
		typeof value.ok === 'boolean' &&
		(value.ok ? 'data' in value : 'error' in value)
	)
}

function isActionCache(value: unknown): value is ActionCacheLike {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		typeof (value as ActionCacheLike).get === 'function' &&
		typeof (value as ActionCacheLike).set === 'function' &&
		typeof (value as ActionCacheLike).invalidate === 'function'
	)
}

function unwrapValue(value: unknown): unknown {
	if (isSafeResult(value)) {
		if (!value.ok) throw value.error
		return isApiResponse(value.data) ? value.data.data : value.data
	}
	return isApiResponse(value) ? value.data : value
}

function unwrapTableRows(value: unknown, tableName: string): readonly Row[] {
	const unwrapped = unwrapValue(value)
	if (Array.isArray(unwrapped)) return unwrapped as readonly Row[]
	throw new Error(
		`Row loader for ${tableName} must return an array of rows or an API response containing an array`
	)
}

/**
 * Unwraps a response from `hanzio/api-wrapper` (`ApiWrapperResponse<T>` or a `Result` from
 * `api.safe.*`) and optionally projects its payload. A failed `Result` throws its original
 * error untouched so `ApiError` and `RequestAbortedError` metadata stays intact.
 *
 * ```ts
 * const users = await unwrap(api.listUsers({ signal }))
 * const orders = await unwrap(api.safe.listOrders({ signal }), (body) => body.items)
 * ```
 */
export function unwrap<T>(
	input:
		| Promise<SafeResultLike<ApiResponseLike<T>>>
		| SafeResultLike<ApiResponseLike<T>>
): Promise<T>
export function unwrap<T, R>(
	input:
		| Promise<SafeResultLike<ApiResponseLike<T>>>
		| SafeResultLike<ApiResponseLike<T>>,
	select: (data: T) => R
): Promise<R>
export function unwrap<T>(
	input: Promise<SafeResultLike<T>> | SafeResultLike<T>
): Promise<T>
export function unwrap<T, R>(
	input: Promise<SafeResultLike<T>> | SafeResultLike<T>,
	select: (data: T) => R
): Promise<R>
export function unwrap<T>(
	input: Promise<{ readonly data: T }> | { readonly data: T }
): Promise<T>
export function unwrap<T, R>(
	input: Promise<{ readonly data: T }> | { readonly data: T },
	select: (data: T) => R
): Promise<R>
export async function unwrap(
	input: unknown,
	select?: (data: unknown) => unknown
): Promise<unknown> {
	const resolved = await input
	let payload: unknown
	if (isSafeResult(resolved)) {
		if (!resolved.ok) throw resolved.error
		payload = isApiResponse(resolved.data) ? resolved.data.data : resolved.data
	} else if (isRecord(resolved) && 'data' in resolved) {
		payload = resolved.data
	} else {
		payload = resolved
	}
	return select ? select(payload) : payload
}

/**
 * Collects and flattens pages from an async or sync iterable, designed for `hanzio/api-wrapper`'s
 * `paginate(...)` helper. Auto-unwraps `ApiWrapperResponse<T[]>` and `api.safe.*` pages when
 * `select` is omitted.
 *
 * ```ts
 * const orders = await collectPages(
 *   paginate((cursor) => api.listOrders({ reqQuery: { cursor }, signal }), (res) => res.data.nextCursor),
 *   (res) => res.data.items,
 *   { signal }
 * )
 * ```
 */
export function collectPages<T>(
	pages:
		| AsyncIterable<
				| readonly T[]
				| ApiResponseLike<readonly T[]>
				| SafeResultLike<ApiResponseLike<readonly T[]>>
				| SafeResultLike<readonly T[]>
		  >
		| Iterable<
				| readonly T[]
				| ApiResponseLike<readonly T[]>
				| SafeResultLike<ApiResponseLike<readonly T[]>>
				| SafeResultLike<readonly T[]>
		  >,
	options?: CollectPagesOptions
): Promise<T[]>
export function collectPages<Page, T>(
	pages: AsyncIterable<Page> | Iterable<Page>,
	select: (page: Page) => readonly T[] | Promise<readonly T[]>,
	options?: CollectPagesOptions
): Promise<T[]>
export async function collectPages(
	pages: AsyncIterable<unknown> | Iterable<unknown>,
	selectOrOptions?:
		| ((page: unknown) => readonly unknown[] | Promise<readonly unknown[]>)
		| CollectPagesOptions,
	maybeOptions?: CollectPagesOptions
): Promise<unknown[]> {
	const select =
		typeof selectOrOptions === 'function' ? selectOrOptions : undefined
	const options =
		typeof selectOrOptions === 'function' ? maybeOptions : selectOrOptions
	const signal = options?.signal
	const maxRows = options?.maxRows
	signal?.throwIfAborted()

	const rows: unknown[] = []
	for await (const page of pages) {
		signal?.throwIfAborted()
		const items = select ? await select(page) : unwrapValue(page)
		if (!Array.isArray(items)) {
			throw new Error(
				'collectPages expected each page to yield an array or an API response containing an array'
			)
		}
		for (let i = 0; i < items.length; i++) {
			rows.push(items[i])
			if (maxRows !== undefined && rows.length > maxRows) {
				throw new Error(`collectPages exceeded maxRows (${maxRows})`)
			}
		}
		signal?.throwIfAborted()
	}
	return rows
}

/** A plain value a filter compares a column with. */
export type RowFilterValue = string | number | boolean | Date

/**
 * A condition on one column that every row the statement counts must meet. The source applies
 * every condition again to the rows it gets, so a loader may use the ones its API can express
 * and ignore the rest.
 */
export type RowFilter =
	| {
			column: string
			op: '=' | '<>' | '>' | '>=' | '<' | '<='
			value: RowFilterValue
	  }
	| { column: string; op: 'in' | 'notIn'; values: readonly RowFilterValue[] }
	| { column: string; op: 'isNull' | 'isNotNull' }

type RowFilterFor<Col extends string, V> = [SqlTypeOf<V>] extends [never]
	? never
	:
			| {
					column: Col
					op: '=' | '<>' | '>' | '>=' | '<' | '<='
					value: NonNullable<ColumnValueOf<V>>
			  }
			| {
					column: Col
					op: 'in' | 'notIn'
					values: readonly NonNullable<ColumnValueOf<V>>[]
			  }
			| { column: Col; op: 'isNull' | 'isNotNull' }

/** A `RowFilter` narrowed to the SQL-typed columns of `Row` (or untyped `RowFilter` for `Row`). */
export type TypedRowFilter<Row> = [string] extends [keyof Row & string]
	? RowFilter
	: {
			[Col in ColumnKey<Row>]: RowFilterFor<Col, Row[Col]>
		}[ColumnKey<Row>]

type FilterCol<Row> = [string] extends [keyof Row & string]
	? string
	: ColumnKey<Row>

type FilterValueFor<Row, Col extends string> = [string] extends [
	keyof Row & string
]
	? RowFilterValue
	: Col extends keyof Row
		? NonNullable<ColumnValueOf<Row[Col]>>
		: RowFilterValue

type TypedRowFilterForCol<Row, Col extends string> = [string] extends [
	keyof Row & string
]
	? RowFilter
	: Col extends keyof Row
		? RowFilterFor<Col, Row[Col]>
		: never

/** Resolved lower and upper bounds on one column extracted from `filters`. */
export type RowRangeFilter<V = RowFilterValue> = {
	readonly from?: V | undefined
	readonly to?: V | undefined
	readonly fromInclusive?: boolean | undefined
	readonly toInclusive?: boolean | undefined
}

/** Ergonomic typed accessors over `request.filters`. */
export type RowFilterHelper<Row = Record<string, unknown>> = {
	/** Exact `column = value` (or single-element `IN`) value, if present. */
	eq<Col extends FilterCol<Row>>(
		column: Col
	): FilterValueFor<Row, Col> | undefined
	/** Values of `column IN (...)` (or `[value]` for `column = value`), intersected if repeated. */
	in<Col extends FilterCol<Row>>(
		column: Col
	): readonly FilterValueFor<Row, Col>[] | undefined
	/** Tightest lower (`>`, `>=`) and upper (`<`, `<=`) bounds on `column`, if any. */
	range<Col extends FilterCol<Row>>(
		column: Col
	): RowRangeFilter<FilterValueFor<Row, Col>> | undefined
	/** Every filter targeting `column`. */
	all<Col extends FilterCol<Row>>(
		column: Col
	): readonly TypedRowFilterForCol<Row, Col>[]
}

/** Context passed to `rowSource({ client })` when resolving a per-tenant API client. */
export type ClientContext = {
	readonly tenant: Tenant | undefined
	readonly signal?: AbortSignal | undefined
}

/** Context passed to shared endpoint loaders in `rowSource({ resources })`. */
export type ResourceContext<Client = undefined> = {
	/** Resolved tenant scope from `analytics` (may be undefined on direct `execute` calls). */
	readonly tenant: Tenant | undefined
	/** Shared or per-tenant client configured via `rowSource({ client })`. */
	readonly client: Client
	/** Loads another named resource from this source, deduplicated and cached. */
	readonly resource: <T = unknown>(name: string, params?: unknown) => Promise<T>
	/** Aborts when nobody waits for the resource any more. */
	readonly signal?: AbortSignal | undefined
}

type ResourceFn<Client> = (
	ctx: ResourceContext<Client>,
	params: never
) => unknown

/** Detailed configuration for one shared resource in `rowSource({ resources })`. */
export type ResourceConfig<Client = undefined> = {
	readonly load: ResourceFn<Client>
	/** Override the source's `ttlMs` (`0` disables TTL caching, keeping per-batch dedup). */
	readonly ttlMs?: number | undefined
	/** `'tenant'` (default) partitions by tenant; `'global'` shares across all tenants. */
	readonly scope?: 'tenant' | 'global' | undefined
}

/** One entry in `rowSource({ resources })`: a loader function or a `ResourceConfig`. */
export type ResourceEntry<Client = undefined> =
	| ResourceFn<Client>
	| ResourceConfig<Client>

type UnwrapResourceValue<V> =
	Awaited<V> extends SafeResultLike<infer D>
		? D extends ApiResponseLike<infer Inner>
			? Inner
			: D
		: Awaited<V> extends ApiResponseLike<infer Inner>
			? Inner
			: Awaited<V>

type ResourcesInput<Resources extends Record<string, unknown>, Client> = {
	readonly [K in keyof Resources]: Resources[K] &
		(
			| ((ctx: ResourceContext<NoInfer<Client>>, params: never) => unknown)
			| {
					readonly load: (
						ctx: ResourceContext<NoInfer<Client>>,
						params: never
					) => unknown
					readonly ttlMs?: number | undefined
					readonly scope?: 'tenant' | 'global' | undefined
			  }
		)
}

/** The loader of a resource entry: the function itself or its `load`. */
type LoaderOf<E> = E extends { readonly load: infer L } ? L : E

/** What resource entry `E` gives: its loader's value, or `E` itself for a map of values. */
type ResourceValueOf<E> =
	LoaderOf<E> extends (...args: never[]) => infer V
		? UnwrapResourceValue<V>
		: UnwrapResourceValue<E>

/** The params `resource(name, params)` passes to entry `E`'s loader, as a tuple. */
type ResourceParamsOf<E> =
	LoaderOf<E> extends (ctx: never, ...params: infer P) => unknown
		? P
		: [params?: unknown]

/**
 * Typed accessor for shared resources declared on `rowSource({ resources })`: the names it
 * declares, the params each loader takes, and what each gives.
 */
export type ResourceGetter<Resources extends Record<string, unknown>> = [
	string
] extends [keyof Resources & string]
	? (name: never) => Promise<never>
	: <K extends keyof Resources & string>(
			name: K,
			...params: ResourceParamsOf<Resources[K]>
		) => Promise<ResourceValueOf<Resources[K]>>

/** What a statement needs from one table. */
export type RowRequest<
	Client = unknown,
	Resources extends Record<string, unknown> = Record<string, unknown>
> = {
	/** The table's name, as given to `table()`. */
	table: string
	/** The columns the statement reads; every row must hold them under these names. */
	columns: readonly string[]
	/**
	 * Conditions the rows must meet, for the API to narrow what it returns: the tenant, the
	 * period and plain filters for a dataset's own table, the keys of the rows that refer to it
	 * for a joined one. Returning more rows than these allow is slower, never wrong.
	 */
	filters: readonly RowFilter[]
	/** Ergonomic typed accessors over `filters` (`eq`, `in`, `range`, `all`). */
	filter: RowFilterHelper<Row>
	/** Resolved tenant scope from `analytics` (available on root, joined and EXISTS tables). */
	tenant: Tenant | undefined
	/** Shared or per-tenant API client configured via `rowSource({ client })`. */
	client: Client
	/** Loads a shared endpoint from `rowSource({ resources })`, deduplicated and cached. */
	resource: ResourceGetter<Resources>
	/** Aborts when nobody waits for the rows any more. */
	signal?: AbortSignal | undefined
}

/** What a statement needs from one typed table `Name` with row shape `Row`. */
export type TableRowRequest<
	Name extends string = string,
	Row = Record<string, unknown>,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>
> = {
	table: Name
	columns: readonly ([string] extends [keyof Row & string]
		? string
		: ColumnKey<Row>)[]
	filters: readonly TypedRowFilter<Row>[]
	filter: RowFilterHelper<Row>
	tenant: Tenant | undefined
	client: Client
	resource: ResourceGetter<Resources>
	signal?: AbortSignal | undefined
}

/** Request subset passed to a table's custom `key(request)` function. */
export type TableKeyRequest<
	Name extends string = string,
	Row = Record<string, unknown>
> = {
	readonly table: Name
	readonly columns: readonly ([string] extends [keyof Row & string]
		? string
		: ColumnKey<Row>)[]
	readonly filters: readonly TypedRowFilter<Row>[]
	readonly filter: RowFilterHelper<Row>
	readonly tenant: Tenant | undefined
}

/** Discriminated request union across every table in `Tables`. */
export type RowRequestFor<
	Tables extends Record<string, object> = Record<string, Row>,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>
> = [string] extends [keyof Tables & string]
	? RowRequest<Client, Resources>
	: {
			[Name in keyof Tables & string]: TableRowRequest<
				Name,
				Tables[Name],
				Client,
				Resources
			>
		}[keyof Tables & string]

type LoadedRow<Row> = [string] extends [keyof Row & string]
	? Record<string, unknown>
	: Partial<Row>

type TableLoaderResult<Row> =
	| readonly LoadedRow<Row>[]
	| ApiResponseLike<readonly LoadedRow<Row>[]>
	| SafeResultLike<ApiResponseLike<readonly LoadedRow<Row>[]>>
	| SafeResultLike<readonly LoadedRow<Row>[]>

type TableLoaderFn<
	Name extends string,
	Row,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>
> = (
	request: TableRowRequest<Name, Row, Client, Resources>
) => TableLoaderResult<Row> | Promise<TableLoaderResult<Row>>

/** Detailed per-table configuration for `rowSource({ tables })`. */
export type TableLoaderConfig<
	Name extends string,
	Row,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>
> = {
	readonly load: TableLoaderFn<Name, Row, Client, Resources>
	/**
	 * Controls cache deduplication for this table:
	 * - `'all'`: ignores statement filters when caching (joins with different `id IN [...]` and
	 *   client-side filters share one API call within the scope).
	 * - `(request) => value`: derives the cache key from only the filters your API actually uses.
	 * - omitted: caches by normalized statement filters (still reuses an unfiltered load).
	 */
	readonly key?:
		| 'all'
		| ((request: TableKeyRequest<Name, Row>) => unknown)
		| undefined
	/**
	 * Timestamp column used for API date-range filtering (e.g. `'createdAt'`). Enables automatic
	 * superset cache reuse and microtask interval coalescing for overlapping/adjacent ranges.
	 */
	readonly rangeColumn?:
		| ([string] extends [keyof Row & string] ? string : ColumnKey<Row>)
		| undefined
	/** Override the source's `ttlMs` (`0` disables TTL caching, keeping per-batch dedup). */
	readonly ttlMs?: number | undefined
	/** `'tenant'` (default) partitions by tenant; `'global'` shares across all tenants. */
	readonly scope?: 'tenant' | 'global' | undefined
}

type TableEntry<
	Name extends string,
	Row,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>
> =
	| TableLoaderFn<Name, Row, Client, Resources>
	| TableLoaderConfig<Name, Row, Client, Resources>

type SchemaTableLike = { readonly row: object }

type SchemaTables<Schema extends Record<string, SchemaTableLike>> = {
	[K in keyof Schema]: Schema[K]['row']
}

type ClientOption<Client> =
	| ((ctx: ClientContext) => Client | Promise<Client>)
	| (Client & { readonly call?: never })

type SharedRowSourceOptions<
	Client,
	Resources extends Record<string, unknown>,
	ClientProp = ClientOption<Client>
> = {
	/**
	 * Shared API client (e.g. from `hanzio/api-wrapper`'s `createApiWrapper`) or a per-tenant
	 * factory memoized per `(batch, tenant)`.
	 */
	readonly client?: ClientProp | undefined
	/**
	 * Shared endpoint loaders (e.g. `users`, `plans`) that multiple tables, datasets and
	 * dashboard widgets can combine without hitting the same endpoint more than once.
	 */
	readonly resources?: ResourcesInput<Resources, Client> | undefined
	/**
	 * Cross-request cache TTL in milliseconds for resources and tables (`0` disables cross-request
	 * caching while keeping per-batch and in-flight deduplication).
	 */
	readonly ttlMs?: number | undefined
	/**
	 * Optional external cache such as `hanzio/api-wrapper`'s `api.cache` (or a per-tenant
	 * selector `({ client, tenant }) => client.cache`). Keys are namespaced by tenant and entry.
	 */
	readonly cache?:
		| ActionCacheLike
		| ((ctx: {
				readonly client: NoInfer<Client>
				readonly tenant: Tenant | undefined
		  }) => ActionCacheLike | undefined)
		| undefined
	/** Maximum entries retained in the built-in TTL cache (defaults to 1000). */
	readonly maxCacheEntries?: number | undefined
	/** Clock used for built-in TTL expiry (defaults to `Date.now`; override in tests). */
	readonly now?: (() => number) | undefined
}

type TablesMapFor<
	Tables extends Record<string, object>,
	Client,
	Resources extends Record<string, unknown>
> = [string] extends [keyof Tables & string]
	? Readonly<
			Record<
				string,
				TableEntry<string, Row, NoInfer<Client>, NoInfer<Resources>>
			>
		>
	: {
			readonly [Name in keyof Tables & string]: TableEntry<
				Name,
				Tables[Name],
				NoInfer<Client>,
				NoInfer<Resources>
			>
		}

type SchemaTablesMap<
	Schema extends Record<string, SchemaTableLike>,
	Client,
	Resources extends Record<string, unknown>
> = {
	readonly [Name in keyof Schema & string]: TableEntry<
		Name,
		Schema[Name]['row'],
		NoInfer<Client>,
		NoInfer<Resources>
	>
}

export type RowSourceOptions<
	Tables extends Record<string, object> = Record<string, Row>,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, never>,
	ClientProp = ClientOption<Client>,
	TablesProp = TablesMapFor<Tables, Client, Resources>
> = SharedRowSourceOptions<Client, Resources, ClientProp> &
	(
		| {
				/**
				 * The rows of `request.table`. Timestamps may be `Date`s, ISO strings or epoch
				 * milliseconds, numbers may be numeric strings and booleans `'true'` or `'false'`.
				 * Auto-unwraps `hanzio/api-wrapper` responses and `api.safe.*` results.
				 */
				readonly load: (
					request: RowRequestFor<Tables, NoInfer<Client>, NoInfer<Resources>>
				) =>
					| TableLoaderResult<Tables[keyof Tables]>
					| Promise<TableLoaderResult<Tables[keyof Tables]>>
				readonly tables?: undefined
		  }
		| {
				/**
				 * Per-table loaders or configs, each receiving typed `columns`, `filters`, `filter`,
				 * `tenant`, `client` and `resource`.
				 */
				readonly tables: TablesProp
				readonly load?: undefined
		  }
	)

/** Filter selecting which cached entries `rowSource.invalidate` should evict. */
export type RowSourceInvalidateTarget = {
	/** Invalidate this resource and any tables or derived resources that depended on it. */
	readonly resource?: string | undefined
	/** Invalidate cached rows for this table. */
	readonly table?: string | undefined
	/** Limit invalidation to one tenant scope (omit to invalidate across every tenant). */
	readonly tenant?: Tenant | undefined
}

/** An `AnalyticsSource` backed by JS loaders with cache invalidation controls. */
export type RowSource = AnalyticsSource & {
	/**
	 * Invalidates cached resources and/or tables (including transitive table dependents when a
	 * resource is invalidated, and tracked keys in an external `ActionCacheLike`).
	 */
	invalidate(target?: RowSourceInvalidateTarget): void
	/** Clears all cached resources and tables owned by this source. */
	clear(): void
}

/** Carries the planned statement from `compile` to `execute`; survives a spread, not JSON. */
const PLANNED = Symbol('measurr.planned')
/** Sentinel stored in external `ActionCacheLike` when a resource legitimately returns `undefined`. */
const CACHED_UNDEFINED = Symbol('measurr.rows.undefined')
const DEFAULT_MAX_CACHE_ENTRIES = 1000
const MAX_RANGES_PER_BUCKET = 16
const MAX_INVALIDATION_HISTORY = 256

const DIGITS_ONLY = /^\d+$/
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i
const DURATION_DIVISOR_MS: Record<DurationUnit, number> = {
	seconds: 1000,
	minutes: 60_000,
	hours: 3_600_000,
	days: 86_400_000
}

/** Compiles a SQL LIKE pattern (`%`, `_`, `\` escape) once per statement. */
function compileLikeRegex(pattern: string, caseInsensitive: boolean): RegExp {
	let source = '^'
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i] as string
		if (ch === '\\' && i + 1 < pattern.length) {
			const next = pattern[++i] as string
			source += next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		} else if (ch === '%') {
			source += '.*'
		} else if (ch === '_') {
			source += '.'
		} else {
			source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		}
	}
	source += '$'
	return new RegExp(source, caseInsensitive ? 'is' : 's')
}
const FLIPPED_OP: Record<CompareOp, CompareOp> = {
	'=': '=',
	'<>': '<>',
	'>': '<',
	'>=': '<=',
	'<': '>',
	'<=': '>='
}

function tenantScopeKey(tenant: Tenant | undefined): string {
	if (tenant === undefined) return 'none'
	if (tenant === allTenants) return 'all'
	if (Array.isArray(tenant)) {
		return `list:${JSON.stringify([...new Set(tenant.map((id) => JSON.stringify(id)))].sort())}`
	}
	return `id:${JSON.stringify(tenant)}`
}

function stableSerialize(value: unknown): string {
	if (value === undefined) return 'undefined'
	if (value === null) return 'null'
	if (typeof value === 'string') return JSON.stringify(value)
	if (typeof value === 'number') {
		return Number.isNaN(value) ? 'NaN' : String(value)
	}
	if (typeof value === 'boolean') return value ? 'true' : 'false'
	if (typeof value === 'bigint') return `bigint:${value.toString()}`
	if (value instanceof Date) return `date:${value.getTime()}`
	if (Array.isArray(value)) {
		return `[${value.map(stableSerialize).join(',')}]`
	}
	if (typeof value === 'object') {
		const record = value as Record<string, unknown>
		const keys = Object.keys(record).sort()
		const parts: string[] = []
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i] as string
			const entry = record[key]
			if (entry !== undefined) {
				parts.push(`${JSON.stringify(key)}:${stableSerialize(entry)}`)
			}
		}
		return `{${parts.join(',')}}`
	}
	return String(value)
}

function canonicalFilterKey(filter: RowFilter): string {
	if ('values' in filter) {
		const values = [...new Set(filter.values.map(stableSerialize))].sort()
		return `${JSON.stringify(filter.column)}:${filter.op}:[${values.join(',')}]`
	}
	if ('value' in filter) {
		return `${JSON.stringify(filter.column)}:${filter.op}:${stableSerialize(filter.value)}`
	}
	return `${JSON.stringify(filter.column)}:${filter.op}`
}

function canonicalFiltersKey(filters: readonly RowFilter[]): string {
	if (filters.length === 0) return '[]'
	const parts = filters.map(canonicalFilterKey).sort()
	return `[${parts.join(',')}]`
}

function createFilterHelper(filters: readonly RowFilter[]): RowFilterHelper {
	return {
		eq(column) {
			let found: RowFilterValue | undefined
			let foundKey: string | undefined
			for (let i = 0; i < filters.length; i++) {
				const f = filters[i]
				if (!f || f.column !== column) continue
				if (f.op === '=') {
					const k = stableSerialize(f.value)
					if (foundKey !== undefined && foundKey !== k) return undefined
					found = f.value
					foundKey = k
				}
			}
			if (found !== undefined) return found
			for (let i = 0; i < filters.length; i++) {
				const f = filters[i]
				if (!f || f.column !== column || f.op !== 'in') continue
				if (f.values.length === 1) {
					const value = f.values[0]
					if (value === undefined) continue
					const k = stableSerialize(value)
					if (foundKey !== undefined && foundKey !== k) return undefined
					found = value
					foundKey = k
				}
			}
			return found
		},
		in(column) {
			let current: Map<string, RowFilterValue> | null = null
			for (let i = 0; i < filters.length; i++) {
				const f = filters[i]
				if (!f || f.column !== column) continue
				let nextList: readonly RowFilterValue[] | null = null
				if (f.op === '=') nextList = [f.value]
				else if (f.op === 'in') nextList = f.values
				if (!nextList) continue
				const nextMap = new Map<string, RowFilterValue>()
				for (let j = 0; j < nextList.length; j++) {
					const v = nextList[j]
					if (v !== undefined) nextMap.set(stableSerialize(v), v)
				}
				if (current === null) {
					current = nextMap
				} else {
					for (const key of current.keys()) {
						if (!nextMap.has(key)) current.delete(key)
					}
				}
			}
			return current === null ? undefined : [...current.values()]
		},
		range(column) {
			let from: RowFilterValue | undefined
			let fromInclusive: boolean | undefined
			let to: RowFilterValue | undefined
			let toInclusive: boolean | undefined
			for (let i = 0; i < filters.length; i++) {
				const f = filters[i]
				if (!f || f.column !== column) continue
				if (f.op === '>' || f.op === '>=') {
					const inc = f.op === '>='
					if (from === undefined) {
						from = f.value
						fromInclusive = inc
					} else {
						const cmp = compare(f.value, from)
						if (cmp !== null && (cmp > 0 || (cmp === 0 && !inc))) {
							from = f.value
							fromInclusive = inc
						}
					}
				} else if (f.op === '<' || f.op === '<=') {
					const inc = f.op === '<='
					if (to === undefined) {
						to = f.value
						toInclusive = inc
					} else {
						const cmp = compare(f.value, to)
						if (cmp !== null && (cmp < 0 || (cmp === 0 && !inc))) {
							to = f.value
							toInclusive = inc
						}
					}
				}
			}
			if (from === undefined && to === undefined) return undefined
			return {
				...(from !== undefined && { from, fromInclusive }),
				...(to !== undefined && { to, toInclusive })
			}
		},
		all(column) {
			return filters.filter((f) => f.column === column)
		}
	}
}

type RangeInterval = {
	readonly fromMs: number
	readonly fromInclusive: boolean
	readonly fromValue: RowFilterValue | undefined
	readonly toMs: number
	readonly toInclusive: boolean
	readonly toValue: RowFilterValue | undefined
}

type ExtractedRange =
	| { readonly empty: true }
	| ({
			readonly empty: false
			readonly otherFilters: readonly RowFilter[]
	  } & RangeInterval)

function extractRangeInterval(
	filters: readonly RowFilter[],
	rangeColumn: string
): ExtractedRange | null {
	const otherFilters: RowFilter[] = []
	let fromMs = Number.NEGATIVE_INFINITY
	let fromInclusive = true
	let fromValue: RowFilterValue | undefined
	let toMs = Number.POSITIVE_INFINITY
	let toInclusive = true
	let toValue: RowFilterValue | undefined

	for (let i = 0; i < filters.length; i++) {
		const f = filters[i]
		if (!f) continue
		if (
			f.column !== rangeColumn ||
			(f.op !== '=' &&
				f.op !== '>' &&
				f.op !== '>=' &&
				f.op !== '<' &&
				f.op !== '<=')
		) {
			otherFilters.push(f)
			continue
		}
		const instant = toInstant(f.value)
		if (!instant) return null
		const ms = instant.getTime()
		if (f.op === '>' || f.op === '>=' || f.op === '=') {
			const inc = f.op !== '>'
			if (ms > fromMs || (ms === fromMs && !inc)) {
				fromMs = ms
				fromInclusive = inc
				fromValue = f.value
			}
		}
		if (f.op === '<' || f.op === '<=' || f.op === '=') {
			const inc = f.op !== '<'
			if (ms < toMs || (ms === toMs && !inc)) {
				toMs = ms
				toInclusive = inc
				toValue = f.value
			}
		}
	}

	if (fromMs > toMs || (fromMs === toMs && (!fromInclusive || !toInclusive))) {
		return { empty: true }
	}
	return {
		empty: false,
		otherFilters,
		fromMs,
		fromInclusive,
		fromValue,
		toMs,
		toInclusive,
		toValue
	}
}

function intervalCovers(sup: RangeInterval, sub: RangeInterval): boolean {
	const coversFrom =
		sup.fromMs < sub.fromMs ||
		(sup.fromMs === sub.fromMs && (sup.fromInclusive || !sub.fromInclusive))
	const coversTo =
		sup.toMs > sub.toMs ||
		(sup.toMs === sub.toMs && (sup.toInclusive || !sub.toInclusive))
	return coversFrom && coversTo
}

function intervalsTouchOrOverlap(
	left: RangeInterval,
	right: RangeInterval
): boolean {
	return (
		right.fromMs < left.toMs ||
		(right.fromMs === left.toMs && (left.toInclusive || right.fromInclusive))
	)
}

function widenInterval(a: RangeInterval, b: RangeInterval): RangeInterval {
	let fromMs = a.fromMs
	let fromInclusive = a.fromInclusive
	let fromValue = a.fromValue
	if (b.fromMs < fromMs) {
		fromMs = b.fromMs
		fromInclusive = b.fromInclusive
		fromValue = b.fromValue
	} else if (b.fromMs === fromMs && b.fromInclusive && !fromInclusive) {
		fromInclusive = true
		fromValue = b.fromValue
	}

	let toMs = a.toMs
	let toInclusive = a.toInclusive
	let toValue = a.toValue
	if (b.toMs > toMs) {
		toMs = b.toMs
		toInclusive = b.toInclusive
		toValue = b.toValue
	} else if (b.toMs === toMs && b.toInclusive && !toInclusive) {
		toInclusive = true
		toValue = b.toValue
	}

	return { fromMs, fromInclusive, fromValue, toMs, toInclusive, toValue }
}

function buildRangeFilters(
	otherFilters: readonly RowFilter[],
	rangeColumn: string,
	interval: RangeInterval
): RowFilter[] {
	const filters = [...otherFilters]
	if (Number.isFinite(interval.fromMs) && interval.fromValue !== undefined) {
		filters.push({
			column: rangeColumn,
			op: interval.fromInclusive ? '>=' : '>',
			value: interval.fromValue
		})
	}
	if (Number.isFinite(interval.toMs) && interval.toValue !== undefined) {
		filters.push({
			column: rangeColumn,
			op: interval.toInclusive ? '<=' : '<',
			value: interval.toValue
		})
	}
	return filters
}

function rangeIntervalKey(interval: RangeInterval): string {
	return `${interval.fromInclusive ? '[' : '('}${interval.fromMs},${interval.toMs}${interval.toInclusive ? ']' : ')'}`
}

function rowsCoverColumns(
	rows: readonly Row[],
	loadedColumns: ReadonlySet<string> | null,
	requestedColumns: readonly string[]
): boolean {
	if (loadedColumns === null || rows.length === 0) return true
	for (let i = 0; i < requestedColumns.length; i++) {
		const col = requestedColumns[i] as string
		if (loadedColumns.has(col)) continue
		let found = false
		for (let r = 0; r < rows.length; r++) {
			const row = rows[r]
			if (row && Object.hasOwn(row, col)) {
				found = true
				break
			}
		}
		if (!found) return false
	}
	return true
}

type CacheMeta = {
	readonly kind: 'resource' | 'table'
	readonly name: string
	readonly tenantKey: string
	readonly resourceDeps: ReadonlySet<string>
}

type InternalCacheEntry = CacheMeta & {
	readonly value: unknown
	readonly expiresAt: number
	readonly loadedColumns: ReadonlySet<string> | null
}

type ExternalKeyEntry = CacheMeta & {
	readonly cache: ActionCacheLike
	readonly loadedColumns: ReadonlySet<string> | null
}

type BatchCacheEntry = CacheMeta & {
	readonly value: unknown
	readonly createdSeq: number
	readonly loadedColumns: ReadonlySet<string> | null
}

type RangeCacheEntry = CacheMeta &
	RangeInterval & {
		readonly rows: readonly Row[]
		readonly expiresAt: number
		readonly createdSeq: number
		readonly externalCache?: ActionCacheLike | undefined
		readonly externalKey?: string | undefined
	}

type InFlightRangeEntry = RangeInterval & {
	readonly key: string
	readonly bucketKey: string
	readonly start: (signal: AbortSignal | undefined) => Promise<readonly Row[]>
	readonly resourceDeps: Set<string>
}

type PendingRangeCaller = {
	readonly interval: RangeInterval
	readonly columns: readonly string[]
	readonly signal: AbortSignal | undefined
	readonly resolve: (rows: readonly Row[]) => void
	readonly reject: (error: unknown) => void
}

type PendingRangeBucket = {
	readonly batch: object
	readonly batchId: number
	readonly bypassCache: boolean
	readonly tenant: Tenant | undefined
	readonly tenantKey: string
	readonly table: string
	readonly rangeColumn: string
	readonly baseKey: string
	otherFilters: readonly RowFilter[]
	readonly ttlMs: number | undefined
	readonly loadRaw: (
		request: RowRequest<unknown, Record<string, unknown>>,
		resourceDeps: Set<string>
	) => Promise<readonly Row[]>
	readonly callers: PendingRangeCaller[]
}

type BatchState = {
	readonly id: number
	readonly entries: Map<string, BatchCacheEntry>
	readonly ranges: Map<string, RangeCacheEntry[]>
	readonly clients: Map<string, unknown>
	readonly clientsInFlight: Map<string, Shared<unknown>>
}

type InvalidationEvent = {
	readonly seq: number
	readonly matches: (meta: CacheMeta) => boolean
}

type LoadExecution = {
	readonly signal?: AbortSignal | undefined
	readonly tenant?: Tenant | undefined
	readonly batch: object
	readonly bypassCache: boolean
}

type RawTableRequest = {
	readonly table: string
	readonly columns: readonly string[]
	readonly filters: readonly RowFilter[]
}

function createTargetMatcher(
	target?: RowSourceInvalidateTarget
): (meta: CacheMeta) => boolean {
	if (
		!target ||
		(target.resource === undefined &&
			target.table === undefined &&
			target.tenant === undefined)
	) {
		return () => true
	}
	const wantTenant =
		target.tenant !== undefined ? tenantScopeKey(target.tenant) : undefined
	return (meta) => {
		if (wantTenant !== undefined && meta.tenantKey !== wantTenant) return false
		if (target.resource === undefined && target.table === undefined) return true
		const hitResource =
			target.resource !== undefined &&
			((meta.kind === 'resource' && meta.name === target.resource) ||
				meta.resourceDeps.has(target.resource))
		const hitTable =
			target.table !== undefined &&
			meta.kind === 'table' &&
			meta.name === target.table
		return hitResource || hitTable
	}
}

/**
 * A source whose rows come from API endpoints or functions instead of a database. Use it as
 * any other source in `createAnalytics({ sources })`.
 *
 * Supports shared `resources` (deduplicated in-flight, cached per dashboard batch, and
 * optionally TTL-cached), per-tenant `client` factories, `hanzio/api-wrapper` auto-unwrapping
 * and `api.cache` interop, custom table cache `key`s, and `rangeColumn` superset reuse.
 *
 * A dataset's tenant, scope and period reach loaders as `filters` (and the typed `filter`
 * helper), and are applied again to what they return: rows must carry the tenant column, and
 * a loader that ignores a filter can make a query slower but cannot widen it.
 */
export function rowSource<
	Schema extends Record<string, SchemaTableLike>,
	Client,
	Resources extends Record<string, unknown>
>(
	options: RowSourceOptions<
		SchemaTables<Schema>,
		Client,
		Resources,
		(ctx: ClientContext) => Client | Promise<Client>,
		SchemaTablesMap<Schema, Client, Resources>
	> & {
		readonly schema: Schema
		readonly client: (ctx: ClientContext) => Client | Promise<Client>
	}
): RowSource
export function rowSource<
	Schema extends Record<string, SchemaTableLike>,
	Client,
	Resources extends Record<string, unknown>
>(
	options: RowSourceOptions<
		SchemaTables<Schema>,
		Client,
		Resources,
		ClientOption<Client>,
		SchemaTablesMap<Schema, Client, Resources>
	> & {
		readonly schema: Schema
	}
): RowSource
export function rowSource<Client, Resources extends Record<string, unknown>>(
	options: RowSourceOptions<
		Record<string, Row>,
		Client,
		Resources,
		(ctx: ClientContext) => Client | Promise<Client>
	> & {
		readonly schema?: undefined
		readonly client: (ctx: ClientContext) => Client | Promise<Client>
	}
): RowSource
export function rowSource<Client, Resources extends Record<string, unknown>>(
	options: RowSourceOptions<Record<string, Row>, Client, Resources> & {
		readonly schema?: undefined
	}
): RowSource
export function rowSource<
	Tables extends Record<string, object> = Record<string, Row>,
	Client = undefined,
	Resources extends Record<string, unknown> = Record<string, unknown>
>(
	options: RowSourceOptions<NoInfer<Tables>, Client, Resources> & {
		readonly schema?: undefined
	}
): RowSource
export function rowSource(
	options: RowSourceOptions<
		Record<string, Row>,
		unknown,
		Record<string, unknown>
	> & { readonly schema?: Record<string, SchemaTableLike> | undefined }
): RowSource {
	const defaultTtlMs = options.ttlMs
	const maxCacheEntries = Math.max(
		1,
		options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES
	)
	const now = options.now ?? Date.now

	const resourceConfigs = new Map<
		string,
		{
			readonly load: (ctx: ResourceContext<unknown>, params: unknown) => unknown
			readonly ttlMs: number | undefined
			readonly scope: 'tenant' | 'global'
		}
	>()
	if (options.resources) {
		for (const [name, entry] of Object.entries(options.resources)) {
			if (typeof entry === 'function') {
				resourceConfigs.set(name, {
					load: entry as (
						ctx: ResourceContext<unknown>,
						params: unknown
					) => unknown,
					ttlMs: undefined,
					scope: 'tenant'
				})
			} else if (entry) {
				resourceConfigs.set(name, {
					load: entry.load as (
						ctx: ResourceContext<unknown>,
						params: unknown
					) => unknown,
					ttlMs: entry.ttlMs,
					scope: entry.scope ?? 'tenant'
				})
			}
		}
	}

	type NormalizedTableConfig = {
		readonly load: (
			request: RowRequest<unknown, Record<string, unknown>>
		) => unknown
		readonly key: 'all' | ((request: TableKeyRequest) => unknown) | undefined
		readonly rangeColumn: string | undefined
		readonly ttlMs: number | undefined
		readonly scope: 'tenant' | 'global'
		readonly fullRows: boolean
	}

	const tableConfigs = new Map<string, NormalizedTableConfig>()
	if (options.tables) {
		const rawTables = options.tables as Readonly<
			Record<
				string,
				| ((req: RowRequest<unknown, Record<string, unknown>>) => unknown)
				| TableLoaderConfig<string, Row, unknown, Record<string, unknown>>
				| undefined
			>
		>
		for (const [name, entry] of Object.entries(rawTables)) {
			if (!entry) continue
			if (typeof entry === 'function') {
				tableConfigs.set(name, {
					load: entry,
					key: undefined,
					rangeColumn: undefined,
					ttlMs: undefined,
					scope: 'tenant',
					fullRows: false
				})
			} else {
				tableConfigs.set(name, {
					load: entry.load as (
						req: RowRequest<unknown, Record<string, unknown>>
					) => unknown,
					key: entry.key as
						| 'all'
						| ((request: TableKeyRequest) => unknown)
						| undefined,
					rangeColumn: entry.rangeColumn,
					ttlMs: entry.ttlMs,
					scope: entry.scope ?? 'tenant',
					fullRows: entry.key !== undefined || entry.rangeColumn !== undefined
				})
			}
		}
	}

	const fallbackLoad = options.load as
		| ((req: RowRequest<unknown, Record<string, unknown>>) => unknown)
		| undefined

	const describe = postgresDialect()
	const dialect: Dialect = {
		name: 'rows',
		capabilities: { groupingSets: true, coalesceMultiPass: true },
		compile(statement) {
			rejectUnsupported(statement)
			// Render Postgres SQL lazily: `execute` runs the planned AST directly and only
			// `explain` or startup validation reads `.text` / `.values`.
			let rendered: CompiledStatement | undefined
			const ensure = () => {
				rendered ??= describe.compile(statement)
				return rendered
			}
			return {
				get text() {
					return ensure().text
				},
				get values() {
					return ensure().values
				},
				[PLANNED]: statement
			}
		},
		decodeNumber
	}

	let nextBatchId = 1
	let mutationSeq = 0
	let batchStates = new WeakMap<object, BatchState>()
	const invalidationHistory: InvalidationEvent[] = []

	const internalCache = new Map<string, InternalCacheEntry>()
	const externalKeys = new Map<string, ExternalKeyEntry>()
	const rangeCache = new Map<string, RangeCacheEntry[]>()

	const inFlight = new Map<string, Shared<unknown>>()
	const inFlightColumns = new Map<string, ReadonlySet<string> | null>()
	const inFlightDeps = new Map<string, ReadonlySet<string>>()
	const inFlightRanges = new Map<string, InFlightRangeEntry[]>()
	const pendingRanges = new Map<string, PendingRangeBucket>()
	let rangeFlushScheduled = false

	const getBatchState = (batch: object): BatchState => {
		let state = batchStates.get(batch)
		if (!state) {
			state = {
				id: nextBatchId++,
				entries: new Map(),
				ranges: new Map(),
				clients: new Map(),
				clientsInFlight: new Map()
			}
			batchStates.set(batch, state)
		}
		return state
	}

	/** Whether an invalidation after `seq` matched `meta`; true when the history no longer says. */
	const invalidatedSince = (meta: CacheMeta, seq: number): boolean => {
		if (seq === mutationSeq) return false
		const oldest = invalidationHistory[0]
		if (!oldest || oldest.seq > seq + 1) return true
		for (let i = invalidationHistory.length - 1; i >= 0; i--) {
			const event = invalidationHistory[i] as InvalidationEvent
			if (event.seq <= seq) break
			if (event.matches(meta)) return true
		}
		return false
	}

	const resolveClient = async (
		exec: LoadExecution,
		signal: AbortSignal | undefined
	): Promise<unknown> => {
		const configured = options.client
		if (configured === undefined) return undefined
		if (typeof configured !== 'function') return configured

		const batchState = getBatchState(exec.batch)
		const key = tenantScopeKey(exec.tenant)
		if (batchState.clients.has(key)) {
			return batchState.clients.get(key)
		}
		const factory = configured as (ctx: ClientContext) => unknown
		const resolved = await share(
			batchState.clientsInFlight,
			key,
			async (sharedSignal) => {
				const client = await factory({
					tenant: exec.tenant,
					signal: sharedSignal
				})
				batchState.clients.set(key, client)
				return client
			},
			signal
		)
		return resolved
	}

	/** The client of one load, resolved on first use and then reused. */
	const memoClient = (exec: LoadExecution) => {
		let client: unknown
		let loaded = false
		return async (signal: AbortSignal | undefined): Promise<unknown> => {
			if (!loaded) {
				client = await resolveClient(exec, signal)
				loaded = true
			}
			return client
		}
	}
	/** A cache selector needs the client, which then resolves before any cache read. */
	const cacheNeedsClient =
		options.cache !== undefined && !isActionCache(options.cache)

	const resolveExternalCache = (
		client: unknown,
		tenant: Tenant | undefined
	): ActionCacheLike | undefined => {
		const configured = options.cache
		if (configured === undefined) return undefined
		if (isActionCache(configured)) return configured
		return configured({ client, tenant })
	}

	const readInternalCache = (key: string): InternalCacheEntry | undefined => {
		const entry = internalCache.get(key)
		if (!entry) return undefined
		if (entry.expiresAt <= now()) {
			internalCache.delete(key)
			return undefined
		}
		// Refresh LRU order on hit.
		internalCache.delete(key)
		internalCache.set(key, entry)
		return entry
	}

	const writeInternalCache = (key: string, entry: InternalCacheEntry): void => {
		if (internalCache.has(key)) {
			internalCache.delete(key)
		} else if (internalCache.size >= maxCacheEntries) {
			const oldest = internalCache.keys().next().value
			if (oldest !== undefined) internalCache.delete(oldest)
		}
		internalCache.set(key, entry)
	}

	const readExternalCache = (
		cache: ActionCacheLike,
		extKey: string
	):
		| { hit: true; value: unknown; meta: ExternalKeyEntry | undefined }
		| { hit: false } => {
		const raw = cache.get<unknown>(extKey)
		if (raw === undefined) {
			externalKeys.delete(extKey)
			return { hit: false }
		}
		return {
			hit: true,
			value: raw === CACHED_UNDEFINED ? undefined : raw,
			meta: externalKeys.get(extKey)
		}
	}

	const writeExternalCache = (
		cache: ActionCacheLike,
		extKey: string,
		value: unknown,
		ttlMs: number | undefined,
		meta: CacheMeta,
		loadedColumns: ReadonlySet<string> | null
	): void => {
		const stored = value === undefined ? CACHED_UNDEFINED : value
		if (ttlMs !== undefined && ttlMs > 0) {
			cache.set(extKey, stored, { ttlMs })
		} else {
			cache.set(extKey, stored)
		}
		externalKeys.set(extKey, {
			...meta,
			cache,
			loadedColumns
		})
	}

	/**
	 * Keeps a fresh load for its batch and, for `ttl`, across requests: not when an
	 * invalidation matched it while it ran, since `seq` (when it started).
	 */
	const storeLoad = (
		batchState: BatchState,
		cacheKey: string,
		meta: CacheMeta,
		value: unknown,
		loadedColumns: ReadonlySet<string> | null,
		seq: number,
		ttl: number | undefined,
		cache: ActionCacheLike | undefined
	): void => {
		batchState.entries.set(cacheKey, {
			...meta,
			value,
			createdSeq: seq,
			loadedColumns
		})
		if (ttl === 0 || invalidatedSince(meta, seq)) return
		if (cache) {
			const extKey = `measurr:rows:${cacheKey}`
			writeExternalCache(cache, extKey, value, ttl, meta, loadedColumns)
		} else if (ttl !== undefined && ttl > 0) {
			writeInternalCache(cacheKey, {
				...meta,
				value,
				expiresAt: now() + ttl,
				loadedColumns
			})
		}
	}

	const effectiveTtl = (override: number | undefined): number | undefined =>
		override !== undefined ? override : defaultTtlMs

	const recordDeps = (
		target: Set<string> | undefined,
		sourceName: string | undefined,
		deps: ReadonlySet<string> | undefined
	): void => {
		if (!target) return
		if (sourceName !== undefined) target.add(sourceName)
		if (deps) {
			for (const dep of deps) target.add(dep)
		}
	}

	const loadResource = async (
		name: string,
		params: unknown,
		exec: LoadExecution,
		signal: AbortSignal | undefined,
		stack: readonly string[],
		parentDeps?: Set<string>
	): Promise<unknown> => {
		const config = resourceConfigs.get(name)
		if (!config) {
			throw new Error(
				`The row source has no resource ${name}${didYouMeanSuffix(name, resourceConfigs.keys())}`
			)
		}
		const paramsKey = params === undefined ? '' : `:${stableSerialize(params)}`
		const cycleId = `${name}${paramsKey}`
		if (stack.includes(cycleId)) {
			throw new Error(
				`Circular rowSource resource dependency: ${[...stack, cycleId].join(' -> ')}`
			)
		}

		const tKey =
			config.scope === 'global' ? 'global' : tenantScopeKey(exec.tenant)
		const cacheKey = `r:${tKey}:${name}${paramsKey}`
		const extKey = `measurr:rows:${cacheKey}`
		const batchState = getBatchState(exec.batch)

		// 1. Per-batch cache (always consulted, even during a bypassCache refresh).
		const fromBatch = batchState.entries.get(cacheKey)
		if (fromBatch && !invalidatedSince(fromBatch, fromBatch.createdSeq)) {
			recordDeps(parentDeps, name, fromBatch.resourceDeps)
			return fromBatch.value
		}

		const ttl = effectiveTtl(config.ttlMs)
		const getClient = memoClient(exec)

		// 2. Cross-request TTL / external ActionCache (skipped when bypassCache is true).
		const extCache = cacheNeedsClient
			? resolveExternalCache(await getClient(signal), exec.tenant)
			: resolveExternalCache(undefined, exec.tenant)

		if (!exec.bypassCache && ttl !== 0) {
			if (extCache) {
				const hit = readExternalCache(extCache, extKey)
				if (hit.hit) {
					const deps = hit.meta?.resourceDeps ?? new Set<string>()
					batchState.entries.set(cacheKey, {
						kind: 'resource',
						name,
						tenantKey: tKey,
						resourceDeps: deps,
						value: hit.value,
						createdSeq: mutationSeq,
						loadedColumns: null
					})
					recordDeps(parentDeps, name, deps)
					return hit.value
				}
			} else if (ttl !== undefined && ttl > 0) {
				const hit = readInternalCache(cacheKey)
				if (hit) {
					batchState.entries.set(cacheKey, {
						kind: 'resource',
						name,
						tenantKey: tKey,
						resourceDeps: hit.resourceDeps,
						value: hit.value,
						createdSeq: mutationSeq,
						loadedColumns: null
					})
					recordDeps(parentDeps, name, hit.resourceDeps)
					return hit.value
				}
			}
		}

		// 3. In-flight deduplication (abort-safe across concurrent callers).
		const flightKey = exec.bypassCache
			? `bypass:${batchState.id}:${cacheKey}`
			: cacheKey
		const existingDeps = inFlightDeps.get(flightKey)
		const childDeps = new Set<string>()
		const value = await share(
			inFlight,
			flightKey,
			async (sharedSignal) => {
				inFlightDeps.set(flightKey, childDeps)
				const seq = mutationSeq
				try {
					const client = await getClient(sharedSignal)
					const nextStack = [...stack, cycleId]
					const ctx: ResourceContext<unknown> = {
						tenant: exec.tenant,
						client,
						signal: sharedSignal,
						resource: <T = unknown>(depName: string, depParams?: unknown) =>
							loadResource(
								depName,
								depParams,
								exec,
								sharedSignal,
								nextStack,
								childDeps
							) as Promise<T>
					}
					const raw = await config.load(ctx, params)
					const unwrapped = unwrapValue(raw)
					storeLoad(
						batchState,
						cacheKey,
						{
							kind: 'resource',
							name,
							tenantKey: tKey,
							resourceDeps: childDeps
						},
						unwrapped,
						null,
						seq,
						ttl,
						extCache ?? resolveExternalCache(client, exec.tenant)
					)
					return unwrapped
				} finally {
					inFlightDeps.delete(flightKey)
				}
			},
			signal
		)
		const finalDeps = existingDeps ?? childDeps
		if (!batchState.entries.has(cacheKey)) {
			batchState.entries.set(cacheKey, {
				kind: 'resource',
				name,
				tenantKey: tKey,
				resourceDeps: finalDeps,
				value,
				createdSeq: mutationSeq,
				loadedColumns: null
			})
		}
		recordDeps(parentDeps, name, finalDeps)
		return value
	}

	const makeResourceGetter = (
		exec: LoadExecution,
		signal: AbortSignal | undefined,
		parentDeps: Set<string>
	): ResourceGetter<Record<string, unknown>> =>
		((name: string, params?: unknown) =>
			loadResource(
				name,
				params,
				exec,
				signal,
				[],
				parentDeps
			)) as unknown as ResourceGetter<Record<string, unknown>>

	const isRangeEntryAlive = (entry: RangeCacheEntry): boolean => {
		if (entry.externalCache && entry.externalKey) {
			return entry.externalCache.get(entry.externalKey) !== undefined
		}
		return entry.expiresAt > now()
	}

	const findCoveringRange = (
		bucketKey: string,
		interval: RangeInterval,
		batchState: BatchState,
		bypassCache: boolean
	): RangeCacheEntry | undefined => {
		const batchList = batchState.ranges.get(bucketKey)
		if (batchList) {
			for (let i = batchList.length - 1; i >= 0; i--) {
				const entry = batchList[i]
				if (
					entry &&
					!invalidatedSince(entry, entry.createdSeq) &&
					intervalCovers(entry, interval)
				) {
					return entry
				}
			}
		}
		if (bypassCache) return undefined
		const list = rangeCache.get(bucketKey)
		if (!list) return undefined
		let alive = false
		let best: RangeCacheEntry | undefined
		for (let i = list.length - 1; i >= 0; i--) {
			const entry = list[i]
			if (!entry) continue
			if (!isRangeEntryAlive(entry)) {
				list.splice(i, 1)
				continue
			}
			alive = true
			if (!best && intervalCovers(entry, interval)) {
				best = entry
			}
		}
		if (!alive) rangeCache.delete(bucketKey)
		return best
	}

	const storeRangeEntry = (
		bucketKey: string,
		entry: RangeCacheEntry,
		batchState: BatchState,
		storeInTtl: boolean
	): void => {
		let batchList = batchState.ranges.get(bucketKey)
		if (!batchList) {
			batchList = []
			batchState.ranges.set(bucketKey, batchList)
		}
		batchList.push(entry)
		if (!storeInTtl) return
		let list = rangeCache.get(bucketKey)
		if (!list) {
			list = []
			rangeCache.set(bucketKey, list)
		}
		list.push(entry)
		if (list.length > MAX_RANGES_PER_BUCKET) {
			list.shift()
		}
	}

	const flushPendingRanges = (): void => {
		rangeFlushScheduled = false
		const buckets = [...pendingRanges.entries()]
		pendingRanges.clear()

		for (let b = 0; b < buckets.length; b++) {
			const pair = buckets[b]
			if (!pair) continue
			const [pendingKey, bucket] = pair
			const activeCallers: PendingRangeCaller[] = []
			for (let i = 0; i < bucket.callers.length; i++) {
				const caller = bucket.callers[i]
				if (!caller) continue
				if (caller.signal?.aborted) {
					caller.reject(caller.signal.reason)
				} else {
					activeCallers.push(caller)
				}
			}
			if (activeCallers.length === 0) continue

			activeCallers.sort((a, c) => {
				if (a.interval.fromMs !== c.interval.fromMs) {
					return a.interval.fromMs - c.interval.fromMs
				}
				return (
					(a.interval.fromInclusive ? 0 : 1) -
					(c.interval.fromInclusive ? 0 : 1)
				)
			})

			// Merge overlapping or touching intervals; keep disjoint ranges tight (e.g. YoY).
			const groups: {
				interval: RangeInterval
				callers: PendingRangeCaller[]
			}[] = []
			for (let i = 0; i < activeCallers.length; i++) {
				const caller = activeCallers[i] as PendingRangeCaller
				const prev = groups[groups.length - 1]
				if (prev && intervalsTouchOrOverlap(prev.interval, caller.interval)) {
					prev.interval = widenInterval(prev.interval, caller.interval)
					prev.callers.push(caller)
				} else {
					groups.push({ interval: caller.interval, callers: [caller] })
				}
			}

			const batchState = getBatchState(bucket.batch)
			const rangeBucketKey = `tr:${bucket.tenantKey}:${bucket.table}:${bucket.baseKey}`

			for (let g = 0; g < groups.length; g++) {
				const group = groups[g] as {
					interval: RangeInterval
					callers: PendingRangeCaller[]
				}
				const cached = findCoveringRange(
					rangeBucketKey,
					group.interval,
					batchState,
					bucket.bypassCache
				)
				if (cached) {
					for (let c = 0; c < group.callers.length; c++) {
						group.callers[c]?.resolve(cached.rows)
					}
					continue
				}

				// Check if an in-flight range fetch already covers this merged interval.
				const flightBucketKey = bucket.bypassCache
					? `bypass:${bucket.batchId}:${rangeBucketKey}`
					: rangeBucketKey
				const activeFlights = inFlightRanges.get(flightBucketKey)
				const coveringFlight = activeFlights?.find(
					(entry) =>
						inFlight.has(entry.key) && intervalCovers(entry, group.interval)
				)
				if (coveringFlight) {
					for (let c = 0; c < group.callers.length; c++) {
						const caller = group.callers[c] as PendingRangeCaller
						share(
							inFlight,
							coveringFlight.key,
							coveringFlight.start,
							caller.signal
						).then(
							(rows) => {
								const list = rows as readonly Row[]
								storeRangeEntry(
									rangeBucketKey,
									{
										kind: 'table',
										name: bucket.table,
										tenantKey: bucket.tenantKey,
										resourceDeps: coveringFlight.resourceDeps,
										fromMs: coveringFlight.fromMs,
										fromInclusive: coveringFlight.fromInclusive,
										fromValue: coveringFlight.fromValue,
										toMs: coveringFlight.toMs,
										toInclusive: coveringFlight.toInclusive,
										toValue: coveringFlight.toValue,
										rows: list,
										expiresAt: Number.POSITIVE_INFINITY,
										createdSeq: mutationSeq
									},
									batchState,
									false
								)
								caller.resolve(list)
							},
							(err) => caller.reject(err)
						)
					}
					continue
				}

				const columnSet = new Set<string>()
				for (let c = 0; c < group.callers.length; c++) {
					const cols = group.callers[c]?.columns
					if (!cols) continue
					for (let k = 0; k < cols.length; k++) {
						const col = cols[k]
						if (col !== undefined) columnSet.add(col)
					}
				}
				const mergedFilters = buildRangeFilters(
					bucket.otherFilters,
					bucket.rangeColumn,
					group.interval
				)
				const mergedRangeId = rangeIntervalKey(group.interval)
				const flightKey = `${flightBucketKey}:${mergedRangeId}`
				const resourceDeps = new Set<string>()

				const start = async (
					sharedSignal: AbortSignal | undefined
				): Promise<readonly Row[]> => {
					const seq = mutationSeq
					const exec: LoadExecution = {
						signal: sharedSignal,
						tenant: bucket.tenant,
						batch: bucket.batch,
						bypassCache: bucket.bypassCache
					}
					const client = await resolveClient(exec, sharedSignal)
					const req: RowRequest<unknown, Record<string, unknown>> = {
						table: bucket.table,
						columns: [...columnSet],
						filters: mergedFilters,
						filter: createFilterHelper(mergedFilters),
						tenant: bucket.tenant,
						client,
						resource: makeResourceGetter(exec, sharedSignal, resourceDeps),
						signal: sharedSignal
					}
					const rows = await bucket.loadRaw(req, resourceDeps)
					const meta: CacheMeta = {
						kind: 'table',
						name: bucket.table,
						tenantKey: bucket.tenantKey,
						resourceDeps
					}
					const ttl = bucket.ttlMs
					const extCache = resolveExternalCache(client, bucket.tenant)
					let storeInTtl = false
					let expiresAt = Number.POSITIVE_INFINITY
					let extKey: string | undefined
					if (ttl !== 0 && !invalidatedSince(meta, seq)) {
						if (extCache) {
							extKey = `measurr:rows:${rangeBucketKey}:${mergedRangeId}`
							writeExternalCache(extCache, extKey, rows, ttl, meta, null)
							storeInTtl = true
						} else if (ttl !== undefined && ttl > 0) {
							expiresAt = now() + ttl
							storeInTtl = true
						}
					}
					storeRangeEntry(
						rangeBucketKey,
						{
							...meta,
							...group.interval,
							rows,
							expiresAt,
							createdSeq: seq,
							externalCache: extKey ? extCache : undefined,
							externalKey: extKey
						},
						batchState,
						storeInTtl
					)
					return rows
				}

				const flightEntry: InFlightRangeEntry = {
					...group.interval,
					key: flightKey,
					bucketKey: flightBucketKey,
					start,
					resourceDeps
				}
				let flightList = inFlightRanges.get(flightBucketKey)
				if (!flightList) {
					flightList = []
					inFlightRanges.set(flightBucketKey, flightList)
				}
				flightList.push(flightEntry)

				const wrappedStart = (sharedSignal: AbortSignal | undefined) =>
					start(sharedSignal).finally(() => {
						const list = inFlightRanges.get(flightBucketKey)
						if (!list) return
						const idx = list.indexOf(flightEntry)
						if (idx !== -1) list.splice(idx, 1)
						if (list.length === 0) inFlightRanges.delete(flightBucketKey)
					})

				for (let c = 0; c < group.callers.length; c++) {
					const caller = group.callers[c] as PendingRangeCaller
					share(inFlight, flightKey, wrappedStart, caller.signal).then(
						(rows) => caller.resolve(rows as readonly Row[]),
						(err) => caller.reject(err)
					)
				}
			}
			void pendingKey
		}
	}

	const loadTableRequest = async (
		raw: RawTableRequest,
		exec: LoadExecution
	): Promise<readonly Row[]> => {
		// No key to match: the rows are not needed, and the API is not asked.
		for (let i = 0; i < raw.filters.length; i++) {
			const f = raw.filters[i]
			if (f && f.op === 'in' && f.values.length === 0) return []
		}

		const config = options.tables ? tableConfigs.get(raw.table) : undefined
		if (options.tables && !config) {
			throw new Error(
				`The row source has no table ${raw.table}${didYouMeanSuffix(raw.table, tableConfigs.keys())}`
			)
		}
		const loaderFn = config ? config.load : fallbackLoad
		if (!loaderFn) {
			throw new Error(`The row source has no table ${raw.table}`)
		}

		const scope = config?.scope ?? 'tenant'
		const tKey = scope === 'global' ? 'global' : tenantScopeKey(exec.tenant)
		const ttl = effectiveTtl(config?.ttlMs)
		const fullRows = config?.fullRows ?? false
		const batchState = getBatchState(exec.batch)

		// Range-aware path when `rangeColumn` is configured on the table.
		if (config?.rangeColumn) {
			const extracted = extractRangeInterval(raw.filters, config.rangeColumn)
			if (extracted?.empty) return []
			if (extracted) {
				let baseKey: string
				if (config.key === 'all') {
					baseKey = 'all'
				} else if (typeof config.key === 'function') {
					baseKey = stableSerialize(
						config.key({
							table: raw.table,
							columns: raw.columns,
							filters: raw.filters,
							filter: createFilterHelper(raw.filters),
							tenant: exec.tenant
						})
					)
				} else {
					baseKey = canonicalFiltersKey(extracted.otherFilters)
				}

				const rangeBucketKey = `tr:${tKey}:${raw.table}:${baseKey}`
				const cached = findCoveringRange(
					rangeBucketKey,
					extracted,
					batchState,
					exec.bypassCache
				)
				if (cached) return cached.rows

				const pendingKey = `${batchState.id}:${exec.bypassCache ? '1' : '0'}:${rangeBucketKey}`
				let bucket = pendingRanges.get(pendingKey)
				if (!bucket) {
					bucket = {
						batch: exec.batch,
						batchId: batchState.id,
						bypassCache: exec.bypassCache,
						tenant: exec.tenant,
						tenantKey: tKey,
						table: raw.table,
						rangeColumn: config.rangeColumn,
						baseKey,
						otherFilters: extracted.otherFilters,
						ttlMs: ttl,
						loadRaw: async (req) =>
							unwrapTableRows(await loaderFn(req), raw.table),
						callers: []
					}
					pendingRanges.set(pendingKey, bucket)
				} else if (bucket.otherFilters.length > 0) {
					// Keep only non-range filters shared by every coalesced caller so `key: 'all'`
					// or custom `key` never narrows another caller's rows.
					const incoming = new Set(
						extracted.otherFilters.map(canonicalFilterKey)
					)
					bucket.otherFilters = bucket.otherFilters.filter((f) =>
						incoming.has(canonicalFilterKey(f))
					)
				}
				return new Promise<readonly Row[]>((resolve, reject) => {
					bucket.callers.push({
						interval: extracted,
						columns: raw.columns,
						signal: exec.signal,
						resolve,
						reject
					})
					if (!rangeFlushScheduled) {
						rangeFlushScheduled = true
						queueMicrotask(flushPendingRanges)
					}
				})
			}
		}

		let filterKey: string
		if (config?.key === 'all') {
			filterKey = 'all'
		} else if (typeof config?.key === 'function') {
			filterKey = stableSerialize(
				config.key({
					table: raw.table,
					columns: raw.columns,
					filters: raw.filters,
					filter: createFilterHelper(raw.filters),
					tenant: exec.tenant
				})
			)
		} else {
			filterKey = canonicalFiltersKey(raw.filters)
		}

		const cacheKey = `t:${tKey}:${raw.table}:${filterKey}`
		const unfilteredKey =
			config?.key === undefined && raw.filters.length > 0
				? `t:${tKey}:${raw.table}:[]`
				: null
		const extKey = `measurr:rows:${cacheKey}`

		// 1. Per-batch cache (exact key, then unfiltered superset if available).
		const tryBatch = (key: string): readonly Row[] | undefined => {
			const entry = batchState.entries.get(key)
			if (!entry || invalidatedSince(entry, entry.createdSeq)) {
				return undefined
			}
			const rows = entry.value as readonly Row[]
			return rowsCoverColumns(rows, entry.loadedColumns, raw.columns)
				? rows
				: undefined
		}
		const batchHit =
			tryBatch(cacheKey) ??
			(unfilteredKey ? tryBatch(unfilteredKey) : undefined)
		if (batchHit) return batchHit

		const getClient = memoClient(exec)

		// 2. Cross-request TTL / external ActionCache (skipped when bypassCache is true).
		const extCache = cacheNeedsClient
			? resolveExternalCache(await getClient(exec.signal), exec.tenant)
			: resolveExternalCache(undefined, exec.tenant)

		if (!exec.bypassCache && ttl !== 0) {
			const tryTtl = (
				key: string,
				eKey: string
			): readonly Row[] | undefined => {
				if (extCache) {
					const hit = readExternalCache(extCache, eKey)
					if (!hit.hit || !Array.isArray(hit.value)) return undefined
					const rows = hit.value as readonly Row[]
					const loadedCols = hit.meta ? hit.meta.loadedColumns : null
					if (!rowsCoverColumns(rows, loadedCols, raw.columns)) return undefined
					batchState.entries.set(key, {
						kind: 'table',
						name: raw.table,
						tenantKey: tKey,
						resourceDeps: hit.meta?.resourceDeps ?? new Set<string>(),
						value: rows,
						createdSeq: mutationSeq,
						loadedColumns: loadedCols
					})
					return rows
				}
				if (ttl !== undefined && ttl > 0) {
					const hit = readInternalCache(key)
					if (!hit) return undefined
					const rows = hit.value as readonly Row[]
					if (!rowsCoverColumns(rows, hit.loadedColumns, raw.columns)) {
						return undefined
					}
					batchState.entries.set(key, {
						kind: 'table',
						name: raw.table,
						tenantKey: tKey,
						resourceDeps: hit.resourceDeps,
						value: rows,
						createdSeq: mutationSeq,
						loadedColumns: hit.loadedColumns
					})
					return rows
				}
				return undefined
			}
			const ttlHit =
				tryTtl(cacheKey, extKey) ??
				(unfilteredKey
					? tryTtl(unfilteredKey, `measurr:rows:${unfilteredKey}`)
					: undefined)
			if (ttlHit) return ttlHit
		}

		// 3. In-flight deduplication (also shares with an in-flight unfiltered load when compatible).
		const flightPrefix = exec.bypassCache ? `bypass:${batchState.id}:` : ''
		const flightKey = `${flightPrefix}${cacheKey}`
		const unfilteredFlightKey = unfilteredKey
			? `${flightPrefix}${unfilteredKey}`
			: null

		const ownResourceDeps = new Set<string>()
		const start = async (
			sharedSignal: AbortSignal | undefined
		): Promise<readonly Row[]> => {
			const seq = mutationSeq
			const client = await getClient(sharedSignal)
			const request: RowRequest<unknown, Record<string, unknown>> = {
				table: raw.table,
				columns: raw.columns,
				filters: raw.filters,
				filter: createFilterHelper(raw.filters),
				tenant: exec.tenant,
				client,
				resource: makeResourceGetter(exec, sharedSignal, ownResourceDeps),
				signal: sharedSignal
			}
			const rows = unwrapTableRows(await loaderFn(request), raw.table)
			storeLoad(
				batchState,
				cacheKey,
				{
					kind: 'table',
					name: raw.table,
					tenantKey: tKey,
					resourceDeps: ownResourceDeps
				},
				rows,
				fullRows ? null : new Set(raw.columns),
				seq,
				ttl,
				extCache ?? resolveExternalCache(client, exec.tenant)
			)
			return rows
		}

		const canShareFlight = (key: string): boolean => {
			if (!inFlight.has(key)) return false
			const cols = inFlightColumns.get(key)
			if (cols === undefined) return false
			if (cols === null) return true
			return raw.columns.every((col) => cols.has(col))
		}

		const shareTableFlight = async (
			sharedFlightKey: string,
			targetCacheKey: string
		): Promise<readonly Row[]> => {
			const sharedCols = inFlightColumns.get(sharedFlightKey) ?? null
			const sharedDeps = inFlightDeps.get(sharedFlightKey)
			const rows = (await share(
				inFlight,
				sharedFlightKey,
				start,
				exec.signal
			)) as readonly Row[]
			if (!batchState.entries.has(targetCacheKey)) {
				batchState.entries.set(targetCacheKey, {
					kind: 'table',
					name: raw.table,
					tenantKey: tKey,
					resourceDeps: sharedDeps ?? new Set<string>(),
					value: rows,
					createdSeq: mutationSeq,
					loadedColumns: sharedCols
				})
			}
			return rows
		}

		if (canShareFlight(flightKey)) {
			return shareTableFlight(flightKey, cacheKey)
		}
		if (unfilteredFlightKey && canShareFlight(unfilteredFlightKey)) {
			return shareTableFlight(unfilteredFlightKey, unfilteredKey as string)
		}
		if (inFlight.has(flightKey)) {
			// In-flight load asked for fewer columns than we need: run an independent load.
			return start(exec.signal)
		}

		inFlightColumns.set(flightKey, fullRows ? null : new Set(raw.columns))
		inFlightDeps.set(flightKey, ownResourceDeps)
		return (await share(
			inFlight,
			flightKey,
			(sharedSignal) =>
				start(sharedSignal).finally(() => {
					inFlightColumns.delete(flightKey)
					inFlightDeps.delete(flightKey)
				}),
			exec.signal
		)) as readonly Row[]
	}

	const invalidate = (target?: RowSourceInvalidateTarget): void => {
		const isFullClear =
			!target ||
			(target.resource === undefined &&
				target.table === undefined &&
				target.tenant === undefined)
		const matches = createTargetMatcher(target)

		if (isFullClear) {
			internalCache.clear()
			rangeCache.clear()
			for (const [extKey, entry] of externalKeys) {
				entry.cache.invalidate(extKey)
			}
			externalKeys.clear()
			batchStates = new WeakMap()
			invalidationHistory.length = 0
		}

		// Loads in flight compare against this to skip writing back what was invalidated.
		mutationSeq++
		invalidationHistory.push({ seq: mutationSeq, matches })
		if (invalidationHistory.length > MAX_INVALIDATION_HISTORY) {
			invalidationHistory.shift()
		}
		if (isFullClear) return

		for (const [key, entry] of internalCache) {
			if (matches(entry)) internalCache.delete(key)
		}
		for (const [extKey, entry] of externalKeys) {
			if (matches(entry)) {
				entry.cache.invalidate(extKey)
				externalKeys.delete(extKey)
			}
		}
		for (const [bucketKey, list] of rangeCache) {
			const kept = list.filter((entry) => !matches(entry))
			if (kept.length === 0) rangeCache.delete(bucketKey)
			else if (kept.length !== list.length) rangeCache.set(bucketKey, kept)
		}
	}

	return {
		dialect,
		execute: (compiled, execution?: SourceExecuteOptions) => {
			const statement = (compiled as PlannedStatement)[PLANNED]
			if (!statement) {
				throw new Error(
					'A row source can only run statements its own dialect compiled'
				)
			}
			const loadExec: LoadExecution = {
				signal: execution?.signal,
				tenant: execution?.tenant,
				batch: execution?.batch ?? {},
				bypassCache: execution?.bypassCache ?? false
			}
			return evaluate(statement, (req) => loadTableRequest(req, loadExec))
		},
		invalidate,
		clear: () => invalidate()
	}
}

/**
 * A source over arrays in memory, by table name: for tests, fixtures and small reference data.
 * Name the row types to have the rows checked against them, so a misspelt column fails
 * typecheck instead of counting as null:
 *
 * ```ts
 * const source = memorySource<{ orders: Order; regions: Region }>({
 * 	orders: [{ id: 'o1', tenantId: 't1', amount: 120, createdAt: new Date() }],
 * 	regions: []
 * })
 * ```
 *
 * A row may leave columns out; they read as null.
 */
export function memorySource<
	Tables extends Record<string, object> = Record<string, Row>
>(
	tables: NoInfer<{
		readonly [Name in keyof Tables]: readonly Partial<Tables[Name]>[]
	}>
): RowSource {
	const byName: Readonly<Record<string, readonly Row[] | undefined>> = tables
	return rowSource({
		load: ({ table }) => {
			const rows = byName[table]
			if (!rows) {
				throw new Error(
					`The memory source has no table ${table}${didYouMeanSuffix(table, Object.keys(byName))}`
				)
			}
			return rows
		}
	})
}

type PlannedStatement = CompiledStatement & { [PLANNED]?: SelectStatement }

/** Dense slot array of bound rows (`scope[slot]` is the row for that `TableRef`, or null). */
type Scope = (Row | null)[]

type Context = {
	nowMs: number
	/** By `exists` node: whether its subquery has a row for the scope. */
	exists: Map<ExprNode, (scope: Scope) => boolean>
}

type Load = (request: RawTableRequest) => Promise<readonly Row[]>

/**
 * Pre-compiled expression node with resolved integer table slots, materialized `minutesAgo`
 * timestamps and fast-path `Set`s for homogeneous static `IN` lists.
 */
type EvalNode =
	| { readonly kind: 'column'; readonly slot: number; readonly column: string }
	| { readonly kind: 'param'; readonly value: ParamValue }
	| {
			readonly kind: 'compare'
			readonly op: CompareOp
			readonly left: EvalNode
			readonly right: EvalNode
	  }
	| {
			readonly kind: 'logical'
			readonly op: 'and' | 'or'
			readonly items: readonly EvalNode[]
	  }
	| { readonly kind: 'not'; readonly item: EvalNode }
	| {
			readonly kind: 'isNull'
			readonly item: EvalNode
			readonly negated: boolean
	  }
	| {
			readonly kind: 'in'
			readonly item: EvalNode
			readonly values: readonly EvalNode[]
			readonly negated: boolean
			readonly stringSet: ReadonlySet<string> | null
			readonly numberSet: ReadonlySet<number> | null
	  }
	| {
			readonly kind: 'case'
			readonly branches: readonly {
				readonly when: EvalNode
				readonly result: EvalNode
			}[]
			readonly otherwise: EvalNode | null
	  }
	| {
			readonly kind: 'exists'
			readonly node: ExprNode
			readonly tableName: string
			readonly negated: boolean
	  }
	| { readonly kind: 'coalesce'; readonly items: readonly EvalNode[] }
	| {
			readonly kind: 'arithmetic'
			readonly op: '+' | '-' | '*' | '/'
			readonly left: EvalNode
			readonly right: EvalNode
	  }
	| { readonly kind: 'lower'; readonly item: EvalNode }
	| { readonly kind: 'toText'; readonly item: EvalNode }
	| {
			readonly kind: 'aggregate'
			readonly fn: AggregateFn
			readonly arg: EvalNode | null
			readonly where: EvalNode | null
			readonly percentile: number | undefined
	  }
	| {
			readonly kind: 'duration'
			readonly end: EvalNode
			readonly start: EvalNode
			readonly divisorMs: number
	  }
	| {
			readonly kind: 'like'
			readonly item: EvalNode
			readonly regex: RegExp
	  }
	| {
			readonly kind: 'jsonField'
			readonly item: EvalNode
			readonly path: readonly string[]
			readonly type: 'string' | 'number' | 'boolean'
	  }
	| {
			readonly kind: 'arrayOp'
			readonly op: 'contains' | 'overlaps'
			readonly item: EvalNode
			readonly values: readonly EvalNode[]
	  }
	| {
			readonly kind: 'timeBucket'
			readonly unit: TimeBucketUnit
			readonly item: EvalNode
			readonly timezone: string
	  }
	| {
			readonly kind: 'timePart'
			readonly part: TimePartName
			readonly item: EvalNode
			readonly timezone: string
	  }

function compileExpr(
	node: ExprNode,
	slots: ReadonlyMap<TableRef, number>,
	nowMs: number
): EvalNode {
	switch (node.kind) {
		case 'column':
			return {
				kind: 'column',
				slot: slots.get(node.table) ?? -1,
				column: node.column
			}
		case 'param':
			return node
		case 'minutesAgo':
			return {
				kind: 'param',
				value: new Date(nowMs - node.minutes * 60_000)
			}
		case 'compare':
			return {
				kind: 'compare',
				op: node.op,
				left: compileExpr(node.left, slots, nowMs),
				right: compileExpr(node.right, slots, nowMs)
			}
		case 'logical':
			return {
				kind: 'logical',
				op: node.op,
				items: node.items.map((item) => compileExpr(item, slots, nowMs))
			}
		case 'not':
			return { kind: 'not', item: compileExpr(node.item, slots, nowMs) }
		case 'isNull':
			return {
				kind: 'isNull',
				item: compileExpr(node.item, slots, nowMs),
				negated: node.negated
			}
		case 'in': {
			const values = node.values.map((v) => compileExpr(v, slots, nowMs))
			let stringSet: Set<string> | null = null
			let numberSet: Set<number> | null = null
			if (values.length > 0) {
				let allStrings = true
				let allNumbers = true
				for (let i = 0; i < values.length; i++) {
					const v = values[i]
					if (v?.kind !== 'param') {
						allStrings = false
						allNumbers = false
						break
					}
					if (typeof v.value !== 'string') allStrings = false
					if (typeof v.value !== 'number' || Number.isNaN(v.value))
						allNumbers = false
				}
				if (allStrings) {
					stringSet = new Set()
					for (const v of values) {
						if (v.kind === 'param' && typeof v.value === 'string')
							stringSet.add(v.value)
					}
				} else if (allNumbers) {
					numberSet = new Set()
					for (const v of values) {
						if (v.kind === 'param' && typeof v.value === 'number')
							numberSet.add(v.value)
					}
				}
			}
			return {
				kind: 'in',
				item: compileExpr(node.item, slots, nowMs),
				values,
				negated: node.negated,
				stringSet,
				numberSet
			}
		}
		case 'case':
			return {
				kind: 'case',
				branches: node.branches.map((branch) => ({
					when: compileExpr(branch.when, slots, nowMs),
					result: compileExpr(branch.result, slots, nowMs)
				})),
				otherwise: node.otherwise
					? compileExpr(node.otherwise, slots, nowMs)
					: null
			}
		case 'exists':
			return {
				kind: 'exists',
				node,
				tableName: node.table.name,
				negated: node.negated
			}
		case 'coalesce':
			return {
				kind: 'coalesce',
				items: node.items.map((item) => compileExpr(item, slots, nowMs))
			}
		case 'arithmetic':
			return {
				kind: 'arithmetic',
				op: node.op,
				left: compileExpr(node.left, slots, nowMs),
				right: compileExpr(node.right, slots, nowMs)
			}
		case 'lower':
			return { kind: 'lower', item: compileExpr(node.item, slots, nowMs) }
		case 'toText':
			return { kind: 'toText', item: compileExpr(node.item, slots, nowMs) }
		case 'aggregate':
			return {
				kind: 'aggregate',
				fn: node.fn,
				arg: node.arg ? compileExpr(node.arg, slots, nowMs) : null,
				where: node.where ? compileExpr(node.where, slots, nowMs) : null,
				percentile: node.percentile
			}
		case 'duration':
			return {
				kind: 'duration',
				end: compileExpr(node.end, slots, nowMs),
				start: compileExpr(node.start, slots, nowMs),
				divisorMs: DURATION_DIVISOR_MS[node.unit]
			}
		case 'like':
			return {
				kind: 'like',
				item: compileExpr(node.item, slots, nowMs),
				regex: compileLikeRegex(node.pattern, node.caseInsensitive)
			}
		case 'jsonField':
			return {
				kind: 'jsonField',
				item: compileExpr(node.item, slots, nowMs),
				path: node.path,
				type: node.type
			}
		case 'arrayOp':
			return {
				kind: 'arrayOp',
				op: node.op,
				item: compileExpr(node.item, slots, nowMs),
				values: node.values.map((v) => compileExpr(v, slots, nowMs))
			}
		case 'timeBucket':
			return {
				kind: 'timeBucket',
				unit: node.unit,
				item: compileExpr(node.item, slots, nowMs),
				timezone: node.dateOnly ? 'UTC' : node.timezone
			}
		case 'timePart':
			return {
				kind: 'timePart',
				part: node.part,
				item: compileExpr(node.item, slots, nowMs),
				timezone: node.dateOnly ? 'UTC' : node.timezone
			}
	}
}

/** A subquery inside a join condition would need rows before the join that gives them. */
function rejectUnsupported(statement: SelectStatement): void {
	const seen = new Set<TableRef>()
	const check = (on: ExprNode, table: TableRef) => {
		if (someNode(on, (node) => node.kind === 'exists')) {
			throw new CompileError(
				`A row source cannot run exists() inside the join condition of ${table.name}`
			)
		}
	}
	const inspect = (node: ExprNode) => {
		walk(node, (inner) => {
			if (inner.kind !== 'column') return
			for (let ref = inner.table; ref.join && !seen.has(ref); ) {
				seen.add(ref)
				check(ref.join.on, ref)
				ref = ref.join.parent
			}
		})
	}
	for (const join of statement.virtualJoins) check(join.on, join.table)
	for (const item of statement.select) inspect(item.node)
	for (const node of statement.where) inspect(node)
}

/** The `exists` nodes of a tree, without those inside another one's subquery. */
function collectExistsNodes(
	node: ExprNode,
	out: Extract<ExprNode, { kind: 'exists' }>[]
): void {
	if (node.kind === 'exists') {
		out.push(node)
		return
	}
	forEachChild(node, (child) => collectExistsNodes(child, out))
}

/** The conditions that must all hold for `node` to: `a AND b` is `a` and `b`. */
function conjuncts(node: ExprNode, out: ExprNode[] = []): ExprNode[] {
	if (node.kind === 'logical' && node.op === 'and') {
		for (let i = 0; i < node.items.length; i++) {
			const item = node.items[i]
			if (item) conjuncts(item, out)
		}
	} else {
		out.push(node)
	}
	return out
}

async function evaluate(
	statement: SelectStatement,
	load: Load
): Promise<Row[]> {
	const context: Context = { nowMs: statement.now.getTime(), exists: new Map() }
	const nodes: ExprNode[] = []
	for (const item of statement.select) nodes.push(item.node)
	for (const node of statement.where) nodes.push(node)
	const columns = columnsRead(statement)
	const rowsOf: RowsOf = (table, filters) =>
		load({
			table: table.name,
			columns: [...(columns.get(table) ?? [])],
			filters
		})

	const conditions: ExprNode[] = []
	for (const node of statement.where) conjuncts(node, conditions)
	const rootFilters: RowFilter[] = []
	for (const node of conditions) {
		const filter = plainFilter(node, statement.from, context.nowMs)
		if (filter) rootFilters.push(filter)
	}
	const root = await rowsOf(statement.from, rootFilters)

	const slots = new Map<TableRef, number>([[statement.from, 0]])
	let scopes: Scope[] = new Array<Scope>(root.length)
	for (let i = 0; i < root.length; i++) {
		scopes[i] = [root[i] ?? null]
	}

	const joins = collectJoins(
		nodes,
		statement.from,
		statement.virtualJoins,
		statement.where
	)
	if (joins.length > 0) {
		scopes = await applyJoinsInWaves(scopes, slots, joins, rowsOf, context)
	}

	const topExists: Extract<ExprNode, { kind: 'exists' }>[] = []
	for (const node of nodes) collectExistsNodes(node, topExists)
	if (topExists.length > 0) {
		await Promise.all(
			topExists.map((exists) =>
				prepareExists(exists, scopes, slots, rowsOf, context)
			)
		)
	}

	const compiledWhere = statement.where.map((node) =>
		compileExpr(node, slots, context.nowMs)
	)
	const matching: Scope[] = []
	for (let i = 0; i < scopes.length; i++) {
		const scope = scopes[i]
		if (!scope) continue
		let ok = true
		for (let w = 0; w < compiledWhere.length; w++) {
			const cond = compiledWhere[w]
			if (cond && !isTrue(evalNode(cond, scope, context))) {
				ok = false
				break
			}
		}
		if (ok) matching.push(scope)
	}

	const compiledSelect = statement.select.map((item) => ({
		alias: item.alias,
		node: compileExpr(item.node, slots, context.nowMs)
	}))

	let rows: Row[]
	if (statement.groupingSets && statement.groupingSets.length > 0) {
		const allGroupIndexes: number[] = []
		const seen = new Set<number>()
		for (const set of statement.groupingSets) {
			for (const index of set) {
				if (!compiledSelect[index]) {
					throw new Error(
						`GROUPING SETS refers to missing select item ${index}`
					)
				}
				if (!seen.has(index)) {
					seen.add(index)
					allGroupIndexes.push(index)
				}
			}
		}
		const allGroupSet = new Set(allGroupIndexes)
		rows = []
		for (const set of statement.groupingSets) {
			const inSet = new Set(set)
			let gid = 0
			for (let pos = 0; pos < allGroupIndexes.length; pos++) {
				const idx = allGroupIndexes[pos] as number
				if (!inSet.has(idx)) {
					gid |= 1 << (allGroupIndexes.length - 1 - pos)
				}
			}
			const keys = set.map(
				(index) => (compiledSelect[index] as { node: EvalNode }).node
			)
			const groups =
				keys.length > 0 ? groupBy(matching, keys, context) : [matching]
			const setRows: Row[] = []
			for (let g = 0; g < groups.length; g++) {
				const group = groups[g] as Scope[]
				const row: Row = {}
				if (allGroupIndexes.length > 0) row[GROUPING_MASK_ALIAS] = gid
				for (let s = 0; s < compiledSelect.length; s++) {
					const item = compiledSelect[s]
					if (!item) continue
					if (allGroupSet.has(s) && !inSet.has(s)) {
						row[item.alias] = null
					} else {
						row[item.alias] = groupValue(item.node, group, context)
					}
				}
				setRows.push(row)
			}
			if (statement.perGroupingSetLimit) {
				const { limit, orderBy: setOrder } = statement.perGroupingSetLimit
				if (setOrder.length > 0) {
					setRows.sort((a, b) => {
						for (const { index, direction } of setOrder) {
							const alias = compiledSelect[index]?.alias
							if (!alias) continue
							const diff = compareForOrder(a[alias], b[alias])
							if (diff !== 0) return direction === 'asc' ? diff : -diff
						}
						return 0
					})
				}
				const cap = Math.trunc(limit)
				for (let r = 0; r < setRows.length && r < cap; r++) {
					rows.push(setRows[r] as Row)
				}
			} else {
				for (let r = 0; r < setRows.length; r++) rows.push(setRows[r] as Row)
			}
		}
	} else {
		const groupKeys = statement.groupBy.map((index) => {
			const item = compiledSelect[index]
			if (!item)
				throw new Error(`GROUP BY refers to missing select item ${index}`)
			return item.node
		})

		const hasAggregates = statement.select.some((item) =>
			someNode(item.node, (n) => n.kind === 'aggregate')
		)
		if (groupKeys.length === 0 && !hasAggregates) {
			rows = new Array<Row>(matching.length)
			for (let i = 0; i < matching.length; i++) {
				const scope = matching[i] as Scope
				const row: Row = {}
				for (let s = 0; s < compiledSelect.length; s++) {
					const item = compiledSelect[s]
					if (item) row[item.alias] = evalNode(item.node, scope, context)
				}
				rows[i] = row
			}
		} else {
			// Without GROUP BY the aggregates are over every row, also when there are none.
			const groups =
				groupKeys.length > 0
					? groupBy(matching, groupKeys, context)
					: [matching]
			rows = new Array<Row>(groups.length)
			for (let g = 0; g < groups.length; g++) {
				const group = groups[g] as Scope[]
				const row: Row = {}
				for (let s = 0; s < compiledSelect.length; s++) {
					const item = compiledSelect[s]
					if (item) row[item.alias] = groupValue(item.node, group, context)
				}
				rows[g] = row
			}
		}
	}

	if (statement.orderBy.length > 0 && rows.length > 1) {
		const order = statement.orderBy.map(({ index, direction, nulls }) => ({
			alias: statement.select[index]?.alias ?? '',
			asc: direction === 'asc',
			nulls
		}))
		rows.sort((a, b) => {
			for (let i = 0; i < order.length; i++) {
				const entry = order[i]
				if (!entry) continue
				const av = a[entry.alias]
				const bv = b[entry.alias]
				if (entry.nulls !== undefined) {
					const aNull = av === null || av === undefined
					const bNull = bv === null || bv === undefined
					if (aNull && bNull) continue
					if (aNull) return entry.nulls === 'first' ? -1 : 1
					if (bNull) return entry.nulls === 'first' ? 1 : -1
				}
				const sorted = compareForOrder(av, bv)
				if (sorted !== 0) return entry.asc ? sorted : -sorted
			}
			return 0
		})
	}

	const offset =
		statement.offset !== undefined &&
		statement.offset !== null &&
		statement.offset > 0
			? Math.trunc(statement.offset)
			: 0
	if (statement.limit === null) return offset > 0 ? rows.slice(offset) : rows
	return rows.slice(offset, offset + Math.trunc(statement.limit))
}

/** The columns a statement reads from each table, join conditions included. */
function columnsRead(statement: SelectStatement): Map<TableRef, Set<string>> {
	const columns = new Map<TableRef, Set<string>>()
	const joins = new Set<TableRef>()
	const read = (node: ExprNode) =>
		walk(node, (inner) => {
			if (inner.kind !== 'column') return
			let known = columns.get(inner.table)
			if (!known) {
				known = new Set<string>()
				columns.set(inner.table, known)
			}
			known.add(inner.column)
			for (let ref = inner.table; ref.join && !joins.has(ref); ) {
				joins.add(ref)
				read(ref.join.on)
				ref = ref.join.parent
			}
		})

	for (const item of statement.select) read(item.node)
	for (const node of statement.where) read(node)
	for (const join of statement.virtualJoins) read(join.on)
	return columns
}

/** `node` as a filter on a column of `table`, when it compares one with plain values. */
function plainFilter(
	node: ExprNode,
	table: TableRef,
	nowMs: number
): RowFilter | null {
	const column = (operand: ExprNode) =>
		operand.kind === 'column' && operand.table === table ? operand.column : null
	const plain = (operand: ExprNode): RowFilterValue | null => {
		if (operand.kind === 'param') return operand.value
		return operand.kind === 'minutesAgo'
			? new Date(nowMs - operand.minutes * 60_000)
			: null
	}

	switch (node.kind) {
		case 'compare': {
			const left = column(node.left)
			const rightValue = plain(node.right)
			if (left !== null && rightValue !== null)
				return { column: left, op: node.op, value: rightValue }
			const right = column(node.right)
			const leftValue = plain(node.left)
			if (right !== null && leftValue !== null)
				return { column: right, op: FLIPPED_OP[node.op], value: leftValue }
			return null
		}
		case 'in': {
			const item = column(node.item)
			if (item === null || (node.negated && node.values.length === 0))
				return null
			const values: RowFilterValue[] = []
			for (let i = 0; i < node.values.length; i++) {
				const value = plain(node.values[i] as ExprNode)
				if (value === null) return null
				values.push(value)
			}
			return { column: item, op: node.negated ? 'notIn' : 'in', values }
		}
		case 'isNull': {
			const item = column(node.item)
			return item === null
				? null
				: { column: item, op: node.negated ? 'isNotNull' : 'isNull' }
		}
		default:
			return null
	}
}

/**
 * The keys of `table` the rows in `scopes` refer to, when one of `conditions` is
 * `table.column = other.column`: only those rows can match.
 */
function keyFilter(
	conditions: readonly ExprNode[],
	table: TableRef,
	scopes: readonly Scope[],
	slots: ReadonlyMap<TableRef, number>
): RowFilter[] {
	for (const node of conditions) {
		if (node.kind !== 'compare' || node.op !== '=') continue
		const pairs: readonly (readonly [ExprNode, ExprNode])[] = [
			[node.left, node.right],
			[node.right, node.left]
		]
		for (const [own, other] of pairs) {
			if (own.kind !== 'column' || own.table !== table) continue
			if (other.kind !== 'column' || other.table === table) continue
			const otherSlot = slots.get(other.table)
			if (otherSlot === undefined) continue

			const values = new Set<RowFilterValue>()
			let indexable = true
			for (let i = 0; i < scopes.length; i++) {
				const value = scopes[i]?.[otherSlot]?.[other.column] ?? null
				if (value === null) continue
				if (!isIndexable(value)) {
					indexable = false
					break
				}
				values.add(typeof value === 'bigint' ? Number(value) : value)
			}
			if (!indexable) return []
			return [{ column: own.column, op: 'in', values: [...values] }]
		}
	}
	return []
}

type RowsOf = (table: TableRef, filters: RowFilter[]) => Promise<readonly Row[]>

function isJoinReady(
	join: JoinClause,
	slots: ReadonlyMap<TableRef, number>
): boolean {
	return !someNode(
		join.on,
		(node) =>
			node.kind === 'column' &&
			node.table !== join.table &&
			!slots.has(node.table)
	)
}

/**
 * Loads independent sibling `LEFT JOIN` tables concurrently in dependency waves, while keeping
 * `INNER JOIN`s serialized so downstream joins only ask for surviving keys.
 */
async function applyJoinsInWaves(
	initialScopes: Scope[],
	slots: Map<TableRef, number>,
	joins: readonly JoinClause[],
	rowsOf: RowsOf,
	context: Context
): Promise<Scope[]> {
	let scopes = initialScopes
	const remaining = [...joins]

	while (remaining.length > 0) {
		const waveIndexes: number[] = []
		for (let i = 0; i < remaining.length; i++) {
			const join = remaining[i]
			if (!join || !isJoinReady(join, slots)) continue
			if (join.type === 'inner') {
				if (waveIndexes.length === 0) waveIndexes.push(i)
				break
			}
			waveIndexes.push(i)
		}
		if (waveIndexes.length === 0) waveIndexes.push(0)

		const wave = waveIndexes.map((idx) => remaining[idx] as JoinClause)
		const loaded = await Promise.all(
			wave.map((join) =>
				rowsOf(
					join.table,
					keyFilter(conjuncts(join.on), join.table, scopes, slots)
				)
			)
		)
		for (let i = 0; i < wave.length; i++) {
			scopes = applyJoin(
				scopes,
				slots,
				wave[i] as JoinClause,
				loaded[i] as readonly Row[],
				context
			)
		}
		for (let i = waveIndexes.length - 1; i >= 0; i--) {
			remaining.splice(waveIndexes[i] as number, 1)
		}
	}

	return scopes
}

/** `scopes` with the loaded rows of `join.table` that meet its condition bound to each. */
function applyJoin(
	scopes: Scope[],
	slots: Map<TableRef, number>,
	join: JoinClause,
	rows: readonly Row[],
	context: Context
): Scope[] {
	const joinSlot = slots.size
	slots.set(join.table, joinSlot)

	const plan = buildMatchPlan(
		rows.map((row): Scope => [row]),
		new Map([[join.table, 0]]),
		slots,
		joinSlot,
		join.on,
		context
	)

	const out: Scope[] = []
	const scratch = new Array<Row | null>(joinSlot + 1)
	for (let i = 0; i < scopes.length; i++) {
		const outer = scopes[i]
		if (!outer) continue
		let matched = false
		const candidates = plan.candidates(outer)
		if (candidates.length > 0) {
			const outerVal = plan.outerVal(outer)
			for (let c = 0; c < candidates.length; c++) {
				const candidate = candidates[c] as Scope
				const innerRow = candidate[0] ?? null
				if (plan.directSameType && outerVal !== null) {
					const innerVal = plan.innerVal(candidate)
					if (typeof outerVal === typeof innerVal) {
						const merged = outer.slice()
						merged[joinSlot] = innerRow
						out.push(merged)
						matched = true
						continue
					}
				}
				for (let s = 0; s < joinSlot; s++) scratch[s] = outer[s] ?? null
				scratch[joinSlot] = innerRow
				if (isTrue(evalNode(plan.condition, scratch, context))) {
					out.push(scratch.slice())
					matched = true
				}
			}
		}
		if (!matched && join.type === 'left') {
			const merged = outer.slice()
			merged[joinSlot] = null
			out.push(merged)
		}
	}
	return out
}

/**
 * Loads what an `exists` node needs and records how to answer it: the subquery's own table
 * with its joins, narrowed to the keys the outer rows refer to.
 */
async function prepareExists(
	exists: Extract<ExprNode, { kind: 'exists' }>,
	outer: readonly Scope[],
	outerSlots: ReadonlyMap<TableRef, number>,
	rowsOf: RowsOf,
	context: Context
): Promise<void> {
	if (context.exists.has(exists)) return
	const conditions = conjuncts(exists.where)
	const filters: RowFilter[] = []
	for (const inner of conditions) {
		const filter = plainFilter(inner, exists.table, context.nowMs)
		if (filter) filters.push(filter)
	}
	for (const filter of keyFilter(conditions, exists.table, outer, outerSlots)) {
		filters.push(filter)
	}

	const rows = await rowsOf(exists.table, filters)
	const innerSlots = new Map<TableRef, number>([[exists.table, 0]])
	let innerScopes: Scope[] = new Array<Scope>(rows.length)
	for (let i = 0; i < rows.length; i++) {
		innerScopes[i] = [rows[i] ?? null]
	}
	const joins = collectJoins([exists.where], exists.table, [])
	if (joins.length > 0) {
		innerScopes = await applyJoinsInWaves(
			innerScopes,
			innerSlots,
			joins,
			rowsOf,
			context
		)
	}

	// Build combined slot map: outer tables at 0..baseSlot-1, inner tables at baseSlot..total-1.
	const baseSlot = outerSlots.size
	const combinedSlots = new Map<TableRef, number>(outerSlots)
	for (const [ref, idx] of innerSlots) combinedSlots.set(ref, baseSlot + idx)

	// A subquery inside this one is answered for this one's rows.
	const nested: Extract<ExprNode, { kind: 'exists' }>[] = []
	collectExistsNodes(exists.where, nested)
	if (nested.length > 0) {
		await Promise.all(
			nested.map((child) =>
				prepareExists(child, innerScopes, innerSlots, rowsOf, context)
			)
		)
	}

	const plan = buildMatchPlan(
		innerScopes,
		innerSlots,
		combinedSlots,
		baseSlot,
		exists.where,
		context
	)
	const innerWidth = innerSlots.size
	const scratch = new Array<Row | null>(baseSlot + innerWidth)

	// Short-circuits on the first matching candidate without allocating merged scopes.
	context.exists.set(exists, (outerScope) => {
		const candidates = plan.candidates(outerScope)
		if (candidates.length === 0) return false
		if (plan.directSameType) {
			const outerVal = plan.outerVal(outerScope)
			if (outerVal !== null) {
				for (let c = 0; c < candidates.length; c++) {
					const candidate = candidates[c] as Scope
					if (typeof outerVal === typeof plan.innerVal(candidate)) return true
				}
			}
		}
		for (let s = 0; s < baseSlot; s++) scratch[s] = outerScope[s] ?? null
		for (let c = 0; c < candidates.length; c++) {
			const candidate = candidates[c] as Scope
			for (let j = 0; j < innerWidth; j++) {
				scratch[baseSlot + j] = candidate[j] ?? null
			}
			if (isTrue(evalNode(plan.condition, scratch, context))) return true
		}
		return false
	})
}

const isIndexable = (value: unknown): value is string | number | bigint =>
	typeof value === 'string' ||
	(typeof value === 'number' && !Number.isNaN(value)) ||
	typeof value === 'bigint'

type MatchPlan = {
	condition: EvalNode
	candidates: (outer: Scope) => readonly Scope[]
	/** True when the entire condition is just the indexed equality conjunct. */
	directSameType: boolean
	outerVal: (outer: Scope) => unknown
	innerVal: (inner: Scope) => unknown
}

/**
 * Indexes `inner` by an equijoin key `inner.col = <outer expr>` when `condition` has one,
 * keeping exact SQL semantics for mixed-type comparisons and multi-clause predicates.
 */
function buildMatchPlan(
	inner: readonly Scope[],
	innerSlots: ReadonlyMap<TableRef, number>,
	combinedSlots: ReadonlyMap<TableRef, number>,
	_baseSlot: number,
	condition: ExprNode,
	context: Context
): MatchPlan {
	const isInside = (node: ExprNode) =>
		someNode(
			node,
			(part) => part.kind === 'column' && innerSlots.has(part.table)
		)
	const parts = conjuncts(condition)
	let key: { inner: ExprNode; outer: ExprNode; clause: ExprNode } | undefined
	for (const node of parts) {
		if (node.kind !== 'compare' || node.op !== '=') continue
		const [left, right] = [node.left, node.right]
		if (left.kind === 'column' && isInside(left) && !isInside(right))
			key = { inner: left, outer: right, clause: node }
		else if (right.kind === 'column' && isInside(right) && !isInside(left))
			key = { inner: right, outer: left, clause: node }
		if (key) break
	}

	const compiledCondition = compileExpr(condition, combinedSlots, context.nowMs)
	const compiledInnerKey = key
		? compileExpr(key.inner, innerSlots, context.nowMs)
		: null
	const compiledOuterKey = key
		? compileExpr(key.outer, combinedSlots, context.nowMs)
		: null

	let index: Map<string, Scope[]> | undefined
	if (compiledInnerKey) {
		index = new Map()
		for (let i = 0; i < inner.length; i++) {
			const scope = inner[i] as Scope
			const value = evalNode(compiledInnerKey, scope, context)
			if (value === null) continue
			if (!isIndexable(value)) {
				index = undefined
				break
			}
			const str = String(value)
			const bucket = index.get(str)
			if (bucket) bucket.push(scope)
			else index.set(str, [scope])
		}
	}

	const indexed = index
	const empty: readonly Scope[] = []
	return {
		condition: compiledCondition,
		directSameType: Boolean(indexed && parts.length === 1),
		outerVal: compiledOuterKey
			? (outer) => evalNode(compiledOuterKey, outer, context)
			: () => null,
		innerVal: compiledInnerKey
			? (candidate) => evalNode(compiledInnerKey, candidate, context)
			: () => null,
		candidates:
			indexed && compiledOuterKey
				? (outer) => {
						const value = evalNode(compiledOuterKey, outer, context)
						// The condition needs the two to be equal, and nothing equals null.
						if (value === null) return empty
						if (isIndexable(value)) return indexed.get(String(value)) ?? empty
						return inner
					}
				: () => inner
	}
}

/** Normalizes a single value into a collision-free Map key without JSON serialization. */
function mapKey(value: unknown, dateSymbols: Map<number, symbol>): unknown {
	if (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value
	}
	if (value instanceof Date) {
		const time = value.getTime()
		let sym = dateSymbols.get(time)
		if (!sym) {
			sym = Symbol()
			dateSymbols.set(time, sym)
		}
		return sym
	}
	if (typeof value === 'bigint') return Number(value)
	if (typeof value === 'object') return decodeNumber(value)
	return value
}

function groupBy(
	scopes: readonly Scope[],
	keys: readonly EvalNode[],
	context: Context
): Scope[][] {
	const dateSymbols = new Map<number, symbol>()
	const result: Scope[][] = []

	if (keys.length === 1) {
		const k0 = keys[0] as EvalNode
		const groups = new Map<unknown, Scope[]>()
		for (let i = 0; i < scopes.length; i++) {
			const scope = scopes[i] as Scope
			const id = mapKey(evalNode(k0, scope, context), dateSymbols)
			let group = groups.get(id)
			if (!group) {
				group = []
				groups.set(id, group)
				result.push(group)
			}
			group.push(scope)
		}
		return result
	}

	if (keys.length === 2) {
		const k0 = keys[0] as EvalNode
		const k1 = keys[1] as EvalNode
		const root = new Map<unknown, Map<unknown, Scope[]>>()
		for (let i = 0; i < scopes.length; i++) {
			const scope = scopes[i] as Scope
			const id0 = mapKey(evalNode(k0, scope, context), dateSymbols)
			let sub = root.get(id0)
			if (!sub) {
				sub = new Map()
				root.set(id0, sub)
			}
			const id1 = mapKey(evalNode(k1, scope, context), dateSymbols)
			let group = sub.get(id1)
			if (!group) {
				group = []
				sub.set(id1, group)
				result.push(group)
			}
			group.push(scope)
		}
		return result
	}

	// General multi-key grouping via nested Maps (e.g. two open dimensions with key + label).
	type TrieNode = Map<unknown, TrieNode | Scope[]>
	const root: TrieNode = new Map()
	const last = keys.length - 1
	for (let i = 0; i < scopes.length; i++) {
		const scope = scopes[i] as Scope
		let current = root
		for (let k = 0; k < last; k++) {
			const id = mapKey(
				evalNode(keys[k] as EvalNode, scope, context),
				dateSymbols
			)
			let next = current.get(id) as TrieNode | undefined
			if (!next) {
				next = new Map()
				current.set(id, next)
			}
			current = next
		}
		const leafId = mapKey(
			evalNode(keys[last] as EvalNode, scope, context),
			dateSymbols
		)
		let group = current.get(leafId) as Scope[] | undefined
		if (!group) {
			group = []
			current.set(leafId, group)
			result.push(group)
		}
		group.push(scope)
	}
	return result
}

/** A select item for one group: aggregates over its rows, anything else from its first row. */
function groupValue(
	node: EvalNode,
	group: readonly Scope[],
	context: Context
): unknown {
	switch (node.kind) {
		case 'aggregate':
			return aggregate(node, group, context)
		case 'arithmetic':
			return arithmetic(
				node.op,
				groupValue(node.left, group, context),
				groupValue(node.right, group, context)
			)
		case 'coalesce': {
			for (let i = 0; i < node.items.length; i++) {
				const value = groupValue(node.items[i] as EvalNode, group, context)
				if (value !== null && value !== undefined) return value
			}
			return null
		}
		default: {
			const first = group[0]
			return first ? evalNode(node, first, context) : null
		}
	}
}

function aggregate(
	node: Extract<EvalNode, { kind: 'aggregate' }>,
	group: readonly Scope[],
	context: Context
): number | string | null {
	const { fn, arg, where } = node

	if (fn === 'count' || !arg) {
		if (!where) return group.length
		let count = 0
		for (let i = 0; i < group.length; i++) {
			if (isTrue(evalNode(where, group[i] as Scope, context))) count++
		}
		return count
	}

	if (fn === 'countDistinct' || fn === 'approxCountDistinct') {
		const seen = new Set<unknown>()
		let seenDates: Set<number> | null = null
		for (let i = 0; i < group.length; i++) {
			const scope = group[i] as Scope
			if (where && !isTrue(evalNode(where, scope, context))) continue
			const value = evalNode(arg, scope, context)
			if (value === null) continue
			if (value instanceof Date) {
				seenDates ??= new Set()
				seenDates.add(value.getTime())
			} else if (typeof value === 'bigint') {
				seen.add(Number(value))
			} else if (typeof value === 'object') {
				const num = decodeNumber(value)
				if (num !== null) seen.add(num)
			} else {
				seen.add(value)
			}
		}
		return seen.size + (seenDates ? seenDates.size : 0)
	}

	if (fn === 'sum' || fn === 'avg') {
		let sum = 0
		let count = 0
		for (let i = 0; i < group.length; i++) {
			const scope = group[i] as Scope
			if (where && !isTrue(evalNode(where, scope, context))) continue
			const raw = evalNode(arg, scope, context)
			if (raw === null) continue
			const num =
				typeof raw === 'number'
					? Number.isNaN(raw)
						? null
						: raw
					: decodeNumber(raw)
			if (num === null) continue
			sum += num
			count++
		}
		// An empty group is null, as in SQL.
		if (count === 0) return null
		return fn === 'sum' ? sum : sum / count
	}

	if (fn === 'min' || fn === 'max') {
		let bestNum: number | null = null
		let bestStr: string | null = null
		let isString =
			arg.kind === 'toText' ||
			(arg.kind === 'coalesce' &&
				arg.items.some((item) => item.kind === 'toText'))
		for (let i = 0; i < group.length; i++) {
			const scope = group[i] as Scope
			if (where && !isTrue(evalNode(where, scope, context))) continue
			const raw = evalNode(arg, scope, context)
			if (raw === null) continue
			if (isString) {
				const str = String(raw)
				if (bestStr === null || (fn === 'min' ? str < bestStr : str > bestStr))
					bestStr = str
				continue
			}
			const num =
				typeof raw === 'number'
					? Number.isNaN(raw)
						? null
						: raw
					: decodeNumber(raw)
			if (num === null) {
				if (typeof raw === 'string') {
					isString = true
					bestStr = bestNum !== null ? String(bestNum) : null
					if (
						bestStr === null ||
						(fn === 'min' ? raw < bestStr : raw > bestStr)
					) {
						bestStr = raw
					}
				}
				continue
			}
			if (bestNum === null || (fn === 'min' ? num < bestNum : num > bestNum))
				bestNum = num
		}
		return isString ? bestStr : bestNum
	}

	// Median / percentile: collect numeric values once and sort only when needed.
	const numbers: number[] = []
	for (let i = 0; i < group.length; i++) {
		const scope = group[i] as Scope
		if (where && !isTrue(evalNode(where, scope, context))) continue
		const raw = evalNode(arg, scope, context)
		if (raw === null) continue
		const num =
			typeof raw === 'number'
				? Number.isNaN(raw)
					? null
					: raw
				: decodeNumber(raw)
		if (num !== null) numbers.push(num)
	}
	if (numbers.length === 0) return null
	numbers.sort((a, b) => a - b)
	// Linear interpolation matching Postgres `percentile_cont(p)` and ClickHouse `quantileExactInclusive(p)`.
	const p =
		fn === 'percentile' || fn === 'approxPercentile'
			? (node.percentile ?? 0.5)
			: 0.5
	const pos = (numbers.length - 1) * p
	const low = numbers[Math.floor(pos)] ?? 0
	const high = numbers[Math.ceil(pos)] ?? 0
	return low + (high - low) * (pos - Math.floor(pos))
}

function arithmetic(
	op: '+' | '-' | '*' | '/',
	left: unknown,
	right: unknown
): number | null {
	const a =
		typeof left === 'number'
			? Number.isNaN(left)
				? null
				: left
			: decodeNumber(left)
	if (a === null) return null
	const b =
		typeof right === 'number'
			? Number.isNaN(right)
				? null
				: right
			: decodeNumber(right)
	if (b === null) return null
	switch (op) {
		case '+':
			return a + b
		case '-':
			return a - b
		case '*':
			return a * b
		case '/':
			return b === 0 ? null : a / b
	}
}

/** The value of a compiled expression for one row, with SQL's rules for null. */
function evalNode(node: EvalNode, scope: Scope, context: Context): unknown {
	switch (node.kind) {
		case 'column':
			return scope[node.slot]?.[node.column] ?? null
		case 'param':
			return node.value
		case 'compare': {
			const order = compare(
				evalNode(node.left, scope, context),
				evalNode(node.right, scope, context)
			)
			if (order === null) return null
			switch (node.op) {
				case '=':
					return order === 0
				case '<>':
					return order !== 0
				case '>':
					return order > 0
				case '>=':
					return order >= 0
				case '<':
					return order < 0
				case '<=':
					return order <= 0
			}
			break
		}
		case 'logical': {
			// AND is false as soon as one item is; OR is true as soon as one is; else null wins.
			const decided = node.op === 'or'
			let unknown = false
			for (let i = 0; i < node.items.length; i++) {
				const result = toBoolean(
					evalNode(node.items[i] as EvalNode, scope, context)
				)
				if (result === decided) return decided
				if (result === null) unknown = true
			}
			return unknown ? null : !decided
		}
		case 'not': {
			const result = toBoolean(evalNode(node.item, scope, context))
			return result === null ? null : !result
		}
		case 'isNull':
			return (evalNode(node.item, scope, context) === null) !== node.negated
		case 'in': {
			const item = evalNode(node.item, scope, context)
			if (item === null) return null
			if (node.stringSet && typeof item === 'string') {
				return node.stringSet.has(item) !== node.negated
			}
			if (node.numberSet && typeof item === 'number' && !Number.isNaN(item)) {
				return node.numberSet.has(item) !== node.negated
			}
			let unknown = false
			for (let i = 0; i < node.values.length; i++) {
				const order = compare(
					item,
					evalNode(node.values[i] as EvalNode, scope, context)
				)
				if (order === 0) return !node.negated
				if (order === null) unknown = true
			}
			return unknown ? null : node.negated
		}
		case 'case': {
			for (let i = 0; i < node.branches.length; i++) {
				const branch = node.branches[i]
				if (branch && isTrue(evalNode(branch.when, scope, context))) {
					return evalNode(branch.result, scope, context)
				}
			}
			return node.otherwise ? evalNode(node.otherwise, scope, context) : null
		}
		case 'exists': {
			const answer = context.exists.get(node.node)
			if (!answer) throw new Error(`exists(${node.tableName}) was not loaded`)
			return answer(scope) !== node.negated
		}
		case 'coalesce': {
			for (let i = 0; i < node.items.length; i++) {
				const result = evalNode(node.items[i] as EvalNode, scope, context)
				if (result !== null) return result
			}
			return null
		}
		case 'arithmetic':
			return arithmetic(
				node.op,
				evalNode(node.left, scope, context),
				evalNode(node.right, scope, context)
			)
		case 'lower': {
			const text = evalNode(node.item, scope, context)
			return text === null ? null : String(text).toLowerCase()
		}
		case 'toText': {
			const item = evalNode(node.item, scope, context)
			if (item === null) return null
			return item instanceof Date ? item.toISOString() : String(item)
		}
		case 'duration': {
			const end = toInstant(evalNode(node.end, scope, context))
			if (!end) return null
			const start = toInstant(evalNode(node.start, scope, context))
			if (!start) return null
			return (end.getTime() - start.getTime()) / node.divisorMs
		}
		case 'like': {
			const text = evalNode(node.item, scope, context)
			return text === null ? null : node.regex.test(String(text))
		}
		case 'jsonField': {
			let cur: unknown = evalNode(node.item, scope, context)
			if (typeof cur === 'string') {
				try {
					cur = JSON.parse(cur)
				} catch {
					return null
				}
			}
			for (let i = 0; i < node.path.length; i++) {
				if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) {
					return null
				}
				cur = (cur as Record<string, unknown>)[node.path[i] as string]
			}
			if (cur === null || cur === undefined) return null
			if (node.type === 'number') return decodeNumber(cur)
			if (node.type === 'boolean') {
				if (typeof cur === 'boolean') return cur
				if (cur === 'true') return true
				if (cur === 'false') return false
				return null
			}
			return typeof cur === 'string'
				? cur
				: typeof cur === 'number' || typeof cur === 'boolean'
					? String(cur)
					: null
		}
		case 'arrayOp': {
			const arr = evalNode(node.item, scope, context)
			if (arr === null || arr === undefined) return null
			if (!Array.isArray(arr)) return false
			if (node.values.length === 0) return false
			for (let i = 0; i < node.values.length; i++) {
				const wanted = evalNode(node.values[i] as EvalNode, scope, context)
				if (wanted === null) continue
				if (arr.includes(wanted)) return true
			}
			return false
		}
		case 'aggregate':
			throw new Error('An aggregate has no value for a single row')
		case 'timeBucket': {
			const instant = toInstant(evalNode(node.item, scope, context))
			if (!instant) return null
			const day = localDate(instant, node.timezone)
			switch (node.unit) {
				case 'hour':
					return `${day}T${String(localHour(instant, node.timezone)).padStart(2, '0')}:00`
				case 'day':
					return day
				case 'week':
					return addDays(day, -(isoWeekday(day) - 1))
				case 'month':
					return `${day.slice(0, 8)}01`
				case 'quarter': {
					const month = Number(day.slice(5, 7))
					const quarterStart = Math.floor((month - 1) / 3) * 3 + 1
					return `${day.slice(0, 4)}-${String(quarterStart).padStart(2, '0')}-01`
				}
				default:
					return `${day.slice(0, 4)}-01-01`
			}
		}
		case 'timePart': {
			const instant = toInstant(evalNode(node.item, scope, context))
			if (!instant) return null
			return node.part === 'isodow'
				? isoWeekday(localDate(instant, node.timezone))
				: localHour(instant, node.timezone)
		}
	}
}

const isTrue = (value: unknown) => toBoolean(value) === true

/** A boolean as databases and APIs give it: `true`, `'true'`, `1`. Anything else is null. */
function toBoolean(value: unknown): boolean | null {
	if (typeof value === 'boolean') return value
	if (value === 'true' || value === 1) return true
	if (value === 'false' || value === 0) return false
	return null
}

/** An instant from a `Date`, an ISO string (UTC when it names no zone) or epoch milliseconds. */
function toInstant(value: unknown): Date | null {
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
	if (typeof value === 'number') return new Date(value)
	if (typeof value !== 'string' || value.trim() === '') return null
	if (DIGITS_ONLY.test(value)) return new Date(Number(value))

	const zoned = HAS_ZONE.test(value) || !value.includes(':')
	const time = Date.parse(zoned ? value : `${value.replace(' ', 'T')}Z`)
	return Number.isNaN(time) ? null : new Date(time)
}

/**
 * How two values compare: negative, zero or positive, or null when either is null or they
 * cannot be compared. Values take the type of the other side, so `'12' > 5` and an ISO string
 * compares with a `Date`. Text compares by code unit.
 */
function compare(a: unknown, b: unknown): number | null {
	if (a === null || a === undefined || b === null || b === undefined)
		return null
	if (typeof a === 'string' && typeof b === 'string') {
		return a < b ? -1 : a > b ? 1 : 0
	}
	if (typeof a === 'number' && typeof b === 'number') {
		return Number.isNaN(a) || Number.isNaN(b) ? null : a - b
	}
	if (a instanceof Date || b instanceof Date) {
		const x = toInstant(a)
		if (!x) return null
		const y = toInstant(b)
		return y ? x.getTime() - y.getTime() : null
	}
	if (typeof a === 'boolean' || typeof b === 'boolean') {
		const x = toBoolean(a)
		if (x === null) return null
		const y = toBoolean(b)
		return y === null ? null : Number(x) - Number(y)
	}
	const x = decodeNumber(a)
	if (x === null) return null
	const y = decodeNumber(b)
	return y === null ? null : x - y
}

/** For ORDER BY: null sorts after every value, as in Postgres. */
function compareForOrder(a: unknown, b: unknown): number {
	const aMissing = a === null || a === undefined
	const bMissing = b === null || b === undefined
	if (aMissing || bMissing) return Number(aMissing) - Number(bMissing)
	return compare(a, b) ?? 0
}
