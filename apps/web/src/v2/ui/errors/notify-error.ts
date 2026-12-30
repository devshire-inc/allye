import { toast } from "sonner";

import { isSafeInAppPath, pathToHref, toUserError, type UserErrorContext } from "./to-user-error";

export { pathToHref };

// notifyError (ALY-69.11, AC-14, BR-08): the one toast for a failed mutation that has no toast of its
// own. Uses sonner's `toast.error` directly, so it works with whichever Toaster is mounted.

export interface NotifyErrorOptions {
  /** Router navigation for the action. Without it the action does a full-page load of the path. */
  navigate?: (path: string) => void;
}

/** Shows one error toast; returns its id, or `undefined` when nothing is shown (cancelled request). */
export function notifyError(
  error: unknown,
  ctx?: UserErrorContext,
  options: NotifyErrorOptions = {},
): string | number | undefined {
  const user = toUserError(error, ctx);
  if (!user) return undefined;
  const { action } = user;
  return toast.error(user.title, {
    description: user.message,
    action: action
      ? {
          label: action.label,
          onClick: () => {
            if (!isSafeInAppPath(action.path)) return;
            if (options.navigate) options.navigate(action.path);
            else window.location.assign(pathToHref(action.path));
          },
        }
      : undefined,
  });
}
