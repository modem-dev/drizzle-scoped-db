import { type Column, getTableName } from "drizzle-orm";

import type { ScopedTableRule } from "./types.js";

/** The part of a dialect's `getTableConfig(table)` result that the foreign-key check reads. */
export type ForeignKeyTableConfig = {
  foreignKeys: readonly {
    reference: () => {
      columns: readonly Column[];
      foreignTable: object;
      foreignColumns: readonly Column[];
    };
  }[];
};

/** A foreign key between two scoped tables that does not carry the scope column. */
export type UnscopedForeignKey = {
  /** SQL name of the referencing table. */
  table: string;
  /** SQL names of the referencing columns. */
  columns: string[];
  /** SQL name of the referenced table. */
  foreignTable: string;
  /** SQL names of the referenced columns. */
  foreignColumns: string[];
};

/** SQL column name per scope component. */
type ScopeColumnNames = Map<string, string>;

function scopeColumnNames(scopeColumns: Readonly<Record<string, Column>>): ScopeColumnNames {
  return new Map(
    Object.entries(scopeColumns).map(([component, column]) => [component, column.name]),
  );
}

/**
 * List the foreign keys between `scopeByColumn` tables that the database would let cross scopes:
 * keys whose column pairs do not match each scope column of the referenced table to the same scope
 * component on the referencing table. Pass the `getTableConfig` of the dialect the tables were defined with.
 * Only foreign keys declared in the Drizzle schema are visible, and tables scoped by a predicate
 * are skipped because they declare no scope column to look for.
 */
export function findUnscopedForeignKeys<TScope>(
  rules: readonly ScopedTableRule<TScope>[],
  getTableConfig: (table: never) => ForeignKeyTableConfig,
): UnscopedForeignKey[] {
  // Columns are matched by SQL name: a foreign key's columns always belong to its own two tables,
  // and Postgres hands table-level foreign keys copies of the table's column objects.
  const scopeColumnsByTable = new Map<object, ScopeColumnNames | undefined>(
    rules.map((rule) => [rule.table, rule.scopeColumns && scopeColumnNames(rule.scopeColumns)]),
  );
  const findings: UnscopedForeignKey[] = [];

  for (const rule of rules) {
    const scopeColumns = scopeColumnsByTable.get(rule.table);
    if (!scopeColumns) {
      continue;
    }

    for (const foreignKey of getTableConfig(rule.table as never).foreignKeys) {
      const reference = foreignKey.reference();
      const foreignScopeColumns = scopeColumnsByTable.get(reference.foreignTable);
      if (!foreignScopeColumns) {
        continue;
      }

      const columns = reference.columns.map((column) => column.name);
      const foreignColumns = reference.foreignColumns.map((column) => column.name);
      // Each scope component of the referenced table must be paired with the same component here.
      // Pairing it with a different one (workspace with region) would still let scopes cross.
      const carriesScope = [...foreignScopeColumns].every(([component, foreignScopeColumn]) => {
        const position = foreignColumns.indexOf(foreignScopeColumn);
        return position !== -1 && columns[position] === scopeColumns.get(component);
      });
      if (!carriesScope) {
        findings.push({
          table: getTableName(rule.table),
          columns,
          foreignTable: getTableName(reference.foreignTable as typeof rule.table),
          foreignColumns,
        });
      }
    }
  }

  return findings;
}
