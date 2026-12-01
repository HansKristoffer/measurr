import { describe, expect, test } from 'bun:test'
import * as bigquery from './dialects/bigquery.js'
import * as clickhouse from './dialects/clickhouse.js'
import * as postgres from './dialects/postgres.js'
import * as handler from './handler.js'
import * as root from './index.js'
import * as metrics from './metrics.js'
import * as prisma from './prisma.js'
import * as rows from './rows.js'
import * as shapes from './shapes.js'
import * as testing from './testing.js'

const keysOf = (mod: Record<string, unknown>) => Object.keys(mod).sort()

describe('public API surface lock', () => {
	test('exports match snapshot across all 10 package entrypoints', () => {
		const surface = {
			'.': keysOf(root),
			'./postgres': keysOf(postgres),
			'./prisma': keysOf(prisma),
			'./clickhouse': keysOf(clickhouse),
			'./bigquery': keysOf(bigquery),
			'./shapes': keysOf(shapes),
			'./handler': keysOf(handler),
			'./metrics': keysOf(metrics),
			'./rows': keysOf(rows),
			'./testing': keysOf(testing)
		}
		expect(surface).toMatchSnapshot()
	})
})
