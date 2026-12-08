import { eq } from "drizzle-orm";

import { createScopedDb, scopeByColumn, type UnsafeAccess } from "../../src/index";
import {
  closePgIntegrationDb,
  createPgIntegrationDb,
  pgProjects,
  seedPgProjects,
  type PgIntegrationDb,
} from "./fixtures/postgres";

function createAuditedPgDb(
  db: PgIntegrationDb,
  onUnsafeAccess: (access: UnsafeAccess<string>) => void,
) {
  return createScopedDb(db, {
    scopeName: "workspace",
    scopeValue: "workspace-1",
    strict: false,
    rules: [scopeByColumn(pgProjects, pgProjects.workspaceId)],
    onUnsafeAccess,
  });
}

const newProject = {
  id: "project-9",
  workspaceId: "workspace-1",
  slug: "project-9",
  name: "New",
};

// PGlite starts cold in each test file, which can take several seconds under coverage on CI.
describe("onUnsafeAccess against the real PGlite driver", { timeout: 20_000 }, () => {
  it("reports escapes and still lets them run", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seedPgProjects(db);
      const seen: UnsafeAccess<string>[] = [];
      const scopedDb = createAuditedPgDb(db, (access) => seen.push(access));

      expect(await scopedDb.select({ id: pgProjects.id }).from(pgProjects)).toEqual([
        { id: "project-1" },
      ]);
      expect(seen).toEqual([]);

      const everyProject = await scopedDb._unsafeUnscopedDb
        .select({ id: pgProjects.id })
        .from(pgProjects);
      expect(everyProject).toHaveLength(2);

      await scopedDb.insert(pgProjects).values(newProject).$unsafeUnscoped();
      expect(await scopedDb._unsafeUnscopedDb.select().from(pgProjects)).toHaveLength(3);

      await scopedDb.transaction(async (tx) => {
        await tx._unsafeUnscopedDb.select({ id: pgProjects.id }).from(pgProjects);
      });

      expect(seen).toEqual([
        { escape: "unscopedDb", scopeName: "workspace", scopeValue: "workspace-1" },
        {
          escape: "unsafeUnscoped",
          tableName: "integration_projects",
          scopeName: "workspace",
          scopeValue: "workspace-1",
        },
        { escape: "unscopedDb", scopeName: "workspace", scopeValue: "workspace-1" },
        { escape: "unscopedDb", scopeName: "workspace", scopeValue: "workspace-1" },
      ]);
    } finally {
      await closePgIntegrationDb(db);
    }
  });

  it("refuses an escape when the hook throws, before anything is written", async () => {
    const db = await createPgIntegrationDb();
    try {
      await seedPgProjects(db);
      const scopedDb = createAuditedPgDb(db, (access) => {
        throw new Error(`${access.escape} is not allowed in request handlers`);
      });

      expect(() => scopedDb._unsafeUnscopedDb).toThrow(
        "unscopedDb is not allowed in request handlers",
      );
      expect(() => scopedDb.insert(pgProjects).values(newProject).$unsafeUnscoped()).toThrow(
        "unsafeUnscoped is not allowed in request handlers",
      );

      const rows = await db.select().from(pgProjects).where(eq(pgProjects.id, newProject.id));
      expect(rows).toEqual([]);

      // Scoped writes are unaffected.
      await scopedDb.insert(pgProjects).values(newProject);
      expect(
        await db.select().from(pgProjects).where(eq(pgProjects.id, newProject.id)),
      ).toHaveLength(1);
    } finally {
      await closePgIntegrationDb(db);
    }
  });
});
