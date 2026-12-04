import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  app: { isPackaged: true, getPath: vi.fn(() => 'C:/dm-test/user'), getAppPath: vi.fn(() => 'C:/dm-test/app') },
  spawn: vi.fn(), exists: vi.fn(() => true), mkdir: vi.fn(), copy: vi.fn(),
  assertPort: vi.fn(async () => {}), wait: vi.fn(async () => {}),
  env: vi.fn(() => ({ NODE_ENV: 'production', REDIS_URL: 'redis://test' })),
}));
vi.mock('electron', () => ({ app: mocks.app }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('node:fs', () => ({ existsSync: mocks.exists, mkdirSync: mocks.mkdir, copyFileSync: mocks.copy }));
vi.mock('./logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
vi.mock('./config.js', () => ({ config: { api: { port: 5123 } } }));
vi.mock('./readiness.js', () => ({ assertPortAvailable: mocks.assertPort, waitForChildReady: mocks.wait, probeApi: vi.fn() }));
vi.mock('./runtime-environment.js', () => ({ createRuntimeEnvironment: mocks.env }));

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  mocks.app.isPackaged = true; mocks.exists.mockReturnValue(true);
  mocks.assertPort.mockResolvedValue(undefined); mocks.wait.mockResolvedValue(undefined);
  let calls = 0;
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    Object.assign(child.stdout, { resume: vi.fn() }); Object.assign(child.stderr, { resume: vi.fn() });
    calls++;
    if (calls <= 2) queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: 'C:/dm-test/resources' });
});
afterEach(() => vi.unstubAllGlobals());

it('uses bundled Node, checks Redis, migrates, then waits for API readiness', async () => {
  const api = await import('./api-process.js');
  await api.startApiProcess();
  expect(mocks.spawn).toHaveBeenCalledTimes(3);
  for (const [command, , options] of mocks.spawn.mock.calls) {
    expect(command).toBe(join(process.resourcesPath, 'runtime/node.exe'));
    expect(options.windowsHide).toBe(true);
  }
  expect(mocks.spawn.mock.calls[1][1]).toContain('deploy');
  expect(mocks.spawn.mock.calls[2][1]).toEqual([join(process.resourcesPath, 'runtime/api/dist/src/server.js')]);
  expect(mocks.spawn.mock.calls[2][2].cwd).toBe(join('C:/dm-test/user', 'api-data'));
  expect(mocks.spawn.mock.calls[2][2].shell).toBe(false);
  expect(mocks.wait).toHaveBeenCalledOnce();
  api.stopApiProcess();
});

it('fails before spawning anything if the API port is occupied', async () => {
  mocks.assertPort.mockRejectedValueOnce(new Error('occupied'));
  await expect((await import('./api-process.js')).startApiProcess()).rejects.toThrow('occupied');
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('does not launch an API when Redis preparation fails', async () => {
  mocks.spawn.mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), { stdout: { resume: vi.fn() }, stderr: { resume: vi.fn() }, kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 1)); return child;
  });
  await expect((await import('./api-process.js')).startApiProcess()).rejects.toThrow('Redis 连接检查');
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it('rejects incomplete installations before database migration', async () => {
  mocks.exists.mockReturnValue(false);
  await expect((await import('./api-process.js')).startApiProcess()).rejects.toThrow('运行依赖不完整');
  expect(mocks.spawn).not.toHaveBeenCalled();
});
