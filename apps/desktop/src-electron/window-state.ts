import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import fs from 'node:fs';

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

const STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');

const DEFAULT_STATE: WindowState = {
  width: 1280,
  height: 800,
};

export function loadWindowState(): WindowState {
  try {
    const data = fs.readFileSync(STATE_FILE, 'utf-8');
    const state: WindowState = JSON.parse(data);
    // Basic validation
    if (state.width < 900) state.width = 900;
    if (state.height < 600) state.height = 600;
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function trackWindowState(win: BrowserWindow): void {
  let saveTimeout: NodeJS.Timeout | null = null;

  const save = () => {
    if (win.isDestroyed()) return;
    const state: WindowState = {
      ...win.getBounds(),
      isMaximized: win.isMaximized(),
    };
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state));
    } catch {
      // Ignore write errors
    }
  };

  const debouncedSave = () => {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = setTimeout(save, 500);
  };

  win.on('resize', debouncedSave);
  win.on('move', debouncedSave);
  win.on('close', save);
}
