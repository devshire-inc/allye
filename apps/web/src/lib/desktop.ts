/**
 * Desktop runtime detection — Electron only.
 */

export function isElectron(): boolean {
  return 'electronAPI' in window;
}

export function isDesktop(): boolean {
  return isElectron();
}

export type Platform = 'macos' | 'linux' | 'windows' | 'web';

export function getPlatform(): Platform {
  if (isElectron()) {
    const p = window.electronAPI!.platform;
    if (p === 'darwin') return 'macos';
    if (p === 'win32') return 'windows';
    return 'linux';
  }
  return 'web';
}

export function isMacOS(): boolean {
  return getPlatform() === 'macos';
}

/** True on macOS (Electron or browser): shortcuts use ⌘ there and Ctrl elsewhere. */
export function isApplePlatform(): boolean {
  if (isElectron()) return isMacOS();
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Label for the primary shortcut modifier: `Cmd` on Apple platforms, `Ctrl` elsewhere. */
export function modKeyLabel(): string {
  return isApplePlatform() ? 'Cmd' : 'Ctrl';
}
