// Native notification for a new Live request (ALY-270 AC-11, D-10). The text lives here and the renderer supplies
// nothing: the channel carries no argument, and a click only brings the window back. A main-process Notification does
// not go through the session's permission handler. Electron objects are injected, so a test needs no electron import.

export const LIVE_NOTIFY_CHANNEL = 'live:notify-request';
export const LIVE_NOTIFY_TITLE = 'Allye';
export const LIVE_NOTIFY_TEXT = 'A session needs you';

export interface LiveNotification {
  on(event: 'click', listener: () => void): unknown;
  show(): void;
}

interface LiveNotifyEvent {
  sender: unknown;
  senderFrame: { parent: unknown } | null;
}

interface LiveNotifyWindow {
  webContents: unknown;
  isFocused(): boolean;
  show(): void;
  focus(): void;
}

export interface LiveNotifyDeps {
  ipc: { on(channel: string, listener: (event: LiveNotifyEvent) => void): unknown };
  getWindow(): LiveNotifyWindow | null;
  isSupported(): boolean;
  createNotification(options: { title: string; body: string }): LiveNotification;
  logError(message: string): void;
}

export function setupLiveNotify({ ipc, getWindow, isSupported, createNotification, logError }: LiveNotifyDeps): void {
  // Held so the object, and with it the click handler, is not collected while the notification is on screen.
  let latest: LiveNotification | null = null;

  ipc.on(LIVE_NOTIFY_CHANNEL, (event) => {
    try {
      const window = getWindow();
      // Only the main frame of the app window: a frame that is gone has no senderFrame.
      if (!window || event.sender !== window.webContents || event.senderFrame?.parent !== null) return;
      if (window.isFocused() || !isSupported()) return;
      latest = createNotification({ title: LIVE_NOTIFY_TITLE, body: LIVE_NOTIFY_TEXT });
      latest.on('click', () => {
        const current = getWindow();
        current?.show();
        current?.focus();
      });
      latest.show();
    } catch {
      logError('Live notification failed');
    }
  });
}
