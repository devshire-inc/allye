import { toast } from "sonner";
import { appNavigate } from "@/lib/app-navigation";
import { projectPath } from "./routes";
import {
  describeProjectsError,
  reportUnexpectedProjectsError,
  type ProjectsErrorContext,
  type ProjectsErrorView,
} from "./error-messages";

/** Toast description: copy + links (a render helper, not a component, so this module stays non-UI). */
function renderErrorToastBody(view: ProjectsErrorView) {
  if (!view.description && !view.links?.length) return null;
  return (
    <div className="space-y-1">
      {view.description && <p className="whitespace-pre-line">{view.description}</p>}
      {!!view.links?.length && (
        <ul className="space-y-0.5">
          {view.links.map((link) => (
            <li key={link.path + link.label}>
              <button
                type="button"
                className="text-left font-medium text-primary underline-offset-2 hover:underline"
                onClick={() => appNavigate(link.path)}
              >
                {link.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Shows a Projects API error: specific copy + action for known codes, generic copy for unexpected errors
 * (which are logged with `ctx`). Returns the view so callers can also show field errors inline.
 */
export function notifyProjectsError(error: unknown, ctx: ProjectsErrorContext = {}): ProjectsErrorView {
  const view = describeProjectsError(error, ctx);
  reportUnexpectedProjectsError(error, view, ctx);
  toast.error(view.title, {
    description: renderErrorToastBody(view),
    action: view.action ? { label: view.action.label, onClick: () => appNavigate(view.action!.path) } : undefined,
    duration: view.links?.length || view.action ? 10000 : undefined,
  });
  return view;
}

/**
 * "Unblocked: ALY-7.2" after completing / cancelling a task (API `unblocked`, ready dependents).
 * Each key opens that task's drawer on the Tasks tab.
 */
export function notifyUnblocked(unblocked: { id: string; key: string; title: string }[] | undefined, projectKey?: string): void {
  if (!unblocked?.length || !projectKey) return;
  const links = unblocked.map((t) => ({ label: `${t.key} · ${t.title}`, path: projectPath(projectKey, "tasks", { task: t.key }) }));
  toast.success(`Unblocked: ${unblocked.map((t) => t.key).join(", ")}`, {
    description: renderErrorToastBody({ known: true, title: "", description: "Ready to start:", links }),
    action:
      unblocked.length === 1 ? { label: "Open", onClick: () => appNavigate(links[0].path) } : undefined,
    duration: 10000,
  });
}
