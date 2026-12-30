// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_NOTIFY_CHANNEL,
  LIVE_NOTIFY_TEXT,
  LIVE_NOTIFY_TITLE,
  setupLiveNotify,
  type LiveNotification,
} from '../../../desktop/src-electron/live-notify';

// The main-process half of the Electron notification (ALY-270 AC-11, D-10), with fakes for every Electron object.

type Handler = (event: unknown, ...args: unknown[]) => void;

function fakeWindow(focused = false) {
  const webContents = {};
  return { webContents, isFocused: vi.fn(() => focused), show: vi.fn(), focus: vi.fn() };
}

function fakeNotification() {
  const clicks: (() => void)[] = [];
  const notification: LiveNotification = {
    on: vi.fn((_event: 'click', listener: () => void) => {
      clicks.push(listener);
      return notification;
    }),
    show: vi.fn(),
  };
  return { notification, click: () => clicks.forEach((listener) => listener()) };
}

function setup(over: { window?: ReturnType<typeof fakeWindow> | null; supported?: boolean; create?: () => LiveNotification } = {}) {
  const win = over.window === undefined ? fakeWindow() : over.window;
  const shown = fakeNotification();
  const handlers = new Map<string, Handler>();
  const createNotification = vi.fn(over.create ?? (() => shown.notification));
  const logError = vi.fn();
  setupLiveNotify({
    ipc: { on: (channel, listener) => handlers.set(channel, listener as Handler) },
    getWindow: () => win,
    isSupported: () => over.supported ?? true,
    createNotification,
    logError,
  });
  const send = (event?: unknown, ...args: unknown[]) =>
    handlers.get(LIVE_NOTIFY_CHANNEL)?.(event ?? { sender: win?.webContents, senderFrame: { parent: null } }, ...args);
  return { win, shown, createNotification, logError, send, handlers };
}

describe('setupLiveNotify (AC-11, D-10)', () => {
  it('listens on the one channel', () => {
    expect([...setup().handlers.keys()]).toEqual(['live:notify-request']);
  });

  it('shows the constant text while the window is not focused', () => {
    const { createNotification, shown, send } = setup();
    send();
    expect(LIVE_NOTIFY_TEXT).toBe('A session needs you');
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith({ title: LIVE_NOTIFY_TITLE, body: LIVE_NOTIFY_TEXT });
    expect(shown.notification.show).toHaveBeenCalledTimes(1);
  });

  it('ignores anything the renderer sends: the text stays constant', () => {
    const { createNotification, send, win } = setup();
    send({ sender: win!.webContents, senderFrame: { parent: null } }, 'injected text', { body: 'injected', url: 'https://example.com' });
    expect(createNotification).toHaveBeenCalledWith({ title: LIVE_NOTIFY_TITLE, body: LIVE_NOTIFY_TEXT });
  });

  it('shows nothing while the window is focused', () => {
    const { createNotification, send } = setup({ window: fakeWindow(true) });
    send();
    expect(createNotification).not.toHaveBeenCalled();
  });

  it.each([
    ['another webContents', () => ({ sender: {}, senderFrame: { parent: null } })],
    ['a sub-frame of the window', (sender: unknown) => ({ sender, senderFrame: { parent: {} } })],
    ['a frame that is gone', (sender: unknown) => ({ sender, senderFrame: null })],
  ])('refuses %s', (_name, event) => {
    const { createNotification, send, win } = setup();
    send(event(win!.webContents));
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('refuses every sender when there is no window', () => {
    const { createNotification, send } = setup({ window: null });
    send({ sender: {}, senderFrame: { parent: null } });
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('stays quiet where notifications are not supported', () => {
    const { createNotification, logError, send } = setup({ supported: false });
    expect(() => send()).not.toThrow();
    expect(createNotification).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it('a click only brings the window back', () => {
    const { shown, send, win } = setup();
    send();
    expect(win!.show).not.toHaveBeenCalled();
    shown.click();
    expect(win!.show).toHaveBeenCalledTimes(1);
    expect(win!.focus).toHaveBeenCalledTimes(1);
  });

  it('a failure is logged with no data and never thrown', () => {
    const { logError, send } = setup({
      create: () => {
        throw new Error('no notification daemon');
      },
    });
    expect(() => send()).not.toThrow();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith('Live notification failed');
  });
});

const fakes = vi.hoisted(() => {
  const state = {
    bridge: {} as Record<string, unknown>,
    rendererSend: vi.fn(),
    ipc: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
    windows: [] as { options: { webPreferences: Record<string, unknown> }; webContents: object; focused: boolean; isFocused(): boolean }[],
    permission: null as null | ((contents: unknown, permission: string, callback: (allowed: boolean) => void) => void),
    notifications: [] as { options: unknown; show: ReturnType<typeof vi.fn> }[],
    /** One entry per call: the id, and how many windows existed at that moment. */
    appUserModelIds: [] as { id: string; windows: number }[],
  };
  class FakeWindow {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn(), send: vi.fn() };
    focused = false;
    constructor(public options: { webPreferences: Record<string, unknown> }) {
      state.windows.push(this);
    }
    isFocused = () => this.focused;
    loadURL = vi.fn();
    once = vi.fn();
    on = vi.fn();
    static getAllWindows = () => state.windows;
  }
  class FakeNotification {
    show = vi.fn();
    on = vi.fn();
    constructor(public options: unknown) {
      state.notifications.push(this);
    }
    static isSupported = () => true;
  }
  class FakeTray {
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    on = vi.fn();
  }
  return { state, FakeWindow, FakeNotification, FakeTray };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    on: vi.fn(),
    whenReady: () => Promise.resolve(),
    getVersion: () => '0.0.0',
    setAppUserModelId: (id: string) => fakes.state.appUserModelIds.push({ id, windows: fakes.state.windows.length }),
  },
  BrowserWindow: fakes.FakeWindow,
  Notification: fakes.FakeNotification,
  Tray: fakes.FakeTray,
  Menu: { buildFromTemplate: vi.fn() },
  nativeImage: { createFromPath: () => ({ resize: vi.fn() }) },
  shell: { openExternal: vi.fn() },
  session: {
    defaultSession: {
      setPermissionRequestHandler: (handler: typeof fakes.state.permission) => (fakes.state.permission = handler),
    },
  },
  ipcMain: {
    on: (channel: string, listener: (event: unknown) => void) => fakes.state.ipc.set(channel, listener),
    handle: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: (_name: string, api: Record<string, unknown>) => (fakes.state.bridge = api) },
  ipcRenderer: { send: fakes.state.rendererSend, invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock('../../../desktop/src-electron/deep-links', () => ({ findLaunchUrl: vi.fn(), routeDeepLink: vi.fn(), setupDeepLinks: vi.fn() }));
vi.mock('../../../desktop/src-electron/updater', () => ({ setupUpdater: vi.fn() }));
vi.mock('../../../desktop/src-electron/window-state', () => ({
  loadWindowState: () => ({ width: 1200, height: 800 }),
  trackWindowState: vi.fn(),
}));

describe('preload bridge (AC-11, D-10)', () => {
  it('sends the channel alone, whatever the page passes', async () => {
    await import('../../../desktop/src-electron/preload');
    const notify = fakes.state.bridge.notifyLiveRequest as (...args: unknown[]) => void;
    expect(notify).toBeTypeOf('function');
    notify('injected text', { url: 'https://example.com' });
    expect(fakes.state.rendererSend).toHaveBeenCalledTimes(1);
    expect(fakes.state.rendererSend).toHaveBeenCalledWith(LIVE_NOTIFY_CHANNEL);
  });
});

describe('main.ts wiring (AC-11, D-10)', () => {
  beforeAll(async () => {
    await import('../../../desktop/src-electron/main');
    await vi.waitFor(() => expect(fakes.state.ipc.has(LIVE_NOTIFY_CHANNEL)).toBe(true));
  });
  const appWindow = () => fakes.state.windows[0];
  const fromApp = () => ({ sender: appWindow().webContents, senderFrame: { parent: null } });
  beforeEach(() => {
    fakes.state.notifications.length = 0;
    appWindow().focused = false;
  });

  it('a message from the app window shows the real Notification class with the constant text', () => {
    fakes.state.ipc.get(LIVE_NOTIFY_CHANNEL)?.(fromApp(), 'injected text');
    expect(fakes.state.notifications).toHaveLength(1);
    expect(fakes.state.notifications[0].options).toEqual({ title: LIVE_NOTIFY_TITLE, body: LIVE_NOTIFY_TEXT });
    expect(fakes.state.notifications[0].show).toHaveBeenCalledTimes(1);
  });

  it('reads the focus of the app window, and refuses another sender', () => {
    appWindow().focused = true;
    fakes.state.ipc.get(LIVE_NOTIFY_CHANNEL)?.(fromApp());
    appWindow().focused = false;
    fakes.state.ipc.get(LIVE_NOTIFY_CHANNEL)?.({ sender: {}, senderFrame: { parent: null } });
    expect(fakes.state.notifications).toHaveLength(0);
  });

  it('leaves the window hardening and the permission handler as they were', () => {
    expect(appWindow().options.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, sandbox: true });
    const allowed = (permission: string) => {
      const callback = vi.fn();
      fakes.state.permission?.(null, permission, callback);
      return callback.mock.calls[0][0];
    };
    expect(['notifications', 'clipboard-read', 'clipboard-sanitized-write'].map(allowed)).toEqual([true, true, true]);
    expect(['geolocation', 'media', 'openExternal'].map(allowed)).toEqual([false, false, false]);
  });
});

// Last in the file: each load below is a new main.ts, with its own window and IPC handlers.
describe('main.ts AppUserModelID', () => {
  const realPlatform = process.platform;
  const builderYml = readFileSync(resolve(__dirname, '../../../desktop/electron-builder.yml'), 'utf8');
  const builderAppId = /^appId:\s*(\S+)\s*$/m.exec(builderYml)?.[1];

  async function loadMainOn(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform });
    fakes.state.appUserModelIds.length = 0;
    fakes.state.windows.length = 0;
    fakes.state.ipc.clear();
    vi.resetModules();
    await import('../../../desktop/src-electron/main');
    await vi.waitFor(() => expect(fakes.state.ipc.has(LIVE_NOTIFY_CHANNEL)).toBe(true));
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
  });

  it('on Windows sets the appId of electron-builder.yml once, before the first window', async () => {
    expect(builderAppId).toBeTruthy();
    await loadMainOn('win32');
    expect(fakes.state.windows).toHaveLength(1);
    expect(fakes.state.appUserModelIds).toEqual([{ id: builderAppId, windows: 0 }]);
  });

  it.each(['linux', 'darwin'] as const)('on %s sets nothing', async (platform) => {
    await loadMainOn(platform);
    expect(fakes.state.windows).toHaveLength(1);
    expect(fakes.state.appUserModelIds).toEqual([]);
  });
});
