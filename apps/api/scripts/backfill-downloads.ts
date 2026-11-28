import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { loadDotenv, redactDatabaseUrl } from './db-utils.js';

/**
 * 历史下载记录回填（progress / downloaded_bytes / total_bytes / completed_at）。
 *
 * 背景
 * ----
 * 早期的 completed 记录（如 id=1）只写了 status，字节数与完成时间仍是默认值
 * （0 / 0 / 0 / NULL），导致下载列表进度条与存储统计长期失真。
 *
 * 安全约定
 * --------
 * - 默认 **dry-run**：只打印诊断，不产生任何写操作；必须显式 `--apply` 才写库。
 * - 只处理 `status='completed'` 的记录；非 completed 记录无法推断期望字节数。
 * - 只填补「仍未填」的字段（0 / NULL），绝不覆盖已有非零值或已有完成时间。
 * - 证据优先级：磁盘真实文件 > files 关联行 > metadata > activities 记录。
 *   找不到证据就留空并说明原因，不猜测。
 */

// 经 pnpm --filter api 运行时 cwd 固定为 apps/api（与 db-export.ts 等脚本一致）
const API_DIR = process.cwd();
const ENV_PATH = path.join(API_DIR, '.env');

const HELP = `db:backfill:downloads —— 回填历史 completed 下载记录

用法:
  pnpm --filter api db:backfill:downloads [选项]

选项:
  --apply            真正写库（默认只打印诊断，不写任何数据）
  --id <列表>        只处理指定 id，逗号分隔，如 --id 1,2,3
  --limit <n>        最多处理 n 条待回填记录
  --root <目录>      下载文件根目录（默认取 DM_DOWNLOAD_ROOT，否则 <apps/api>/downloads）
  -h, --help         显示本帮助

回填规则:
  - progress:        completed 且 < 100 时补 100
  - totalBytes:      磁盘真实大小 > files.size > metadata 中的字节数
  - downloadedBytes: 同上（completed 视为已全部下载）
  - completedAt:     metadata.completedAt > files.createdAt > activities.createdAt > 磁盘 mtime
  - 只填空值，不覆盖已有值；无证据的字段保持原样并在诊断中标注原因
`;

interface CliOptions {
  apply: boolean;
  ids: number[] | null;
  limit: number | null;
  root: string | null;
}

interface DiskFile {
  path: string;
  size: bigint;
  mtime: Date;
  via: string;
}

interface ActivityCandidate {
  id: number;
  createdAt: Date;
  size: bigint | undefined;
}

interface PlannedChange {
  progress?: number;
  downloadedBytes?: bigint;
  totalBytes?: bigint;
  completedAt?: Date;
}

interface Diagnosis {
  id: number;
  filename: string;
  status: string;
  current: {
    progress: number;
    downloadedBytes: bigint;
    totalBytes: bigint;
    completedAt: Date | null;
  };
  disk: DiskFile | null;
  fileRow: { id: number; size: bigint; createdAt: Date } | null;
  activity: ActivityCandidate | null;
  completedAtSource: string | null;
  changes: PlannedChange;
  notes: string[];
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { apply: false, ids: null, limit: null, root: null };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (arg === '--id' || arg === '--ids') {
      const raw = argv[i + 1];
      if (!raw) throw new Error(`${arg} 缺少参数值`);
      const ids = raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const id = Number(part);
          if (!Number.isInteger(id) || id <= 0) throw new Error(`非法 id: ${part}`);
          return id;
        });
      options.ids = ids;
      i += 1;
      continue;
    }
    if (arg === '--limit') {
      const raw = argv[i + 1];
      const limit = Number(raw);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error(`非法 --limit: ${raw ?? '(empty)'}`);
      options.limit = limit;
      i += 1;
      continue;
    }
    if (arg === '--root') {
      const raw = argv[i + 1];
      if (!raw) throw new Error('--root 缺少参数值');
      options.root = raw;
      i += 1;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  return options;
}

function asRecord(value: Prisma.JsonValue | null): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

/** 把 metadata / activity 里可能出现的字节数统一成 bigint（拒绝负数与小数） */
function toBytes(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? BigInt(Math.trunc(value)) : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return undefined;
}

/** 解析 metadata 中的时间：支持 ISO 字符串、毫秒/秒时间戳 */
function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1_000_000_000_000 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return undefined;
}

function pickFirstBytes(
  sources: Array<{ value: unknown; label: string }>,
): { value: bigint; label: string } | undefined {
  for (const source of sources) {
    const value = toBytes(source.value);
    if (value !== undefined) return { value, label: source.label };
  }
  return undefined;
}

function pickMetadataDate(
  metadata: Record<string, unknown>,
): { value: Date; label: string } | undefined {
  for (const key of ['completedAt', 'completed_at']) {
    const value = toDate(metadata[key]);
    if (value) return { value, label: `metadata.${key}` };
  }
  return undefined;
}

function isPlausibleCompletedAt(date: Date, createdAt: Date): boolean {
  const t = date.getTime();
  // 完成时间不应早于创建时间（容忍 60s 时钟偏差），也不应显著晚于现在
  return t >= createdAt.getTime() - 60_000 && t <= Date.now() + 86_400_000;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function statDiskFile(filePath: string, via: string): DiskFile | null {
  try {
    if (!existsSync(filePath)) return null;
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    return { path: filePath, size: BigInt(stat.size), mtime: stat.mtime, via };
  } catch {
    return null;
  }
}

/**
 * 按可信度收集磁盘候选：
 *   1) metadata.fullPath 本身（脚本与文件在同一文件系统时最准确）
 *   2) metadata.archiveLocation（归档后的相对路径，受下载根约束）
 *   3) 下载根 + metadata.fullPath 的 basename（容器路径失真时的主要手段）
 *   4) 下载根 + downloads.filename
 * 只接受下载根内或 fullPath 直指的普通文件。
 */
function resolveDiskFile(
  record: { filename: string },
  metadata: Record<string, unknown>,
  root: string,
): { hit: DiskFile | null; notes: string[] } {
  const notes: string[] = [];
  const candidates: Array<{ path: string; via: string }> = [];
  const seen = new Set<string>();

  const push = (filePath: string, via: string): void => {
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ path: resolved, via });
  };

  const fullPath = typeof metadata.fullPath === 'string' ? metadata.fullPath.trim() : '';
  if (fullPath && path.isAbsolute(fullPath)) push(fullPath, 'metadata.fullPath');

  const archiveLocation =
    typeof metadata.archiveLocation === 'string' ? metadata.archiveLocation.trim() : '';
  if (archiveLocation) {
    const archived = path.resolve(root, archiveLocation);
    if (isInside(root, archived)) push(archived, 'metadata.archiveLocation');
    else notes.push(`metadata.archiveLocation 越出下载根，已忽略: ${archiveLocation}`);
  }

  if (fullPath) {
    const byFullPathName = path.join(root, path.basename(fullPath));
    if (isInside(root, byFullPathName)) push(byFullPathName, '下载根 + fullPath 文件名');
  }
  if (record.filename) {
    const byFilename = path.join(root, path.basename(record.filename));
    if (isInside(root, byFilename)) push(byFilename, '下载根 + downloads.filename');
  }

  const hits = candidates
    .map((candidate) => statDiskFile(candidate.path, candidate.via))
    .filter((hit): hit is DiskFile => hit !== null);

  if (hits.length === 0) {
    notes.push('磁盘未找到对应文件');
    return { hit: null, notes };
  }

  const sizes = new Set(hits.map((hit) => hit.size.toString()));
  if (sizes.size > 1) {
    notes.push(`多个磁盘候选大小不一致（${hits.map((h) => `${h.via}=${h.size}`).join(', ')}），取第一个`);
  }
  return { hit: hits[0], notes };
}

function activityFilename(metadata: Record<string, unknown>, description: string): string | undefined {
  const fromMetadata = typeof metadata.filename === 'string' ? metadata.filename.trim() : '';
  if (fromMetadata) return fromMetadata;
  const marker = description.lastIndexOf('：');
  if (marker >= 0) {
    const name = description.slice(marker + 1).trim();
    if (name) return name;
  }
  return undefined;
}

/**
 * 在 activities 中找与下载记录同名的「下载完成」事件。
 * 多个候选时优先 size 与已解析大小一致的，其次取最早（最接近本次完成时刻）。
 */
function pickActivity(
  record: { userId: number; filename: string; createdAt: Date },
  resolvedSize: bigint | undefined,
  activities: Array<{
    id: number;
    userId: number;
    description: string;
    metadata: Prisma.JsonValue | null;
    createdAt: Date;
  }>,
): ActivityCandidate | null {
  const target = record.filename.trim().toLowerCase();
  const matches: ActivityCandidate[] = [];

  for (const activity of activities) {
    if (activity.userId !== record.userId) continue;
    const metadata = asRecord(activity.metadata);
    const name = activityFilename(metadata, activity.description);
    if (!name || name.toLowerCase() !== target) continue;
    matches.push({ id: activity.id, createdAt: activity.createdAt, size: toBytes(metadata.size) });
  }

  if (matches.length === 0) return null;

  const sized = resolvedSize !== undefined
    ? matches.filter((match) => match.size !== undefined && match.size === resolvedSize)
    : [];
  const pool = sized.length > 0 ? sized : matches;
  pool.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return pool[0];
}

function buildDiagnosis(
  record: {
    id: number;
    userId: number;
    filename: string;
    status: string;
    progress: Prisma.Decimal;
    downloadedBytes: bigint;
    totalBytes: bigint;
    completedAt: Date | null;
    createdAt: Date;
    metadata: Prisma.JsonValue | null;
  },
  fileRow: { id: number; size: bigint; createdAt: Date } | null,
  activities: Array<{
    id: number;
    userId: number;
    description: string;
    metadata: Prisma.JsonValue | null;
    createdAt: Date;
  }>,
  root: string,
): Diagnosis {
  const metadata = asRecord(record.metadata);
  const notes: string[] = [];
  const { hit: disk, notes: diskNotes } = resolveDiskFile(record, metadata, root);
  notes.push(...diskNotes);

  const activity = pickActivity(record, disk?.size ?? fileRow?.size, activities);

  // 字节数：磁盘真实大小 > files 行 > metadata > activity
  const sizeSource = pickFirstBytes([
    { value: disk?.size, label: disk ? `磁盘(${disk.via})` : '' },
    { value: fileRow?.size, label: fileRow ? `files#${fileRow.id}` : '' },
    { value: metadata.totalBytes, label: 'metadata.totalBytes' },
    { value: metadata.total_bytes, label: 'metadata.total_bytes' },
    { value: metadata.size, label: 'metadata.size' },
    { value: metadata.fileSize, label: 'metadata.fileSize' },
    { value: activity?.size, label: activity ? `activities#${activity.id}` : '' },
  ].filter((source) => source.label !== ''));

  const downloadedSource = pickFirstBytes([
    { value: disk?.size, label: disk ? `磁盘(${disk.via})` : '' },
    { value: fileRow?.size, label: fileRow ? `files#${fileRow.id}` : '' },
    { value: metadata.downloadedBytes, label: 'metadata.downloadedBytes' },
    { value: metadata.downloaded_bytes, label: 'metadata.downloaded_bytes' },
    { value: sizeSource?.value, label: sizeSource ? `总大小(${sizeSource.label})` : '' },
  ].filter((source) => source.label !== ''));

  // 完成时间：metadata > files.createdAt > activities > 磁盘 mtime
  let completedAt: Date | undefined;
  let completedAtSource: string | null = null;

  const metadataDate = pickMetadataDate(metadata);
  const candidates: Array<{ value: Date | undefined; label: string }> = [
    { value: metadataDate?.value, label: metadataDate?.label ?? '' },
    { value: fileRow?.createdAt, label: fileRow ? `files#${fileRow.id}.createdAt` : '' },
    { value: activity?.createdAt, label: activity ? `activities#${activity.id}.createdAt` : '' },
    { value: disk?.mtime, label: disk ? `磁盘 mtime(${disk.via})` : '' },
  ];

  for (const candidate of candidates) {
    if (!candidate.value) continue;
    if (!isPlausibleCompletedAt(candidate.value, record.createdAt)) {
      notes.push(`${candidate.label} 时间不合理（早于 createdAt 或晚于现在），已忽略`);
      continue;
    }
    completedAt = candidate.value;
    completedAtSource = candidate.label;
    break;
  }

  const changes: PlannedChange = {};
  const currentProgress = Number(record.progress);

  if (currentProgress < 100) changes.progress = 100;

  if (record.totalBytes === 0n && sizeSource && sizeSource.value > 0n) {
    changes.totalBytes = sizeSource.value;
  } else if (record.totalBytes === 0n) {
    notes.push('totalBytes 无可用证据，保持 0');
  }

  if (record.downloadedBytes === 0n && downloadedSource && downloadedSource.value > 0n) {
    changes.downloadedBytes = downloadedSource.value;
  } else if (record.downloadedBytes === 0n) {
    notes.push('downloadedBytes 无可用证据，保持 0');
  }

  if (record.completedAt === null) {
    if (completedAt) changes.completedAt = completedAt;
    else notes.push('completedAt 无可用证据，保持 NULL');
  }

  // 已有值与证据冲突时只提示，不回写（回填不修改既有非零值）
  if (record.totalBytes > 0n && sizeSource && sizeSource.value > 0n && record.totalBytes !== sizeSource.value) {
    notes.push(`已有 totalBytes=${record.totalBytes} 与 ${sizeSource.label}=${sizeSource.value} 不一致，保持原值`);
  }

  return {
    id: record.id,
    filename: record.filename,
    status: record.status,
    current: {
      progress: currentProgress,
      downloadedBytes: record.downloadedBytes,
      totalBytes: record.totalBytes,
      completedAt: record.completedAt,
    },
    disk,
    fileRow,
    activity,
    completedAtSource,
    changes,
    notes,
  };
}

function formatDate(date: Date | null | undefined): string {
  return date ? date.toISOString() : 'NULL';
}

function describeChanges(changes: PlannedChange): string {
  const parts: string[] = [];
  if (changes.progress !== undefined) parts.push(`progress → ${changes.progress}`);
  if (changes.downloadedBytes !== undefined) parts.push(`downloadedBytes → ${changes.downloadedBytes}`);
  if (changes.totalBytes !== undefined) parts.push(`totalBytes → ${changes.totalBytes}`);
  if (changes.completedAt !== undefined) parts.push(`completedAt → ${formatDate(changes.completedAt)}`);
  return parts.length > 0 ? parts.join(', ') : '(无)';
}

function printDiagnosis(diagnosis: Diagnosis): void {
  const { current } = diagnosis;
  console.log(`\n[id=${diagnosis.id}] ${diagnosis.filename} (status=${diagnosis.status})`);
  console.log(
    `  当前: progress=${current.progress}, downloadedBytes=${current.downloadedBytes}, ` +
      `totalBytes=${current.totalBytes}, completedAt=${formatDate(current.completedAt)}`,
  );

  if (diagnosis.disk) {
    console.log(
      `  磁盘: ${diagnosis.disk.path} (size=${diagnosis.disk.size}, mtime=${formatDate(diagnosis.disk.mtime)}, 来源=${diagnosis.disk.via})`,
    );
  } else {
    console.log('  磁盘: 未找到');
  }

  if (diagnosis.fileRow) {
    console.log(
      `  files 行: id=${diagnosis.fileRow.id}, size=${diagnosis.fileRow.size}, createdAt=${formatDate(diagnosis.fileRow.createdAt)}`,
    );
  } else {
    console.log('  files 行: 无');
  }

  if (diagnosis.activity) {
    console.log(
      `  activities: id=${diagnosis.activity.id}, createdAt=${formatDate(diagnosis.activity.createdAt)}, size=${diagnosis.activity.size ?? '未知'}`,
    );
  } else {
    console.log('  activities: 无同名记录');
  }

  if (diagnosis.completedAtSource) console.log(`  completedAt 证据: ${diagnosis.completedAtSource}`);
  console.log(`  计划变更: ${describeChanges(diagnosis.changes)}`);

  for (const note of diagnosis.notes) console.log(`  备注: ${note}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2).filter((arg) => arg !== '--'));

  loadDotenv(ENV_PATH);
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL 未配置（apps/api/.env 或环境变量）');
  }

  const rootArg = options.root ?? process.env.DM_DOWNLOAD_ROOT?.trim();
  const root = path.resolve(rootArg && rootArg.length > 0 ? rootArg : path.join(API_DIR, 'downloads'));

  console.log('历史下载记录回填');
  console.log(`  目标库: ${redactDatabaseUrl(process.env.DATABASE_URL)}`);
  console.log(`  下载根: ${root}${existsSync(root) ? '' : '（目录不存在）'}`);
  console.log(`  模式:   ${options.apply ? 'APPLY（会写库）' : 'DRY-RUN（只读，不写库）'}`);
  if (options.ids) console.log(`  范围:   id ∈ {${options.ids.join(', ')}}`);

  const prisma = new PrismaClient();
  let plannedFieldCount = 0;
  let written = 0;
  let failed = 0;
  let skippedNoEvidence = 0;

  try {
    const rows = await prisma.download.findMany({
      where: options.ids
        ? { id: { in: options.ids } }
        : { status: 'completed' },
      select: {
        id: true,
        userId: true,
        filename: true,
        status: true,
        progress: true,
        downloadedBytes: true,
        totalBytes: true,
        completedAt: true,
        createdAt: true,
        metadata: true,
      },
      orderBy: { id: 'asc' },
    });

    if (options.ids) {
      const nonCompleted = rows.filter((row) => row.status !== 'completed');
      if (nonCompleted.length > 0) {
        console.log(
          `\n指定记录中 ${nonCompleted.length} 条状态非 completed，已跳过: ` +
            nonCompleted.map((row) => `${row.id}(${row.status})`).join(', '),
        );
      }
    }

    const incomplete = rows.filter((row) => {
      if (row.status !== 'completed') return false;
      return (
        Number(row.progress) < 100 ||
        row.downloadedBytes === 0n ||
        row.totalBytes === 0n ||
        row.completedAt === null
      );
    });

    const limited = options.limit ? incomplete.slice(0, options.limit) : incomplete;
    const scanned = rows.length;
    const candidates = limited.length;

    if (limited.length === 0) {
      console.log('\n没有需要回填的 completed 记录。');
      return;
    }

    const ids = limited.map((row) => row.id);
    const userIds = Array.from(new Set(limited.map((row) => row.userId)));
    const minCreatedAt = new Date(Math.min(...limited.map((row) => row.createdAt.getTime())));

    const [fileRows, activities] = await Promise.all([
      prisma.file.findMany({
        where: { source: 'download', sourceId: { in: ids } },
        select: { id: true, sourceId: true, size: true, createdAt: true },
      }),
      prisma.activity.findMany({
        where: { userId: { in: userIds }, type: 'download', createdAt: { gte: minCreatedAt } },
        select: { id: true, userId: true, description: true, metadata: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const fileBySourceId = new Map<number, { id: number; size: bigint; createdAt: Date }>();
    for (const row of fileRows) {
      if (row.sourceId !== null && !fileBySourceId.has(row.sourceId)) {
        fileBySourceId.set(row.sourceId, { id: row.id, size: row.size, createdAt: row.createdAt });
      }
    }

    for (const row of limited) {
      console.log('\n' + '─'.repeat(72));
      const diagnosis = buildDiagnosis(row, fileBySourceId.get(row.id) ?? null, activities, root);
      printDiagnosis(diagnosis);

      const fieldCount = Object.keys(diagnosis.changes).length;
      if (fieldCount === 0) {
        skippedNoEvidence += 1;
        console.log('  结论: 跳过（没有可写入的字段）');
        continue;
      }

      plannedFieldCount += fieldCount;
      if (!options.apply) {
        console.log('  结论: DRY-RUN，未写入');
        continue;
      }

      try {
        await prisma.download.update({
          where: { id: row.id },
          data: diagnosis.changes,
        });
        written += 1;
        console.log('  结论: 已写入');
      } catch (err) {
        failed += 1;
        console.error(`  结论: 写入失败 - ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    console.log('\n' + '='.repeat(72));
    console.log(
      `汇总: 扫描 completed 记录 ${scanned} 条，待回填 ${candidates} 条，` +
        `可变更字段 ${plannedFieldCount} 个，无证据跳过 ${skippedNoEvidence} 条`,
    );
    if (options.apply) {
      console.log(`写入结果: 成功 ${written} 条，失败 ${failed} 条`);
    } else {
      console.log('DRY-RUN 未写入任何数据；确认诊断无误后加 --apply 执行。');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('[db:backfill:downloads] 失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
