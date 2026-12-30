// Return intent of a provider re-authentication (ALY-250.2, BR-03, D-103). Before the full-page redirect to the
// provider the app keeps the Settings tab and the interrupted action in sessionStorage; after the return the card
// of that tab reads it once. Nothing typed (email, password, code) is ever stored here.

export type ReauthTab = "security" | "profile";
export type ReauthAction = "delete" | "export";
export interface ReauthIntent {
  tab: ReauthTab;
  action: ReauthAction;
}

const KEY = "allye:settings:reauth-return";

function area(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Keeps the intent for the next page load. Returns false when sessionStorage is unavailable. */
export function storeReauthReturn(intent: ReauthIntent): boolean {
  const storage = area();
  if (!storage) return false;
  try {
    storage.setItem(KEY, JSON.stringify({ tab: intent.tab, action: intent.action }));
    return true;
  } catch {
    return false;
  }
}

export function clearReauthReturn(): void {
  try {
    area()?.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}

/** The stored intent, removed on read. Missing, malformed or unknown values give null (and are removed). */
export function takeReauthReturn(): ReauthIntent | null {
  const storage = area();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(KEY);
    storage.removeItem(KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { tab, action } = value as Record<string, unknown>;
    if ((tab === "security" || tab === "profile") && (action === "delete" || action === "export")) {
      return { tab, action };
    }
  } catch {
    // Malformed: ignored.
  }
  return null;
}
