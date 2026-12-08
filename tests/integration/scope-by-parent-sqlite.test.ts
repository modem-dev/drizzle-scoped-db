import { eq } from "drizzle-orm";

import {
  createScopedDb,
  InvalidScopedReferenceError,
  scopeByColumn,
  scopeByParent,
} from "../../src/index";
import {
  closeSqliteIntegrationDb,
  createSqliteIntegrationDb,
  seedSqliteNotes,
  seedSqliteProjects,
  seedSqliteTasks,
  sqliteNotes,
  sqliteTasks,
  type SqliteIntegrationDb,
} from "./fixtures/sqlite";

function createScopedNotesDb(db: SqliteIntegrationDb) {
  return createScopedDb(db, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    rules: [
      scopeByColumn(sqliteTasks, sqliteTasks.workspaceId),
      scopeByParent(sqliteNotes, { column: sqliteNotes.taskId, to: sqliteTasks.id }),
    ],
  });
}

describe("scopeByParent against the real SQLite driver", () => {
  it("scopes reads and writes of a child table through its parent", async () => {
    const harness = await createSqliteIntegrationDb();
    try {
      await seedSqliteProjects(harness.db);
      await seedSqliteTasks(harness.db);
      await seedSqliteNotes(harness.db);
      const scopedDb = createScopedNotesDb(harness.db);

      const foreign = await scopedDb
        .select({ id: sqliteNotes.id })
        .from(sqliteNotes)
        .where(eq(sqliteNotes.id, "note-2"));
      expect(foreign).toEqual([]);

      await scopedDb
        .update(sqliteNotes)
        .set({ body: "edited" })
        .where(eq(sqliteNotes.id, "note-2"));
      await scopedDb.delete(sqliteNotes).where(eq(sqliteNotes.id, "note-2"));
      await scopedDb
        .update(sqliteNotes)
        .set({ body: "edited" })
        .where(eq(sqliteNotes.id, "note-1"));

      // The synchronous driver checks the parent synchronously, so `.run()` throws at the call.
      expect(() =>
        scopedDb.insert(sqliteNotes).values({ id: "note-x", taskId: "task-3", body: "x" }).run(),
      ).toThrow(InvalidScopedReferenceError);
      scopedDb.insert(sqliteNotes).values({ id: "note-3", taskId: "task-1", body: "new" }).run();

      const rows = await harness.db.select().from(sqliteNotes);
      expect(rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "note-1", taskId: "task-1", body: "edited" },
        { id: "note-2", taskId: "task-3", body: "Other workspace note" },
        { id: "note-3", taskId: "task-1", body: "new" },
      ]);
    } finally {
      closeSqliteIntegrationDb(harness);
    }
  });
});
