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
  const rules = [
    scopeByColumn(pgProjects, pgProjects.workspaceId),
    scopeByColumn(pgTasks, pgTasks.workspaceId),
  ];
  let db;
  let work;
  let otherWork;

  function workspace(workspaceId) {
    const scopedDb = createScopedDb(db, { scopeName: "workspace", scopeValue: workspaceId, rules });
    return forWorkspace(scopedDb, workspaceId, { projects: pgProjects, tasks: pgTasks });
  }

  beforeAll(async () => {
    db = await createPgIntegrationDb({ logQuery: (query) => statements.push(query) });
    await seedPgProjects(db);
    work = workspace("workspace-1");
    otherWork = workspace("workspace-2");
  }, 20_000);

  beforeEach(() => {
    statements.length = 0;
  });

  afterAll(async () => {
    if (db) await closePgIntegrationDb(db);
  });

  it("throws the same error after one scoped read for missing and out-of-workspace projects", async () => {
    await expect(work.readProject("missing")).rejects.toThrow("Project not found in scope");
    await expect(work.readProject("project-2")).rejects.toThrow("Project not found in scope");
    expect(statements).toEqual([
      expect.stringMatching(/^select /i),
      expect.stringMatching(/^select /i),
    ]);
  });

  it("rejects missing, raw, copied, and cross-workspace references before issuing SQL", async () => {
    const project = await work.readProject("project-1");
    const foreignProject = await otherWork.readProject("project-2");
    const beforeWrite = statements.length;

    for (const ref of [undefined, project.id, { ...project }, foreignProject]) {
      expect(() => work.createTask({ id: "rejected", title: "Rejected", project: ref })).toThrow(
        "Expected a project read through this workspace helper",
      );
    }
    expect(statements).toHaveLength(beforeWrite);
  });

  it("uses the original project ID and performs only the insert when reusing a scoped read", async () => {
    const project = await work.readProject("project-1");
    expect(statements).toEqual([expect.stringMatching(/^select /i)]);

    project.id = "project-2";
    await work.createTask({ id: "task", title: "Roadmap task", project });
    expect(statements.slice(1)).toEqual([expect.stringMatching(/^insert /i)]);
    expect(await db.select().from(pgTasks)).toEqual([
      { id: "task", title: "Roadmap task", projectId: "project-1", workspaceId: "workspace-1" },
    ]);
  });
});
