import type { UnsafeAccess } from "../../src/index";

import { createFakeDb, createScopedDb, eq, projectsTbl, scopeByColumn } from "./fixtures";

const project = { id: "project-1", workspaceId: "workspace-1", name: "Roadmap" };

function createAudited(onUnsafeAccess?: (access: UnsafeAccess<string>) => void) {
  const rawDb = createFakeDb();
  const scopedDb = createScopedDb(rawDb, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    rules: [scopeByColumn(projectsTbl, projectsTbl.workspaceId, { tableName: "Project" })],
    onUnsafeAccess,
  });
  return { rawDb, scopedDb };
}

describe("onUnsafeAccess", () => {
  it("reports every read of the unscoped DB property", () => {
    const seen: UnsafeAccess<string>[] = [];
    const { rawDb, scopedDb } = createAudited((access) => seen.push(access));

    expect(seen).toEqual([]);
    expect(scopedDb._unsafeUnscopedDb).toBe(rawDb);
    expect(scopedDb._unsafeUnscopedDb).toBe(rawDb);

    expect(seen).toEqual([
      { escape: "unscopedDb", scopeName: "workspace", scopeValue: "workspace-1" },
      { escape: "unscopedDb", scopeName: "workspace", scopeValue: "workspace-1" },
    ]);
  });

  it("reports the escape under a custom property name and inside transactions", async () => {
    const seen: UnsafeAccess<string>[] = [];
    const rawDb = createFakeDb();
    const scopedDb = createScopedDb(rawDb, {
      scopeName: "workspace",
      scopeValue: "workspace-1",
      rules: [scopeByColumn(projectsTbl, projectsTbl.workspaceId)],
      unscopedDbPropertyName: "rawDb",
      onUnsafeAccess: (access) => seen.push(access),
    });

    expect(scopedDb.rawDb).toBe(rawDb);
    await scopedDb.transaction(async (tx) => {
      expect(tx.rawDb).toBe(rawDb._state.transactionRawDb);
    });

    expect(seen.map((access) => access.escape)).toEqual(["unscopedDb", "unscopedDb"]);
  });

  it("reports `.$unsafeUnscoped()` with the table it was called on", () => {
    const seen: UnsafeAccess<string>[] = [];
    const { scopedDb } = createAudited((access) => seen.push(access));

    const insert = scopedDb.insert(projectsTbl).values(project);
    expect(seen).toEqual([]);

    insert.$unsafeUnscoped();

    expect(seen).toEqual([
      {
        escape: "unsafeUnscoped",
        tableName: "Project",
        scopeName: "workspace",
        scopeValue: "workspace-1",
      },
    ]);
  });

  it("stays silent for scoped queries", () => {
    const seen: UnsafeAccess<string>[] = [];
    const { scopedDb } = createAudited((access) => seen.push(access));

    scopedDb.select().from(projectsTbl).where(eq(projectsTbl.workspaceId, "workspace-1"));
    scopedDb.insert(projectsTbl).values(project).onConflictDoNothing();
    scopedDb
      .update(projectsTbl)
      .set({ name: "Renamed" })
      .where(eq(projectsTbl.workspaceId, "workspace-1"));
    scopedDb.delete(projectsTbl).where(eq(projectsTbl.workspaceId, "workspace-1"));

    expect(seen).toEqual([]);
  });

  it("refuses the escape when the hook throws", () => {
    const refusal = new Error("unsafe access is not allowed here");
    const { scopedDb } = createAudited(() => {
      throw refusal;
    });

    expect(() => scopedDb._unsafeUnscopedDb).toThrow(refusal);
    expect(() => scopedDb.insert(projectsTbl).values(project).$unsafeUnscoped()).toThrow(refusal);
  });

  it("leaves both escapes open when no hook is configured", () => {
    const { rawDb, scopedDb } = createAudited();

    expect(scopedDb._unsafeUnscopedDb).toBe(rawDb);
    expect(scopedDb.insert(projectsTbl).values(project).$unsafeUnscoped()).toMatchObject({
      values: project,
    });
  });
});
