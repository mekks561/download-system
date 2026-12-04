import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { assertPortAvailable, probeApi, probePort, waitForChildReady } from './readiness.js';

afterEach(() => vi.restoreAllMocks());

function child() {
  return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn() }) as unknown as ChildProcess;
}

describe('service readiness', () => {
  it('requires the real /api/health success envelope', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { status: 'ok' } })));
    expect(await probeApi(5001)).toBe(true);
    expect(fetcher.mock.calls[0][0]).toBe('http://127.0.0.1:5001/api/health');
    fetcher.mockResolvedValue(new Response('<html>SPA fallback</html>'));
    expect(await probeApi(5001)).toBe(false);
    fetcher.mockResolvedValue(new Response(JSON.stringify({ success: false, data: { status: 'ok' } })));
    expect(await probeApi(5001)).toBe(false);
  });

  it('rejects occupied ports instead of attaching to an unrelated service', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test port');
    try {
      await expect(assertPortAvailable(address.port)).rejects.toThrow('已被占用');
      expect(await probePort(address.port)).toBe(true);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    expect(await probePort(address.port)).toBe(false);
    await expect(assertPortAvailable(address.port)).resolves.toBeUndefined();
  });

  it('does not wait a fixed delay when the child is actually ready', async () => {
    const process = child();
    await waitForChildReady(process, 'API', async () => true);
    expect(process.kill).not.toHaveBeenCalled();
    expect(process.listenerCount('error')).toBe(0);
    expect(process.listenerCount('exit')).toBe(0);
  });

  it('rejects an early child exit even if its last probe succeeds', async () => {
    const process = child();
    await expect(waitForChildReady(process, 'API', async () => { process.emit('exit', 1); return true; })).rejects.toThrow('就绪前退出');
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it('rejects spawn errors without leaving watchers attached', async () => {
    const process = child();
    await expect(waitForChildReady(process, 'DB', async () => { process.emit('error', new Error('ENOENT')); return false; })).rejects.toThrow('无法启动');
    expect(process.listenerCount('exit')).toBe(0);
  });

  it('kills a child that never becomes ready', async () => {
    const process = child();
    await expect(waitForChildReady(process, 'API', async () => false, 0)).rejects.toThrow('超时');
    expect(process.kill).toHaveBeenCalledOnce();
  });
});
