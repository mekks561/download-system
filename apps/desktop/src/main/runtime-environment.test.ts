import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeEnvironment } from './runtime-environment.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dm-desktop-env-'));
  for (const name of ['JWT_SECRET', 'GM_JWT_SECRET', 'CSRF_SECRET', 'INTERNAL_SECRET', 'DATABASE_URL']) vi.stubEnv(name, undefined);
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

it('persists independent secrets across launches and uses writable user data', () => {
  const first = createRuntimeEnvironment(directory, 5123);
  const second = createRuntimeEnvironment(directory, 5123);
  expect(first.JWT_SECRET).toBe(second.JWT_SECRET);
  expect(new Set([first.JWT_SECRET, first.GM_JWT_SECRET, first.CSRF_SECRET, first.INTERNAL_SECRET]).size).toBe(4);
  expect(first.NODE_ENV).toBe('production');
  expect(first.HOST).toBe('127.0.0.1');
  expect(first.PORT).toBe('5123');
  expect(first.DM_DOWNLOAD_ROOT).toBe(join(directory, 'downloads'));
  for (const name of ['downloads', 'uploads', 'plugins']) {
    expect(statSync(join(directory, name)).isDirectory()).toBe(true);
  }
});

it('creates configured storage roots before starting the API', () => {
  vi.stubEnv('DM_DOWNLOAD_ROOT', join(directory, 'custom downloads', 'nested'));
  vi.stubEnv('UPLOAD_PATH', join(directory, 'custom uploads'));
  vi.stubEnv('PLUGINS_DIR', join(directory, 'custom plugins'));
  const env = createRuntimeEnvironment(directory, 5001);
  for (const name of ['DM_DOWNLOAD_ROOT', 'UPLOAD_PATH', 'PLUGINS_DIR'] as const) {
    expect(statSync(env[name]!).isDirectory()).toBe(true);
  }
});

it('fails before API startup when a required storage directory is a file', () => {
  const blocked = join(directory, 'blocked');
  writeFileSync(blocked, 'preserve existing data');
  vi.stubEnv('DM_DOWNLOAD_ROOT', blocked);
  expect(() => createRuntimeEnvironment(directory, 5001)).toThrow();
  expect(readFileSync(blocked, 'utf8')).toBe('preserve existing data');
});

it('keeps configured external services and secrets', () => {
  vi.stubEnv('DATABASE_URL', 'mysql://configured/database');
  vi.stubEnv('INTERNAL_SECRET', 'configured-worker-secret');
  const env = createRuntimeEnvironment(directory, 5001);
  expect(env.DATABASE_URL).toBe('mysql://configured/database');
  expect(env.INTERNAL_SECRET).toBe('configured-worker-secret');
});

it('reports the Redis prerequisite explicitly', () => {
  vi.stubEnv('REDIS_URL', undefined);
  expect(() => createRuntimeEnvironment(directory, 5001)).toThrow('REDIS_URL');
});

it('preserves corrupted secret files rather than silently invalidating sessions', () => {
  const file = join(directory, 'runtime-secrets.json');
  writeFileSync(file, '{}');
  expect(() => createRuntimeEnvironment(directory, 5001)).toThrow('密钥文件损坏');
  expect(readFileSync(file, 'utf8')).toBe('{}');
});
