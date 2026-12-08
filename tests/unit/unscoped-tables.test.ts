import { pgSchema, pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { MissingScopeRuleError } from "../../src/index";
import { normalizeOptions } from "../../src/internal/options";
import { createRelationalWithGuard } from "../../src/internal/relational";
import {
  createRelationalSchemaResolver,
  type RelationalSchemaResolver,
} from "../../src/internal/relational/schema";

import {
  aliasedTable,
  createFakeDb,
  createScopedDb,
  eq,
  projectsTbl,
  scopeByColumn,
  tasksTbl,
  usersTbl,
} from "./fixtures";

const auditSchema = pgSchema("audit");
const auditUsersTbl = auditSchema.table("users", { id: text("id").primaryKey() });
const notesTbl = pgTable("notes", {
  id: text("id").primaryKey(),
  taskId: text("task_id").notNull(),
});

function createDeclaredDb(unscopedTables: Parameters<typeof createScopedDb>[1]["unscopedTables"]) {
  const rawDb = createFakeDb();
  const scopedDb = createScopedDb(rawDb, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    rules: [scopeByColumn(projectsTbl, projectsTbl.workspaceId)],
    unscopedTables,
  });
  return { rawDb, scopedDb };
}

describe("createScopedDb unscopedTables", () => {
  it("keeps passing unruled tables through when unscopedTables is not declared", () => {
    const rawDb = createFakeDb();
    const scopedDb = createScopedDb(rawDb, {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      rules: [scopeByColumn(projectsTbl, projectsTbl.workspaceId)],
    });

    expect(() => scopedDb.select().from(usersTbl)).not.toThrow();
    expect(() => scopedDb.insert(usersTbl)).not.toThrow();
  });

  it("allows listed tables and still scopes ruled tables", () => {
    const { rawDb, scopedDb } = createDeclaredDb([usersTbl]);

    expect(() => scopedDb.select().from(usersTbl).where(eq(usersTbl.id, "user-1"))).not.toThrow();
    expect(() => scopedDb.insert(usersTbl)).not.toThrow();
    expect(() => scopedDb.update(usersTbl)).not.toThrow();
    expect(() => scopedDb.delete(usersTbl)).not.toThrow();

    scopedDb
      .select()
      .from(projectsTbl)
      .innerJoin(usersTbl, eq(usersTbl.id, projectsTbl.name))
      .where(eq(projectsTbl.workspaceId, "workspace-1"));
    expect(rawDb._state.selectCondition).toBeDefined();
  });

  it("fails closed for select roots, joins, and mutations on tables with no rule", () => {
    const { scopedDb } = createDeclaredDb([usersTbl]);

    expect(() => scopedDb.select().from(tasksTbl)).toThrow(MissingScopeRuleError);
    expect(() => scopedDb.selectDistinct().from(tasksTbl)).toThrow(MissingScopeRuleError);
    expect(() =>
      scopedDb.select().from(projectsTbl).leftJoin(tasksTbl, eq(tasksTbl.projectId, "p")),
    ).toThrow(MissingScopeRuleError);
    expect(() =>
      scopedDb.select().from(projectsTbl).innerJoin(tasksTbl, eq(tasksTbl.projectId, "p")),
    ).toThrow(MissingScopeRuleError);
    expect(() => scopedDb.insert(tasksTbl)).toThrow(MissingScopeRuleError);
    expect(() => scopedDb.update(tasksTbl)).toThrow(MissingScopeRuleError);
    expect(() => scopedDb.delete(tasksTbl)).toThrow(
      'Table "tasks" has no workspace scope rule and is not listed in unscopedTables.',
    );
  });

  it("treats an empty list as every table needing a rule", () => {
    const { scopedDb } = createDeclaredDb([]);

    expect(() => scopedDb.select().from(usersTbl)).toThrow(MissingScopeRuleError);
  });

  it("applies inside transactions", async () => {
    const { scopedDb } = createDeclaredDb([usersTbl]);

    await expect(
      scopedDb.transaction(async (tx) => {
        tx.select().from(tasksTbl);
      }),
    ).rejects.toThrow(MissingScopeRuleError);
  });

  it("allows aliases of listed tables but not same-named tables in another schema", () => {
    const { scopedDb } = createDeclaredDb([usersTbl]);

    expect(() => scopedDb.select().from(aliasedTable(usersTbl, "u"))).not.toThrow();
    expect(() => scopedDb.select().from(aliasedTable(auditUsersTbl, "u"))).toThrow(
      MissingScopeRuleError,
    );
    expect(() => scopedDb.select().from(aliasedTable(tasksTbl, "t"))).toThrow(
      MissingScopeRuleError,
    );
  });

  it("matches aliases of listed tables that live in a named schema", () => {
    const { scopedDb } = createDeclaredDb([auditUsersTbl]);

    expect(() => scopedDb.select().from(aliasedTable(auditUsersTbl, "u"))).not.toThrow();
    expect(() => scopedDb.select().from(aliasedTable(usersTbl, "u"))).toThrow(
      MissingScopeRuleError,
    );
  });

  it("fails closed for objects that are not tables", () => {
    const { scopedDb } = createDeclaredDb([usersTbl]);

    expect(() => scopedDb.select().from({} as typeof usersTbl)).toThrow(
      'Table "<unknown>" has no workspace scope rule',
    );
  });

  it("rejects a table that is declared both scoped and unscoped", () => {
    expect(() => createDeclaredDb([projectsTbl])).toThrow(
      'Table "projects" has a scope rule and is also listed in unscopedTables.',
    );
  });

  it("uses the custom missingRule error factory", () => {
    const scopedDb = createScopedDb(createFakeDb(), {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      rules: [],
      unscopedTables: [],
      errors: {
        missingRule: (tableName, scopeName, scopeValue) =>
          new Error(`${tableName}/${scopeName}/${scopeValue}`),
      },
    });

    expect(() => scopedDb.select().from(tasksTbl)).toThrow("tasks/workspace/workspace-1");
  });
});

describe("unscopedTables and the relational query API", () => {
  const projectsRule = scopeByColumn(projectsTbl, projectsTbl.workspaceId);
  const declaredOptions = normalizeOptions({
    scopeName: "workspace",
    scopeValue: "workspace-1",
    rules: [projectsRule],
    unscopedTables: [usersTbl],
  });
  const resolver = createRelationalSchemaResolver({
    _: {
      schema: {
        users: { relations: {}, columns: { id: usersTbl.id } },
        tasks: { relations: {}, columns: { id: tasksTbl.id } },
        projects: { relations: {}, columns: { id: projectsTbl.id } },
        notes: {
          relations: { task: { referencedTable: tasksTbl }, author: { referencedTable: usersTbl } },
          columns: { id: notesTbl.id },
        },
      },
    },
  }) as RelationalSchemaResolver;

  function fakeQuery() {
    return {
      findFirst: async (_config?: Record<string, unknown>) => undefined,
      findMany: async (_config?: Record<string, unknown>) => [],
    };
  }

  it("allows a relational root on a listed table", async () => {
    const guarded = createRelationalWithGuard(fakeQuery(), "users", declaredOptions, resolver);

    await expect(guarded.findMany()).resolves.toEqual([]);
    await expect(guarded.findFirst()).resolves.toBeUndefined();
  });

  it("fails closed for a relational root on a table with no rule", () => {
    const guarded = createRelationalWithGuard(fakeQuery(), "tasks", declaredOptions, resolver);

    expect(() => guarded.findMany()).toThrow(MissingScopeRuleError);
  });

  it("fails closed when the relational root's table cannot be resolved", () => {
    const unresolvable = createRelationalWithGuard(fakeQuery(), "ghost", declaredOptions, resolver);
    const withoutSchema = createRelationalWithGuard(
      fakeQuery(),
      "users",
      declaredOptions,
      undefined,
    );

    expect(() => unresolvable.findMany()).toThrow('cannot resolve the table for "db.query.ghost"');
    expect(() => withoutSchema.findMany()).toThrow('cannot resolve the table for "db.query.users"');
  });

  it("reads the root table from the query builder when there is no relational schema", async () => {
    // The RQBv2 line has no `db._.schema`; its query builders still carry their table.
    const listed = createRelationalWithGuard(
      { ...fakeQuery(), table: usersTbl },
      "users",
      declaredOptions,
      undefined,
    );
    const unlisted = createRelationalWithGuard(
      { ...fakeQuery(), table: tasksTbl },
      "tasks",
      declaredOptions,
      undefined,
    );
    const notATable = createRelationalWithGuard(
      { ...fakeQuery(), table: "users" },
      "users",
      declaredOptions,
      undefined,
    );

    await expect(listed.findMany()).resolves.toEqual([]);
    expect(() => unlisted.findMany()).toThrow(MissingScopeRuleError);
    expect(() => notATable.findMany()).toThrow('cannot resolve the table for "db.query.users"');
  });

  it("fails closed for a ruled table reached through a db.query key its rule does not name", () => {
    const guarded = createRelationalWithGuard(fakeQuery(), "projects", declaredOptions, resolver);

    expect(() => guarded.findMany()).toThrow(
      'Table "projects" has a scope rule, but none with queryName "projects"',
    );
  });

  it("checks nested `with` includes against unscopedTables", async () => {
    const listedRoot = normalizeOptions({
      scopeName: "workspace",
      scopeValue: "workspace-1",
      rules: [projectsRule],
      unscopedTables: [usersTbl, notesTbl],
    });
    const guarded = createRelationalWithGuard(fakeQuery(), "notes", listedRoot, resolver);

    await expect(guarded.findMany({ with: { author: true } })).resolves.toEqual([]);
    expect(() => guarded.findMany({ with: { task: true } })).toThrow(MissingScopeRuleError);
  });

  it("guards unruled db.query roots even when no rule declares a queryName", () => {
    const rawDb = createFakeDb();
    const scopedDb = createScopedDb(rawDb, {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      rules: [projectsRule],
      unscopedTables: [],
    });

    expect(() => scopedDb.query.users.findMany()).toThrow(
      'cannot resolve the table for "db.query.users"',
    );
  });
});
