# Changelog

## [1.3.0](https://github.com/HansKristoffer/measurr/compare/v1.2.0...v1.3.0) (2026-12-23)


### Features

* add postgresSource, a read-only source over a pg pool for Prisma 8 ([#46](https://github.com/HansKristoffer/measurr/issues/46)) ([998a02b](https://github.com/HansKristoffer/measurr/commit/998a02b3bf4956462b6c1dfe2b705490f92c9546))

## [1.2.0](https://github.com/HansKristoffer/measurr/compare/v1.1.3...v1.2.0) (2026-12-22)


### Features

* reuse what was counted over finished days (historyTtlMs) ([#43](https://github.com/HansKristoffer/measurr/issues/43)) ([4a652de](https://github.com/HansKristoffer/measurr/commit/4a652de98d15ca0b297541a1061068e3817ee798))

## [1.1.3](https://github.com/HansKristoffer/measurr/compare/v1.1.2...v1.1.3) (2026-12-19)


### Performance Improvements

* speed up broad-tenant Postgres distinct and open-dimension time series ([#41](https://github.com/HansKristoffer/measurr/issues/41)) ([b70b7d2](https://github.com/HansKristoffer/measurr/commit/b70b7d2f982d8f4c8309c1f01cba017416b6142a))

## [1.1.2](https://github.com/HansKristoffer/measurr/compare/v1.1.1...v1.1.2) (2026-12-14)


### Bug Fixes

* harden grouping-set bounds, column packing, distinct caps, and backpressure accounting ([3c52d3c](https://github.com/HansKristoffer/measurr/commit/3c52d3c5ec9a5c1d264b312e894223597a73b834))


### Performance Improvements

* ambient batching, 2-stage distinct grouping sets, cross-period coalescing, and LPT backpressure scheduling ([71379d4](https://github.com/HansKristoffer/measurr/commit/71379d45b96166782ad0a89c017116e169634c24))
* ambient batching, 2-stage distinct grouping sets, cross-period coalescing, and LPT backpressure scheduling ([778e765](https://github.com/HansKristoffer/measurr/commit/778e7651b302b3c5c3f4ec0c5e892a6a9da29e42))

## [1.1.1](https://github.com/HansKristoffer/measurr/compare/v1.1.0...v1.1.1) (2026-12-13)


### Performance Improvements

* speed up analytics queries and fix grouped results ([#37](https://github.com/HansKristoffer/measurr/issues/37)) ([fc72d2d](https://github.com/HansKristoffer/measurr/commit/fc72d2d52e07d34a768b5c53afe97f46ff24c663))

## [1.1.0](https://github.com/HansKristoffer/measurr/compare/v1.0.0...v1.1.0) (2026-12-07)


### Features

* add OpenTelemetry tracer option for analytics, batches and metrics ([#35](https://github.com/HansKristoffer/measurr/issues/35)) ([c83e3c7](https://github.com/HansKristoffer/measurr/commit/c83e3c73ed3d552581753551d851743505569008))

## [1.0.0](https://github.com/HansKristoffer/measurr/compare/v0.12.0...v1.0.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* add fail-closed rowScope, money safety, groupingSets, row drill-down, and declarative rollups ([#26](https://github.com/HansKristoffer/measurr/issues/26))

### Features

* add fail-closed rowScope, money safety, groupingSets, row drill-down, and declarative rollups ([#26](https://github.com/HansKristoffer/measurr/issues/26)) ([057c5ed](https://github.com/HansKristoffer/measurr/commit/057c5edd9d7595349a31dbd411da42f795fec32f))
* day-grain time fields with a declared timezone ([e6d09a2](https://github.com/HansKristoffer/measurr/commit/e6d09a2371d3cd3022c99050b7035bf8d4c0114d))
* day-grain time fields with a declared timezone ([1f8223f](https://github.com/HansKristoffer/measurr/commit/1f8223f94e06eae7f9dbf4624d392772357a2882))
* describe datasets for a model, export the period conversion, and document lessons from a hand-rolled engine ([38d4a4a](https://github.com/HansKristoffer/measurr/commit/38d4a4a51bc89f4bcf6d73a653939ee0396c19c8))
* describe datasets for a model, export the period conversion, and document migrating a metrics engine ([6cb7b73](https://github.com/HansKristoffer/measurr/commit/6cb7b7336def4db656f44556dcae1352448d9059))
* measure.perDay for rates per day of the period ([3706188](https://github.com/HansKristoffer/measurr/commit/37061888e8f609c8c0727fb01099a1503e77d290))
* multi-measure time series, pivot totals from grouping sets, and distinct counts on rollups ([c52c910](https://github.com/HansKristoffer/measurr/commit/c52c910196f8ecf0a1155f6c795c04e44b281b94))


### Bug Fixes

* a mixed query without a one-pass sibling keeps one statement per period ([e03e95f](https://github.com/HansKristoffer/measurr/commit/e03e95f066f823330f3bd69b481094adcdde6ff2))
* a week rollup no longer serves month, quarter or year buckets ([af29c38](https://github.com/HansKristoffer/measurr/commit/af29c383b12433ea2e603dd91c9641b3d8362c97))
* **bigquery:** bucket a DATE column without a timezone ([bdcf3dd](https://github.com/HansKristoffer/measurr/commit/bdcf3dd33272f2466e37738964bf1c0891f417c8))
* ClickHouse now rejects an exists() inside a joined table's ON clause, ([5ee0d53](https://github.com/HansKristoffer/measurr/commit/5ee0d5399ce632762867bc2954791864236dfc57))
* don't cache rows a row source loaded while their table was invalidated ([ce87844](https://github.com/HansKristoffer/measurr/commit/ce878445c7a6937b5c3072ec3b5191a4af5a1d62))
* explain partition bounds for grouping sets and rows, and key cached lookups by timezone ([0031895](https://github.com/HansKristoffer/measurr/commit/0031895e5d742ae9e70b071013cf29ec4eb1e319))
* keep partition bounds when a rowScope bounds the time column ([9e1b111](https://github.com/HansKristoffer/measurr/commit/9e1b111d137d7955a9fbf143cbb76c7ccda30889))
* key a label lookup by timezone only when its period depends on it ([9c65e69](https://github.com/HansKristoffer/measurr/commit/9c65e6936a8131ee6416c2a6cb648916b52e83f3))
* order empty groups the same on every engine ([5445108](https://github.com/HansKristoffer/measurr/commit/5445108a115c00d7814e46992767c75bda180176))
* **period:** return no buckets for a period that is not zero-padded ([53189a8](https://github.com/HansKristoffer/measurr/commit/53189a8c7cc745ea259ede7fd8c87cf61d38dec9))
* **prisma:** check every column a dataset reads, from one datasetExpressions walk ([c7455d4](https://github.com/HansKristoffer/measurr/commit/c7455d4553b621dcfc87e3eabde723f78841eaef))
* **rows:** keep unwrap's per-shape overloads so it unwraps in generic code ([56e2133](https://github.com/HansKristoffer/measurr/commit/56e21336a9f412217219b8d10607b75e5b1b9001))


### Performance Improvements

* one statement per grouped comparison, two-stage distinct counts, faster query parsing ([#34](https://github.com/HansKristoffer/measurr/issues/34)) ([65b0ffa](https://github.com/HansKristoffer/measurr/commit/65b0ffac6aeb96f4715b1dfe0a8c853fe7329a2c))

## [0.12.0](https://github.com/HansKristoffer/measurr/compare/v0.11.0...v0.12.0) (2026-12-01)


### Features

* add measurr/bigquery, with shared scans, partition bounds and cost reporting ([#24](https://github.com/HansKristoffer/measurr/issues/24)) ([12ff492](https://github.com/HansKristoffer/measurr/commit/12ff492666f4d7e319c1ca98802e8599163a5144))

## [0.11.0](https://github.com/HansKristoffer/measurr/compare/v0.10.0...v0.11.0) (2026-11-29)


### Features

* export localDate, the local day an instant falls on ([#22](https://github.com/HansKristoffer/measurr/issues/22)) ([8068a8a](https://github.com/HansKristoffer/measurr/commit/8068a8a6260f4ab08d57227656a9ca6d031692e0))
* **prisma:** prismaSource takes a getter, and a null client fails on the query ([8068a8a](https://github.com/HansKristoffer/measurr/commit/8068a8a6260f4ab08d57227656a9ca6d031692e0))


### Bug Fixes

* **prisma:** assertPrismaSchema finds implicit many-to-many tables on Prisma 7's runtime model ([8068a8a](https://github.com/HansKristoffer/measurr/commit/8068a8a6260f4ab08d57227656a9ca6d031692e0))
* **shapes:** presentTimeseries keys can rename the measure when the series may be undefined ([8068a8a](https://github.com/HansKristoffer/measurr/commit/8068a8a6260f4ab08d57227656a9ca6d031692e0))


### Performance Improvements

* **query:** trim the query schema a model reads by about a sixth ([8068a8a](https://github.com/HansKristoffer/measurr/commit/8068a8a6260f4ab08d57227656a9ca6d031692e0))

## [0.10.0](https://github.com/HansKristoffer/measurr/compare/v0.9.1...v0.10.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* enum labels for values the column cannot hold, and a measure key shared with a dimension or derived measure, now fail typecheck. Optional output fields also allow undefined.

### Features

* share dashboard scans, add measurr/prisma and tighten dataset and query types ([#20](https://github.com/HansKristoffer/measurr/issues/20)) ([be65a43](https://github.com/HansKristoffer/measurr/commit/be65a43bb805c59eae6c9d30312b2ceb2d2de8fd))

## [0.9.1](https://github.com/HansKristoffer/measurr/compare/v0.9.0...v0.9.1) (2026-11-14)


### Bug Fixes

* ship CHANGELOG.md in the npm package ([18bf0f2](https://github.com/HansKristoffer/measurr/commit/18bf0f282cd868d51033ce81e93e9fdfda2bd628))
* ship CHANGELOG.md in the npm package ([43687ec](https://github.com/HansKristoffer/measurr/commit/43687ec2396b2192e28d1fc05388abb2c389c6aa))

## [0.9.0](https://github.com/HansKristoffer/measurr/compare/v0.8.0...v0.9.0) (2026-11-12)


### Features

* shared statements, rows from an API and stricter query types ([#16](https://github.com/HansKristoffer/measurr/issues/16)) ([4dccfa1](https://github.com/HansKristoffer/measurr/commit/4dccfa1d95fbdeda4422d40cbaf6824444838f4e))

## [0.8.0](https://github.com/HansKristoffer/measurr/compare/v0.7.0...v0.8.0) (2026-11-12)


### Features

* metric periods, resolve metrics and query options from platform reviews ([#14](https://github.com/HansKristoffer/measurr/issues/14)) ([20f675b](https://github.com/HansKristoffer/measurr/commit/20f675bc21ec707f42001f71ea13473fe5a81b19))

## [0.7.0](https://github.com/HansKristoffer/measurr/compare/v0.6.0...v0.7.0) (2026-10-21)


### Features

* ClickHouse dialect and resolved measures ([#11](https://github.com/HansKristoffer/measurr/issues/11)) ([d9e06ca](https://github.com/HansKristoffer/measurr/commit/d9e06ca2145fe413ed162dd043dc9815a31a0ca1))

## [0.6.0](https://github.com/HansKristoffer/measurr/compare/v0.5.0...v0.6.0) (2026-10-21)


### Features

* metric registry and presentation shapes ([#9](https://github.com/HansKristoffer/measurr/issues/9)) ([6c0f741](https://github.com/HansKristoffer/measurr/commit/6c0f74119bc3f317c08e7c37cf5ddab7e8a2f504))

## [0.5.0](https://github.com/HansKristoffer/measurr/compare/v0.4.0...v0.5.0) (2026-10-20)


### Features

* result cache, chart shapes and batch handler ([8ba4735](https://github.com/HansKristoffer/measurr/commit/8ba4735ff44f8455f29fc384700ed1a1c40bb5ad))
* result cache, chart shapes and batch handler for hellu metrics parity ([fb4982b](https://github.com/HansKristoffer/measurr/commit/fb4982bdf2d2750e9ce2e5b74323f653e7cd458e))

## [0.4.0](https://github.com/HansKristoffer/measurr/compare/v0.3.0...v0.4.0) (2026-10-10)


### Features

* global datasets and per-field access ([#5](https://github.com/HansKristoffer/measurr/issues/5)) ([bf7bb24](https://github.com/HansKristoffer/measurr/commit/bf7bb2436bf2a314b66ca7e6a38a6121553b6c9c))

## [0.3.0](https://github.com/HansKristoffer/measurr/compare/v0.2.0...v0.3.0) (2026-10-10)


### Features

* tenant lists and all-time periods ([#3](https://github.com/HansKristoffer/measurr/issues/3)) ([0638bc2](https://github.com/HansKristoffer/measurr/commit/0638bc2f6ef47bbdea68cb4fdb05e288b15b5b8b))

## [0.2.0](https://github.com/HansKristoffer/measurr/compare/v0.1.0...v0.2.0) (2026-10-07)


### Features

* let platform admins query every tenant with allTenants ([#1](https://github.com/HansKristoffer/measurr/issues/1)) ([ffc0e38](https://github.com/HansKristoffer/measurr/commit/ffc0e38a2af9c6154d945fed79b84d621f31a58e))

## 0.1.0 (2026-10-07)

Initial release.
