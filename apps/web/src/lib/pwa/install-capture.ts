/**
 * The only eager code of the install feature (ALY-272 D-11): imported first in `main.tsx` so a
 * `beforeinstallprompt` fired before any lazy chunk loads is not lost. Imports nothing; the state
 * model, hook and `promptInstall` live in `install.ts` (lazy) and read this store.
 */
export interface CapturedInstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let captured: CapturedInstallPrompt | null = null;
let installed = false;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((l) => l());
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    captured = event as CapturedInstallPrompt;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    captured = null;
    notify();
  });
}

export const getCapturedPrompt = (): CapturedInstallPrompt | null => captured;

/** Returns the stored event and clears it (it is single use). */
export function takeCapturedPrompt(): CapturedInstallPrompt | null {
  const event = captured;
  if (event) {
    captured = null;
    notify();
  }
  return event;
}

export const isAppInstalled = (): boolean => installed;

export function subscribeCapture(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
