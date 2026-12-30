// The hand-off of the "apply the waiting update" action (ALY-273 D-17). Import-free on purpose: `v2/switch/sw-update` (lazy)
// fills it with the Reload action while a new worker waits, and a screen (the web push toggle, ALY-275) reads it, because
// screens may not value-import `@v2/switch` and after Later no toast is on screen to press. null = no update is waiting.

type UpdateAction = () => Promise<void>

let current: UpdateAction | null = null

/** Sets the Reload action, or clears it with null when no waiting worker remains. */
export function setUpdateAction(action: UpdateAction | null): void {
  current = action
}

/** The Reload action while a new version waits (also after Later), else null. */
export function getUpdateAction(): UpdateAction | null {
  return current
}
