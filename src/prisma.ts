/**
 * Zero-dependency Prisma integration for `measurr`. Everything that takes a client or its metadata
 * is for Prisma 7 and older; with Prisma 8, use `postgresSource(pool)` from `measurr/postgres`.
 * - `prismaSource(prisma, options?)`: one-line Postgres source defaulting to `timestamps: 'utc'`
 *   with optional `SET TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` and `AbortSignal`.
 * - `prismaTables<Models>(Prisma | prisma)`: builds `Table` handles, joins and implicit
 *   many-to-many join definitions directly from Prisma's `@@map`, `@map`, `@@schema` and relation
 *   metadata so datasets stay in sync with `schema.prisma`.
 * - `prismaTenantFilter(tenant)` & `prismaPeriodFilter(period)`: converts `measurr` scope/period
 *   values into Prisma `where` filters for `resolve` metrics (Prisma 7 and older).
 * - `assertPrismaSchema(datasets, Prisma | prisma, options?)`: zero-DB unit-test check that every
 *   table, schema and column referenced by your datasets exists in Prisma's datamodel.
 */
import type { AnalyticsSource, Row } from './analytics.js'
import {
	type AnyDataset,
	type TimeField,
	datasetExpressions
} from './dataset.js'
import { postgresDialect } from './dialects/postgres.js'
import {
	type ColumnKey,
	type ColumnValueOf,
	Expr,
	type ExprNode,
	type SqlTypeOf,
	type Table,
	type TableRef,
	and,
	table as defineTable,
	walk
} from './expr.js'
import type { ResolvedPeriod } from './period.js'
import { type Tenant, type TenantId, allTenants } from './plan.js'
import { raceWithAbort, resolveStatementTimeout } from './share.js'

// ---------------------------------------------------------------------------------------------
// 1. prismaSource
// ---------------------------------------------------------------------------------------------

/** Structural subset of a PrismaClient (Prisma 5, 6 and 7, and extended clients; not Prisma 8). */
export type PrismaClientLike = {
	$queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>
	$executeRawUnsafe?(query: string, ...values: unknown[]): Promise<unknown>
	$transaction?<T>(
		// biome-ignore lint/suspicious/noExplicitAny: Prisma transaction clients vary across generated versions and extensions.
		fn: (tx: any) => Promise<T>,
		options?: { timeout?: number; maxWait?: number }
	): Promise<T>
}

export type PrismaSourceOptions = {
	/**
	 * How timestamp columns are stored in Postgres.
	 * Defaults to `'utc'`, matching Prisma's default `DateTime` (`timestamp without time zone`
	 * storing UTC). Pass `'timestamptz'` if your schema annotates timestamps with `@db.Timestamptz`.
	 */
	timestamps?: 'utc' | 'timestamptz' | undefined
	/**
	 * Wrap each statement in a `SET TRANSACTION READ ONLY` interactive transaction.
	 * Defaults to `true`. Set `false` for a single round trip when connecting through a dedicated
	 * read-only Postgres analytics role that sets `default_transaction_read_only` and
	 * `statement_timeout`.
	 */
	readOnly?: boolean | undefined
	/**
	 * Postgres `SET LOCAL statement_timeout` in milliseconds (applied when `readOnly: true`).
	 * Defaults to `5_000`. Set `null` to skip setting `statement_timeout`.
	 */
	statementTimeoutMs?: number | null | undefined
	/** Interactive transaction `maxWait` in milliseconds (passed to `prisma.$transaction`). */
	maxWaitMs?: number | undefined
}

type PrismaTx = Required<
	Pick<PrismaClientLike, '$queryRawUnsafe' | '$executeRawUnsafe'>
>

/**
 * Builds a Postgres `AnalyticsSource` backed by a Prisma 5, 6 or 7 `PrismaClient` (or `$extends`
 * client). A Prisma 8 client cannot run it: use `postgresSource(pool)` from `measurr/postgres`.
 * Defaults to `timestamps: 'utc'`, `readOnly: true` and `statementTimeoutMs: 5_000`.
 *
 * Pass a getter (`() => prisma`) to read the client on each query instead of when the source is
 * built, for a module that builds its source at import time while tests mock `prisma` as null or
 * swap it. A client given directly is checked at once; a getter's on its first query.
 */
export function prismaSource(
	prisma: PrismaClientLike | (() => PrismaClientLike),
	options: PrismaSourceOptions = {}
): AnalyticsSource {
	const timestamps = options.timestamps ?? 'utc'
	const readOnly = options.readOnly ?? true
	const timeoutMs = resolveStatementTimeout(options.statementTimeoutMs)

	const checkClient = (client: PrismaClientLike | null | undefined) => {
		if (client == null) {
			throw new Error(
				'prismaSource has no Prisma client: the client or the getter gave null or undefined'
			)
		}
		if (
			typeof client.$queryRawUnsafe !== 'function' &&
			typeof client.$transaction !== 'function'
		) {
			throw new Error(
				'prismaSource needs a Prisma 5, 6 or 7 client: this one has no $queryRawUnsafe or $transaction, as in Prisma 8. Use postgresSource(pool) from measurr/postgres with the pg Pool you pass to Prisma'
			)
		}
		if (readOnly && typeof client.$transaction !== 'function') {
			throw new Error(
				'prismaSource({ readOnly: true }) requires a Prisma client with $transaction; pass readOnly: false for a read-only connection role'
			)
		}
		return client
	}
	// A client mocked as null (a test without a database) fails on its first query, not here.
	if (typeof prisma !== 'function' && prisma != null) checkClient(prisma)
	const clientOf = () =>
		checkClient(typeof prisma === 'function' ? prisma() : prisma)

	const guardSql =
		timeoutMs !== null
			? `SELECT set_config('transaction_read_only', 'on', true), set_config('statement_timeout', '${timeoutMs}', true)`
			: null

	return {
		dialect: postgresDialect({ timestamps }),
		execute: ({ text, values }, execution) => {
			const signal = execution?.signal
			signal?.throwIfAborted()
			const client = clientOf()

			const run =
				readOnly && client.$transaction
					? client.$transaction<Row[]>(
							async (tx: PrismaTx) => {
								if (guardSql !== null) {
									// Apply read-only and statement_timeout in one round trip via $queryRawUnsafe
									// (compatible with both driver adapters and Prisma's classic query engine).
									await tx.$queryRawUnsafe(guardSql)
								} else {
									await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
								}
								return tx.$queryRawUnsafe<Row[]>(text, ...values)
							},
							{
								...(timeoutMs !== null && { timeout: timeoutMs + 1_000 }),
								...(options.maxWaitMs !== undefined && {
									maxWait: options.maxWaitMs
								})
							}
						)
					: client.$queryRawUnsafe<Row[]>(text, ...values)

			return raceWithAbort(run, signal)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// 2. prismaTenantFilter & prismaPeriodFilter
// ---------------------------------------------------------------------------------------------

/**
 * Converts a `measurr` `Tenant` (from `analytics.scope(ctx)` or `resolve({ tenant })`) into a
 * Prisma scalar/list `where` filter:
 * - `allTenants` -> `undefined` (no filter)
 * - scalar id -> `id`
 * - array of ids -> `{ in: [...ids] }` (an empty array yields `{ in: [] }`, matching 0 rows)
 */
export function prismaTenantFilter<T extends TenantId = string>(
	tenant: Tenant
): T | { in: T[] } | undefined {
	if (tenant === allTenants) return undefined
	if (Array.isArray(tenant)) return { in: [...tenant] as T[] }
	return tenant as T
}

/**
 * Converts a `measurr` `ResolvedPeriod | null` into a Prisma half-open `DateTimeFilter`:
 * `{ gte: period.start, lt: period.end }`, or `undefined` for all-time queries.
 */
export function prismaPeriodFilter(
	period: ResolvedPeriod | null | undefined
): { gte: Date; lt: Date } | undefined {
	if (!period) return undefined
	return { gte: period.start, lt: period.end }
}

// ---------------------------------------------------------------------------------------------
// 3. Prisma DMMF / _runtimeDataModel metadata normalization
// ---------------------------------------------------------------------------------------------

/** Structural shape of a Prisma field in `Prisma.dmmf.datamodel` or `prisma._runtimeDataModel`. */
export type PrismaFieldMeta = {
	readonly name: string
	readonly kind: string
	readonly type: string
	readonly dbName?: string | null | undefined
	readonly columnName?: string | null | undefined
	readonly isId?: boolean | undefined
	readonly isList?: boolean | undefined
	readonly relationName?: string | null | undefined
	readonly relationFromFields?: readonly string[] | null | undefined
	readonly relationToFields?: readonly string[] | null | undefined
	readonly nativeType?: readonly [string, readonly string[]] | null | undefined
}

/** Structural shape of a Prisma model in `Prisma.dmmf.datamodel` or `prisma._runtimeDataModel`. */
export type PrismaModelMeta = {
	readonly name?: string | undefined
	readonly dbName?: string | null | undefined
	readonly schema?: string | null | undefined
	readonly fields: readonly PrismaFieldMeta[]
}

/**
 * Accepts the `Prisma` namespace (`Prisma.dmmf.datamodel`), a `PrismaClient` instance
 * (`prisma._runtimeDataModel`), or a plain `{ models }` datamodel object. Prisma 7 and older:
 * Prisma 8 has neither, and its `contract.json` has another shape.
 */
export type PrismaMetadataInput =
	| {
			readonly dmmf: {
				readonly datamodel: {
					readonly models: readonly PrismaModelMeta[]
				}
			}
	  }
	| {
			readonly _runtimeDataModel: {
				readonly models:
					| readonly PrismaModelMeta[]
					| Readonly<Record<string, PrismaModelMeta>>
			}
	  }
	| {
			readonly models:
				| readonly PrismaModelMeta[]
				| Readonly<Record<string, PrismaModelMeta>>
	  }

type NormalizedField = {
	readonly name: string
	readonly kind: string
	readonly type: string
	readonly dbName: string
	readonly isList: boolean
	readonly relationName: string | undefined
	readonly relationFromFields: readonly string[]
	readonly relationToFields: readonly string[]
	readonly nativeTypeName: string | undefined
}

type NormalizedModel = {
	readonly name: string
	readonly dbName: string
	readonly schema: string | undefined
	readonly fields: ReadonlyMap<string, NormalizedField>
	readonly columnsByDbName: ReadonlyMap<string, NormalizedField>
	readonly columnMap: Readonly<Record<string, string>>
	readonly idField: NormalizedField | undefined
}

type ImplicitJoinTableMeta = {
	readonly tableName: string
	readonly schema: string | undefined
	readonly modelA: string
	readonly modelB: string
}

type NormalizedPrismaSchema = {
	readonly modelsByName: ReadonlyMap<string, NormalizedModel>
	readonly modelsByDbTable: ReadonlyMap<string, NormalizedModel>
	readonly implicitJoinTables: ReadonlyMap<string, ImplicitJoinTableMeta>
	/**
	 * Prisma 7's `prisma._runtimeDataModel`: fields carry only `name`, `kind`, `type`,
	 * `relationName` and `dbName`, and models no `schema`. Without `isList` or
	 * `relationFromFields` a one-to-many relation looks like a many-to-many one, so every
	 * relation counts as a possible implicit join table; tables match by name in any schema.
	 */
	readonly slim: boolean
}

/** Prisma 7 prunes the runtime data model: no field anywhere says whether it is a list. */
function isSlimDataModel(
	models: readonly (readonly [string, PrismaModelMeta])[]
): boolean {
	return models.every(([, model]) =>
		model.fields.every((field) => field.isList === undefined)
	)
}

/** What to pass instead when the metadata is Prisma 7's slim runtime data model. */
const SLIM_HINT =
	"Prisma 7's prisma._runtimeDataModel leaves it out; pass the DMMF (`Prisma.dmmf` before Prisma 7, or a DMMF generator) instead"

function dbTableKey(schema: string | undefined, name: string): string {
	return `${schema ?? ''}\u0000${name}`
}

function extractModels(
	input: PrismaMetadataInput
): readonly [string, PrismaModelMeta][] {
	const raw =
		'dmmf' in input
			? input.dmmf.datamodel.models
			: '_runtimeDataModel' in input
				? input._runtimeDataModel.models
				: input.models
	if (!raw) {
		throw new Error(
			'No models in the Prisma metadata: prismaTables and assertPrismaSchema read the DMMF or runtime data model of Prisma 7 and older, not a Prisma 8 client or contract.json'
		)
	}
	if (Array.isArray(raw)) {
		return raw.map((model) => {
			if (!model.name) {
				throw new Error('Prisma model metadata is missing `name`')
			}
			return [model.name, model] as const
		})
	}
	return Object.entries(raw as Readonly<Record<string, PrismaModelMeta>>)
}

function normalizeSchema(input: PrismaMetadataInput): NormalizedPrismaSchema {
	const modelsByName = new Map<string, NormalizedModel>()
	const modelsByDbTable = new Map<string, NormalizedModel>()
	const models = extractModels(input)
	const slim = isSlimDataModel(models)

	for (const [keyName, rawModel] of models) {
		const name = rawModel.name ?? keyName
		const dbName = rawModel.dbName ?? name
		const schema = rawModel.schema ?? undefined
		const fields = new Map<string, NormalizedField>()
		const columnsByDbName = new Map<string, NormalizedField>()
		const columnMap: Record<string, string> = {}
		let idField: NormalizedField | undefined

		for (const rawField of rawModel.fields) {
			const fieldDbName =
				rawField.dbName ?? rawField.columnName ?? rawField.name
			const normalized: NormalizedField = {
				name: rawField.name,
				kind: rawField.kind,
				type: rawField.type,
				dbName: fieldDbName,
				isList: Boolean(rawField.isList),
				relationName: rawField.relationName ?? undefined,
				relationFromFields: rawField.relationFromFields ?? [],
				relationToFields: rawField.relationToFields ?? [],
				nativeTypeName: rawField.nativeType?.[0]
			}
			fields.set(normalized.name, normalized)
			if (normalized.kind !== 'object') {
				columnsByDbName.set(normalized.dbName, normalized)
				if (normalized.dbName !== normalized.name) {
					columnMap[normalized.name] = normalized.dbName
				}
				if (rawField.isId && !idField) idField = normalized
			}
		}

		const model: NormalizedModel = {
			name,
			dbName,
			schema,
			fields,
			columnsByDbName,
			columnMap,
			idField: idField ?? fields.get('id')
		}
		modelsByName.set(name, model)
		modelsByDbTable.set(dbTableKey(schema, dbName), model)
	}

	// Collect Prisma implicit many-to-many join tables (`_<relationName>`, columns "A" & "B").
	const implicitJoinTables = new Map<string, ImplicitJoinTableMeta>()
	for (const model of modelsByName.values()) {
		for (const field of model.fields.values()) {
			if (!mayBeImplicitManyToMany(field, slim)) continue
			const other = modelsByName.get(field.type)
			if (!other) continue
			// Confirm the opposite side is also a list relation without relationFromFields.
			const back = [...other.fields.values()].find(
				(candidate) =>
					candidate !== field &&
					candidate.type === model.name &&
					mayBeImplicitManyToMany(candidate, slim) &&
					(field.relationName
						? candidate.relationName === field.relationName
						: true)
			)
			if (!back) continue
			const table = implicitJoinTable(
				modelsByName,
				model.name,
				other.name,
				field
			)
			implicitJoinTables.set(dbTableKey(table.schema, table.tableName), table)
		}
	}

	return { modelsByName, modelsByDbTable, implicitJoinTables, slim }
}

/**
 * Prisma's implicit many-to-many table between two models: `_<relationName>`, or
 * `_<A>To<B>` with the model names sorted, in model A's schema; `"A"` references model A.
 */
function implicitJoinTable(
	modelsByName: ReadonlyMap<string, NormalizedModel>,
	model: string,
	other: string,
	field: NormalizedField
): ImplicitJoinTableMeta {
	const [modelA, modelB] = model <= other ? [model, other] : [other, model]
	return {
		tableName: `_${field.relationName ?? `${modelA}To${modelB}`}`,
		schema: modelsByName.get(modelA)?.schema,
		modelA,
		modelB
	}
}

/** A list relation without foreign keys; on the slim runtime model, any relation (see `slim`). */
function mayBeImplicitManyToMany(
	field: NormalizedField,
	slim: boolean
): boolean {
	if (field.kind !== 'object') return false
	if (slim) return field.relationName !== undefined
	return field.isList && field.relationFromFields.length === 0
}

/** The model a dataset table names; the slim runtime model has no schemas, so any schema matches. */
function tableKey(schema: NormalizedPrismaSchema, ref: TableRef): string {
	return dbTableKey(schema.slim ? undefined : ref.schema, ref.name)
}

// ---------------------------------------------------------------------------------------------
// 4. prismaTables
// ---------------------------------------------------------------------------------------------

type NullableRow<Row> = { [K in keyof Row]: Row[K] | null }

export type PrismaTableOptions = {
	alias?: string | undefined
	/** ClickHouse `FINAL` modifier (no-op on Postgres). */
	final?: boolean | undefined
}

export type PrismaManyToManyLink<TargetRow> = {
	/** The Prisma implicit join table (`_<ModelA>To<ModelB>`) to pass as `dimension.manyToMany({ through: { table } })`. */
	readonly table: Table<{ A: string; B: string }>
	/** The join condition linking the parent table's `@id` to `"A"` or `"B"` on the implicit join table. */
	readonly on: Expr<'boolean'>
	/** The target model table left-joined onto the implicit join table (for `key` and `name`). */
	readonly target: Table<NullableRow<TargetRow>>
	/**
	 * Builds the complete `through` object for `dimension.manyToMany({ label, through: link.through('id', 'name') })`.
	 */
	through<
		KeyCol extends ColumnKey<NullableRow<TargetRow>>,
		NameCol extends ColumnKey<NullableRow<TargetRow>>
	>(
		keyColumn: KeyCol,
		nameColumn: NameCol
	): {
		table: Table<{ A: string; B: string }>
		on: Expr<'boolean'>
		key: Expr<
			SqlTypeOf<NullableRow<TargetRow>[KeyCol]>,
			ColumnValueOf<NullableRow<TargetRow>[KeyCol]>
		>
		name: Expr<
			SqlTypeOf<NullableRow<TargetRow>[NameCol]>,
			ColumnValueOf<NullableRow<TargetRow>[NameCol]>
		>
	}
}

export type PrismaTables<Models extends Record<string, object>> = {
	/** Builds a `Table<Models[Name]>` pre-populated with Prisma's `@@map`, `@@schema` and `@map` columns. */
	table<Name extends keyof Models & string>(
		modelName: Name,
		options?: PrismaTableOptions
	): Table<Models[Name]>
	/**
	 * Left-joins a Prisma relation (`relationField`) from `parent` to `targetModel`, deriving the
	 * `ON` clause from Prisma's `relationFromFields` / `relationToFields` (works from either owning
	 * or inverse side, including composite keys).
	 */
	leftJoin<ParentRow, TargetName extends keyof Models & string>(
		parent: Table<ParentRow>,
		relationField: string,
		targetModel: TargetName,
		options?: PrismaTableOptions
	): Table<NullableRow<Models[TargetName]>>
	/** Inner-joins a Prisma relation from `parent` to `targetModel` using Prisma's FK metadata. */
	innerJoin<ParentRow, TargetName extends keyof Models & string>(
		parent: Table<ParentRow>,
		relationField: string,
		targetModel: TargetName,
		options?: PrismaTableOptions
	): Table<Models[TargetName]>
	/**
	 * Builds the implicit Prisma many-to-many join table (`_<First>To<Second>` with `"A"`/`"B"`
	 * sorted alphabetically by model name) and target table for `dimension.manyToMany`.
	 */
	manyToMany<ParentRow, TargetName extends keyof Models & string>(
		parent: Table<ParentRow>,
		relationField: string,
		targetModel: TargetName,
		options?: { alias?: string | undefined }
	): PrismaManyToManyLink<Models[TargetName]>
}

/** `left.leftColumn = right.rightColumn`, by database column names. */
function columnsEqual(
	left: TableRef,
	leftColumn: string,
	right: TableRef,
	rightColumn: string
): Expr<'boolean'> {
	return new Expr({
		kind: 'compare',
		op: '=',
		left: { kind: 'column', table: left, column: leftColumn },
		right: { kind: 'column', table: right, column: rightColumn }
	})
}

/** The database columns of `relation`'s foreign key: `[column of from, column of to]` pairs. */
function foreignKeyColumns(
	from: NormalizedModel,
	to: NormalizedModel,
	relation: NormalizedField
): [string, string][] {
	return relation.relationFromFields.flatMap((fromName, i) => {
		const toName = relation.relationToFields[i]
		if (!toName) return []
		return [
			[
				from.fields.get(fromName)?.dbName ?? fromName,
				to.fields.get(toName)?.dbName ?? toName
			]
		]
	})
}

/**
 * Builds schema-synced `Table` handles, joins and implicit many-to-many helpers from Prisma's
 * runtime metadata (`Prisma.dmmf.datamodel` or `prisma._runtimeDataModel`). For Prisma 7 and older.
 */
export function prismaTables<Models extends Record<string, object>>(
	metadata: PrismaMetadataInput
): PrismaTables<Models> {
	const schema = normalizeSchema(metadata)
	const tableModels = new WeakMap<TableRef, string>()

	const getModel = (name: string): NormalizedModel => {
		const model = schema.modelsByName.get(name)
		if (!model) {
			throw new Error(`Prisma schema has no model named "${name}"`)
		}
		return model
	}

	const buildTable = <Name extends keyof Models & string>(
		modelName: Name,
		options?: PrismaTableOptions
	): Table<Models[Name]> => {
		const model = getModel(modelName)
		const handle = defineTable<Models[Name]>(model.dbName, {
			...(model.schema !== undefined && { schema: model.schema }),
			...(Object.keys(model.columnMap).length > 0 && {
				columns: model.columnMap as never
			}),
			...(options?.alias !== undefined && { alias: options.alias }),
			...(options?.final && { final: true })
		})
		tableModels.set(handle.ref, modelName)
		return handle
	}

	/** The relation field `relationField` of the model `parent` was built from, pointing to `targetModelName`. */
	const relationOf = (
		parent: TableRef,
		relationField: string,
		targetModelName: string,
		isRelation: (field: NormalizedField) => boolean,
		notARelation: (parentModelName: string) => string
	) => {
		const parentModelName = tableModels.get(parent)
		if (!parentModelName) {
			throw new Error(
				`Parent table "${parent.name}" was not created by prismaTables().table()`
			)
		}
		const parentModel = getModel(parentModelName)
		const field = parentModel.fields.get(relationField)
		if (!field || !isRelation(field)) {
			throw new Error(notARelation(parentModelName))
		}
		if (field.type !== targetModelName) {
			throw new Error(
				`Relation ${parentModelName}.${relationField} points to "${field.type}", not "${targetModelName}"`
			)
		}
		return { parentModelName, parentModel, field }
	}

	const performJoin = <
		JoinType extends 'left' | 'inner',
		ParentRow,
		TargetName extends keyof Models & string
	>(
		type: JoinType,
		parent: Table<ParentRow>,
		relationField: string,
		targetModelName: TargetName,
		options?: PrismaTableOptions
	): JoinType extends 'left'
		? Table<NullableRow<Models[TargetName]>>
		: Table<Models[TargetName]> => {
		const { parentModelName, parentModel, field } = relationOf(
			parent.ref,
			relationField,
			targetModelName,
			(candidate) => candidate.kind === 'object',
			(model) =>
				`Prisma model "${model}" has no relation field "${relationField}"`
		)
		const targetModel = getModel(targetModelName)
		let pairs = foreignKeyColumns(parentModel, targetModel, field)

		if (field.relationFromFields.length === 0) {
			// Inverse side: locate the owning relation field on targetModel.
			const backCandidates = [...targetModel.fields.values()].filter(
				(candidate) =>
					candidate.kind === 'object' &&
					candidate.type === parentModelName &&
					candidate.relationFromFields.length > 0 &&
					(field.relationName
						? candidate.relationName === field.relationName
						: true)
			)
			const back = backCandidates[0]
			if (!back || backCandidates.length > 1) {
				throw new Error(
					`Cannot infer FK columns for ${parentModelName}.${relationField} -> ${targetModelName}: ` +
						(schema.slim
							? `the metadata has no relationFromFields (${SLIM_HINT})`
							: backCandidates.length > 1
								? 'multiple relations exist; name the relation with @relation("...")'
								: 'no owning relation found on target model')
				)
			}
			pairs = foreignKeyColumns(targetModel, parentModel, back).map(
				([targetCol, parentCol]) => [parentCol, targetCol]
			)
		}

		if (pairs.length === 0) {
			throw new Error(
				`Relation ${parentModelName}.${relationField} has no foreign key columns (use manyToMany() for implicit M2M relations)`
			)
		}

		const targetHandle = buildTable(targetModelName, options)
		const buildOn = (joined: Table<Models[TargetName]>): Expr<'boolean'> => {
			const comparisons = pairs.map(([parentCol, targetCol]) =>
				columnsEqual(joined.ref, targetCol, parent.ref, parentCol)
			)
			if (comparisons.length === 1 && comparisons[0]) return comparisons[0]
			return and(...comparisons)
		}

		const joined =
			type === 'left'
				? parent.leftJoin(targetHandle, buildOn)
				: parent.innerJoin(targetHandle, buildOn)
		tableModels.set(joined.ref, targetModelName)
		return joined as JoinType extends 'left'
			? Table<NullableRow<Models[TargetName]>>
			: Table<Models[TargetName]>
	}

	return {
		table: buildTable,
		leftJoin: (parent, relationField, targetModel, options) =>
			performJoin('left', parent, relationField, targetModel, options),
		innerJoin: (parent, relationField, targetModel, options) =>
			performJoin('inner', parent, relationField, targetModel, options),
		manyToMany: <ParentRow, TargetName extends keyof Models & string>(
			parent: Table<ParentRow>,
			relationField: string,
			targetModelName: TargetName,
			options?: { alias?: string | undefined }
		): PrismaManyToManyLink<Models[TargetName]> => {
			const targetModel = getModel(targetModelName)
			const { parentModelName, parentModel, field } = relationOf(
				parent.ref,
				relationField,
				targetModelName,
				(candidate) => mayBeImplicitManyToMany(candidate, schema.slim),
				(model) =>
					`${model}.${relationField} is not an implicit many-to-many relation`
			)
			if (!parentModel.idField || !targetModel.idField) {
				throw new Error(
					`Implicit many-to-many requires @id fields on both "${parentModelName}" and "${targetModelName}"`
				)
			}

			const link = implicitJoinTable(
				schema.modelsByName,
				parentModelName,
				targetModelName,
				field
			)
			const linkTable = defineTable<{ A: string; B: string }>(link.tableName, {
				...(link.schema !== undefined && { schema: link.schema }),
				...(options?.alias !== undefined && { alias: options.alias })
			})

			const parentIsA = link.modelA === parentModelName
			const parentJoinCol = parentIsA ? 'A' : 'B'
			const targetJoinCol = parentIsA ? 'B' : 'A'
			const parentIdCol = parentModel.idField.dbName
			const targetIdCol = targetModel.idField.dbName

			const targetBase = buildTable(targetModelName)
			const targetJoined = linkTable.leftJoin(targetBase, (t) =>
				columnsEqual(t.ref, targetIdCol, linkTable.ref, targetJoinCol)
			)
			tableModels.set(targetJoined.ref, targetModelName)

			const on = columnsEqual(
				linkTable.ref,
				parentJoinCol,
				parent.ref,
				parentIdCol
			)

			return {
				table: linkTable,
				on,
				target: targetJoined,
				through: (keyColumn, nameColumn) => ({
					table: linkTable,
					on,
					key: targetJoined.col(keyColumn),
					name: targetJoined.col(nameColumn)
				})
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------
// 5. assertPrismaSchema
// ---------------------------------------------------------------------------------------------

export type AssertPrismaSchemaOptions = {
	/**
	 * Postgres timestamp mode your source uses. When `'timestamptz'`, `assertPrismaSchema` also
	 * fails if any dataset references a Prisma `DateTime` field that lacks `@db.Timestamptz`
	 * (which would silently shift day buckets and period boundaries).
	 */
	timestamps?: 'utc' | 'timestamptz' | undefined
}

/** The tables and expressions `dataset` reads, with each joined table's `ON` clause. */
function collectDatasetNodes(dataset: AnyDataset): {
	tables: Set<TableRef>
	nodes: ExprNode[]
} {
	const tables = new Set<TableRef>()
	const queue: ExprNode[] = []
	const recordTable = (ref: TableRef) => {
		for (
			let cur: TableRef | undefined = ref;
			cur && !tables.has(cur);
			cur = cur.join?.parent
		) {
			tables.add(cur)
			if (cur.join) queue.push(cur.join.on)
		}
	}

	recordTable(dataset.from)
	for (const { node } of datasetExpressions(dataset)) queue.push(node)

	const nodes = new Set<ExprNode>()
	for (let next = queue.pop(); next; next = queue.pop()) {
		if (nodes.has(next)) continue
		nodes.add(next)
		walk(next, (inner) => {
			if (inner.kind === 'column' || inner.kind === 'exists') {
				recordTable(inner.table)
			}
		})
	}

	return { tables, nodes: [...nodes] }
}

/**
 * Zero-DB schema drift check: verifies that every table, schema and column referenced by
 * `datasets` matches Prisma's datamodel (`@@map`, `@@schema`, `@map`, and implicit M2M tables).
 * Throws one error listing every mismatch found. For Prisma 7 and older.
 */
export function assertPrismaSchema(
	datasets: readonly AnyDataset[],
	metadata: PrismaMetadataInput,
	options: AssertPrismaSchemaOptions = {}
): void {
	const schema = normalizeSchema(metadata)
	const issues: string[] = []
	const reported = new Set<string>()
	const addIssue = (msg: string) => {
		if (reported.has(msg)) return
		reported.add(msg)
		issues.push(msg)
	}
	const checkNativeTypes = options.timestamps === 'timestamptz'
	if (checkNativeTypes && schema.slim) {
		addIssue(
			`timestamps: 'timestamptz' checks each DateTime for @db.Timestamptz, but the metadata has no native types (${SLIM_HINT})`
		)
	}

	for (const dataset of datasets) {
		const { tables, nodes } = collectDatasetNodes(dataset)
		const missingTables = new Set<TableRef>()
		// A partition column, or a time field's DATE column, holds days: no zone to lose.
		const partitionDates = new Set(
			Object.values<TimeField>(dataset.time).flatMap((field) => [
				field.partitionDate,
				...(field.columnType === 'date' ? [field.column] : [])
			])
		)

		for (const ref of tables) {
			const key = tableKey(schema, ref)
			if (
				schema.modelsByDbTable.has(key) ||
				schema.implicitJoinTables.has(key)
			) {
				continue
			}
			missingTables.add(ref)
			const qualified = ref.schema ? `${ref.schema}.${ref.name}` : ref.name
			const byModel = schema.modelsByName.get(ref.name)
			const hint = byModel
				? ` (Prisma model "${byModel.name}" maps to "${byModel.schema ? `${byModel.schema}.` : ''}${byModel.dbName}")`
				: ''
			addIssue(
				`Dataset "${dataset.key}": table "${qualified}" does not exist in Prisma schema${hint}`
			)
		}

		for (const node of nodes) {
			const checkTimestamptz = checkNativeTypes && !partitionDates.has(node)
			walk(node, (inner) => {
				if (inner.kind !== 'column') return
				if (missingTables.has(inner.table)) return
				const key = tableKey(schema, inner.table)
				const implicit = schema.implicitJoinTables.get(key)
				if (implicit) {
					if (inner.column !== 'A' && inner.column !== 'B') {
						addIssue(
							`Dataset "${dataset.key}": implicit join table "${implicit.tableName}" only has columns "A" and "B" (found "${inner.column}")`
						)
					}
					return
				}
				const model = schema.modelsByDbTable.get(key)
				if (!model) return
				const field = model.columnsByDbName.get(inner.column)
				if (!field) {
					const byFieldName = model.fields.get(inner.column)
					const hint =
						byFieldName && byFieldName.kind !== 'object'
							? ` (Prisma field "${byFieldName.name}" maps to column "${byFieldName.dbName}" via @map)`
							: ''
					addIssue(
						`Dataset "${dataset.key}": column "${inner.table.name}.${inner.column}" does not exist on Prisma model "${model.name}"${hint}`
					)
					return
				}
				if (
					checkTimestamptz &&
					!schema.slim &&
					field.type === 'DateTime' &&
					field.nativeTypeName !== 'Timestamptz'
				) {
					addIssue(
						`Dataset "${dataset.key}": "${model.name}.${field.name}" is a Prisma DateTime without @db.Timestamptz, which stores UTC without a zone; use prismaSource(prisma) or postgresDialect({ timestamps: 'utc' })`
					)
				}
			})
		}
	}

	if (issues.length > 0) {
		throw new Error(
			`Prisma schema mismatch (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n- ${issues.join('\n- ')}`
		)
	}
}
