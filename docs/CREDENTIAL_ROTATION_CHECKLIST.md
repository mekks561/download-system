# 密钥轮换清单

> **背景**：2026-08-03 发现 `.env` 文件（含真实凭据）曾被提交到 git 历史并推送到 GitHub。已通过 `git filter-repo` 清理历史并强制推送，但**已泄露的凭据应视为永久泄露**，必须轮换。
>
> **生成时间**：2026-08-04
> **备份**：`download-manager-backup-20260803.bundle`

---

## 🔴 优先级 P0 — 立即轮换（真实凭据曾泄露于 git 历史）

### 1. MariaDB root 密码
- **泄露值**：`123456`
- **泄露位置**：历史 `apps/api/.env`、`gm-admin/backend/.env`、`backend/.env`、旧根 `.env`（上述目录已迁移或移除）
- **影响**：数据库完全控制权（root 用户，所有数据库）
- **使用位置**：
  - 根 `.env` → `DB_ROOT_PASSWORD`（root 账户）、`DB_PASSWORD`（应用账户 `dm`）
  - `docker-compose.yml` 用 `${DB_USER}` / `${DB_PASSWORD}` 拼出 api 的 `DATABASE_URL` 与 `MYSQL_*`
- **轮换步骤**：
  ```sql
  -- docker compose exec db mariadb -u root -p 登录后执行
  ALTER USER 'root'@'localhost' IDENTIFIED BY '<新强密码>';
  -- 若存在远程 root 账户（root@'%'），一并执行相同语句
  FLUSH PRIVILEGES;
  ```
- **同步更新配置**：
  - 根 `.env`：`DB_ROOT_PASSWORD`、`DB_PASSWORD`
  - 已初始化的数据卷不会因改 `.env` 自动改库内密码，必须先执行上面的 `ALTER USER`，再 `docker compose up -d` 让 api 重新读取配置

---

### 2. API JWT 密钥
- **泄露值**：`your-super-secret-jwt-key-change-this-in-production`
- **泄露位置**：历史 `apps/api/.env`、旧 `backend/.env`
- **影响**：攻击者可伪造任意用户的 JWT token，冒充任何用户登录 API
- **使用位置**：根 `.env` → `JWT_SECRET`（由 compose 注入 api）；本地直跑 api 时也可放 `apps/api/.env`
- **轮换步骤**：
  ```bash
  # 生成新密钥（64 字符）
  node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
  ```
  将输出填入根 `.env` 的 `JWT_SECRET`
- **副作用**：轮换后所有现有 JWT token 立即失效，用户需重新登录

---

### 3. GM 后台 JWT 密钥
- **泄露值**：`gm-super-secret-key-change-this-in-production-2024`
- **泄露位置**：历史 `gm-admin/backend/.env`
- **影响**：攻击者可伪造 GM 后台管理员 JWT token，获得后台完全控制权
- **使用位置**：根 `.env` → `GM_JWT_SECRET`（由 compose 注入 api）
- **轮换步骤**：
  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
  ```
  将输出填入根 `.env` 的 `GM_JWT_SECRET`
- **副作用**：轮换后所有 GM 后台登录会话失效

---

### 4. GM 默认管理员密码
- **泄露值**：`Admin@123`
- **泄露位置**：历史 `gm-admin/backend/.env`
- **影响**：GM 后台 `super_admin` 账户登录权限（由 `apps/api/scripts/seed-gm.ts` 写入 `gm_users` 表）
- **使用位置**：
  - 根 `.env` → `GM_ADMIN_USERNAME`、`GM_ADMIN_PASSWORD`
  - 数据库 `gm_users` 表中对应账户的密码哈希
- **轮换步骤**：
  1. **改数据库**（最重要）：登录 GM 后台修改密码，或直接 SQL 更新：
     ```sql
     -- 先生成新哈希（bcrypt，rounds=12）
     -- 在 Node 中执行：node -e "console.log(require('bcryptjs').hashSync('新密码', 12))"
     UPDATE gm_users SET password = '<新bcrypt哈希>' WHERE username = '<GM_ADMIN_USERNAME>';
     ```
  2. **改配置**：更新根 `.env` 的 `GM_ADMIN_PASSWORD`
  3. **非生产环境**可重跑 `pnpm --filter api db:seed:gm` 让 upsert 覆盖口令；`seed-gm.ts` 在 `NODE_ENV=production` 下会直接跳过

---

## 🟠 优先级 P1 — 源码中的硬编码凭据（已修复，保留轮换记录）

> ⚠️ 以下凭据曾位于**已跟踪的源码文件**中，filter-repo 只移除了 `.env` 文件。当前代码已改为强制读取环境变量，但历史提交中仍可能检索到旧值。

### 5. Prisma seed 脚本中的管理员密码（已修复）
- **泄露值**：`admin123`
- **历史位置**：`apps/api/prisma/seed.ts`（旧版 `bcrypt.hash('admin123', 10)`）
- **影响账户**：`admin@dm.local` / 用户名 `admin`（role: `admin`）
- **当前状态**：已修复。`seed.ts` 通过 `getSeedPassword()` 读取 `SEED_ADMIN_PASSWORD` / `SEED_USER_PASSWORD`，缺失即抛错，不再有硬编码 fallback
- **轮换步骤**：
  1. **改数据库**：修改 `admin@dm.local` 账户密码（通过 API 的改密功能或 SQL）
     ```sql
     -- 生成新哈希：node -e "console.log(require('bcryptjs').hashSync('新密码', 10))"
     UPDATE users SET password = '<新bcrypt哈希>' WHERE email = 'admin@dm.local';
     ```
  2. **改配置**：在根 `.env`（或本地 `apps/api/.env`）设置 `SEED_ADMIN_PASSWORD`、`SEED_USER_PASSWORD`
  3. **仅非生产环境**可执行 `pnpm db:seed` 验证；`seed.ts` 在 `NODE_ENV=production` 下会直接跳过
  4. （可选）若要彻底从历史移除，需再次运行 `git filter-repo --replace-text`

---

### 6. GM 初始化脚本的硬编码回退默认值（已修复）
- **泄露值**：`Admin@123`（密码）、`admin`（用户名）、`admin@example.com`（邮箱）
- **历史位置**：`gm-admin/backend/scripts/init-gm-db.js`（该目录与脚本已移除）
- **当前实现**：`apps/api/scripts/seed-gm.ts` 通过 `requiredEnv()` 强制读取 `GM_ADMIN_USERNAME` / `GM_ADMIN_PASSWORD`，缺失即失败；`NODE_ENV=production` 下直接跳过
- **影响**：不再存在 `.env` 缺失时回退到默认口令的路径
- **轮换步骤**：在根 `.env` 设置强口令后，非生产环境执行：
  ```bash
  pnpm --filter api db:seed:gm
  ```

---

## 🟡 优先级 P2 — 泄露的账户标识符（降低攻击成本）

### 7. GM 后台管理员账户信息
- **泄露值**：用户名 `admin`、邮箱 `admin@example.com`
- **历史位置**：`gm-admin/backend/.env`、`init-gm-db.js`；当前 `.env.example` 默认用户名为 `GM_ADMIN_USERNAME=gm-admin`
- **影响**：攻击者已知管理员用户名，只需爆破密码
- **建议**：
  - 若可能，更改管理员用户名为非默认值（如 `admin` → 随机字符串）
  - 或启用 GM 后台的二次验证（如已实现）

### 8. Prisma seed 创建的账户
- **泄露值**：`admin@dm.local`（admin）、`user@dm.local`（user）、用户名 `admin`/`user`
- **泄露位置**：`apps/api/prisma/seed.ts` 的主入口 seed 账户定义
- **建议**：生产环境不应运行 seed（脚本在 `NODE_ENV=production` 下已自动跳过）；若已运行，删除或重命名这些测试账户

---

## 🟢 优先级 P3 — 验证项（确认未泄露）

### 9. OpenAI API Key
- **当前值**：空（根 `.env` → `OPENAI_API_KEY=`）
- **状态**：根 `.env` 与 `apps/web/.env` 均**从未被提交**到 git 历史，无需轮换
- **建议**：确认从未在代码或提交中填入真实 key；保持空值或从服务端代理调用（现在由 api 读取 `OPENAI_API_KEY`）

### 10. Redis 密码
- **当前值**：必填（根 `.env` → `REDIS_PASSWORD`；模板占位 `change-me-redis`）
- **状态**：无泄露；`docker-compose.yml` 以 `redis-server --requirepass` 启动，并向 api/worker 注入 `REDIS_URL`
- **建议**：部署前必须改为强密码；空值会导致 Redis 无认证或连接失败，不再允许留空

---

## ✅ 轮换后验证清单

完成轮换后，逐项验证：

- [ ] MariaDB 新密码可登录：`docker compose exec db mariadb -u root -p`
- [ ] API 启动正常并连接数据库：`pnpm dev:api`（无数据库连接错误）
- [ ] Prisma 可连接：`pnpm --filter api exec prisma db pull`（无报错）
- [ ] GM 后台启动正常：`pnpm dev:gm`（SPA，连接 `http://localhost:5001`）
- [ ] Redis 认证正常：`docker compose exec redis redis-cli -a "$REDIS_PASSWORD" ping` 返回 `PONG`
- [ ] 旧 JWT token 已失效：用旧 token 请求 API 应返回 401
- [ ] GM 后台用新密码可登录，旧密码 `Admin@123` 登录失败
- [ ] API 的 `admin@dm.local` 用新密码可登录，旧密码 `admin123` 登录失败
- [ ] 非生产环境 `pnpm db:seed` 正常执行（读取 `SEED_ADMIN_PASSWORD` / `SEED_USER_PASSWORD`）
- [ ] `git log --all -p | grep "123456"` 无敏感结果（本地历史已清理）
- [ ] GitHub 远端与本地发布分支一致：`git ls-remote origin`（人工核对）

---

## 📋 配置文件速查表

轮换后，以下本地 `.env` 文件需更新（均为 gitignored，不提交）：

| 文件 | 需更新的字段 |
|------|-------------|
| 根 `.env` | `DB_ROOT_PASSWORD`、`DB_PASSWORD`、`JWT_SECRET`、`GM_JWT_SECRET`、`REDIS_PASSWORD`、`GM_ADMIN_USERNAME`、`GM_ADMIN_PASSWORD`、`SEED_ADMIN_PASSWORD`、`SEED_USER_PASSWORD` |
| `apps/api/.env`（可选，本地直跑） | `DATABASE_URL`、`JWT_SECRET`、`GM_JWT_SECRET`、`REDIS_URL`、`SEED_ADMIN_PASSWORD`、`SEED_USER_PASSWORD` |

源码侧已完成的修复（无需再改）：

| 文件 | 当前实现 |
|------|---------|
| `apps/api/prisma/seed.ts` | 读取 `SEED_ADMIN_PASSWORD` / `SEED_USER_PASSWORD`，缺失即失败 |
| `apps/api/scripts/seed-gm.ts` | 强制读取 `GM_ADMIN_USERNAME` / `GM_ADMIN_PASSWORD`，生产环境跳过 |

---

## 🔒 长期改进建议

1. **密钥管理**：生产环境使用密钥管理服务（如 AWS Secrets Manager、Vault），不依赖 `.env` 文件
2. **pre-commit 钩子**：添加 `git-secrets` 或 `detect-secrets` 防止凭据再次提交
3. **CI 扫描**：在 CI 中集成 GitHub Secret Scanning 或 TruffleHog
4. **`.env` 模板**：所有 `.env` 配置项应在对应的 `.env.example` 中有占位符，新成员按模板创建
5. **最小权限**：数据库应用账户不应使用 `root`；compose 默认已使用 `DB_USER=dm`，请保持并只授予业务库权限
