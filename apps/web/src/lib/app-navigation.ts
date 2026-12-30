import type { NavigateFunction } from 'react-router-dom'

/**
 * Router navigation for code that lives outside the route tree (toasts render outside the Router).
 * `AppNavigationBridge` registers the router's `navigate`; without it (tests, early boot) nothing happens.
 */
let navigateRef: NavigateFunction | null = null

export function registerAppNavigate(navigate: NavigateFunction | null): void {
  navigateRef = navigate
}

/**
 * Optional leave guard (ALY-292.1, D-02): resolves true when the caller may leave (nothing unsaved, or the user
 * confirmed). `lib` cannot import `@v2`, so the v2 bridge (`SwMessageBridge`) installs it; without one `appNavigate`
 * navigates at once, as before.
 */
let guardRef: (() => Promise<boolean>) | null = null

export function registerAppNavigateGuard(guard: (() => Promise<boolean>) | null): void {
  guardRef = guard
}

export function appNavigate(path: string): boolean {
  const navigate = navigateRef
  if (!navigate) return false
  const guard = guardRef
  if (!guard) {
    navigate(path)
    return true
  }
  // Pending answer: a rejected guard keeps the user where they are.
  void guard().then(
    (ok) => {
      if (ok) navigateRef?.(path) // the router may have changed while the prompt was open
    },
    () => undefined,
  )
  return true
}
