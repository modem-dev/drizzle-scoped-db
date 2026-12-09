import { sql } from "drizzle-orm";

import { forWorkspace } from "../../examples/scoped-project-tasks.js";
import { createScopedDb, scopeByColumn } from "../../src/index";
import {
  closePgIntegrationDb,
  createPgIntegrationDb,
  pgProjects,
  pgTasks,
  seedPgProjects,
} from "./fixtures/postgres";

describe("Scoped project tasks JavaScript example (PGlite)", () => {
  const statements = [];
  const workspaceId = "workspace-1";
  let db;
  let work;

  beforeAll(async () => {
    db = await createPgIntegrationDb({ logQuery: (query) => statements.push(query) });
    await seedPgProjects(db);
    await db.execute(sql`alter table ${pgProjects} add unique (workspace_id, id)`);
    await db.execute(sql`
      alter table ${pgTasks} add constraint tasks_project_in_workspace
      foreign key (workspace_id, project_id) references ${pgProjects} (workspace_id, id)
    `);
    const scopedDb = createScopedDb(db, {
      scopeName: "workspace",
      scopeValue: workspaceId,
      rules: [scopeByColumn(pgTasks, pgTasks.workspaceId)],
    });
    work = forWorkspace(scopedDb, workspaceId, { tasks: pgTasks });
  }, 20_000);

  beforeEach(() => {
    statements.length = 0;
  });

  afterAll(async () => {
    if (db) await closePgIntegrationDb(db);
  });

  it("rejects a missing project ID and a missing or mismatched workspace before SQL", () => {
    const inputs = [
      undefined,
      "project-1",
      { workspaceId },
      { id: "project-1" },
      { id: "project-1", workspaceId: "workspace-2" },
    ];

    for (const project of inputs) {
      expect(() => work.createTask({ id: "rejected", title: "Rejected", project })).toThrow(
        "Specify a project in the current workspace",
      );
    }
    expect(statements).toEqual([]);
  });

  it("inserts with an explicit project ID and scope without reading the project", async () => {
    await work.createTask({
      id: "task",
      title: "Roadmap task",
      project: { id: "project-1", workspaceId },
    });
    expect(statements).toEqual([expect.stringMatching(/^insert /i)]);
    expect(await db.select().from(pgTasks)).toEqual([
      { id: "task", title: "Roadmap task", projectId: "project-1", workspaceId },
    ]);
  });

  it("leaves actual project ownership to the database constraint", async () => {
    // The declared scope matches, but the project actually belongs to workspace-2.
    const insert = work.createTask({
      id: "foreign",
      title: "Foreign",
      project: { id: "project-2", workspaceId },
    });
    await expect(insert).rejects.toMatchObject({
      cause: { code: "23503", constraint: "tasks_project_in_workspace" },
    });
    expect(statements).toEqual([expect.stringMatching(/^insert /i)]);
  });
});
