# Xiaoman Delivery Engine V1.0 — 部署与运维说明

> **生产安全提醒**：按照生产环境安全边界规范，本文档提供标准部署步骤；在正式切换线上域名 `download.xizimist.com` 或操作生产数据库前，请先在测试环境核验无误并由管理员人工确认执行。

---

## 1. 前置条件

- Node.js `>= 22.0.0`、`pnpm >= 10`
- 已登录 Cloudflare CLI（`npx wrangler whoami`）
- 域名 `xizimist.com` 已托管在当前 Cloudflare 账户 DNS 下

---

## 2. 创建独立私有 R2 与独立 D1 数据库

```powershell
Set-Location d:\QFlareBot\apps\xiaoman-delivery

# 1. 创建私有 R2 Bucket（默认即为私有，请勿开启 r2.dev 公共访问！）
npx wrangler r2 bucket create xiaoman-artifacts-private

# 2. 创建独立 D1 数据库并记录返回的 database_id
npx wrangler d1 create xiaoman-delivery-db
```

将返回的 `database_id` 填入 [wrangler.jsonc](file:///d:/QFlareBot/apps/xiaoman-delivery/wrangler.jsonc) 的 `d1_databases[0].database_id`。

---

## 3. 执行 D1 数据库迁移（含回滚预案）

```powershell
# 本地开发库迁移验证
npx wrangler d1 migrations apply DELIVERY_DB --local

# 远端独立交付库迁移（确认 database_id 为新建的 xiaoman-delivery-db 后执行）
npx wrangler d1 migrations apply DELIVERY_DB --remote
```

如需回滚初始迁移（仅限空库或下线回退场景）：
```powershell
npx wrangler d1 execute DELIVERY_DB --local --file=./migrations/0001_rollback.sql
```

---

## 4. 配置最小权限 R2 只读签名凭证与 Worker Secrets

1. 登录 Cloudflare Dashboard → **R2 Object Storage** → **Manage R2 API Tokens** → **Create API Token**：
   - **Permissions**：选择 **Object Read only**（只读！因为上传和删除均通过 Worker 原生 `ARTIFACTS_BUCKET` 绑定完成，签名密钥只需只读权限，最大限度收敛安全半径）；
   - **Specify bucket(s)**：仅勾选 `xiaoman-artifacts-private`。
2. 注入 Worker Secrets：

```powershell
npx wrangler secret put R2_ACCOUNT_ID
npx wrangler secret put R2_BUCKET_NAME
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put DELIVERY_API_KEYS
npx wrangler secret put DASHBOARD_ADMIN_TOKEN
npx wrangler secret put AUDIT_IP_SALT
```

---

## 5. 本地开发、打包干跑校验与自定义域名发布

```powershell
# 1. 复制本地环境变量模板并填入测试密钥
Copy-Item .dev.vars.example .dev.vars

# 2. 运行类型检查与全套自动化测试
pnpm run typecheck
pnpm run test

# 3. 打包 Dry-Run 验证（不触碰任何线上环境）
pnpm run deploy:dry-run

# 4. 本地启动开发服务器 (http://localhost:8787/dashboard)
pnpm run dev
```

确认无误后，在 [wrangler.jsonc](file:///d:/QFlareBot/apps/xiaoman-delivery/wrangler.jsonc) 取消 `routes` 中 `download.xizimist.com` (`custom_domain: true`) 的注释，由管理员执行：

```powershell
npx wrangler deploy
```

Cloudflare 将自动为 `download.xizimist.com` 签发 TLS 证书并启用 `*/15 * * * *` 定时过期清理触发器。

---

## 6. R2 桶级兜底生命周期建议（Defense-in-Depth）

虽然 Worker Cron (`*/15 * * * *`) 已内置精确的 7 天正式文件清理、24 小时临时文件清理及指数退避重试，仍建议在 R2 Bucket 控制台配置一条 **30 天硬兜底 Object Lifecycle Rule**（以及 **Abort Incomplete Multipart Uploads after 2 days**），作为极端情况下的基础设施双保险。
