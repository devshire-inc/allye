import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  getVersion: () => ipcRenderer.invoke('app:version'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  onMaximizedChange: (cb: (maximized: boolean) => void) => {
    const handler = (_: Electron.IpcRendererEvent, val: boolean) => cb(val);
    ipcRenderer.on('window:maximized-changed', handler);
    return () => ipcRenderer.removeListener('window:maximized-changed', handler);
  },
  onDeepLink: (cb: (url: string) => void) => {
    const handler = (_: Electron.IpcRendererEvent, url: string) => cb(url);
    ipcRenderer.on('deep-link', handler);
    return () => ipcRenderer.removeListener('deep-link', handler);
  },
  auth: {
    startOAuth: (provider: 'google' | 'github', apiBase: string): Promise<void> =>
      ipcRenderer.invoke('auth:start-oauth', provider, apiBase),
    onOAuthCode: (cb: (payload: { code: string; codeVerifier: string }) => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { code: string; codeVerifier: string }) => cb(payload);
      ipcRenderer.on('auth:oauth-code', handler);
      return () => ipcRenderer.removeListener('auth:oauth-code', handler);
    },
    onOAuthIgnored: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('auth:oauth-ignored', handler);
      return () => ipcRenderer.removeListener('auth:oauth-ignored', handler);
    },
    oauthResult: (ok: boolean) => ipcRenderer.send('auth:oauth-result', ok),
    rendererReady: () => ipcRenderer.send('auth:renderer-ready', true),
    rendererNotReady: () => ipcRenderer.send('auth:renderer-ready', false),
  },
  onUpdateAvailable: (cb: (info: any) => void) => {
    const handler = (_: Electron.IpcRendererEvent, info: any) => cb(info);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },
  onUpdateDownloaded: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on('update-downloaded', handler);
    return () => ipcRenderer.removeListener('update-downloaded', handler);
  },
  onUpdateProgress: (cb: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void) => {
    const handler = (_: Electron.IpcRendererEvent, progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => cb(progress);
    ipcRenderer.on('update-progress', handler);
    return () => ipcRenderer.removeListener('update-progress', handler);
  },
  downloadUpdate: () => ipcRenderer.send('update:download'),
  installUpdate: () => ipcRenderer.send('update:install'),
  notifyLiveRequest: () => ipcRenderer.send('live:notify-request'),
  platform: process.platform,
});
