import { PGlite } from "@electric-sql/pglite";
import { foreignKey, getTableConfig, pgTable, text, unique } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { findUnscopedForeignKeys, scopeByColumn } from "../../src/index";

const fkProjects = pgTable(
  "fk_projects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
  },
  (table) => [unique().on(table.workspaceId, table.id)],
);

const fkLooseTasks = pgTable("fk_loose_tasks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  projectId: text("project_id")
    .notNull()
    .references(() => fkProjects.id),
});

const fkTightTasks = pgTable(
  "fk_tight_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    projectId: text("project_id").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [fkProjects.workspaceId, fkProjects.id],
    }),
  ],
);

// PGlite starts cold in each test file, which can take several seconds under coverage on CI.
describe("findUnscopedForeignKeys against the real PGlite driver", { timeout: 20_000 }, () => {
  it("reports exactly the foreign key that Postgres lets cross workspaces", async () => {
    const client = new PGlite();
    const db = drizzle({ client });
    try {
      await client.exec(`
        create table fk_projects (
          id text primary key,
          workspace_id text not null,
          unique (workspace_id, id)
        );
        create table fk_loose_tasks (
          id text primary key,
          workspace_id text not null,
          project_id text not null references fk_projects (id)
        );
        create table fk_tight_tasks (
          id text primary key,
          workspace_id text not null,
          project_id text not null,
          foreign key (workspace_id, project_id) references fk_projects (workspace_id, id)
        );
      `);
      await db.insert(fkProjects).values({ id: "project-2", workspaceId: "workspace-2" });

      const findings = findUnscopedForeignKeys(
        [
          scopeByColumn(fkProjects, fkProjects.workspaceId),
          scopeByColumn(fkLooseTasks, fkLooseTasks.workspaceId),
          scopeByColumn(fkTightTasks, fkTightTasks.workspaceId),
        ],
        getTableConfig,
      );
      expect(findings).toEqual([
        {
          table: "fk_loose_tasks",
          columns: ["project_id"],
          foreignTable: "fk_projects",
          foreignColumns: ["id"],
        },
      ]);

      // A workspace-1 task pointing at workspace-2's project: the reported key accepts it, the
      // composite key does not.
      const crossWorkspaceTask = {
        id: "task-1",
        workspaceId: "workspace-1",
        projectId: "project-2",
      };
      await db.insert(fkLooseTasks).values(crossWorkspaceTask);
      await expect(db.insert(fkTightTasks).values(crossWorkspaceTask)).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
