import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(),
  claimLocalEngine: vi.fn(), releaseLocalEngine: vi.fn(), getLocalEngineOwner: vi.fn(),
  renewLocalEngine: vi.fn(), registerLocalEngine: vi.fn(), unregisterLocalEngine: vi.fn(), controlLocalEngine: vi.fn(),
  getSettings: vi.fn(), construct: vi.fn(), start: vi.fn(),
}));
vi.mock('../config/prisma.js', () => ({ prisma: { download: { findFirst: mocks.findFirst, update: mocks.update, findMany: mocks.findMany, updateMany: mocks.updateMany } } }));
vi.mock('./local-engine-coordinator.js', () => ({ ...mocks, localEngineInstanceId: 'local' }));
vi.mock('@dm/engine', () => ({ HttpEngine: class {
  constructor() { mocks.construct(); }
  on() { return this; }
  start = mocks.start;
} }));
vi.mock('./settings.service.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('./activity.service.js', () => ({ recordDownloadActivity: vi.fn() }));
vi.mock('../config/socket.js', () => ({ emitDownloadProgress: vi.fn(), emitDownloadComplete: vi.fn(), emitDownloadFailed: vi.fn() }));
vi.mock('../config/plugin-host.js', () => ({ pluginHost: { broadcast: vi.fn() } }));
vi.mock('./ai-processing.service.js', () => ({ processDownloadAi: vi.fn() }));
vi.mock('./file.service.js', () => ({ registerDownloadFile: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.findFirst.mockResolvedValue({ id: 5, userId: 1, status: 'paused', filename: 'coordinator-test.bin', url: 'https://example.test/file' });
  mocks.claimLocalEngine.mockResolvedValue('local');
  mocks.releaseLocalEngine.mockResolvedValue(undefined);
  mocks.update.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ speedLimitKBps: 0 });
  mocks.start.mockResolvedValue(undefined);
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('local download ownership', () => {
  it('serializes concurrent starts within one API process', async () => {
    const engine = await import('./download-engine.service.js');
    await Promise.all([engine.start(5, 1), engine.start(5, 1)]);
    expect(mocks.claimLocalEngine).toHaveBeenCalledTimes(1);
    expect(mocks.construct).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('forwards a start to the remote owner without constructing an engine', async () => {
    mocks.claimLocalEngine.mockResolvedValue('remote');
    const engine = await import('./download-engine.service.js');
    await engine.start(5, 1);
    expect(mocks.controlLocalEngine).toHaveBeenCalledWith('remote', 5, 'start', 1);
    expect(mocks.construct).not.toHaveBeenCalled();
  });

  it('cleans up runtime and renewal when initialization fails', async () => {
    mocks.update.mockRejectedValueOnce(new Error('database unavailable'));
    const engine = await import('./download-engine.service.js');
    await expect(engine.start(5, 1)).rejects.toThrow('database unavailable');
    expect(mocks.releaseLocalEngine).toHaveBeenCalledWith(5);
    expect(vi.getTimerCount()).toBe(0);
    await engine.start(5, 1);
    expect(mocks.construct).toHaveBeenCalledTimes(2);
  });

  it('recovers only local tasks without an active owner', async () => {
    mocks.findMany.mockResolvedValue([{ id: 1, metadata: {} }, { id: 2, metadata: {} }, { id: 3, metadata: { workerId: 'worker' } }]);
    mocks.getLocalEngineOwner.mockResolvedValueOnce('remote').mockResolvedValueOnce(null);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const engine = await import('./download-engine.service.js');
    await engine.recoverInterrupted();
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: { in: [2] }, status: 'downloading' }, data: { status: 'paused', speed: 0n } });
  });
});
