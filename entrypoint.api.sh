#!/bin/sh
set -e

echo "[Entrypoint] 迁移预检：检查失败迁移记录与 files.source 半成品..."
# MySQL / MariaDB 的 DDL 逐条自动提交：ALTER 成功但建唯一索引失败时，会留下
# “列已加、索引未加”的半成品，并在 _prisma_migrations 留下 finished_at=NULL
# 的失败记录，之后 migrate deploy 会一直以 P3009 阻塞。
# 预检脚本只补建该迁移声明过的列/索引，结构校验通过后才 resolve --applied。
if ! pnpm --filter api exec tsx scripts/migrate-recover.ts; then
  echo "[Entrypoint] 迁移预检未通过，已停止启动。请按上面的状态与修复提示处理后重启容器。" >&2
  exit 1
fi

echo "[Entrypoint] 正在运行 prisma migrate deploy..."
# prisma migrate deploy 会应用所有挂起的迁移，且是生产环境推荐做法。
# 如果数据库还没准备好，depends_on + healthcheck 会在 compose 层挡住，
# 但脚本内仍建议做一层自愈/重试以防万一。
# 必须走 pnpm exec：容器内 prisma 是工作区依赖，npx 在 PATH 里找不到时会
# 联网临时安装 prisma@latest（可能是 RC 大版本），导致迁移卡死或版本不兼容。
if ! pnpm --filter api exec prisma migrate deploy; then
  echo "[Entrypoint] prisma migrate deploy 失败。以下是当前迁移状态与修复提示：" >&2
  pnpm --filter api exec tsx scripts/migrate-recover.ts --check || true
  echo "[Entrypoint] 常见原因：failed migration（P3009）、DDL 半成品、唯一索引数据重复。按提示修复后重启容器即可重入。" >&2
  exit 1
fi

echo "[Entrypoint] 正在初始化内建插件..."
# 可以在此处运行一些初始化脚本，例如播种默认设置或插件
# pnpm --filter api exec tsx scripts/seed-gm.ts

echo "[Entrypoint] 启动 API 服务..."
# 使用 tsx 直接运行以支持 TypeScript
exec pnpm --filter api start
