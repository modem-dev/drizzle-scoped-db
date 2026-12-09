import { and, eq } from "drizzle-orm";

// scopedDb must have workspaceId rules for both tables. Give it the same trusted workspaceId.
export function forWorkspace(scopedDb, workspaceId, { projects, tasks }) {
  const trustedProjects = new WeakMap();

  return {
    async readProject(id) {
      const [project] = await scopedDb
        .select()
        .from(projects)
        .where(and(eq(projects.workspaceId, workspaceId), eq(projects.id, id)))
        .limit(1);

      if (!project) throw new Error("Project not found in scope");
      // Remember the ID from the read, not the value of a caller-mutable property at write time.
      trustedProjects.set(project, project.id);
      return project;
    },

    createTask({ id, title, project }) {
      if (!trustedProjects.has(project)) {
        throw new Error("Expected a project read through this workspace helper");
      }

      return scopedDb.insert(tasks).values({
        id,
        title,
        workspaceId,
        projectId: trustedProjects.get(project),
      });
    },
  };
}
