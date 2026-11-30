import axios from 'axios';
import { prisma } from '../config/prisma.js';
import * as aiService from './ai.service.js';
import * as downloadService from './download.service.js';
import { downloadRoot } from './download-engine.service.js';
import { workerManager } from './worker-manager.service.js';
import { getInternalSecret } from '../config/internal-secret.js';
import { archiveFile, restoreArchivedFile, purgeArchivedFile } from './file-archive.js';

type ArchiveAction = 'compress' | 'move_to_archive' | 'delete';

interface WorkerArchiveResponse {
  success?: boolean;
  location?: string;
  error?: string;
}

/**
 * 智能文件生命周期管理 (Archiving Service)
 * 工业化 2.0: 识别冷热数据并执行自动归档
 *
 * 数据一致性约定
 * --------------
 * 1. 物理动作先于元数据落库；物理动作失败直接抛错，前端收到失败而不是假的 success。
 * 2. 元数据落库失败时，对物理动作做反向回滚（归档包解回 / 归档文件移回 / 回收站移回），
 *    避免「文件已移走但记录仍是 completed」。
 * 3. delete 先移动到 .trash，元数据落库成功后才真正清理；清理失败只留下可恢复的回收文件。
 */
export class ArchivingService {
  private static instance: ArchivingService;

  private constructor() {}

  static getInstance(): ArchivingService {
    if (!this.instance) {
      this.instance = new ArchivingService();
    }
    return this.instance;
  }

  /** 获取归档建议（已归档的文件不再重复推荐） */
  async getArchivingSuggestions(): Promise<aiService.ArchivingSuggestion[]> {
    const downloads = await prisma.download.findMany({
      where: { status: 'completed' },
      take: 50, // 仅分析最近一部分完成的任务
    });

    const fileList = downloads
      .filter(d => {
        const metadata = (d.metadata as { status?: string } | null) ?? {};
        return metadata.status !== 'archived';
      })
      .map(d => {
        const metadata = (d.metadata as { lastAccessedAt?: string; aiCategory?: string } | null) ?? {};
        return {
          taskId: d.id,
          filename: d.filename,
          lastAccessedAt: metadata.lastAccessedAt || d.createdAt.toISOString(),
          size: d.totalBytes.toString(),
          category: metadata.aiCategory
        };
      });

    const suggestions = await aiService.suggestArchiving(fileList);
    return suggestions || [];
  }

  /** 执行归档动作 */
  async applyArchivingAction(taskId: number, action: string) {
    if (action !== 'compress' && action !== 'move_to_archive' && action !== 'delete') {
      throw new Error(`不支持的归档动作: ${action}`);
    }
    const archiveAction: ArchiveAction = action;

    const download = await downloadService.getDownloadByIdSimple(taskId);
    if (!download) throw new Error('任务不存在');

    const metadata = (download.metadata as { workerId?: string } | null) ?? {};
    const workerId = metadata.workerId;

    if (!workerId) {
      return this.applyLocal(taskId, download.filename, archiveAction);
    }

    return this.applyDistributed(taskId, download.filename, archiveAction, workerId);
  }

  /** 本地模式：api 进程直接操作下载根目录 */
  private async applyLocal(taskId: number, filename: string, action: ArchiveAction) {
    const root = downloadRoot();
    const { location } = archiveFile(root, filename, action);

    try {
      await this.updateArchivingStatus(taskId, action, location);
    } catch (err) {
      // 元数据没落库就撤销物理动作，保证记录与文件位置一致
      try {
        restoreArchivedFile(root, filename, location);
      } catch (rollbackErr) {
        console.error(`[Archiving] 元数据写入失败且回滚失败，文件位于 ${location}:`, rollbackErr);
      }
      throw err;
    }

    if (action === 'delete') {
      try {
        purgeArchivedFile(root, location);
      } catch (err) {
        console.warn(`[Archiving] 回收站清理失败，文件保留在 ${location}:`, err);
      }
    }

    return { success: true, mode: 'local', location };
  }

  /** 分布式模式：worker 执行物理动作并同步返回结果 */
  private async applyDistributed(
    taskId: number,
    filename: string,
    action: ArchiveAction,
    workerId: string
  ) {
    const worker = workerManager.getWorker(workerId);
    if (!worker) throw new Error('Worker 不在线，无法执行归档');

    const result = await this.callWorker<WorkerArchiveResponse>(workerId, '/internal/archive', {
      filename,
      action,
    });
    const location = result.location;
    if (!location) throw new Error('Worker 未返回归档位置');

    try {
      await this.updateArchivingStatus(taskId, action, location);
    } catch (err) {
      try {
        await this.callWorker(workerId, '/internal/restore', { filename, location });
      } catch (rollbackErr) {
        console.error(`[Archiving] 元数据写入失败且回滚失败，文件位于 worker ${workerId}:${location}:`, rollbackErr);
      }
      throw err;
    }

    if (action === 'delete') {
      try {
        await this.callWorker(workerId, '/internal/archive/purge', { location });
      } catch (err) {
        console.warn(`[Archiving] Worker 回收站清理失败，文件保留在 ${location}:`, err);
      }
    }

    return { success: true, mode: 'distributed', workerId, location };
  }

  private async updateArchivingStatus(taskId: number, action: ArchiveAction, archiveLocation: string) {
    await downloadService.updateDownloadMetadataInternal(taskId, {
      archivedAt: new Date().toISOString(),
      archivingAction: action,
      archiveLocation,
      status: 'archived'
    });
    
    // 主表状态保持 completed，归档状态记录在 metadata
    await downloadService.updateDownloadStatusInternal(taskId, 'completed'); 
  }

  /** 从归档中恢复 */
  async restoreFromArchive(taskId: number) {
    const download = await downloadService.getDownloadByIdSimple(taskId);
    if (!download) throw new Error('任务不存在');

    const metadata = (download.metadata as {
      status?: string;
      workerId?: string;
      archiveLocation?: string;
    } | null) ?? {};
    if (metadata.status !== 'archived') {
      throw new Error('该任务未处于归档状态');
    }

    if (!metadata.workerId) {
      restoreArchivedFile(downloadRoot(), download.filename, metadata.archiveLocation);
      await this.clearArchivingStatus(taskId);
      return { success: true, mode: 'local' };
    }

    const worker = workerManager.getWorker(metadata.workerId);
    if (!worker) throw new Error('Worker 不在线，无法执行恢复');

    await this.callWorker(metadata.workerId, '/internal/restore', {
      filename: download.filename,
      location: metadata.archiveLocation,
    });
    await this.clearArchivingStatus(taskId);
    return { success: true, mode: 'distributed', workerId: metadata.workerId };
  }

  private async clearArchivingStatus(taskId: number) {
    const download = await downloadService.getDownloadByIdSimple(taskId);
    if (!download) return;

    const metadata = (download.metadata as Record<string, unknown> | null) ?? {};
    delete metadata.archivedAt;
    delete metadata.archivingAction;
    delete metadata.archiveLocation;
    delete metadata.status; // 清除归档状态标记

    await downloadService.updateDownloadMetadataInternal(taskId, metadata);
  }

  /** 调用 worker 内部归档接口（请求/响应同步，成功后才更新元数据） */
  private async callWorker<T = WorkerArchiveResponse>(
    workerId: string,
    path: string,
    payload: Record<string, unknown>
  ): Promise<T> {
    const worker = workerManager.getWorker(workerId);
    if (!worker) throw new Error(`Worker ${workerId} 不在线`);

    const response = await axios.post(`http://${worker.ip}:${worker.port}${path}`, payload, {
      headers: { 'X-Internal-Secret': getInternalSecret() },
      timeout: 0, // 压缩大文件可能耗时较久，不设超时
      validateStatus: () => true,
    });

    const data = response.data as WorkerArchiveResponse;
    if (response.status !== 200 || data.success !== true) {
      throw new Error(data.error || `Worker ${workerId} 归档接口返回 ${response.status}`);
    }
    return data as T;
  }
}

export const archivingService = ArchivingService.getInstance();
