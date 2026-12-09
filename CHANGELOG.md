# Changelog

All notable user-visible changes to this project are documented in this file.

## [Unreleased]

### Added

- `references` option on `scopeByColumn` (both forms). Each entry names a column on the scoped table and the column it must match on another scoped table. Before an insert, update, or `onConflictDoUpdate` that sets the column, the wrapper verifies the written values exist inside the current scope of the target table and throws the new `InvalidScopedReferenceError` otherwise. Values that cannot be verified up front (SQL expressions, placeholders) fail closed.
- `errors.invalidReference` factory for customizing that error, and the `ScopeReferenceEntry` type.
- `scopeByParent(table, parent, options)` for tables that have no scope column and belong to the scope through one or more parent tables, such as comments on a task or a join table. Reads, updates, deletes, and upsert conflict updates are limited to rows whose parent key is inside the parent's scope; inserts and updates that set a parent key verify it like a scoped reference. Exports `ScopeByParentOptions` and `ScopePredicateResolver`.

### Fixed

- Scoped `insert(...)` results keep `.returning(...)`, `.onConflictDoNothing(...)`, and `.onConflictDoUpdate(...)` in their types on Drizzle 1.0 RC 6, whose `db.insert(table, ...columns)` signature the raw builder inference did not match.

## [0.17.0] - 2026-09-03

### Changed

- `InferSelection` and scoped select projections now resolve through Drizzle's own `SelectResultFields`, so inference is identical before and after joins and whole-table projection entries resolve to rows. Unsupported leaf shapes are now `never`, as in Drizzle, instead of `unknown`.
- Scoped `orderBy(...)` and `groupBy(...)` accept `Column | SQL | SQL.Aliased` instead of `any`.
- Scoped `insert(...).values(...)` and `update(...).set(...)` payloads now use the dialect's own Drizzle types (`PgInsertValue`, `SQLiteInsertValue`, `MySqlInsertValue`, and the matching update set sources), selected by the table's dialect, so placeholders and column references are accepted exactly as in raw Drizzle. Other dialects keep the table-derived fallback.
- `select(...)`, `selectDistinct(...)`, and `selectDistinctOn(...)` projections are constrained to Drizzle's `SelectedFields`, so non-selection objects are rejected at compile time.

### Fixed

- Preserve nullable column types in explicit scoped select projections, including nested selection objects.
- Match Drizzle's result nullability for explicit scoped left-join projections, including nested objects from the optional table.
- Type no-argument scoped `select()` results after `.leftJoin(...)` / `.innerJoin(...)` as Drizzle's nested per-table rows, with left-joined tables nullable, instead of flat root rows.

## [0.16.0] - 2026-08-12

### Fixed

- Share one scoped select execution through synchronous post-`where` chaining, so one awaited query executes once instead of once per chained modifier.

## [0.15.0] - 2026-07-26

### Added

- Scope nested relational `with` includes on the callback/SQL relational query API (Drizzle 0.45). Each included relation whose target table has a rule now has that rule's scope predicate injected into its own `where`, recursively, so eager-loaded relations cannot surface another scope's rows. Included tables without a rule load normally, and an include fails closed when the wrapper cannot resolve a relation to a table or a rule cannot produce its predicate.

### Changed

- Publish the package under the `@modem-dev/drizzle-scoped-db` npm scope instead of `@modemdev/drizzle-scoped-db`.
- Relational `with` includes on the callback/SQL API are now scoped instead of rejected. They previously failed closed with "does not support nested `with` relations". The RQBv2 object-filter API (Drizzle 1.0) still fails closed on `with` until object-filter injection into nested relations is supported.

## [0.14.0] - 2026-07-07

### Breaking changes

- `scopeByColumn(table, table.column)` now infers insert/update validation keys from the table property by default. Rules that previously scoped reads only will now reject cross-scope insert/update payloads unless validation is disabled explicitly with `insertKey: false` or `updateKey: false`.

### Changed

- Common single-column rules no longer need `insertKey`; Drizzle table metadata maps `workspaceId: text("workspace_id")` to the `workspaceId` insert/update payload key automatically.

## [0.13.0] - 2026-07-07

### Breaking changes

- This pre-1.0 minor release intentionally removes `defineScopedTable(...)` and `ScopedTableRule` from the public entrypoint. Prefer declarative `scopeByColumn(...)` / `scopeByPredicate(...)` rules, or use an explicit unsafe escape for bespoke query paths.
- Remove the legacy `hasScopeInConflictTarget` custom-rule hook. Scoped PostgreSQL/SQLite upserts now derive their conflict-update guard from the rule's injected `where(scopeValue)` predicate and attach it to `setWhere`.

### Added

- Extend `scopeByColumn(...)` to accept composite column scopes, deriving guard predicate injection, insert/update validation, strict SQL validation, and RQBv2 object filters from one declaration.
- Add `scopeByPredicate(...)` for one or more non-equality predicates such as soft deletes, with strict SQL validation derived from declared columns.

### Changed

- Simplify the README API docs by moving advanced wrapper options out of the primary path.
- Throw a clear error when a `scopeByColumn(...)` column map's default resolver receives a primitive scope value, instead of silently resolving to `undefined` and producing always-empty guards. Use the single-column form for primitive scopes or supply an explicit `value` resolver.

## [0.12.0] - 2026-07-04

### Added

- Add real-driver PostgreSQL and SQLite integration coverage for scoped joins, including joined-table scope predicates, left-join outer-row preservation, unscoped roots joined to scoped tables, and fail-closed joined aliases.
- Add real-driver `selectDistinct` / PostgreSQL `selectDistinctOn` coverage plus public type-surface checks for real dialect DB types and emitted declarations.
- Add real-driver PostgreSQL and SQLite mutation coverage for strict-false bulk updates/deletes, awaitable inserts/upserts without `returning()`, guarded runtime mutation surfaces, and transaction mutation rollback/no-op behavior.

### Changed

- Document strict-mode validation as syntactic scope-context detection, with regression coverage that the injected predicate remains the authoritative runtime guard.

### Fixed

- Block scoped mutation and insert result proxies from forwarding unknown raw Drizzle builder methods, preventing post-scope builder escapes such as PostgreSQL update `.from(...).where(...)` from overwriting injected scope predicates.
- Fail closed for Drizzle relational query `with` includes on scoped wrappers, preventing nested relation loads from bypassing scoped table rules until nested scoping is supported.
- Fail closed when a scoped table rule cannot produce its scope predicate, preventing custom rules from accidentally executing protected selects, joins, updates, or deletes without defense-in-depth scope injection.
- Validate cached scoped rule indexes against the current rules array contents, avoiding stale lookups if callers mutate a rules array between `createScopedDb(...)` calls.
- Preserve synchronous transaction callback semantics for sync Drizzle drivers, allowing scoped SQLite/sql.js transactions to roll back on synchronous callback errors instead of forcing an async callback wrapper.
- Forward scoped mutation `.run()` terminal execution when the underlying dialect exposes it, so sync drivers can execute scoped mutations inside synchronous transaction callbacks without reopening raw builder chaining.

## [0.11.0] - 2026-06-30

### Added

- Add Drizzle 1.0 RQBv2 relational object-filter scoping for `scopeByColumn` rules, including fail-closed handling for unsupported relational where shapes and custom rules without RQBv2 object-filter support.

### Changed

- Clean `dist` and the TypeScript build-info cache before `pnpm build`, preventing stale local package artifacts after source files move or are deleted.

## [0.10.1] - 2026-06-30

### Fixed

- Restore strict relational `db.query.*` where-callback scope detection when schema keys differ from SQL table names, preventing false missing-scope errors for correctly scoped queries.

## [0.10.0] - 2026-06-30

### Added

- Scoped PostgreSQL/SQLite `.onConflictDoUpdate(...)` now injects the table rule's `where(scopeValue)` predicate into `setWhere`, so cross-scope conflicts safely no-op.

### Changed

- Relax scoped PostgreSQL/SQLite `.onConflictDoUpdate(...)` conflict-target validation: any conflict target is allowed while insert/update payload validators still run and scope-column reassignment still throws.
- Stop exposing raw `execute` on scoped wrappers; use `_unsafeUnscopedDb.execute(...)` when intentionally running raw SQL.
- Reject aliases of scoped tables unless the alias has its own explicit scoped rule, preventing aliases from silently bypassing rule lookup.

### Fixed

- Prevent scoped insert/update/delete result chaining from leaking raw Drizzle builders through `.returning()`, second `.where(...)`, or `$dynamic()`.

## [0.9.0] - 2026-06-29

### Added

- Expose scoped PostgreSQL/SQLite `.onConflictDoUpdate(...)` and `.onConflictDoNothing(...)` after `.values(...)`; conflict updates are forwarded only after runtime validation proves the conflict target includes the scope and the `set` payload cannot move the row across scopes.
- Add `InvalidScopedConflictTargetError` and the `invalidConflictTarget` error hook for scoped upsert validation failures.

## [0.8.0] - 2026-06-27

### Added

- Forward dialect-native terminal methods through scoped mutation results when the underlying builder provides them: `.returning(...)` on scoped insert/update/delete (Postgres/SQLite), and `.$returningId()` on scoped inserts (MySQL). Each method stays hidden for dialects that lack it (for example MySQL exposes no RETURNING clause).
- Add `.$unsafeUnscoped()` on scoped insert results: a loud, local escape that returns the raw dialect insert builder (already carrying the scoped `.values(...)` payload) so conflict/upsert methods can be chained explicitly, e.g. `db.insert(tbl).values(row).$unsafeUnscoped().onConflictDoUpdate(...)`. The conflict methods (`onConflictDoNothing` / `onConflictDoUpdate` / `onDuplicateKeyUpdate`) are intentionally withheld from the scoped result itself, because an upsert's conflict target, `set`, and `where` clauses fall outside the scope predicate that `.values(...)` injects and must be audited at the call site.
- Expose `.groupBy(...)` and `.having(...)` on scoped select query builders so aggregate queries can be expressed through the guardrailed facade instead of dropping to the raw handle.

### Changed

- `createScopedDb` now returns an explicit scoped wrapper type instead of the raw database type, so TypeScript no longer exposes raw Drizzle builder methods that the protected scoped facade does not provide.
- Scoped `.returning(...)` now infers row types from the target table (and projection columns) instead of degrading to `unknown`, so destructured/awaited insert/update/delete results stay precisely typed.
- `InferSelection` now preserves `sql<T>` fragments, aliased `sql<T>().as()` fragments, and nested selection objects (previously collapsed to `never`), and falls back to `unknown` rather than `never` for unrecognized leaves, keeping custom projections usable downstream.
- Scoped `.leftJoin(...)` / `.innerJoin(...)` now accept `SQL | undefined` for the join condition, matching Drizzle's own signature and the result of composing predicates with `and(...)` / `or(...)`.

### Fixed

- Scoped `.values(...)` / `.set(...)` payloads now accept Drizzle `sql` template expressions for individual column values, matching Drizzle's own insert/update signatures (previously a raw `SQL` column value was rejected by the scoped payload type).
- `.$unsafeUnscoped()` now returns a builder whose conflict/upsert chains preserve the table-precise `.returning(...)` row type instead of widening to `Record<string, unknown>`, so `db.insert(tbl).values(row).$unsafeUnscoped().onConflictDoUpdate(...).returning()` stays column-accurate.

## [0.7.0] - 2026-06-26

### Added

- Inject scope predicates for joined tables with declared rules in select query builders.
- Add `InvalidScopedUpdateError` and update payload validation via `updateKey` (falls back to `insertKey`) to prevent scope column reassignment during updates.
- Add Drizzle ORM 1.0 release candidate peer dependency support and CI compatibility checks.
- Add repository social preview artwork, before/after diagram, and release benchmark gate.

### Changed

- Make strict mode the default; opt out with `strict: false`.
- Reframe README: scope-first positioning (tenant as example), TL;DR, badges, RLS comparison table, and use cases section.

### Fixed

- Prevent double `.where()` from overwriting the injected scope predicate — scoped builders now return facades that hide scope-unsafe methods.
- Inject scope predicates for joined tables even when the root table is unscoped, closing a read-path leak.
- Strict-mode scope detection now matches the table's original (pre-alias) name, fixing false positives when joined tables share a column name while remaining safe for aliased self-joins.

## [0.6.0] - 2026-06-23

### Added

- Initial standalone package setup with typed Drizzle scoped DB helpers.

### Changed

- Configure the package for public npm publishing.
