import type { ScopedTableRule } from "../types.js";
import { getRuleForTable, getTableLabel, type NormalizedCreateScopedDbOptions } from "./options.js";
import {
  assertNoRelationalWith,
  bindRelationalMethod,
  type RelationalMethod,
  type RelationalQueryAdapter,
  type RelationalTableQuery,
} from "./relational/adapter.js";
import { RqbV1RelationalAdapter } from "./relational/rqb-v1-adapter.js";
import { RqbV2RelationalAdapter } from "./relational/rqb-v2-adapter.js";
import type { RelationalSchemaResolver } from "./relational/schema.js";
import { scopeRelationalWith } from "./relational/with-scoping.js";

const RELATIONAL_ADAPTERS: RelationalQueryAdapter[] = [
  new RqbV2RelationalAdapter(),
  new RqbV1RelationalAdapter(),
];

/** Wrap findFirst/findMany for Drizzle's relational query API. */
export function createScopedTableQuery<TScope, TTableQuery extends RelationalTableQuery>(
  tableQuery: TTableQuery,
  rule: ScopedTableRule<TScope>,
  options: NormalizedCreateScopedDbOptions<TScope>,
  relationalSchema: RelationalSchemaResolver | undefined,
): TTableQuery {
  return getRelationalAdapter(tableQuery).wrap(tableQuery, rule, options, relationalSchema);
}

/**
 * Wrap an unscoped relational root. The root table itself is unscoped, but any nested `with` includes
 * that reach scoped tables still have their scope predicates injected (and fail closed when the
 * relational schema is unavailable), so an unscoped root cannot be used to load unscoped nested rows.
 */
export function createRelationalWithGuard<TScope, TTableQuery extends RelationalTableQuery>(
  tableQuery: TTableQuery,
  queryName: string,
  options: NormalizedCreateScopedDbOptions<TScope>,
  relationalSchema: RelationalSchemaResolver | undefined,
): TTableQuery {
  return new Proxy(tableQuery, {
    get(target, prop, receiver) {
      if (prop === "findFirst" || prop === "findMany") {
        return wrapWithGuard(
          bindRelationalMethod(target, prop),
          queryName,
          getQueryRootTable(target),
          options,
          relationalSchema,
        );
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function wrapWithGuard<TScope, TResult>(
  originalMethod: RelationalMethod<unknown, TResult>,
  queryName: string,
  rootTable: object | undefined,
  options: NormalizedCreateScopedDbOptions<TScope>,
  relationalSchema: RelationalSchemaResolver | undefined,
): RelationalMethod<unknown, TResult> {
  return (config) => {
    assertUnscopedRootAllowed(queryName, rootTable, options, relationalSchema);
    if (!relationalSchema) {
      assertNoRelationalWith(config, queryName);
      return originalMethod(config);
    }

    const scopedConfig = scopeRelationalWith(
      config as Record<string, unknown> | undefined,
      relationalSchema.relationsForTsName(queryName),
      relationalSchema,
      options,
      queryName,
    );
    return originalMethod(scopedConfig);
  };
}

/**
 * With `unscopedTables` declared, a relational root without a `queryName` rule must resolve to a
 * listed table. It fails closed when the table cannot be resolved, and when the table has a rule
 * that this `db.query` key does not name, since that root would otherwise run unscoped.
 */
function assertUnscopedRootAllowed<TScope>(
  queryName: string,
  rootTable: object | undefined,
  options: NormalizedCreateScopedDbOptions<TScope>,
  relationalSchema: RelationalSchemaResolver | undefined,
): void {
  if (!options.unscopedTableIndex) {
    return;
  }

  const table = rootTable ?? relationalSchema?.tableForTsName(queryName);
  if (!table) {
    throw new Error(
      `Scoped relational query cannot resolve the table for "db.query.${queryName}", so it cannot be checked against unscopedTables.`,
    );
  }

  if (getRuleForTable(table, options)) {
    throw new Error(
      `Table "${getTableLabel(table)}" has a scope rule, but none with queryName "${queryName}", so "db.query.${queryName}" cannot be scoped.`,
    );
  }
}

/**
 * Read the table a Drizzle relational query builder was created for. Both relational APIs keep it
 * on the builder, and it is the only source on the RQBv2 line, which has no `db._.schema` to
 * resolve a `db.query` key through.
 */
function getQueryRootTable(tableQuery: object): object | undefined {
  const table = (tableQuery as { table?: unknown }).table;
  return table && typeof table === "object" ? table : undefined;
}

function getRelationalAdapter(tableQuery: object): RelationalQueryAdapter {
  return RELATIONAL_ADAPTERS.find((candidate) =>
    candidate.supports(tableQuery),
  ) as RelationalQueryAdapter;
}
