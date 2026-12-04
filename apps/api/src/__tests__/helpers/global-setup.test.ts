import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  query: vi.fn(), disconnectDb: vi.fn(), connectRedis: vi.fn(), ping: vi.fn(), disconnectRedis: vi.fn(),
}));
vi.mock('@prisma/client', () => ({ PrismaClient: class {
  $queryRaw = calls.query;
  $disconnect = calls.disconnectDb;
} }));
vi.mock('ioredis', () => ({ Redis: class {
  connect = calls.connectRedis;
  ping = calls.ping;
  disconnect = calls.disconnectRedis;
  on() { return this; }
} }));
import globalSetup from './global-setup.js';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DM_REQUIRE_INTEGRATION', 'true');
  calls.query.mockResolvedValue([]);
  calls.disconnectDb.mockResolvedValue(undefined);
  calls.connectRedis.mockResolvedValue(undefined);
  calls.ping.mockResolvedValue('PONG');
});
afterEach(() => vi.unstubAllEnvs());

it('provides readiness only after a database query and authenticated Redis PING', async () => {
  const provide = vi.fn();
  await globalSetup({ provide });
  expect(provide).toHaveBeenCalledWith('dbAvailable', true);
  expect(provide).toHaveBeenCalledWith('redisAvailable', true);
  expect(calls.ping).toHaveBeenCalledOnce();
  expect(calls.disconnectDb).toHaveBeenCalledOnce();
  expect(calls.disconnectRedis).toHaveBeenCalledOnce();
});

it('fails required acceptance instead of skipping when Redis authentication fails', async () => {
  calls.connectRedis.mockRejectedValue(new Error('WRONGPASS'));
  const provide = vi.fn();
  await expect(globalSetup({ provide })).rejects.toThrow('refusing to skip');
  expect(provide).not.toHaveBeenCalled();
  expect(calls.disconnectRedis).toHaveBeenCalledOnce();
});

it('fails required acceptance when the database is unavailable', async () => {
  calls.query.mockRejectedValue(new Error('unreachable'));
  await expect(globalSetup({ provide: vi.fn() })).rejects.toThrow('database=false');
});

it('does not treat a non-PONG response as Redis readiness', async () => {
  calls.ping.mockResolvedValue('not-redis');
  await expect(globalSetup({ provide: vi.fn() })).rejects.toThrow('redis=false');
});
