import { createScopedDb, scopeByColumn, type UnsafeAccess } from "../../src/index";
import {
  closeSqliteIntegrationDb,
  createSqliteIntegrationDb,
  seedSqliteProjects,
  sqliteProjects,
} from "./fixtures/sqlite";

describe("onUnsafeAccess against the real SQLite driver", () => {
  it("reports escapes on the synchronous driver", async () => {
    const harness = await createSqliteIntegrationDb();
    try {
      await seedSqliteProjects(harness.db);
      const seen: UnsafeAccess<string>[] = [];
      const scopedDb = createScopedDb(harness.db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [scopeByColumn(sqliteProjects, sqliteProjects.workspaceId)],
        onUnsafeAccess: (access) => seen.push(access),
      });

      expect(scopedDb._unsafeUnscopedDb.select().from(sqliteProjects).all()).toHaveLength(2);
      scopedDb
        .insert(sqliteProjects)
        .values({ id: "project-9", workspaceId: "workspace-1", slug: "project-9", name: "New" })
        .$unsafeUnscoped()
        .run();

      expect(seen.map((access) => access.escape)).toEqual(["unscopedDb", "unsafeUnscoped"]);
      expect(harness.db.select().from(sqliteProjects).all()).toHaveLength(3);
    } finally {
      closeSqliteIntegrationDb(harness);
    }
  });
});
