import { PgDialect, pgTable, text } from "drizzle-orm/pg-core";

import { scopeByParent } from "../../src/index";

import {
  createFakeDb,
  createScopedDb,
  eq,
  InvalidScopedInsertError,
  InvalidScopedUpdateError,
  MissingScopedWhereError,
  projectsTbl,
  scopeByColumn,
  scopeByPredicate,
  tasksTbl,
  type SQL,
} from "./fixtures";

const commentsTbl = pgTable("comments", {
  id: text("id").primaryKey(),
  taskId: text("task_id").notNull(),
  body: text("body").notNull(),
});

const leftTbl = pgTable("left_side", {
  id: text("id").primaryKey(),
  rightId: text("right_id").notNull(),
});

const rightTbl = pgTable("right_side", {
  id: text("id").primaryKey(),
  leftId: text("left_id").notNull(),
});

const entityKind = Symbol.for("drizzle:entityKind");

const dialect = new PgDialect();

function render(condition: SQL | undefined): { sql: string; params: unknown[] } {
  const query = dialect.sqlToQuery(condition as SQL);
  return { sql: query.sql, params: query.params };
}

function createScoped(strict = false) {
  const rawDb = createFakeDb();
  const scopedDb = createScopedDb(rawDb, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    strict,
    rules: [
      scopeByColumn(projectsTbl, projectsTbl.workspaceId),
      scopeByParent(tasksTbl, { column: tasksTbl.projectId, to: projectsTbl.id }),
      scopeByParent(commentsTbl, { column: commentsTbl.taskId, to: tasksTbl.id }),
    ],
  });
  return { rawDb, scopedDb };
}

const TASKS_IN_SCOPE =
  '"tasks"."project_id" in (select "projects"."id" from "projects" where "projects"."workspace_id" = $1)';

describe("scopeByParent", () => {
  it("injects a parent subquery into selects, joins, updates and deletes", () => {
    const { rawDb, scopedDb } = createScoped();

    scopedDb.select().from(tasksTbl).where(eq(tasksTbl.id, "task-1"));
    // Drizzle versions differ in how `and(...)` parenthesizes its operands, so the caller's
    // condition and the injected subquery are asserted separately.
    const select = render(rawDb._state.selectCondition);
    expect(select.sql).toContain('"tasks"."id" = $1');
    expect(select.sql).toContain(TASKS_IN_SCOPE.replace("$1", "$2"));
    expect(select.params).toEqual(["task-1", "workspace-1"]);

    scopedDb.select().from(projectsTbl).leftJoin(tasksTbl, eq(tasksTbl.projectId, projectsTbl.id));
    const join = render(rawDb._state.joinConditions?.[0]).sql;
    expect(join).toContain('"tasks"."project_id" = "projects"."id"');
    expect(join).toContain(TASKS_IN_SCOPE);

    scopedDb.update(tasksTbl).set({ title: "Renamed" }).where(eq(tasksTbl.id, "task-1"));
    expect(render(rawDb._state.updateCondition).sql).toContain(TASKS_IN_SCOPE.replace("$1", "$2"));

    scopedDb.delete(tasksTbl).where(undefined);
    expect(render(rawDb._state.deleteCondition)).toEqual({
      sql: TASKS_IN_SCOPE,
      params: ["workspace-1"],
    });
  });

  it("nests the subquery for a parent that is itself scoped through a parent", () => {
    const { rawDb, scopedDb } = createScoped();

    scopedDb.delete(commentsTbl).where(undefined);

    expect(render(rawDb._state.deleteCondition).sql).toBe(
      `"comments"."task_id" in (select "tasks"."id" from "tasks" where ${TASKS_IN_SCOPE})`,
    );
  });

  it("requires only a where clause in strict mode", () => {
    const { rawDb, scopedDb } = createScoped(true);

    expect(() =>
      (scopedDb.select().from(tasksTbl) as unknown as PromiseLike<unknown>).then(() => undefined),
    ).toThrow(MissingScopedWhereError);

    scopedDb.select().from(tasksTbl).where(eq(tasksTbl.id, "task-1"));
    expect(render(rawDb._state.selectCondition).sql).toContain(TASKS_IN_SCOPE.replace("$1", "$2"));
  });

  it("rejects writes that leave a row without its parent", () => {
    const { rawDb, scopedDb } = createScoped();

    expect(() =>
      scopedDb
        .insert(tasksTbl)
        .values({ id: "task-1", taskWorkspaceId: "workspace-1", title: "Task" } as never),
    ).toThrow(InvalidScopedInsertError);
    expect(() =>
      scopedDb
        .update(tasksTbl)
        .set({ projectId: null } as never)
        .where(eq(tasksTbl.id, "task-1")),
    ).toThrow(InvalidScopedUpdateError);
    expect(rawDb._state.updateCondition).toBeUndefined();

    // A payload that leaves the parent key alone is not a move, so nothing is checked.
    scopedDb.update(tasksTbl).set({ title: "Renamed" }).where(eq(tasksTbl.id, "task-1"));
    expect(rawDb._state.updateCondition).toBeDefined();
  });

  it("combines several parents with AND", () => {
    const rawDb = createFakeDb();
    const scopedDb = createScopedDb(rawDb, {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      strict: false,
      rules: [
        scopeByColumn(projectsTbl, projectsTbl.workspaceId),
        scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId),
        scopeByParent(commentsTbl, [
          { column: commentsTbl.taskId, to: tasksTbl.id },
          { column: commentsTbl.id, to: projectsTbl.id, key: "id" },
        ]),
      ],
    });

    scopedDb.delete(commentsTbl).where(undefined);

    const condition = render(rawDb._state.deleteCondition);
    expect(condition.sql).toContain(
      '"comments"."task_id" in (select "tasks"."id" from "tasks" where "tasks"."task_workspace_id" = $1)',
    );
    expect(condition.sql).toContain(
      '"comments"."id" in (select "projects"."id" from "projects" where "projects"."workspace_id" = $2)',
    );
    expect(condition.sql).toContain(" and ");
    expect(condition.params).toEqual(["workspace-1", "workspace-1"]);
  });

  it("fails closed when the parent rule produces no predicate", () => {
    const scopedDb = createScopedDb(createFakeDb(), {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      strict: false,
      rules: [
        scopeByPredicate(projectsTbl, {
          where: () => undefined,
          strictColumns: [projectsTbl.workspaceId],
        }),
        scopeByParent(tasksTbl, { column: tasksTbl.projectId, to: projectsTbl.id }),
      ],
    });

    expect(() => scopedDb.delete(tasksTbl).where(undefined)).toThrow(
      'Scoped rule for table "projects" did not produce a scope predicate.',
    );
  });

  it("fails instead of recursing when parent rules depend on each other", () => {
    const scopedDb = createScopedDb(createFakeDb(), {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      strict: false,
      rules: [
        scopeByParent(leftTbl, { column: leftTbl.rightId, to: rightTbl.id }),
        scopeByParent(rightTbl, { column: rightTbl.leftId, to: leftTbl.id }),
      ],
    });

    expect(() => scopedDb.delete(leftTbl).where(undefined)).toThrow(
      'Scoped rule for table "right_side" depends on itself through its parent tables.',
    );
  });

  it("fails closed on the RQBv2 object-filter API", () => {
    class FakeRqbV2TableQuery {
      static [entityKind] = "PgRelationalQueryBuilderV2";

      async findFirst() {
        return undefined;
      }

      async findMany() {
        return [];
      }
    }
    const scopedDb = createScopedDb(
      { ...createFakeDb(), query: { tasks: new FakeRqbV2TableQuery() } },
      {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(projectsTbl, projectsTbl.workspaceId),
          scopeByParent(
            tasksTbl,
            { column: tasksTbl.projectId, to: projectsTbl.id },
            { queryName: "tasks" },
          ),
        ],
      },
    );

    expect(() => scopedDb.query.tasks.findMany()).toThrow(
      'Scoped table "tasks" cannot be used through Drizzle RQBv2 because its rule does not declare a relational object-filter scope.',
    );
  });

  it("rejects a parent table without a rule when the wrapper is created", () => {
    expect(() =>
      createScopedDb(createFakeDb(), {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        rules: [scopeByParent(tasksTbl, { column: tasksTbl.projectId, to: projectsTbl.id })],
      }),
    ).toThrow(
      'Scoped reference "project_id" on table "tasks" points at table "projects", which has no scope rule.',
    );
  });

  it("rejects rules that cannot be scoped through a parent", () => {
    expect(() => scopeByParent(tasksTbl, [])).toThrow(
      "scopeByParent() requires at least one parent.",
    );
    expect(() => scopeByParent(tasksTbl, { column: tasksTbl.projectId, to: tasksTbl.id })).toThrow(
      "scopeByParent() cannot scope a table through itself.",
    );

    const rule = scopeByParent(
      tasksTbl,
      { column: tasksTbl.projectId, to: projectsTbl.id },
      { queryName: "tasks", tableName: "Task" },
    );
    expect(rule).toMatchObject({ queryName: "tasks", tableName: "Task" });
    expect(() => rule.where("workspace-1")).toThrow(
      "A scopeByParent() rule can only be resolved by the scoped wrapper it is registered on.",
    );
  });
});
