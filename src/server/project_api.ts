import { handleProjectRoutes } from "./project_api/project_routes.ts";
import { handleRunApprovalRoutes } from "./project_api/run_approval_routes.ts";
import { handleRequirementDeliveryRoutes } from "./project_api/requirement_delivery_routes.ts";
import { handleRequirementDetailRoutes } from "./project_api/requirement_detail_routes.ts";
import { handleRequirementExecutionRoutes } from "./project_api/requirement_execution_routes.ts";
import { handleRequirementWorkflowRoutes } from "./project_api/requirement_workflow_routes.ts";
import { handleRequirementsCollectionRoutes } from "./project_api/requirements_routes.ts";
import { createProjectApiContext, type ProjectApiDeps } from "./project_api/shared.ts";
import { handleThreadRoutes } from "./project_api/thread_routes.ts";

export {
  buildLocalProjectSnapshot,
  httpStatusForError,
  jsonResponse,
  readBody,
  readStringArray,
  type LocalProjectSnapshot,
  type ProjectApiDeps,
} from "./project_api/shared.ts";

/**
 * Creates a reusable handler for all project-scoped Workbench API routes.
 * Shared by all local projects served by the Hub.
 */
export function createProjectApiHandler(deps: ProjectApiDeps) {
  const ctx = createProjectApiContext(deps);

  return async function handleProjectApi(req: Request, url: URL, base: string): Promise<Response | null> {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    const projectRes = await handleProjectRoutes(req, url, method, pathname, base, ctx);
    if (projectRes) return projectRes;

    const approvalRes = await handleRunApprovalRoutes(req, url, method, pathname, base, ctx);
    if (approvalRes) return approvalRes;

    const threadRes = await handleThreadRoutes(req, url, method, pathname, base, ctx);
    if (threadRes) return threadRes;

    const reqCollectionRes = await handleRequirementsCollectionRoutes(req, url, method, pathname, base, ctx);
    if (reqCollectionRes) return reqCollectionRes;

    // Routes matching /api/requirements/:id[/...]
    const reqMatch = /^\/api\/requirements\/(REQ-\d{3,})(?:\/(.*))?$/.exec(pathname);
    if (reqMatch) {
      const id = reqMatch[1]!;
      const sub = reqMatch[2] ?? "";

      for (const handleItemRoutes of [
        handleRequirementDetailRoutes,
        handleRequirementExecutionRoutes,
        handleRequirementWorkflowRoutes,
        handleRequirementDeliveryRoutes,
      ]) {
        const res = await handleItemRoutes(req, url, method, sub, id, base, ctx);
        if (res) return res;
      }
    }

    return null;
  };
}
