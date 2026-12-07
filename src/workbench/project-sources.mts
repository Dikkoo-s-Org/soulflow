import { createPlanningRepositorySources } from "../connections/git/planning.mts";
import { createPlanningPullRequestReader } from "../connections/github/planning.mts";
import { createProjectContextReader, type ProjectSettings } from "../planning/project-context.mts";

export function createWorkbenchProjectContext(workspace: string, settings: ProjectSettings) {
  return createProjectContextReader(settings, {
    ...createPlanningRepositorySources(workspace, settings.planPath),
    pullRequests: createPlanningPullRequestReader(workspace, settings.githubRepo),
  });
}
