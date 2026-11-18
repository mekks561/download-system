import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import AdmZip from 'adm-zip';

/**
 * 归档文件操作（api 本地存储与 worker 共用同一套语义，代码保持逐行一致）。
 *
 * 安全约束
 * --------
 * - 只操作下载根目录内的普通文件，归档/回收目录固定在根目录下。
 * - 「移动」优先用同分区 rename（原子）；跨分区回退为 copy → 校验大小 → rename → 删源，
 *   任一步失败都保留源文件。
 * - 「压缩」先写临时包，落定后再 rename 成正式归档包，最后才删源；
 *   删源失败会回收归档包，保证任何时候至少有一份完整数据。
 * - 「删除」先原子移动到 .trash，由调用方在元数据落库后再清理，避免
 *   「文件已删、数据库仍认为存在」或反向的不一致窗口。
 */

export const ARCHIVE_DIR = 'archives';
export const TRASH_DIR = '.trash';

function assertPlainFilename(filename: string): void {
  if (!filename || basename(filename) !== filename || filename === '.' || filename === '..') {
    throw new Error(`非法文件名: ${filename}`);
  }
}

function resolveInside(root: string, relPath: string): string {
  const target = resolve(root, relPath);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (target !== root && !target.startsWith(rootPrefix)) {
    throw new Error(`路径越界: ${relPath}`);
  }
  return target;
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // 清理临时文件失败不应掩盖主流程错误
  }
}

function uniqueTarget(dir: string, filename: string): string {
  const direct = join(dir, filename);
  if (!existsSync(direct)) return direct;

  const ext = extname(filename);
  const stem = ext.length > 0 ? filename.slice(0, -ext.length) : filename;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return join(dir, `${stem}.${stamp}${ext}`);
}

function toRelative(root: string, target: string): string {
  return relative(root, target).split(sep).join('/');
}

/** 跨分区复制：临时文件校验通过并 rename 落定后，才删除源文件 */
function copyAcrossDevices(source: string, target: string): void {
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(source, temp);
    if (statSync(temp).size !== statSync(source).size) {
      throw new Error('跨分区复制后大小不一致');
    }
    renameSync(temp, target);
  } catch (err) {
    safeUnlink(temp);
    throw err instanceof Error ? err : new Error(String(err));
  }

  try {
    unlinkSync(source);
  } catch (err) {
    // 源删不掉就撤销目标，保持「源仍在」的状态
    safeUnlink(target);
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function moveFile(root: string, filename: string, targetDirRel: string): string {
  const source = resolveInside(root, filename);
  if (!statSync(source).isFile()) throw new Error('仅支持归档普通文件');

  const targetDir = resolveInside(root, targetDirRel);
  mkdirSync(targetDir, { recursive: true });
  const target = uniqueTarget(targetDir, filename);

  try {
    renameSync(source, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyAcrossDevices(source, target);
  }
  return toRelative(root, target);
}

function compressFile(root: string, filename: string): string {
  const source = resolveInside(root, filename);
  if (!statSync(source).isFile()) throw new Error('仅支持归档普通文件');

  const archiveDir = resolveInside(root, ARCHIVE_DIR);
  mkdirSync(archiveDir, { recursive: true });
  const target = uniqueTarget(archiveDir, `${filename}.zip`);
  const temp = join(archiveDir, `.${basename(target)}.tmp-${process.pid}-${Date.now()}`);

  try {
    const zip = new AdmZip();
    zip.addLocalFile(source);
    zip.writeZip(temp);
    if (statSync(temp).size <= 0) throw new Error('压缩产物为空');
    renameSync(temp, target);
  } catch (err) {
    safeUnlink(temp);
    throw err instanceof Error ? err : new Error(String(err));
  }

  try {
    unlinkSync(source);
  } catch (err) {
    // 归档包已生成但源文件删不掉：回收归档包，保持原始状态可重试
    safeUnlink(target);
    throw err instanceof Error ? err : new Error(String(err));
  }

  return toRelative(root, target);
}

function extractZipTo(root: string, archivePath: string, filename: string, source: string): void {
  const zip = new AdmZip(archivePath);
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory);
  const entry =
    entries.find((item) => basename(item.entryName) === filename) ??
    (entries.length === 1 ? entries[0] : undefined);
  if (!entry) throw new Error('压缩包中未找到目标文件');

  const stagingDir = join(root, `.restore-${process.pid}-${Date.now()}`);
  mkdirSync(stagingDir, { recursive: true });
  try {
    zip.extractEntryTo(entry, stagingDir, false, true);
    const extracted = join(stagingDir, basename(entry.entryName));
    if (!existsSync(extracted)) throw new Error('解压后未找到目标文件');
    if (statSync(extracted).size !== entry.header.size) throw new Error('解压后文件大小不一致');
    renameSync(extracted, source);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** 执行归档：compress 压缩、move_to_archive 移动到归档目录、delete 移动到回收目录 */
export function archiveFile(
  root: string,
  filename: string,
  action: string
): { location: string } {
  assertPlainFilename(filename);
  if (!existsSync(resolveInside(root, filename))) {
    throw new Error('本地文件已丢失，无法归档');
  }

  if (action === 'compress') {
    return { location: compressFile(root, filename) };
  }
  if (action === 'move_to_archive') {
    return { location: moveFile(root, filename, ARCHIVE_DIR) };
  }
  if (action === 'delete') {
    return { location: moveFile(root, filename, TRASH_DIR) };
  }
  throw new Error(`不支持的归档动作: ${action}`);
}

/** 从归档包 / 归档目录 / 回收目录恢复文件；目标已存在时拒绝覆盖 */
export function restoreArchivedFile(root: string, filename: string, location?: string): void {
  assertPlainFilename(filename);
  const source = resolveInside(root, filename);
  if (existsSync(source)) throw new Error('目标文件已存在，拒绝覆盖');

  const candidates: string[] = [];
  if (location) candidates.push(resolveInside(root, location));
  // 兼容历史记录：旧版本固定使用 archives/<filename>.zip
  candidates.push(join(root, ARCHIVE_DIR, `${filename}.zip`));

  const archived = candidates.find((candidate) => existsSync(candidate));
  if (!archived) throw new Error('归档文件不存在，无法恢复');

  if (extname(archived).toLowerCase() === '.zip') {
    extractZipTo(root, archived, filename, source);
    try {
      unlinkSync(archived);
    } catch {
      // 恢复已完成，压缩包残留只会占用空间，不影响结果
    }
    return;
  }

  try {
    renameSync(archived, source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyAcrossDevices(archived, source);
  }
}

/** 永久清理归档/回收目录中的文件；拒绝清理下载目录里的其他文件 */
export function purgeArchivedFile(root: string, location: string): void {
  const target = resolveInside(root, location);
  const top = toRelative(root, target).split('/')[0];
  if (top !== ARCHIVE_DIR && top !== TRASH_DIR) {
    throw new Error(`拒绝删除非归档目录内的文件: ${location}`);
  }
  if (!existsSync(target)) return;
  unlinkSync(target);
}
