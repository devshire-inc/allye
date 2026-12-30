import { DEFAULT_HARNESS, parseHarnessId, type HarnessId } from "./match-harness";

// Connect-agent preferences in localStorage (ALY-254.3, BR-07, BR-08): the last selected harness and the
// once-per-user auto-open flag. Both live outside the `allye:kb:` prefix so a logout does not wipe them. Storage
// can be unavailable or full: every access is guarded and falls back to "nothing stored".

export const CONNECT_HARNESS_KEY = "allye:connect:harness";

export const autoOpenedKey = (userId: string): string => `allye:connect:auto-opened:${userId}`;

/** The harness every entry point opens on; a missing, unreadable or tampered value is Claude Code. */
export function readLastHarness(): HarnessId {
  try {
    return parseHarnessId(window.localStorage.getItem(CONNECT_HARNESS_KEY));
  } catch {
    return DEFAULT_HARNESS;
  }
}

export function writeLastHarness(id: HarnessId): void {
  try {
    window.localStorage.setItem(CONNECT_HARNESS_KEY, id);
  } catch {
    // Storage unavailable: the choice just lasts for this session.
  }
}

export function hasAutoOpened(userId: string): boolean {
  try {
    return window.localStorage.getItem(autoOpenedKey(userId)) !== null;
  } catch {
    return false;
  }
}

export function markAutoOpened(userId: string): void {
  try {
    window.localStorage.setItem(autoOpenedKey(userId), "1");
  } catch {
    // Storage unavailable: the Mount's per-session guard still prevents a second open.
  }
}
