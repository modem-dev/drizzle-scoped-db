import type { SQL } from "drizzle-orm";
import { PgDialect, pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { createScopedDb, InvalidScopedReferenceError, scopeByColumn } from "../../src/index";

import { projectsTbl, tasksTbl } from "./fixtures";

const membershipsTbl = pgTable("memberships", {
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
});

const assignmentsTbl = pgTable("assignments", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  regionId: text("region_id").notNull(),
  projectId: text("project_id"),
  assigneeId: text("assignee_id"),
});

type DriverMode = "sync" | "async-all" | "thenable";

const dialect = new PgDialect();

/**
 * Minimal Drizzle-shaped db for the reference guard. `scopedValues` are the target values that
 * exist inside the scope; a lookup returns the ones it asked for, compared without regard to case
 * the way a uuid column would. `mode` picks how the driver answers: a synchronous `.all()`, an
 * asynchronous `.all()`, or a builder that is only thenable.
 */
function createReferenceDb(scopedValues: readonly unknown[], mode: DriverMode) {
  const state = { lookups: 0, executed: [] as string[] };
  const fold = (value: unknown) => String(value).toLowerCase();
  const rows = (condition: SQL) => {
    const requested = new Set(dialect.sqlToQuery(condition).params.map(fold));
    return scopedValues.filter((value) => requested.has(fold(value))).map((value) => ({ value }));
  };

  const result = (label: string): Record<string, unknown> => ({
    label,
    $returningId: () => result(`${label}.$returningId`),
    returning: () => result(`${label}.returning`),
    onConflictDoNothing: () => result(`${label}.onConflictDoNothing`),
    onConflictDoUpdate: () => result(`${label}.onConflictDoUpdate`),
    run: () => {
      state.executed.push(`${label}.run`);
      return mode === "sync" ? "ran" : Promise.resolve("ran");
    },
    // oxlint-disable-next-line unicorn/no-thenable -- Drizzle builders are thenables; the guard resolves with one.
    then: (onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown) => {
      state.executed.push(label);
      return Promise.resolve(label).then(onFulfilled, onRejected);
    },
  });

  const db = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          state.lookups += 1;
          const found = rows(condition);
          if (mode === "thenable") {
            return Promise.resolve(found);
          }
          return { all: () => (mode === "sync" ? found : Promise.resolve(found)) };
        },
      }),
    }),
    selectDistinct: () => ({ from: () => ({ where: () => [] }) }),
    insert: () => ({ values: () => result("insert") }),
    update: () => ({ set: () => ({ where: () => result("update") }) }),
    delete: () => ({ where: () => result("delete") }),
    transaction: <T>(callback: (tx: unknown) => T) => callback(db),
  };

  return { db, state };
}

function createScoped(scopedValues: readonly unknown[], mode: DriverMode) {
  const { db, state } = createReferenceDb(scopedValues, mode);
  const scopedDb = createScopedDb(db, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    strict: false,
    rules: [
      scopeByColumn(projectsTbl, projectsTbl.workspaceId),
      scopeByColumn(membershipsTbl, membershipsTbl.workspaceId),
      scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId, {
        references: [{ column: tasksTbl.projectId, to: projectsTbl.id }],
      }),
      scopeByColumn(assignmentsTbl, assignmentsTbl.workspaceId, {
        references: [
          { column: assignmentsTbl.projectId, to: projectsTbl.id },
          { column: assignmentsTbl.assigneeId, to: membershipsTbl.userId },
        ],
      }),
    ],
  });
  return { scopedDb, state };
}

const task = { id: "task-1", taskWorkspaceId: "workspace-1", title: "Task" };

describe("scoped references", () => {
  it("runs the check before an asynchronous `.run()`", async () => {
    const allowed = createScoped(["project-1"], "async-all");
    const insert = allowed.scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });
    await expect((insert as unknown as { run(): Promise<string> }).run()).resolves.toBe("ran");
    expect(allowed.state.executed).toEqual(["insert.run"]);

    const rejected = createScoped([], "async-all");
    const foreign = rejected.scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-2" });
    await expect((foreign as unknown as { run(): Promise<string> }).run()).rejects.toThrow(
      InvalidScopedReferenceError,
    );
    expect(rejected.state.executed).toEqual([]);
  });

  it("keeps a synchronous `.run()` synchronous", () => {
    const { scopedDb, state } = createScoped(["project-1"], "sync");
    const insert = scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });

    expect((insert as unknown as { run(): string }).run()).toBe("ran");
    expect(state.executed).toEqual(["insert.run"]);
  });

  it("carries the check through `$returningId()`", async () => {
    const rejected = createScoped([], "thenable");
    const foreign = rejected.scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-2" });
    await expect(
      (foreign as unknown as { $returningId(): Promise<unknown> }).$returningId(),
    ).rejects.toThrow(InvalidScopedReferenceError);
    expect(rejected.state.executed).toEqual([]);

    const allowed = createScoped(["project-1"], "thenable");
    const insert = allowed.scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });
    await expect(
      (insert as unknown as { $returningId(): Promise<unknown> }).$returningId(),
    ).resolves.toBe("insert.$returningId");
  });

  it("leaves non-terminal properties of a guarded result alone", () => {
    const { scopedDb } = createScoped(["project-1"], "thenable");
    const insert = scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });
    const update = scopedDb.update(tasksTbl).set({ projectId: "project-1" }).where(undefined);

    expect((insert as unknown as { label: string }).label).toBe("insert");
    expect((update as unknown as { label: string }).label).toBe("update");
  });

  it("skips null and absent references and looks each value up once", async () => {
    const { scopedDb, state } = createScoped(["project-1", "user-1"], "thenable");

    await scopedDb
      .insert(assignmentsTbl)
      .values({ id: "a-1", workspaceId: "workspace-1", regionId: "us", projectId: null });
    await scopedDb.update(assignmentsTbl).set({ regionId: "eu" }).where(undefined);
    expect(state.lookups).toBe(0);

    await scopedDb.insert(assignmentsTbl).values([
      { id: "a-2", workspaceId: "workspace-1", regionId: "us", projectId: "project-1" },
      { id: "a-3", workspaceId: "workspace-1", regionId: "us", projectId: "project-1" },
      { id: "a-4", workspaceId: "workspace-1", regionId: "us", assigneeId: "user-1" },
    ]);
    // One lookup per referenced column, not per row.
    expect(state.lookups).toBe(2);
  });

  it("checks references that resolve through a membership-style table", async () => {
    const { scopedDb } = createScoped(["project-1"], "thenable");

    await expect(
      scopedDb.insert(assignmentsTbl).values({
        id: "a-1",
        workspaceId: "workspace-1",
        regionId: "us",
        projectId: "project-1",
        assigneeId: "user-from-another-workspace",
      }),
    ).rejects.toThrow('sets "assignee_id" to a value that is not a row in the current workspace');
  });

  it("accepts numeric and bigint reference values and rejects unverifiable ones", async () => {
    const numeric = createScoped([7, 9n], "sync");
    const insert = numeric.scopedDb.insert(assignmentsTbl).values({
      id: "a-1",
      workspaceId: "workspace-1",
      regionId: "us",
      projectId: 7,
      assigneeId: 9n,
    } as never);
    expect((insert as unknown as { run(): string }).run()).toBe("ran");

    expect(() =>
      numeric.scopedDb.insert(assignmentsTbl).values({
        id: "a-2",
        workspaceId: "workspace-1",
        regionId: "us",
        projectId: true,
      } as never),
    ).toThrow(InvalidScopedReferenceError);
  });

  it("lets the database decide when it returns a value in another form", async () => {
    // The scope holds "project-1"; the caller writes it in upper case, as with a Postgres uuid.
    const { scopedDb, state } = createScoped(["project-1"], "thenable");

    await scopedDb.insert(tasksTbl).values({ ...task, projectId: "PROJECT-1" });
    // One lookup for the batch, one more for the value whose text did not match.
    expect(state.lookups).toBe(2);
    expect(state.executed).toEqual(["insert"]);

    await expect(
      scopedDb.insert(tasksTbl).values([
        { ...task, projectId: "PROJECT-1" },
        { ...task, id: "task-2", projectId: "project-2" },
      ]),
    ).rejects.toThrow(InvalidScopedReferenceError);
    expect(state.executed).toEqual(["insert"]);

    const sync = createScoped(["project-1"], "sync");
    const insert = sync.scopedDb.insert(tasksTbl).values({ ...task, projectId: "PROJECT-1" });
    expect((insert as unknown as { run(): string }).run()).toBe("ran");
  });

  it("applies a conflict update's check to every wrapper of the same insert", async () => {
    const { scopedDb, state } = createScoped(["project-1"], "thenable");

    // Drizzle's conflict methods change the builder in place, so the first wrapper would run the
    // conflict update too.
    const insert = scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });
    const then = (insert as unknown as PromiseLike<unknown>).then;
    (insert as unknown as { onConflictDoUpdate(config: unknown): unknown }).onConflictDoUpdate({
      target: tasksTbl.id,
      set: { projectId: "project-2" },
    });

    await expect(insert).rejects.toThrow(InvalidScopedReferenceError);
    await expect(then.call(insert, (value) => value)).rejects.toThrow(InvalidScopedReferenceError);
    expect(state.executed).toEqual([]);
  });

  it("checks only the part of an upsert that sets a reference", async () => {
    type Upsert = { onConflictDoUpdate(config: unknown): PromiseLike<unknown> };
    const { scopedDb, state } = createScoped(["project-1"], "thenable");

    // The inserted row sets the reference; the conflict update leaves it alone.
    const fromValues = scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-1" });
    await (fromValues as unknown as Upsert).onConflictDoUpdate({
      target: tasksTbl.id,
      set: { title: "Renamed" },
    });
    expect(state.lookups).toBe(1);

    // The inserted row has no assignee; the conflict update sets one outside the scope.
    const assignment = { id: "a-1", workspaceId: "workspace-1", regionId: "us" };
    const fromConflict = scopedDb.insert(assignmentsTbl).values(assignment);
    await expect(
      (fromConflict as unknown as Upsert).onConflictDoUpdate({
        target: assignmentsTbl.id,
        set: { assigneeId: "user-2" },
      }),
    ).rejects.toThrow(InvalidScopedReferenceError);
  });

  it("supports references on composite column rules and an explicit payload key", async () => {
    const { db } = createReferenceDb([], "thenable");
    const scopedDb = createScopedDb(db, {
      scopeName: "workspace-region",
      scopeValue: { workspaceId: "workspace-1", regionId: "us" },
      strict: false,
      rules: [
        scopeByColumn(projectsTbl, { workspaceId: projectsTbl.workspaceId }),
        scopeByColumn(
          assignmentsTbl,
          { workspaceId: assignmentsTbl.workspaceId, regionId: assignmentsTbl.regionId },
          {
            references: [{ column: assignmentsTbl.projectId, to: projectsTbl.id, key: "project" }],
          },
        ),
      ],
    });

    await expect(
      scopedDb
        .insert(assignmentsTbl)
        .values({ id: "a-1", workspaceId: "workspace-1", regionId: "us", project: "p" } as never),
    ).rejects.toThrow(InvalidScopedReferenceError);
  });

  it("uses the custom invalidReference error factory", async () => {
    const { db } = createReferenceDb([], "thenable");
    const scopedDb = createScopedDb(db, {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      strict: false,
      rules: [
        scopeByColumn(projectsTbl, projectsTbl.workspaceId),
        scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId, {
          references: [{ column: tasksTbl.projectId, to: projectsTbl.id }],
        }),
      ],
      errors: {
        invalidReference: (tableName, columnName, scopeName, scopeValue) =>
          new Error(`${tableName}.${columnName}/${scopeName}/${scopeValue}`),
      },
    });

    await expect(
      scopedDb.insert(tasksTbl).values({ ...task, projectId: "project-2" }),
    ).rejects.toThrow("tasks.project_id/workspace/workspace-1");
  });

  it("rejects a reference whose target table has no rule", () => {
    const { db } = createReferenceDb([], "thenable");

    expect(() =>
      createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        rules: [
          scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId, {
            references: [{ column: tasksTbl.projectId, to: projectsTbl.id }],
          }),
        ],
      }),
    ).toThrow(
      'Scoped reference "project_id" on table "tasks" points at table "projects", which has no scope rule.',
    );
  });

  it("requires a payload key when it cannot be inferred from the table", () => {
    expect(() =>
      scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId, {
        references: [{ column: assignmentsTbl.assigneeId, to: projectsTbl.id }],
      }),
    ).toThrow('Unable to infer the payload key for scoped reference "assignee_id".');
  });

  it("treats an empty references list as no references", () => {
    const rule = scopeByColumn(tasksTbl, tasksTbl.taskWorkspaceId, { references: [] });

    expect(rule.references).toBeUndefined();
  });
});
