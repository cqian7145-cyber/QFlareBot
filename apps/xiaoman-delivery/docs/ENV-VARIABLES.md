# Xiaoman Delivery Engine V1.0 — 环境变量与密钥清单

本文档列出独立部署 `Xiaoman Delivery Engine` (`apps/xiaoman-delivery`) 以及在 `qflarebot-plugin-agent` 中对接交付接口所需的全部绑定、非敏感环境变量（`vars`）与敏感机密（`Secrets`）。

---

## 一、Cloudflare 资源绑定（`wrangler.jsonc`）

| 绑定名称 | 类型 | 默认资源名 | 安全与权限要求 |
| --- | --- | --- | --- |
| `ARTIFACTS_BUCKET` | `R2Bucket` | `xiaoman-artifacts-private` | **必须保持 100% 私有**：关闭 `*.r2.dev` 公共子域，不挂载无鉴权的公开 Custom Domain |
| `DELIVERY_DB` | `D1Database` | `xiaoman-delivery-db` | 独立于 QFlareBot 主库的交付专用 D1 数据库，首次部署前执行 `migrations/0001_delivery_engine_v1.sql` |

---

## 二、非敏感环境变量（`wrangler.jsonc` -> `vars`）

| 变量名 | 默认值 | 类型 / 单位 | 说明 |
| --- | --- | --- | --- |
| `PUBLIC_DOWNLOAD_BASE_URL` | `https://download.xizimist.com` | URL 字符串 | 对外签发 `/s/<token>` 与 `/d/<token>` 分享入口的基准域名 |
| `PRESIGN_TTL_SECONDS` | `300` | 整数（秒） | R2 S3 Presigned GET URL 短期授权有效期（服务端强制钳制在 `60..300` 秒区间） |
| `DEFAULT_FILE_TTL_SECONDS` | `604800` | 整数（秒） | 正式交付文件默认保留时长（7 天 = `604800` 秒，自文件 `created_at` 起计时） |
| `TEMP_FILE_TTL_SECONDS` | `86400` | 整数（秒） | `previews` 分类预览及转换中间文件保留时长（24 小时 = `86400` 秒） |
| `DEFAULT_SHARE_TTL_SECONDS` | `86400` | 整数（秒） | 单条分享链接默认有效时长（24 小时 = `86400` 秒，与文件 7 天保留期相互独立） |
| `CLEANUP_GRACE_SECONDS` | `300` | 整数（秒） | 文件过期后到物理删除 R2 对象前的宽限期（5 分钟，防止刚拿到 `302` 的下载连接被截断） |
| `RATE_LIMIT_MAX_PER_MINUTE` | `60` | 整数（次/分钟） | 单个客户端 IP 哈希在公开入口 `/s/*`、`/d/*` 的每分钟最大访问限额 |

---

## 三、敏感密钥（必须通过 `wrangler secret put` 注入）

> **安全红线**：以下密钥严禁写入 `wrangler.jsonc` 或提交至 Git 仓库。

| Secret 名称 | 必填 | 生成/获取方式与最小权限规范 |
| --- | --- | --- |
| `R2_ACCOUNT_ID` | 是 | Cloudflare 账户 32 位 Account ID（用于拼接 `<accountId>.r2.cloudflarestorage.com` 签名端点） |
| `R2_BUCKET_NAME` | 是 | 私有 R2 Bucket 实际名称（如 `xiaoman-artifacts-private`） |
| `R2_ACCESS_KEY_ID` | 是 | 在 Cloudflare R2 -> Manage R2 API Tokens 创建**仅针对 `xiaoman-artifacts-private` 单桶的 `Object Read Only`（只读）** S3 Access Key ID |
| `R2_SECRET_ACCESS_KEY` | 是 | 上述只读 R2 S3 API Token 对应的 Secret Access Key（Worker 写/删走原生绑定，因此签名密钥无需写删权限！） |
| `DELIVERY_API_KEYS` | 是 | 供 `qflarebot-plugin-agent` 等内部服务调用 `/api/*` 的高熵随机密钥（支持逗号分隔多把密钥平滑轮换，建议 `openssl rand -base64 32`） |
| `DASHBOARD_ADMIN_TOKEN` | 是 | 登录 `XIAOMAN FILE CENTER` (`/dashboard`) 及执行全局运维接口的管理员密钥（建议 `openssl rand -base64 32`） |
| `AUDIT_IP_SALT` | 推荐 | 对 `download_events` 访问者 IP 执行单向 SHA-256 隐私脱敏的随机盐值 |

---

## 四、QFlareBot Agent 插件侧对接配置（`artifact.export` 工具配置）

在 QFlareBot 管理后台 -> 插件 `Agent` -> 工具配置 -> `artifact.export` 中填写：

| 配置项 Key | 示例值 | 说明 |
| --- | --- | --- |
| `deliveryEngineUrl` | `https://download.xizimist.com` | 独立 Delivery Worker 地址；留空则保持原有 QQ 富媒体文件直传 |
| `deliveryApiKey` | `<与 DELIVERY_API_KEYS 一致>` | 调用 `/api/files` 与 `/api/shares` 的 Bearer 密钥 |
| `deliveryMode` | `delivery-link` 或 `hybrid` | `delivery-link`：统一发送 `/s/<token>` 防扫描下载卡片；`hybrid`：≤15MB 走 QQ 原生文件直传，超限或通道受限自动降级签发 `/s/<token>` |
