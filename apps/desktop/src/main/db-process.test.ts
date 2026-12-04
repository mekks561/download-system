import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({ root: '', data: '', spawn: vi.fn(), port: vi.fn(async () => {}) }));
vi.mock('./db-paths.js', () => ({ getMariaDBBinPath: () => mocks.root, getMariaDBDataPath: () => mocks.data }));
vi.mock('./logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./readiness.js', () => ({ assertPortAvailable: mocks.port, probePort: vi.fn(), waitForChildReady: vi.fn() }));
let root: string;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.stubEnv('DATABASE_URL', undefined);
  root = mkdtempSync(join(tmpdir(), 'dm-db-process-'));
  mocks.root = join(root, 'bin'); mocks.data = join(root, 'data'); mkdirSync(mocks.root);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

it('does not start or stop a configured external database', async () => {
  vi.stubEnv('DATABASE_URL', 'mysql://operator-managed/database');
  const db = await import('./db-process.js'); await db.startDbProcess(); db.stopDbProcess();
  expect(mocks.spawn).not.toHaveBeenCalled(); expect(mocks.port).not.toHaveBeenCalled();
});

it('rejects the old placeholder before creating a data directory', async () => {
  writeFileSync(join(mocks.root, process.platform === 'win32' ? 'mariadbd.exe' : 'mariadbd'), 'Mock MariaDB Binary');
  await expect((await import('./db-process.js')).startDbProcess()).rejects.toThrow('真实的 MariaDB');
  expect(existsSync(mocks.data)).toBe(false); expect(mocks.spawn).not.toHaveBeenCalled();
});

it('preserves a nonempty partially initialized database directory', async () => {
  for (const name of ['mariadbd', 'mysql_install_db']) writeFileSync(join(mocks.root, `${name}${process.platform === 'win32' ? '.exe' : ''}`), Buffer.alloc(4096));
  mkdirSync(mocks.data); writeFileSync(join(mocks.data, 'important-data'), 'preserve');
  await expect((await import('./db-process.js')).initDatabase()).rejects.toThrow('不会覆盖已有数据');
  expect(existsSync(join(mocks.data, 'important-data'))).toBe(true); expect(mocks.spawn).not.toHaveBeenCalled();
});
