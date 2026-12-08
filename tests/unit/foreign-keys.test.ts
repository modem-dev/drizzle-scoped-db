import { isNull } from "drizzle-orm";
import {
  foreignKey as mysqlForeignKey,
  getTableConfig as getMysqlTableConfig,
  mysqlTable,
  varchar,
} from "drizzle-orm/mysql-core";
import {
  type AnyPgColumn,
  foreignKey as pgForeignKey,
  getTableConfig as getPgTableConfig,
  pgTable,
  text as pgText,
} from "drizzle-orm/pg-core";
import {
  foreignKey as sqliteForeignKey,
  getTableConfig as getSqliteTableConfig,
  sqliteTable,
  text as sqliteText,
} from "drizzle-orm/sqlite-core";

import { findUnscopedForeignKeys, scopeByColumn, scopeByPredicate } from "../../src/index";

const workspaces = pgTable("workspaces", { id: pgText("id").primaryKey() });

const projects = pgTable("projects", {
  id: pgText("id").primaryKey(),
  workspaceId: pgText("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  regionId: pgText("region_id").notNull(),
});

// Single-column foreign keys: nothing stops project_id or parent_id from naming another
// workspace's row.
const tasks = pgTable("tasks", {
  id: pgText("id").primaryKey(),
  workspaceId: pgText("workspace_id").notNull(),
  projectId: pgText("project_id")
    .notNull()
    .references(() => projects.id),
  parentId: pgText("parent_id").references((): AnyPgColumn => tasks.id),
});

// Composite foreign key that carries the workspace: the database rejects a cross-workspace project.
const milestones = pgTable(
  "milestones",
  {
    id: pgText("id").primaryKey(),
    workspaceId: pgText("workspace_id").notNull(),
    regionId: pgText("region_id").notNull(),
    projectId: pgText("project_id").notNull(),
  },
  (table) => [
    pgForeignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
  ],
);

describe("findUnscopedForeignKeys", () => {
  it("reports foreign keys between scoped tables that leave out the scope column", () => {
    const findings = findUnscopedForeignKeys(
      [
        scopeByColumn(projects, projects.workspaceId),
        scopeByColumn(tasks, tasks.workspaceId),
        scopeByColumn(milestones, milestones.workspaceId),
      ],
      getPgTableConfig,
    );

    expect(findings).toEqual([
      {
        table: "tasks",
        columns: ["project_id"],
        foreignTable: "projects",
        foreignColumns: ["id"],
      },
      { table: "tasks", columns: ["parent_id"], foreignTable: "tasks", foreignColumns: ["id"] },
    ]);
  });

  it("ignores foreign keys to tables that are unruled or scoped by a predicate", () => {
    // projects -> workspaces: workspaces has no rule. tasks -> projects: projects has no scope column.
    const findings = findUnscopedForeignKeys(
      [
        scopeByColumn(tasks, tasks.workspaceId),
        scopeByPredicate(projects, {
          where: () => isNull(projects.regionId),
          strictColumns: [projects.regionId],
        }),
        scopeByPredicate(milestones, {
          where: () => isNull(milestones.regionId),
          strictColumns: [milestones.regionId],
        }),
      ],
      getPgTableConfig,
    );

    expect(findings).toEqual([
      { table: "tasks", columns: ["parent_id"], foreignTable: "tasks", foreignColumns: ["id"] },
    ]);
  });

  it("requires every component of a composite scope on the foreign key", () => {
    const compositeRules = [
      scopeByColumn(projects, { workspaceId: projects.workspaceId, regionId: projects.regionId }),
      scopeByColumn(milestones, {
        workspaceId: milestones.workspaceId,
        regionId: milestones.regionId,
      }),
    ];

    // The milestones foreign key carries the workspace but not the region.
    expect(findUnscopedForeignKeys(compositeRules, getPgTableConfig)).toEqual([
      {
        table: "milestones",
        columns: ["workspace_id", "project_id"],
        foreignTable: "projects",
        foreignColumns: ["workspace_id", "id"],
      },
    ]);
  });

  it("does not accept composite scope columns paired with the wrong component", () => {
    const regionalProjects = pgTable("regional_projects", {
      id: pgText("id").primaryKey(),
      workspaceId: pgText("workspace_id").notNull(),
      regionId: pgText("region_id").notNull(),
    });
    const regionalTasks = pgTable(
      "regional_tasks",
      {
        id: pgText("id").primaryKey(),
        workspaceId: pgText("workspace_id").notNull(),
        regionId: pgText("region_id").notNull(),
        projectId: pgText("project_id").notNull(),
      },
      (table) => [
        // Workspace is matched to region and region to workspace: a task in (A, B) may point at a
        // project in (B, A).
        pgForeignKey({
          name: "swapped",
          columns: [table.workspaceId, table.regionId, table.projectId],
          foreignColumns: [
            regionalProjects.regionId,
            regionalProjects.workspaceId,
            regionalProjects.id,
          ],
        }),
        pgForeignKey({
          name: "aligned",
          columns: [table.workspaceId, table.regionId, table.projectId],
          foreignColumns: [
            regionalProjects.workspaceId,
            regionalProjects.regionId,
            regionalProjects.id,
          ],
        }),
      ],
    );

    const findings = findUnscopedForeignKeys(
      [
        scopeByColumn(regionalProjects, {
          workspaceId: regionalProjects.workspaceId,
          regionId: regionalProjects.regionId,
        }),
        scopeByColumn(regionalTasks, {
          // Declared in a different order than on projects: components are matched by key.
          regionId: regionalTasks.regionId,
          workspaceId: regionalTasks.workspaceId,
        }),
      ],
      getPgTableConfig,
    );

    expect(findings).toEqual([
      {
        table: "regional_tasks",
        columns: ["workspace_id", "region_id", "project_id"],
        foreignTable: "regional_projects",
        foreignColumns: ["region_id", "workspace_id", "id"],
      },
    ]);
  });

  it("does not accept a scope column paired with a non-scope column", () => {
    const orders = pgTable("orders", {
      id: pgText("id").primaryKey(),
      workspaceId: pgText("workspace_id").notNull(),
    });
    const refunds = pgTable(
      "refunds",
      {
        id: pgText("id").primaryKey(),
        workspaceId: pgText("workspace_id").notNull(),
        requestedBy: pgText("requested_by").notNull(),
        orderId: pgText("order_id").notNull(),
      },
      (table) => [
        // The referenced workspace is matched to requested_by, not to the row's own workspace.
        pgForeignKey({
          columns: [table.requestedBy, table.orderId],
          foreignColumns: [orders.workspaceId, orders.id],
        }),
      ],
    );

    expect(
      findUnscopedForeignKeys(
        [scopeByColumn(orders, orders.workspaceId), scopeByColumn(refunds, refunds.workspaceId)],
        getPgTableConfig,
      ),
    ).toHaveLength(1);
  });

  it("reads SQLite and MySQL table configs", () => {
    const sqliteProjects = sqliteTable("projects", {
      id: sqliteText("id").primaryKey(),
      workspaceId: sqliteText("workspace_id").notNull(),
    });
    const sqliteTasks = sqliteTable("tasks", {
      id: sqliteText("id").primaryKey(),
      workspaceId: sqliteText("workspace_id").notNull(),
      projectId: sqliteText("project_id").references(() => sqliteProjects.id),
    });
    const sqliteNotes = sqliteTable(
      "notes",
      {
        id: sqliteText("id").primaryKey(),
        workspaceId: sqliteText("workspace_id").notNull(),
        projectId: sqliteText("project_id").notNull(),
      },
      (table) => [
        sqliteForeignKey({
          columns: [table.workspaceId, table.projectId],
          foreignColumns: [sqliteProjects.workspaceId, sqliteProjects.id],
        }),
      ],
    );
    expect(
      findUnscopedForeignKeys(
        [
          scopeByColumn(sqliteProjects, sqliteProjects.workspaceId),
          scopeByColumn(sqliteTasks, sqliteTasks.workspaceId),
          scopeByColumn(sqliteNotes, sqliteNotes.workspaceId),
        ],
        getSqliteTableConfig,
      ),
    ).toEqual([
      { table: "tasks", columns: ["project_id"], foreignTable: "projects", foreignColumns: ["id"] },
    ]);

    const mysqlProjects = mysqlTable("projects", {
      id: varchar("id", { length: 36 }).primaryKey(),
      workspaceId: varchar("workspace_id", { length: 36 }).notNull(),
    });
    const mysqlTasks = mysqlTable(
      "tasks",
      {
        id: varchar("id", { length: 36 }).primaryKey(),
        workspaceId: varchar("workspace_id", { length: 36 }).notNull(),
        projectId: varchar("project_id", { length: 36 }).notNull(),
        reviewProjectId: varchar("review_project_id", { length: 36 }).references(
          () => mysqlProjects.id,
        ),
      },
      (table) => [
        mysqlForeignKey({
          columns: [table.workspaceId, table.projectId],
          foreignColumns: [mysqlProjects.workspaceId, mysqlProjects.id],
        }),
      ],
    );
    expect(
      findUnscopedForeignKeys(
        [
          scopeByColumn(mysqlProjects, mysqlProjects.workspaceId),
          scopeByColumn(mysqlTasks, mysqlTasks.workspaceId),
        ],
        getMysqlTableConfig,
      ),
    ).toEqual([
      {
        table: "tasks",
        columns: ["review_project_id"],
        foreignTable: "projects",
        foreignColumns: ["id"],
      },
    ]);
  });
});
