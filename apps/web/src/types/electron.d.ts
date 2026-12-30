export interface ElectronAuthAPI {
  /** Opens the API start URL (target=desktop) in the system browser; main keeps the PKCE verifier. */
  startOAuth: (provider: 'google' | 'github', apiBase: string) => Promise<void>;
  /** Fires once per exchangeable link, only with a pending attempt (the verifier is single use). */
  onOAuthCode: (cb: (payload: { code: string; codeVerifier: string }) => void) => () => void;
  /** A callback link arrived that cannot be exchanged (no pending attempt, duplicate, expired, malformed). */
  onOAuthIgnored: (cb: () => void) => () => void;
  /** Exchange outcome: success ends the attempt in main; failure keeps it until its TTL. */
  oauthResult: (ok: boolean) => void;
  /** Call after the listeners are registered (flushes links queued by main) and again on cleanup. */
  rendererReady: () => void;
  rendererNotReady: () => void;
}

export interface ElectronAPI {
  auth: ElectronAuthAPI;
  minimize: () => void;
  maximize: () => void;
  close: () => void;
  getVersion: () => Promise<string>;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
  onDeepLink: (cb: (url: string) => void) => () => void;
  onUpdateAvailable: (cb: (info: { version: string; releaseDate: string }) => void) => () => void;
  onUpdateDownloaded: (cb: () => void) => () => void;
  onUpdateProgress: (cb: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void) => () => void;
  downloadUpdate: () => void;
  installUpdate: () => void;
  /** Asks main for the native Live notification (ALY-270 AC-11). Takes no argument: main holds the text and checks focus. */
  notifyLiveRequest: () => void;
  platform: NodeJS.Platform;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
