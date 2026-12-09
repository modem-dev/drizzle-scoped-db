// scopedDb must scope tasks using the same trusted workspaceId.
export function forWorkspace(scopedDb, workspaceId, { tasks }) {
  return {
    createTask({ id, title, project }) {
      const { id: projectId, workspaceId: projectWorkspaceId } = project ?? {};
      if (projectId == null || projectWorkspaceId == null || projectWorkspaceId !== workspaceId) {
        throw new Error("Specify a project in the current workspace");
      }

      return scopedDb.insert(tasks).values({ id, title, workspaceId, projectId });
    },
  };
}
