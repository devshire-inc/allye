import { reauthRequired } from "./to-user-error";

// runWithReauthRetry (ALY-246.1, AC-06, BR-03): run `action`; when it rejects with a 403 REAUTH_REQUIRED, ask
// `requestReauth()` once and, if it resolves true, run `action` once more. Never a second prompt or retry.
// Concurrent callers share ONE in-flight prompt. A cancelled (false) or throwing prompt rethrows the ORIGINAL
// error; a retry that rejects surfaces the retry's rejection. Pure: the prompt is injected, nothing here logs,
// stores or copies the action's arguments (a password or code never passes through).
export async function runWithReauthRetry<T>(
  action: () => Promise<T>,
  requestReauth: () => Promise<boolean>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!reauthRequired(error)) throw error;
    if (!(await sharedPrompt(requestReauth))) throw error;
    return action();
  }
}

let pending: Promise<boolean> | null = null;

function sharedPrompt(requestReauth: () => Promise<boolean>): Promise<boolean> {
  if (pending) return pending;
  const prompt = (async () => {
    try {
      return Boolean(await requestReauth());
    } catch {
      return false;
    } finally {
      pending = null;
    }
  })();
  pending = prompt;
  return prompt;
}
