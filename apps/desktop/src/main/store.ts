import { app } from 'electron';
import path from 'path';
import fs from 'fs';

const storePath = path.join(app.getPath('userData'), 'window-state.json');

export function saveWindowState(key: string, state: unknown) {
  try {
    let current: Record<string, unknown> = {};
    if (fs.existsSync(storePath)) {
      current = JSON.parse(fs.readFileSync(storePath, 'utf8')) as Record<string, unknown>;
    }
    const updated = { ...current, [key]: state };
    fs.writeFileSync(storePath, JSON.stringify(updated, null, 2));
  } catch {
    console.error('[Store] Failed to save window state');
  }
}

export function getWindowState(key: string) {
  try {
    if (fs.existsSync(storePath)) {
      const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      return data[key];
    }
  } catch {
    console.error('[Store] Failed to get window state');
  }
  return null;
}
