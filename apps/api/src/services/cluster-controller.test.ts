import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/redis.js', () => ({ redis: { publish: vi.fn() } }));
vi.mock('./worker-manager.service.js', () => ({
  workerManager: { getWorker: vi.fn(), getAvailableWorkers: vi.fn(() => []) },
}));

import { clusterController } from './cluster-controller.service.js';

const upSpy = vi.spyOn(clusterController, 'scaleUp');
const downSpy = vi.spyOn(clusterController, 'scaleDown');

beforeEach(() => {
  upSpy.mockReset().mockResolvedValue('worker-auto-test');
  downSpy.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  upSpy.mockReset();
  downSpy.mockReset();
});

describe('ClusterControllerService.reconcile', () => {
  it('按期望副本数扩容，单轮最多 3 个', async () => {
    const result = await clusterController.reconcile(10, 1);

    expect(upSpy).toHaveBeenCalledTimes(3);
    expect(downSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ up: 3, down: 0 });
  });

  it('按期望副本数缩容，单轮最多 5 个', async () => {
    const result = await clusterController.reconcile(0, 20);

    expect(downSpy).toHaveBeenCalledTimes(5);
    expect(upSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ up: 0, down: 5 });
  });

  it('差值小于单轮上限时按实际差值执行', async () => {
    const result = await clusterController.reconcile(4, 2);

    expect(upSpy).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ up: 2, down: 0 });
  });

  it('副本数一致或输入非法时不动作', async () => {
    await clusterController.reconcile(3, 3);
    await clusterController.reconcile(Number.NaN, 3);

    expect(upSpy).not.toHaveBeenCalled();
    expect(downSpy).not.toHaveBeenCalled();
  });

  it('扩容未真正创建容器时不计入实际数量', async () => {
    upSpy.mockResolvedValue(null);

    const result = await clusterController.reconcile(3, 1);

    expect(result.up).toBe(0);
  });
});
