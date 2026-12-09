import { and, eq, sql } from "drizzle-orm";

import {
  createScopedDb,
  InvalidScopedInsertError,
  InvalidScopedReferenceError,
  InvalidScopedUpdateError,
  MissingScopedWhereError,
  scopeByColumn,
  scopeByParent,
} from "../../src/index";
import {
  closePgIntegrationDb,
  createPgIntegrationDb,
  createPgWithRelationalDb,
  pgNotes,
  pgProjects,
  pgTasks,
  pgWithNotes,
  pgWithProjects,
  pgWithTasks,
  seedPgNotes,
  seedPgProjects,
  seedPgTasks,
  seedPgWithRelations,
  supportsRqbV1Relations,
  type PgIntegrationDb,
} from "./fixtures/postgres";

/** Notes have no workspace column; they are scoped through the task they belong to. */
function createScopedNotesDb(db: PgIntegrationDb, strict = false) {
  return createScopedDb(db, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    strict,
    rules: [
      scopeByColumn(pgProjects, pgProjects.workspaceId),
      scopeByColumn(pgTasks, pgTasks.workspaceId),
      scopeByParent(pgNotes, { column: pgNotes.taskId, to: pgTasks.id }),
    ],
  });
}

async function seed(db: PgIntegrationDb): Promise<void> {
  await seedPgProjects(db);
  await seedPgTasks(db);
  await seedPgNotes(db);
}

async function noteBodies(db: PgIntegrationDb): Promise<Record<string, string>> {
  const rows = await db.select({ id: pgNotes.id, body: pgNotes.body }).from(pgNotes);
  return Object.fromEntries(rows.map((row) => [row.id, row.body]));
}

// PGlite starts cold in each test file, which can take several seconds under coverage on CI.
describe("scopeByParent against the real PGlite driver", { timeout: 20_000 }, () => {
  it("limits reads of a child table to rows whose parent is in scope", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      const scopedDb = createScopedNotesDb(db);

      const all = await scopedDb.select({ id: pgNotes.id }).from(pgNotes);
      expect(all).toEqual([{ id: "note-1" }]);

      // Looking a foreign note up by its id finds nothing.
      const foreign = await scopedDb
        .select({ id: pgNotes.id })
        .from(pgNotes)
        .where(eq(pgNotes.id, "note-2"));
      expect(foreign).toEqual([]);

      const joined = await scopedDb
        .select({ taskId: pgTasks.id, noteId: pgNotes.id })
        .from(pgTasks)
        .leftJoin(pgNotes, eq(pgNotes.taskId, pgTasks.id));
      expect(joined).toEqual([{ taskId: "task-1", noteId: "note-1" }]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("scopes a child table joined onto an unscoped root", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      const scopedDb = createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(pgTasks, pgTasks.workspaceId),
          scopeByParent(pgNotes, { column: pgNotes.taskId, to: pgTasks.id }),
        ],
      });

      // pgProjects has no rule here, so both projects come back; only the in-scope note joins.
      const rows = await scopedDb
        .select({ projectId: pgProjects.id, noteId: pgNotes.id })
        .from(pgProjects)
        .leftJoin(pgNotes, eq(pgNotes.projectId, pgProjects.id));
      expect(rows.sort((a, b) => a.projectId.localeCompare(b.projectId))).toEqual([
        { projectId: "project-1", noteId: "note-1" },
        { projectId: "project-2", noteId: null },
      ]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("limits updates and deletes by id to rows whose parent is in scope", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      const scopedDb = createScopedNotesDb(db, true);

      await scopedDb.update(pgNotes).set({ body: "edited" }).where(eq(pgNotes.id, "note-2"));
      await scopedDb.delete(pgNotes).where(eq(pgNotes.id, "note-3"));
      expect(await noteBodies(db)).toEqual({
        "note-1": "In-scope note",
        "note-2": "Other workspace note",
        "note-3": "Mismatched task note",
      });

      const updated = await scopedDb
        .update(pgNotes)
        .set({ body: "edited" })
        .where(eq(pgNotes.id, "note-1"))
        .returning({ id: pgNotes.id });
      expect(updated).toEqual([{ id: "note-1" }]);

      await scopedDb.delete(pgNotes).where(eq(pgNotes.id, "note-1"));
      expect(Object.keys(await noteBodies(db))).toEqual(["note-2", "note-3"]);

      // Strict mode still requires a where clause; there is no scope column to ask for.
      expect(() =>
        (scopedDb.select().from(pgNotes) as unknown as PromiseLike<unknown>).then(() => undefined),
      ).toThrow(MissingScopedWhereError);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("verifies the parent on insert and on updates that move a row", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      const scopedDb = createScopedNotesDb(db);

      await expect(
        scopedDb.insert(pgNotes).values({ id: "note-x", taskId: "task-3", body: "foreign" }),
      ).rejects.toThrow(InvalidScopedReferenceError);
      await expect(
        scopedDb.insert(pgNotes).values({ id: "note-x", taskId: "missing", body: "missing" }),
      ).rejects.toThrow(InvalidScopedReferenceError);
      expect(() =>
        scopedDb.insert(pgNotes).values({ id: "note-x", body: "no parent" } as never),
      ).toThrow(InvalidScopedInsertError);

      await scopedDb.insert(pgNotes).values({ id: "note-4", taskId: "task-1", body: "new" });

      await expect(
        scopedDb.update(pgNotes).set({ taskId: "task-3" }).where(eq(pgNotes.id, "note-4")),
      ).rejects.toThrow(InvalidScopedReferenceError);
      expect(() =>
        scopedDb
          .update(pgNotes)
          .set({ taskId: null } as never)
          .where(eq(pgNotes.id, "note-4")),
      ).toThrow(InvalidScopedUpdateError);

      const rows = await db
        .select({ id: pgNotes.id, taskId: pgNotes.taskId })
        .from(pgNotes)
        .where(eq(pgNotes.id, "note-4"));
      expect(rows).toEqual([{ id: "note-4", taskId: "task-1" }]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("keeps an upsert from rewriting a conflicting row whose parent is out of scope", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      const scopedDb = createScopedNotesDb(db);

      // note-2 already exists under a workspace-2 task. The payload is valid for workspace-1, but
      // the conflict update must not touch the existing row.
      await scopedDb
        .insert(pgNotes)
        .values({ id: "note-2", taskId: "task-1", body: "hijacked" })
        .onConflictDoUpdate({ target: pgNotes.id, set: { body: "hijacked" } });
      await scopedDb
        .insert(pgNotes)
        .values({ id: "note-1", taskId: "task-1", body: "upserted" })
        .onConflictDoUpdate({ target: pgNotes.id, set: { body: "upserted" } });

      expect(await noteBodies(db)).toEqual({
        "note-1": "upserted",
        "note-2": "Other workspace note",
        "note-3": "Mismatched task note",
      });
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("requires every parent of a table with several parents", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      await db
        .insert(pgNotes)
        .values({ id: "note-5", taskId: "task-1", projectId: "project-2", body: "Split parents" });
      const scopedDb = createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(pgProjects, pgProjects.workspaceId),
          scopeByColumn(pgTasks, pgTasks.workspaceId),
          scopeByParent(pgNotes, [
            { column: pgNotes.taskId, to: pgTasks.id },
            { column: pgNotes.projectId, to: pgProjects.id },
          ]),
        ],
      });

      // note-3's project is in scope but its task is not; note-5 is the other way around.
      expect(await scopedDb.select({ id: pgNotes.id }).from(pgNotes)).toEqual([{ id: "note-1" }]);

      await expect(
        scopedDb
          .insert(pgNotes)
          .values({ id: "note-x", taskId: "task-1", projectId: "project-2", body: "foreign" }),
      ).rejects.toThrow(InvalidScopedReferenceError);
      expect(() =>
        scopedDb.insert(pgNotes).values({ id: "note-x", taskId: "task-1", body: "one parent" }),
      ).toThrow(InvalidScopedInsertError);
      await scopedDb
        .insert(pgNotes)
        .values({ id: "note-6", taskId: "task-1", projectId: "project-1", body: "both" });
      expect(Object.keys(await noteBodies(db))).toContain("note-6");
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("follows a chain of parents up to the table that holds the scope column", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seed(db);
      // Here tasks are scoped through their project, and notes through their task.
      const scopedDb = createScopedDb(db, {
        scopeName: "workspace",
        scopeValue: "workspace-1",
        strict: false,
        rules: [
          scopeByColumn(pgProjects, pgProjects.workspaceId),
          scopeByParent(pgTasks, { column: pgTasks.projectId, to: pgProjects.id }),
          scopeByParent(pgNotes, { column: pgNotes.taskId, to: pgTasks.id }),
        ],
      });

      // task-1 and task-2 both hang off workspace-1's project-1.
      const notes = await scopedDb.select({ id: pgNotes.id }).from(pgNotes);
      expect(notes.map((note) => note.id).sort()).toEqual(["note-1", "note-3"]);

      await expect(
        scopedDb.insert(pgNotes).values({ id: "note-x", taskId: "task-3", body: "foreign" }),
      ).rejects.toThrow(InvalidScopedReferenceError);
      await scopedDb.insert(pgNotes).values({ id: "note-7", taskId: "task-2", body: "chained" });

      await scopedDb
        .delete(pgNotes)
        .where(and(eq(pgNotes.body, "Other workspace note"), sql`true`));
      expect(Object.keys(await noteBodies(db))).toContain("note-2");
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it.skipIf(!supportsRqbV1Relations)(
    "scopes relational roots and nested includes of a parent-scoped table",
    async () => {
      const db = await createPgWithRelationalDb();
      try {
        await seedPgWithRelations(db);
        const scopedDb = createScopedDb(db, {
          scopeName: "workspace",
          scopeValue: "workspace-1",
          strict: false,
          rules: [
            scopeByColumn(pgWithProjects, pgWithProjects.workspaceId, { queryName: "projectsTbl" }),
            scopeByColumn(pgWithTasks, pgWithTasks.workspaceId, { queryName: "tasksTbl" }),
            scopeByParent(
              pgWithNotes,
              { column: pgWithNotes.taskId, to: pgWithTasks.id },
              { queryName: "notesTbl" },
            ),
          ],
        });

        // The relational API aliases the root table; the parent subquery must survive that.
        const notes = await scopedDb.query.notesTbl.findMany();
        expect(notes.map((note) => note.id).sort()).toEqual(["note-1", "note-2"]);

        const byId = await scopedDb.query.notesTbl.findFirst({
          where: (note, { eq: eqOp }) => eqOp(note.id, "note-3"),
        });
        expect(byId).toBeUndefined();

        // The projects rule declares no queryName, so the root below is unscoped and returns both
        // projects. The nested includes still carry each child table's parent predicate.
        const unscopedRootDb = createScopedDb(db, {
          scopeName: "workspace",
          scopeValue: "workspace-1",
          strict: false,
          rules: [
            scopeByColumn(pgWithProjects, pgWithProjects.workspaceId),
            scopeByParent(pgWithTasks, { column: pgWithTasks.projectId, to: pgWithProjects.id }),
            scopeByParent(
              pgWithNotes,
              { column: pgWithNotes.taskId, to: pgWithTasks.id },
              { queryName: "notesTbl" },
            ),
          ],
        });
        const projects = await unscopedRootDb.query.projectsTbl.findMany({
          with: { tasks: { with: { notes: true } } },
        });
        expect(projects.map((project) => project.id).sort()).toEqual(["project-1", "project-2"]);
        const taskIds = projects.flatMap((project) =>
          (project.tasks as Array<{ id: string }>).map((task) => task.id),
        );
        expect(taskIds.sort()).toEqual(["task-1", "task-2"]);
        const noteIds = projects.flatMap((project) =>
          (project.tasks as Array<{ notes: Array<{ id: string }> }>).flatMap((task) =>
            task.notes.map((note) => note.id),
          ),
        );
        expect(noteIds.sort()).toEqual(["note-1", "note-2"]);
      } finally {
        await closePgIntegrationDb(db);
      }
    },
  );
});
