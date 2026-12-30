import { isAxiosError } from "axios";

import { sudoRequired } from "./to-user-error";

// runWithSudoRetry (ALY-76.11, ALY-76 AC-14): run `action`; when it rejects with a 403 SUDO_REQUIRED, ask
// `requestSudo()` once and, if it resolves true, run `action` once more. Never a second prompt or retry.
// Concurrent callers share ONE in-flight prompt.
// A cancelled or throwing prompt rethrows the ORIGINAL error; a retry that rejects surfaces the retry's rejection. The
// services/api.ts interceptor already prompts and retries once per request (it marks the request config
// `_sudoPrompted`); that case is not prompted again. Nothing here logs or copies the action's arguments.
export async function runWithSudoRetry<T>(
  action: () => Promise<T>,
  requestSudo: () => Promise<boolean>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!sudoRequired(error) || alreadyPrompted(error)) throw error;
    if (!(await sharedPrompt(requestSudo))) throw error;
    return action();
  }
}

// Single flight: the sudo context keeps one resolver, so concurrent prompts would orphan earlier promises.
// Callers that need a prompt while one is open share it; the result is only a boolean and is cleared when it settles.
let pending: Promise<boolean> | null = null;

function sharedPrompt(requestSudo: () => Promise<boolean>): Promise<boolean> {
  if (pending) return pending;
  const prompt = (async () => {
    try {
      return Boolean(await requestSudo());
    } catch {
      return false;
    } finally {
      pending = null;
    }
  })();
  pending = prompt;
  return prompt;
}

function alreadyPrompted(error: unknown): boolean {
  return isAxiosError(error) && Boolean((error.config as { _sudoPrompted?: unknown } | undefined)?._sudoPrompted);
}
