/** One relation entry from Drizzle's relational config: only the referenced table is needed to scope it. */
export type RelationalRelation = { referencedTable?: object };
export type RelationalRelations = Record<string, RelationalRelation>;

/**
 * Resolves Drizzle's relational metadata so nested `with` includes can be scoped. Relations are
 * looked up either by the `db.query` key (Drizzle `tsName`) for the query root, or by the referenced
 * table object when recursing into deeper includes.
 */
export interface RelationalSchemaResolver {
  relationsForTsName(tsName: string): RelationalRelations | undefined;
  relationsForTable(table: object): RelationalRelations | undefined;
  /** Table object behind a `db.query` key, when it can be recovered from the relational config. */
  tableForTsName(tsName: string): object | undefined;
}

// The relational config object is stable per db instance, so resolvers are cached by its identity to
// avoid re-scanning the schema every time a scoped wrapper is created (apps often create one per request).
const resolverCache = new WeakMap<object, RelationalSchemaResolver>();

/**
 * Build a relational-metadata resolver from a Drizzle db handle, or `undefined` when the handle does
 * not expose relational config (no schema/relations were registered). Relational includes fail closed
 * when no resolver is available.
 */
export function createRelationalSchemaResolver(db: unknown): RelationalSchemaResolver | undefined {
  // `db._.schema` is Drizzle's internal relational config (the `TablesRelationalConfig`), not public
  // API. If a Drizzle version moves or reshapes it, this read yields `undefined` and callers fall back
  // to failing closed on any `with` include rather than scoping it incorrectly.
  const schema = (db as { _?: { schema?: Record<string, unknown> } } | undefined)?._?.schema;
  if (!schema || typeof schema !== "object") {
    return undefined;
  }

  const cached = resolverCache.get(schema);
  if (cached) {
    return cached;
  }

  const byTsName = new Map<string, RelationalRelations>();
  const byTable = new Map<object, RelationalRelations>();
  const tableByTsName = new Map<string, object>();

  for (const [tsName, config] of Object.entries(schema)) {
    const relations = extractRelations(config);
    byTsName.set(tsName, relations);
    const table = extractTable(config);
    if (table) {
      byTable.set(table, relations);
      tableByTsName.set(tsName, table);
    }
  }

  const resolver: RelationalSchemaResolver = {
    relationsForTsName: (tsName) => byTsName.get(tsName),
    relationsForTable: (table) => byTable.get(table),
    tableForTsName: (tsName) => tableByTsName.get(tsName),
  };
  resolverCache.set(schema, resolver);
  return resolver;
}

function extractRelations(config: unknown): RelationalRelations {
  const relations = (config as { relations?: unknown } | undefined)?.relations;
  return relations && typeof relations === "object" ? (relations as RelationalRelations) : {};
}

/**
 * Recover a table config's table object through one of its columns, which each hold a `.table`
 * back-reference. Drizzle's relational config does not expose the table object directly, so this reads
 * the internal `columns[].table` link; if that shape ever changes it returns `undefined` and the table
 * simply cannot be looked up by object, which callers treat as fail-closed for that include.
 */
function extractTable(config: unknown): object | undefined {
  const columns = (config as { columns?: Record<string, unknown> } | undefined)?.columns;
  if (!columns || typeof columns !== "object") {
    return undefined;
  }
  for (const column of Object.values(columns)) {
    const table = (column as { table?: unknown } | undefined)?.table;
    if (table && typeof table === "object") {
      return table;
    }
  }
  return undefined;
}
