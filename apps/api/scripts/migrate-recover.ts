/**
 * 迁移预检与半成品修复（针对 20261123100000_add_file_source）。
 *
 * 背景：MySQL / MariaDB 的 DDL 会逐条自动提交。若 ALTER TABLE 成功而随后的
 * CREATE UNIQUE INDEX 失败，数据库会留下“列已加、索引未加”的半成品，
 * 且 _prisma_migrations 里留下 finished_at=NULL 的失败记录，之后
 * `prisma migrate deploy` 会以 P3009 拒绝继续。
 *
 * 本脚本在 migrate deploy 之前运行：
 *   1. 已有失败记录 / 半成品时，只补建该迁移声明过的列与唯一索引；
 *   2. 结构校验通过后调用 `prisma migrate resolve --applied` 收口失败记录；
 *   3. 结构冲突或数据重复时不自动改库，打印可诊断状态与修复路径后退出 1。
 *
 * 用法：
 *   tsx scripts/migrate-recover.ts           # 预检 + 安全修复（entrypoint 默认调用）
 *   tsx scripts/migrate-recover.ts --check   # 只读检查，不写库
 *
 * 不修改已应用的 migration.sql，避免变更历史 checksum。
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';

const MIGRATION_NAME = '20261123100000_add_file_source';
const PREV_MIGRATION_NAME = '20261026034340_add_geo_policy';
const TABLE_NAME = 'files';
const INDEX_NAME = 'files_source_source_id_key';
const LOCK_NAME = 'dm_migrate_recover';
const CHECK_ONLY = process.argv.includes('--check');

const DDL_ADD_SOURCE =
  "ALTER TABLE `files` ADD COLUMN `source` ENUM('download', 'upload') NOT NULL DEFAULT 'download'";
const DDL_ADD_SOURCE_ID = 'ALTER TABLE `files` ADD COLUMN `source_id` INTEGER NULL';
const DDL_ADD_INDEX = `CREATE UNIQUE INDEX \`${INDEX_NAME}\` ON \`files\`(\`source\`, \`source_id\`)`;

type ColumnRow = RowDataPacket & {
  COLUMN_NAME: string;
  COLUMN_TYPE: string;
  IS_NULLABLE: string;
  DATA_TYPE: string;
};

type IndexRow = RowDataPacket & {
  NON_UNIQUE: number;
  SEQ_IN_INDEX: number;
  COLUMN_NAME: string;
};

type MigrationRow = RowDataPacket & {
  id: string;
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
  applied_steps_count: number;
  started_at: Date;
};

type DuplicateRow = RowDataPacket & {
  source: string;
  source_id: number;
  cnt: number;
};

function info(message: string): void {
  console.log(`[migrate-recover] ${message}`);
}

function warn(message: string): void {
  console.warn(`[migrate-recover][WARN] ${message}`);
}

function fail(message: string): void {
  console.error(`[migrate-recover][ERROR] ${message}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function databaseLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || '3306'}${parsed.pathname}`;
  } catch {
    return '(DATABASE_URL 无法解析)';
  }
}

async function queryRows<T>(connection: Connection, sql: string, params: string[] = []): Promise<T[]> {
  const [result] = await connection.query(sql, params);
  return result as unknown as T[];
}

async function tableExists(connection: Connection, table: string): Promise<boolean> {
  const rows = await queryRows<RowDataPacket>(
    connection,
    'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1',
    [table],
  );
  return rows.length > 0;
}

async function getColumns(connection: Connection): Promise<ColumnRow[]> {
  return queryRows<ColumnRow>(
    connection,
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, DATA_TYPE
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
        AND COLUMN_NAME IN ('source', 'source_id')`,
    [TABLE_NAME],
  );
}

async function getIndexParts(connection: Connection): Promise<IndexRow[]> {
  return queryRows<IndexRow>(
    connection,
    `SELECT NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
      ORDER BY SEQ_IN_INDEX`,
    [TABLE_NAME, INDEX_NAME],
  );
}

async function getHistory(connection: Connection, migrationName: string): Promise<MigrationRow[]> {
  return queryRows<MigrationRow>(
    connection,
    `SELECT id, migration_name, finished_at, rolled_back_at, applied_steps_count, started_at
       FROM _prisma_migrations
      WHERE migration_name = ?
      ORDER BY started_at DESC`,
    [migrationName],
  );
}

async function getFailedMigrationNames(connection: Connection): Promise<string[]> {
  const rows = await queryRows<RowDataPacket>(
    connection,
    `SELECT migration_name
       FROM _prisma_migrations
      WHERE finished_at IS NULL AND rolled_back_at IS NULL
      ORDER BY started_at`,
  );
  return rows.map((row) => String(row.migration_name));
}

/** 结构冲突：已存在但定义不对，不能自动改。 */
function columnConflicts(columns: ColumnRow[]): string[] {
  const conflicts: string[] = [];
  const source = columns.find((column) => column.COLUMN_NAME === 'source');
  const sourceId = columns.find((column) => column.COLUMN_NAME === 'source_id');

  if (source) {
    const normalizedType = source.COLUMN_TYPE.toLowerCase().replace(/\s+/g, '');
    if (!normalizedType.startsWith("enum('download','upload')")) {
      conflicts.push(`files.source 已存在但类型不符：${source.COLUMN_TYPE}`);
    }
    if (source.IS_NULLABLE !== 'NO') {
      conflicts.push('files.source 已存在但允许 NULL（迁移要求 NOT NULL DEFAULT download）');
    }
  }

  if (sourceId) {
    if (sourceId.DATA_TYPE.toLowerCase() !== 'int') {
      conflicts.push(`files.source_id 已存在但类型不符：${sourceId.COLUMN_TYPE}`);
    }
    if (sourceId.IS_NULLABLE !== 'YES') {
      conflicts.push('files.source_id 已存在但为 NOT NULL（迁移要求 NULL）');
    }
  }

  return conflicts;
}

function indexConflicts(indexParts: IndexRow[]): string[] {
  if (indexParts.length === 0) {
    return [];
  }
  const conflicts: string[] = [];
  if (Number(indexParts[0].NON_UNIQUE) !== 0) {
    conflicts.push(`${INDEX_NAME} 已存在但不是唯一索引`);
  }
  const describedColumns = indexParts.map((part) => part.COLUMN_NAME).join(',');
  if (describedColumns !== 'source,source_id') {
    conflicts.push(`${INDEX_NAME} 已存在但列不符：(${describedColumns})`);
  }
  return conflicts;
}

/** 缺失项：直接对应迁移里的 DDL，可以安全补建。 */
function missingPieces(columns: ColumnRow[], indexParts: IndexRow[]): string[] {
  const missing: string[] = [];
  if (!columns.some((column) => column.COLUMN_NAME === 'source')) {
    missing.push('列 files.source');
  }
  if (!columns.some((column) => column.COLUMN_NAME === 'source_id')) {
    missing.push('列 files.source_id');
  }
  if (indexParts.length === 0) {
    missing.push(`唯一索引 ${INDEX_NAME}`);
  }
  return missing;
}

function printHistory(history: MigrationRow[]): void {
  if (history.length === 0) {
    info(`迁移历史：无 ${MIGRATION_NAME} 记录`);
    return;
  }
  for (const row of history) {
    const state = row.finished_at && !row.rolled_back_at
      ? 'applied'
      : row.rolled_back_at
        ? 'rolled_back'
        : 'FAILED';
    const finished = row.finished_at ? row.finished_at.toISOString() : 'NULL';
    const rolledBack = row.rolled_back_at ? row.rolled_back_at.toISOString() : 'NULL';
    info(`迁移历史：${row.migration_name} [${state}] finished_at=${finished} rolled_back_at=${rolledBack} applied_steps=${row.applied_steps_count}`);
  }
}

function printSchema(columns: ColumnRow[], indexParts: IndexRow[]): void {
  const source = columns.find((column) => column.COLUMN_NAME === 'source');
  const sourceId = columns.find((column) => column.COLUMN_NAME === 'source_id');
  info(`结构：source=${source ? source.COLUMN_TYPE : '缺失'}，source_id=${sourceId ? sourceId.COLUMN_TYPE : '缺失'}，index=${indexParts.length ? indexParts.map((part) => part.COLUMN_NAME).join('+') : '缺失'}`);
}

function runResolveApplied(): void {
  const cwd = workspaceRoot();
  const args = ['--filter', 'api', 'exec', 'prisma', 'migrate', 'resolve', '--applied', MIGRATION_NAME];
  info(`执行 prisma migrate resolve --applied ${MIGRATION_NAME}（cwd=${cwd}）`);
  // pnpm 由 entrypoint 启动时会注入 npm_execpath；用 node 直接执行它，
  // 避免 Windows 下 shell:true 的 DEP0190 警告与参数转义问题。
  const pnpmEntry = process.env.npm_execpath;
  if (pnpmEntry) {
    execFileSync(process.execPath, [pnpmEntry, ...args], {
      cwd,
      env: process.env,
      stdio: 'inherit',
    });
    return;
  }
  execFileSync('pnpm', args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

function workspaceRoot(): string {
  let current = process.cwd();
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error('未找到 pnpm-workspace.yaml，无法定位仓库根目录');
    }
    current = parent;
  }
}

async function repairMissingPieces(connection: Connection, missing: string[]): Promise<boolean> {
  try {
    if (missing.includes('列 files.source')) {
      info('补建列 files.source ...');
      await connection.query(DDL_ADD_SOURCE);
    }
    if (missing.includes('列 files.source_id')) {
      info('补建列 files.source_id ...');
      await connection.query(DDL_ADD_SOURCE_ID);
    }
    if (missing.includes(`唯一索引 ${INDEX_NAME}`)) {
      info(`补建唯一索引 ${INDEX_NAME} ...`);
      try {
        await connection.query(DDL_ADD_INDEX);
      } catch (error) {
        const errno = (error as { errno?: number }).errno;
        // 1061：索引名已存在（并发补建）；交给后续结构校验确认。
        if (errno !== 1061) {
          throw error;
        }
      }
    }
    return true;
  } catch (error) {
    const errno = (error as { errno?: number }).errno;
    if (errno === 1062) {
      const duplicates = await queryRows<DuplicateRow>(
        connection,
        `SELECT source, source_id, COUNT(*) AS cnt
           FROM files
          WHERE source_id IS NOT NULL
          GROUP BY source, source_id
         HAVING COUNT(*) > 1
          ORDER BY cnt DESC
          LIMIT 20`,
      );
      fail('创建唯一索引失败：files 中存在重复的 (source, source_id) 数据。');
      if (duplicates.length === 0) {
        fail('未能列出重复行，请手工执行：SELECT source, source_id, COUNT(*) FROM files WHERE source_id IS NOT NULL GROUP BY source, source_id HAVING COUNT(*) > 1;');
      } else {
        for (const row of duplicates) {
          fail(`  重复数据：source=${row.source} source_id=${row.source_id}，共 ${row.cnt} 行`);
        }
      }
      fail('处理方式：保留一行、删除或把其余行的 source_id 置 NULL，然后重启容器；脚本会自动重试并收口。');
      return false;
    }
    fail(`补建结构失败：${errorMessage(error)}`);
    return false;
  }
}

async function main(): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    fail('DATABASE_URL 未设置，无法预检迁移。');
    return 1;
  }

  info(`目标数据库：${databaseLabel(databaseUrl)}${CHECK_ONLY ? '（只读检查）' : ''}`);

  let connection: Connection;
  try {
    connection = await mysql.createConnection(databaseUrl);
  } catch (error) {
    fail(`数据库连接失败：${errorMessage(error)}`);
    return 1;
  }

  let lockAcquired = false;
  try {
    const versionRows = await queryRows<RowDataPacket>(connection, 'SELECT VERSION() AS version');
    info(`数据库版本：${String(versionRows[0]?.version ?? 'unknown')}`);

    if (!CHECK_ONLY) {
      const lockRows = await queryRows<RowDataPacket>(connection, 'SELECT GET_LOCK(?, 60) AS locked', [LOCK_NAME]);
      lockAcquired = Number(lockRows[0]?.locked) === 1;
      if (!lockAcquired) {
        fail('另一个迁移修复进程持有锁且等待超时。');
        return 1;
      }
    }

    if (!(await tableExists(connection, '_prisma_migrations'))) {
      info('未发现 _prisma_migrations（全新数据库），跳过预检，交由 migrate deploy 从零应用。');
      return 0;
    }

    const failedMigrations = await getFailedMigrationNames(connection);
    const otherFailed = failedMigrations.filter((name) => name !== MIGRATION_NAME);
    if (otherFailed.length > 0) {
      fail(`检测到其他失败迁移：${otherFailed.join('、')}`);
      fail(`本脚本只自动修复 ${MIGRATION_NAME}；请先按 Prisma 提示处理上述迁移（resolve --rolled-back 或 --applied）后重启。`);
      return 1;
    }

    const history = await getHistory(connection, MIGRATION_NAME);
    const previousHistory = await getHistory(connection, PREV_MIGRATION_NAME);
    const previousApplied = previousHistory.some((row) => row.finished_at && !row.rolled_back_at);
    const applied = history.find((row) => row.finished_at && !row.rolled_back_at);
    const failed = history.find((row) => !row.finished_at && !row.rolled_back_at);
    const rolledBack = !applied && history.some((row) => row.rolled_back_at);

    if (!(await tableExists(connection, TABLE_NAME))) {
      if (history.length > 0) {
        fail('迁移历史存在记录，但 files 表不存在，状态异常，请人工介入。');
        return 1;
      }
      info('files 表尚未创建（数据库处于更早迁移阶段），交由 migrate deploy 继续。');
      return 0;
    }

    const columns = await getColumns(connection);
    const indexParts = await getIndexParts(connection);
    printHistory(history);
    printSchema(columns, indexParts);

    const conflicts = [...columnConflicts(columns), ...indexConflicts(indexParts)];
    const missing = missingPieces(columns, indexParts);

    if (applied) {
      if (conflicts.length === 0 && missing.length === 0) {
        info('迁移已记录为 applied，且 files.source 结构完整，无需处理。');
        return 0;
      }
      fail('迁移已记录为 applied，但结构不完整或存在冲突：');
      for (const problem of [...conflicts, ...missing]) {
        fail(`  - ${problem}`);
      }
      fail('为避免掩盖后续迁移的意图，本脚本不会自动改动 applied 迁移的库结构；请人工核对后再启动。');
      return 1;
    }

    if (conflicts.length > 0) {
      fail('检测到结构冲突，不能自动修复：');
      for (const conflict of conflicts) {
        fail(`  - ${conflict}`);
      }
      fail('请人工确认列定义与索引后处理；不要直接删除列，以免丢数据。');
      return 1;
    }

    // 正常待应用：无失败记录，且 files 还没有任何 source 结构。
    // 包括“从未执行”和“已 rollback 且库结构干净”两种情况，交给 deploy 重跑。
    if (!failed && missing.length === 3) {
      info('迁移尚未应用，files 也没有 source 结构（正常待应用状态），交由 migrate deploy。');
      return 0;
    }

    if (!history.length && !previousApplied) {
      fail(`迁移历史中没有 ${MIGRATION_NAME}，且上一条迁移 ${PREV_MIGRATION_NAME} 也未应用，无法安全判定半成品归属；请人工处理。`);
      return 1;
    }

    if (failed) {
      warn('检测到 finished_at=NULL 的失败迁移记录（P3009 的根因）。');
    } else if (rolledBack) {
      warn('检测到该迁移曾被 rolled_back，但库结构已部分存在。');
    } else {
      warn('迁移历史无记录，但库结构已部分存在，按半成品处理。');
    }

    if (CHECK_ONLY) {
      fail(`需要补建：${missing.length ? missing.join('、') : '无'}；随后执行 prisma migrate resolve --applied ${MIGRATION_NAME}。`);
      return 1;
    }

    if (missing.length > 0 && !(await repairMissingPieces(connection, missing))) {
      return 1;
    }

    const repairedColumns = await getColumns(connection);
    const repairedIndex = await getIndexParts(connection);
    const remainingConflicts = [...columnConflicts(repairedColumns), ...indexConflicts(repairedIndex)];
    const remainingMissing = missingPieces(repairedColumns, repairedIndex);
    printSchema(repairedColumns, repairedIndex);
    if (remainingConflicts.length > 0 || remainingMissing.length > 0) {
      fail('补建后结构仍未达到迁移预期，停止自动收口：');
      for (const problem of [...remainingConflicts, ...remainingMissing]) {
        fail(`  - ${problem}`);
      }
      return 1;
    }

    runResolveApplied();

    const after = await getHistory(connection, MIGRATION_NAME);
    printHistory(after);
    if (after.some((row) => !row.finished_at && !row.rolled_back_at)) {
      fail('resolve 之后仍存在 finished_at=NULL 的失败记录，请检查 Prisma 输出。');
      return 1;
    }
    info('修复完成：迁移已标记为 applied，后续 prisma migrate deploy 可继续。');
    return 0;
  } catch (error) {
    fail(`预检/修复过程异常：${errorMessage(error)}`);
    return 1;
  } finally {
    if (lockAcquired) {
      await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => undefined);
    }
    await connection.end().catch(() => undefined);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    fail(`未处理异常：${errorMessage(error)}`);
    process.exitCode = 1;
  });
