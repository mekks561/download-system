import { describe, expect, it, vi } from 'vitest';

vi.mock('./worker-manager.service.js', () => ({ workerManager: {} }));
vi.mock('./download.service.js', () => ({}));
vi.mock('../config/redis.js', () => ({ redis: {} }));
vi.mock('../config/prisma.js', () => ({ prisma: {} }));

import { diskUsageRatio } from './storage-balancer.service.js';

describe('diskUsageRatio', () => {
  it('按 total / available 计算已用比例', () => {
    expect(diskUsageRatio({ total: 100, available: 0 })).toBe(1);
    expect(diskUsageRatio({ total: 100, available: 60 })).toBe(0.4);
    expect(diskUsageRatio({ total: 200, available: 50 })).toBe(0.75);
  });

  it('心跳缺字段或 total 非法时返回 null，调用方应排除该节点', () => {
    expect(diskUsageRatio(undefined)).toBeNull();
    expect(diskUsageRatio({})).toBeNull();
    expect(diskUsageRatio({ total: 0, available: 0 })).toBeNull();
    expect(diskUsageRatio({ total: Number.NaN, available: 1 })).toBeNull();
    expect(diskUsageRatio({ total: 100 })).toBeNull();
    expect(diskUsageRatio({ total: 100, available: -1 })).toBeNull();
  });

  it('available 大于 total 时钳制为 0', () => {
    expect(diskUsageRatio({ total: 100, available: 150 })).toBe(0);
  });
});
