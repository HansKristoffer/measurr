# measurr

measurr is a small typed semantic layer, published to npm: datasets of measures and dimensions compiled to SQL for Postgres, ClickHouse and BigQuery, or evaluated over rows from an API, with chart shapes and dashboard metrics. The [README](README.md) is the user guide.

## Consumers & Stability

measurr follows strict semver (`1.0.0+`). A breaking change (runtime or type-only) must be titled `feat!:` (or carry a `BREAKING CHANGE:` footer) with migration notes in the PR body. The runtime exports of every entrypoint in `package.json` `exports` are locked by `src/api-surface.test.ts`; exported types are not, so treat removing or narrowing one as breaking too.

## Before a PR

```sh
bun run lint && bun test && bun run build && bun run verify:package
```

This is what CI runs. The Postgres, ClickHouse and BigQuery tests skip unless their URLs are set, and CI sets them: see [Development](README.md#development) when a change touches a dialect or generated SQL.

## Releasing

The PR title decides the release, and CI rejects a title that is not a conventional commit. Release Please writes the version in `package.json` and `CHANGELOG.md` in its release PR: leave both to it. See [docs/releasing.md](docs/releasing.md).
