import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import type { AuthDeepLinkCoordinator } from './auth-attempt';

const PROTOCOL = 'allye';

function isValidDeepLink(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'allye:';
  } catch {
    return false;
  }
}

/** The one entry point for every deep link (open-url, second-instance argv, cold-start launch URL). */
export function routeDeepLink(coordinator: AuthDeepLinkCoordinator, url: string | undefined): void {
  if (url && isValidDeepLink(url)) coordinator.handleLink(url);
}

export function findLaunchUrl(argv: string[]): string | undefined {
  return argv.find((arg) => arg.startsWith(`${PROTOCOL}://`));
}

export function setupDeepLinks(mainWindow: BrowserWindow, coordinator: AuthDeepLinkCoordinator): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }

  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      routeDeepLink(coordinator, url);
    }
  });

  // Cold start: the coordinator queues an auth link until the renderer signals it is ready.
  routeDeepLink(coordinator, findLaunchUrl(process.argv));
}
