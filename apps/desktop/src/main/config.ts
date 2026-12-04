import { app } from 'electron';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'dotenv';

export const isDev = !app.isPackaged;

export const environmentPath = isDev
  ? resolve(app.getAppPath(), '..', '..', '.env')
  : resolve(app.getPath('userData'), 'desktop.env');
try {
  const values = parse(readFileSync(environmentPath));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

/** Root .env is the shared source for local web/admin/API ports. */
function readRootEnv(name: string): string | undefined {
  if (!isDev) return undefined;
  try {
    const envPath = resolve(app.getAppPath(), '..', '..', '.env');
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = readFileSync(envPath, 'utf8').match(new RegExp(`^\\s*${escapedName}\\s*=\\s*([^#\\r\\n]+)`, 'm'));
    return match?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2');
  } catch {
    return undefined;
  }
}

function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name] || readRootEnv(name);
  const port = raw ? Number(raw) : fallback;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

const webPort = portFromEnv('WEB_PORT', 3005);
const adminPort = portFromEnv('ADMIN_PORT', 3006);
const apiPort = portFromEnv('API_PORT', 5001);

export const config = {
  web: {
    port: webPort,
    url: process.env.WEB_URL || (isDev ? `http://localhost:${webPort}` : 'web://-'),
    title: 'DM Download System',
    minWidth: 1000,
    minHeight: 600,
  },
  admin: {
    port: adminPort,
    url: process.env.ADMIN_URL || (isDev ? `http://localhost:${adminPort}` : 'admin://-'),
    title: 'DM Management Console',
    minWidth: 800,
    minHeight: 600,
  },
  api: {
    port: apiPort,
  },
  shell: {
    version: '3.1.0-mvp',
    retryInterval: 2000,
    maxRetries: 5,
  }
};
