import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import {
  ARCHIVE_DIR,
  TRASH_DIR,
  archiveFile,
  purgeArchivedFile,
  restoreArchivedFile,
} from './file-archive.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dm-archive-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function createFile(name: string, content = 'hello-archive'): string {
  const file = join(root, name);
  writeFileSync(file, content);
  return file;
}

describe('archiveFile', () => {
  it('compress 生成 zip 归档并删除源文件', () => {
    createFile('a.txt', 'compress-me');

    const { location } = archiveFile(root, 'a.txt', 'compress');

    expect(location).toBe(`${ARCHIVE_DIR}/a.txt.zip`);
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    const zip = new AdmZip(join(root, ARCHIVE_DIR, 'a.txt.zip'));
    expect(zip.getEntry('a.txt')?.getData().toString()).toBe('compress-me');
  });

  it('move_to_archive 移动文件并保留内容', () => {
    createFile('b.txt', 'move-me');

    const { location } = archiveFile(root, 'b.txt', 'move_to_archive');

    expect(location).toBe(`${ARCHIVE_DIR}/b.txt`);
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
    expect(readFileSync(join(root, ARCHIVE_DIR, 'b.txt'), 'utf8')).toBe('move-me');
  });

  it('delete 移入 .trash 而不是直接删除', () => {
    createFile('c.txt', 'delete-me');

    const { location } = archiveFile(root, 'c.txt', 'delete');

    expect(location).toBe(`${TRASH_DIR}/c.txt`);
    expect(existsSync(join(root, 'c.txt'))).toBe(false);
    expect(existsSync(join(root, TRASH_DIR, 'c.txt'))).toBe(true);
  });

  it('重名归档不覆盖已有文件', () => {
    createFile('d.txt', 'first');
    archiveFile(root, 'd.txt', 'move_to_archive');
    createFile('d.txt', 'second');

    const { location } = archiveFile(root, 'd.txt', 'move_to_archive');

    expect(location).not.toBe(`${ARCHIVE_DIR}/d.txt`);
    expect(readFileSync(join(root, ARCHIVE_DIR, 'd.txt'), 'utf8')).toBe('first');
    expect(readFileSync(join(root, location), 'utf8')).toBe('second');
  });

  it('拒绝目录穿越与缺失文件', () => {
    expect(() => archiveFile(root, '../outside.txt', 'delete')).toThrow('非法文件名');
    expect(() => archiveFile(root, 'missing.txt', 'delete')).toThrow('本地文件已丢失');
  });

  it('拒绝未知归档动作', () => {
    createFile('e.txt');
    expect(() => archiveFile(root, 'e.txt', 'unknown')).toThrow('不支持的归档动作');
  });
});

describe('restoreArchivedFile', () => {
  it('从归档目录恢复并保留归档副本语义', () => {
    createFile('f.txt', 'restore-dir');
    archiveFile(root, 'f.txt', 'move_to_archive');

    restoreArchivedFile(root, 'f.txt', `${ARCHIVE_DIR}/f.txt`);

    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('restore-dir');
    expect(existsSync(join(root, ARCHIVE_DIR, 'f.txt'))).toBe(false);
  });

  it('从 zip 恢复并删除压缩包', () => {
    createFile('g.txt', 'restore-zip');
    archiveFile(root, 'g.txt', 'compress');

    restoreArchivedFile(root, 'g.txt', `${ARCHIVE_DIR}/g.txt.zip`);

    expect(readFileSync(join(root, 'g.txt'), 'utf8')).toBe('restore-zip');
    expect(existsSync(join(root, ARCHIVE_DIR, 'g.txt.zip'))).toBe(false);
  });

  it('目标已存在时拒绝覆盖', () => {
    createFile('h.txt', 'archived');
    archiveFile(root, 'h.txt', 'move_to_archive');
    createFile('h.txt', 'current');

    expect(() => restoreArchivedFile(root, 'h.txt')).toThrow('目标文件已存在');
    expect(readFileSync(join(root, 'h.txt'), 'utf8')).toBe('current');
  });

  it('归档不存在时报错', () => {
    expect(() => restoreArchivedFile(root, 'nope.txt')).toThrow('归档文件不存在');
  });
});

describe('purgeArchivedFile', () => {
  it('只允许清理 archives 与 .trash', () => {
    mkdirSync(join(root, ARCHIVE_DIR), { recursive: true });
    writeFileSync(join(root, ARCHIVE_DIR, 'gone.txt'), 'x');
    createFile('keep.txt');

    purgeArchivedFile(root, `${ARCHIVE_DIR}/gone.txt`);
    expect(existsSync(join(root, ARCHIVE_DIR, 'gone.txt'))).toBe(false);

    expect(() => purgeArchivedFile(root, 'keep.txt')).toThrow('拒绝删除非归档目录内的文件');
    expect(existsSync(join(root, 'keep.txt'))).toBe(true);
  });
});
