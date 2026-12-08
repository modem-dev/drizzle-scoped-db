import { eq } from "drizzle-orm";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";

import { createScopedDb, InvalidScopedReferenceError, scopeByColumn } from "../../src/index";
import {
  closePgIntegrationDb,
  createPgIntegrationDb,
  pgProjects,
  pgTasks,
  seedPgProjects,
  type PgIntegrationDb,
} from "./fixtures/postgres";

const uuidProjects = pgTable("uuid_projects", {
  id: uuid("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
});

const uuidTasks = pgTable("uuid_tasks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
});

const OWN_PROJECT = "0b9f3c1e-5a7d-4c2b-9e8f-1a2b3c4d5e6f";
const FOREIGN_PROJECT = "7d1e2f3a-4b5c-4d6e-8f9a-0b1c2d3e4f5a";

async function createUuidSchema(db: PgIntegrationDb): Promise<void> {
  await db.$client.exec(`
    create table uuid_projects (id uuid primary key, workspace_id text not null);
    create table uuid_tasks (
      id text primary key,
      workspace_id text not null,
      project_id uuid not null
    );
  `);
  await db.insert(uuidProjects).values([
    { id: OWN_PROJECT, workspaceId: "workspace-1" },
    { id: FOREIGN_PROJECT, workspaceId: "workspace-2" },
  ]);
}

// PGlite starts cold in each test file, which can take several seconds under coverage on CI.
describe("scoped references against the real PGlite driver", { timeout: 20_000 }, () => {
  it("accepts a reference the database stores in another form than it was written in", async () => {
    const db = await createPgIntegrationDb();
    try {
      await createUuidSchema(db);
      const scopedDb = createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(uuidProjects, uuidProjects.workspaceId),
          scopeByColumn(uuidTasks, uuidTasks.workspaceId, {
            references: [{ column: uuidTasks.projectId, to: uuidProjects.id }],
          }),
        ],
      });
      const task = { workspaceId: "workspace-1" };

      // Postgres accepts an upper-case uuid and returns it in lower case.
      await scopedDb
        .insert(uuidTasks)
        .values({ ...task, id: "task-1", projectId: OWN_PROJECT.toUpperCase() });
      // Both spellings of one uuid in the same statement.
      await scopedDb.insert(uuidTasks).values([
        { ...task, id: "task-2", projectId: OWN_PROJECT.toUpperCase() },
        { ...task, id: "task-3", projectId: OWN_PROJECT },
      ]);

      await expect(
        scopedDb
          .insert(uuidTasks)
          .values({ ...task, id: "task-4", projectId: FOREIGN_PROJECT.toUpperCase() }),
      ).rejects.toThrow(InvalidScopedReferenceError);
      await expect(
        scopedDb.insert(uuidTasks).values([
          { ...task, id: "task-5", projectId: OWN_PROJECT.toUpperCase() },
          { ...task, id: "task-6", projectId: FOREIGN_PROJECT.toUpperCase() },
        ]),
      ).rejects.toThrow(InvalidScopedReferenceError);

      const rows = await db.select().from(uuidTasks);
      expect(rows.map((row) => [row.id, row.projectId]).sort()).toEqual([
        ["task-1", OWN_PROJECT],
        ["task-2", OWN_PROJECT],
        ["task-3", OWN_PROJECT],
      ]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("checks a conflict update even when an earlier wrapper of the insert is executed", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seedPgProjects(db);
      const scopedDb = createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(pgProjects, pgProjects.workspaceId),
          scopeByColumn(pgTasks, pgTasks.workspaceId, {
            references: [{ column: pgTasks.projectId, to: pgProjects.id }],
          }),
        ],
      });
      const task = { id: "task-1", workspaceId: "workspace-1", title: "Task" };
      await scopedDb.insert(pgTasks).values({ ...task, projectId: "project-1" });

      // Drizzle adds the conflict clause to the builder in place, so awaiting the first wrapper
      // runs it as well. The values are valid; the conflict update points at workspace-2's project.
      const insert = scopedDb.insert(pgTasks).values({ ...task, projectId: "project-1" });
      insert.onConflictDoUpdate({ target: pgTasks.id, set: { projectId: "project-2" } });
      await expect(insert).rejects.toThrow(InvalidScopedReferenceError);

      const rows = await db
        .select({ projectId: pgTasks.projectId })
        .from(pgTasks)
        .where(eq(pgTasks.id, "task-1"));
      expect(rows).toEqual([{ projectId: "project-1" }]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });
});
