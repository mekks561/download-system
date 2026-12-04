import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  redis: { set: vi.fn(), get: vi.fn(), eval: vi.fn(), publish: vi.fn() },
  redisSub: { on: vi.fn(), subscribe: vi.fn() },
}));
vi.mock('../config/redis.js', () => mocks);

const channel = 'download-engine:local:coordination';

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.redisSub.subscribe.mockResolvedValue(1);
  mocks.redis.set.mockResolvedValue('OK');
  mocks.redis.publish.mockResolvedValue(1);
});
afterEach(() => vi.useRealTimers());

describe('local engine coordination', () => {
  it('subscribes before acquiring ownership and responds to a remote pause', async () => {
    const coordinator = await import('./local-engine-coordinator.js');
    await expect(coordinator.claimLocalEngine(4)).resolves.toBe(coordinator.localEngineInstanceId);
    expect(mocks.redisSub.subscribe.mock.invocationCallOrder[0]).toBeLessThan(mocks.redis.set.mock.invocationCallOrder[0]!);
    const handler = vi.fn().mockResolvedValue(undefined);
    coordinator.registerLocalEngine(4, handler);
    const listener = mocks.redisSub.on.mock.calls[0]![1] as (channel: string, raw: string) => void;
    listener(channel, JSON.stringify({ type: 'command', requestId: 'request', replyTo: 'remote', target: coordinator.localEngineInstanceId, taskId: 4, action: 'pause', userId: 2 }));
    await vi.waitFor(() => expect(mocks.redis.publish).toHaveBeenCalled());
    expect(handler).toHaveBeenCalledWith('pause', 2);
    expect(JSON.parse(mocks.redis.publish.mock.calls[0]![1] as string)).toMatchObject({ type: 'reply', target: 'remote', reply: { ok: true } });
  });

  it('returns the existing owner when the NX claim loses', async () => {
    mocks.redis.set.mockResolvedValue(null);
    mocks.redis.get.mockResolvedValue('other-api');
    const coordinator = await import('./local-engine-coordinator.js');
    await expect(coordinator.claimLocalEngine(4)).resolves.toBe('other-api');
    expect(mocks.redis.set).toHaveBeenCalledWith(expect.any(String), coordinator.localEngineInstanceId, 'PX', 45_000, 'NX');
  });

  it('retries a failed subscription without adding duplicate message handlers', async () => {
    mocks.redisSub.subscribe.mockRejectedValueOnce(new Error('offline'));
    const coordinator = await import('./local-engine-coordinator.js');
    await expect(coordinator.claimLocalEngine(1)).rejects.toThrow('offline');
    await coordinator.claimLocalEngine(1);
    expect(mocks.redisSub.on).toHaveBeenCalledTimes(1);
    expect(mocks.redisSub.subscribe).toHaveBeenCalledTimes(2);
  });

  it('only renews and releases using an owner comparison', async () => {
    const coordinator = await import('./local-engine-coordinator.js');
    mocks.redis.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(coordinator.renewLocalEngine(4)).resolves.toBe(false);
    await coordinator.releaseLocalEngine(4);
    for (const call of mocks.redis.eval.mock.calls) {
      expect(call[0]).toContain("redis.call('get', KEYS[1]) == ARGV[1]");
      expect(call[3]).toBe(coordinator.localEngineInstanceId);
    }
  });

  it('rejects timed out controls and clears pending timers on publish failure', async () => {
    vi.useFakeTimers();
    const coordinator = await import('./local-engine-coordinator.js');
    const result = coordinator.controlLocalEngine('remote', 4, 'cancel', 2);
    const rejected = expect(result).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(10_001);
    await rejected;
    mocks.redis.publish.mockRejectedValueOnce(new Error('offline'));
    await expect(coordinator.controlLocalEngine('remote', 4, 'pause', 2)).rejects.toThrow('offline');
    expect(vi.getTimerCount()).toBe(0);
  });
});
