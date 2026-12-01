# Changelog

## [1.0.0](https://github.com/HansKristoffer/measurr/compare/v0.12.0...v1.0.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* add fail-closed rowScope, money safety, groupingSets, row drill-down, and declarative rollups ([#26](https://github.com/HansKristoffer/measurr/issues/26))

### Features

* add fail-closed rowScope, money safety, groupingSets, row drill-down, and declarative rollups ([#26](https://github.com/HansKristoffer/measurr/issues/26)) ([057c5ed](https://github.com/HansKristoffer/measurr/commit/057c5edd9d7595349a31dbd411da42f795fec32f))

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
