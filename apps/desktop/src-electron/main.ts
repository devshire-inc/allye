import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, shell, session } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DESKTOP_CSP } from './csp';
import { apiOriginsFromCsp, AuthDeepLinkCoordinator, buildStartUrl, isAuthProvider, resolveApiBase } from './auth-attempt';
import { findLaunchUrl, routeDeepLink, setupDeepLinks } from './deep-links';
import { setupLiveNotify } from './live-notify';
import { setupUpdater } from './updater';
import { loadWindowState, trackWindowState } from './window-state';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;

const isDev = !app.isPackaged;
const isMac = process.platform === 'darwin';

// Same value as appId in electron-builder.yml, the id the installer gives the shortcut: without it Windows can drop a
// main-process Notification silently (ALY-270 AC-11).
const WINDOWS_APP_USER_MODEL_ID = 'app.devshire.allye';
if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);

// Dev server origin and base path must match apps/web/vite.config.ts (server.port, strictPort, base '/hq/')
const DEV_SERVER_ORIGIN = 'http://localhost:3000';
const DEV_SERVER_URL = `${DEV_SERVER_ORIGIN}/hq/`;

// Desktop social login (ALY-228.3b): the PKCE verifier lives only in this coordinator's memory.
const authCoordinator = new AuthDeepLinkCoordinator({
  now: () => Date.now(),
  sendCode: (payload) => mainWindow?.webContents.send('auth:oauth-code', payload),
  sendIgnored: () => mainWindow?.webContents.send('auth:oauth-ignored'),
  forwardOther: (url) => mainWindow?.webContents.send('deep-link', url),
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

function createWindow(): void {
  const state = loadWindowState();
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : { center: true }),
    show: false,
    minWidth: 900,
    minHeight: 600,
    ...(isMac
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 12 } }
      : { frame: false }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    icon: path.join(__dirname, '..', 'resources', 'icons', 'icon.png'),
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (['https:', 'http:'].includes(parsed.protocol)) {
        shell.openExternal(url);
      }
    } catch {}
    return { action: 'deny' as const };
  });

  if (!isDev) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [DESKTOP_CSP],
        },
      });
    });
  }

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const allowed = ['notifications', 'clipboard-read', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isDev) {
      // Compare the parsed origin, never a string prefix
      try {
        if (new URL(url).origin !== DEV_SERVER_ORIGIN) event.preventDefault();
      } catch {
        event.preventDefault();
      }
      return;
    }
    // As a URL: on Windows a plain path never matches (backslashes, drive letter), so even a reload was refused
    if (!url.startsWith(`${pathToFileURL(path.join(__dirname, '..', 'dist')).href}/`)) {
      event.preventDefault();
    }
  });

  if (isDev) {
    mainWindow.loadURL(DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  trackWindowState(mainWindow);
  if (state.isMaximized) mainWindow.maximize();

  mainWindow.on('close', (e) => {
    if (mainWindow && !isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // Notify renderer when maximized state changes
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });

  // A reload or navigation drops the renderer's listeners: queue again until it signals ready.
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    // Hash-router navigation is in place and keeps the renderer's listeners.
    if (isMainFrame && !isInPlace) authCoordinator.setRendererReady(false);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    authCoordinator.setRendererReady(false);
    if (details.reason !== 'clean-exit') {
      mainWindow?.reload();
    }
  });
}

function createTray(): void {
  const iconPath = path.join(__dirname, '..', 'resources', 'icons', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Window',
      click: () => {
        mainWindow?.show();
        mainWindow?.focus();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setToolTip('Allye');
  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

function setupIPC(): void {
  ipcMain.on('window:minimize', () => mainWindow?.minimize());
  ipcMain.on('window:maximize', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });
  ipcMain.on('window:close', () => mainWindow?.close());
  ipcMain.handle('app:version', () => app.getVersion());
  const fromApp = (sender: Electron.WebContents) => mainWindow !== null && sender === mainWindow.webContents;
  ipcMain.handle('auth:start-oauth', async (event, provider: unknown, apiBase: unknown) => {
    if (!fromApp(event.sender)) throw new Error('Untrusted sender');
    // Main decides the API origin: the renderer's base is a hint that must match the CSP API host (or a dev origin).
    const base = resolveApiBase(apiBase, { production: apiOriginsFromCsp(DESKTOP_CSP), allowDev: !app.isPackaged });
    if (!isAuthProvider(provider) || base === null) throw new Error('Social sign-in could not start');
    const url = buildStartUrl(base, provider, authCoordinator.startAttempt());
    try {
      await shell.openExternal(url);
    } catch {
      authCoordinator.cancelAttempt();
      throw new Error('Social sign-in could not start');
    }
  });
  ipcMain.on('auth:oauth-result', (event, ok: unknown) => {
    if (fromApp(event.sender)) authCoordinator.reportResult(ok === true);
  });
  ipcMain.on('auth:renderer-ready', (event, ready: unknown) => {
    if (fromApp(event.sender)) authCoordinator.setRendererReady(ready === true);
  });
  ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false);
  setupLiveNotify({
    ipc: ipcMain,
    getWindow: () => mainWindow,
    isSupported: () => Notification.isSupported(),
    createNotification: (options) => new Notification(options),
    logError: (message) => console.error(message),
  });
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    routeDeepLink(authCoordinator, findLaunchUrl(argv));
  });

  app.whenReady().then(() => {
    createWindow();
    createTray();
    setupIPC();
    setupDeepLinks(mainWindow!, authCoordinator);
    setupUpdater(mainWindow!);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      } else {
        mainWindow?.show();
      }
    });
  });
}

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
