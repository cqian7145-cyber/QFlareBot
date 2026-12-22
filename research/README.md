# Xiaoman Delivery Engine V1.0 — 开源源码研究与技术架构总览

本目录包含 **Xiaoman Delivery Engine V1.0（小满文件交付引擎）** 的完整开源项目源码审计报告、系统技术架构规范以及架构决策记录（ADR）。所有结论均基于对真实源码文件与行号的核验，而非仅参考项目 README。

---

## 一、交付文档导航索引

### 1. 六大 Cloudflare R2 应用项目源码审计
- [cloudflare-imgbed.md](file:///d:/QFlareBot/research/cloudflare-imgbed.md) — `MarSeventh/CloudFlare-ImgBed` (`main@0347507`, **MIT**, P0)
- [cloudpaste.md](file:///d:/QFlareBot/research/cloudpaste.md) — `ling-drag0n/CloudPaste` (`main@282ea1c`, **Apache-2.0**, P0)
- [r2-explorer.md](file:///d:/QFlareBot/research/r2-explorer.md) — `G4brym/R2-Explorer` (`main@2c09ecb`, **MIT**, P0)
- [pocketchest.md](file:///d:/QFlareBot/research/pocketchest.md) — `Hzao/PocketChest` (`master@5e1059e`, **MIT**, P1)
- [flaredrive.md](file:///d:/QFlareBot/research/flaredrive.md) — `longern/FlareDrive` (`main@17e74e5`, **MIT**, P1)
- [r2-web.md](file:///d:/QFlareBot/research/r2-web.md) — `vikiboss/r2-web` (`main@edeede7`, **MIT**, P1)

### 2. 两大底层技术项目源码研究
- [aws4fetch.md](file:///d:/QFlareBot/research/aws4fetch.md) — `mhart/aws4fetch` (`master@f279a7e`, **MIT**, 零运行时依赖 SigV4 实现)
- [hono.md](file:///d:/QFlareBot/research/hono.md) — `honojs/hono` (`main@602ee77`, **MIT**, 零运行时依赖边缘 HTTP 路由与中间件)

### 3. 技术架构设计规范 (`architecture/`)
- [system-architecture.md](file:///d:/QFlareBot/research/architecture/system-architecture.md) — 系统总体边界、组件拓扑与多渠道解耦架构
- [storage-design.md](file:///d:/QFlareBot/research/architecture/storage-design.md) — 私有 R2 存储隔离、对象路径命名与 `StorageAdapter` 设计
- [token-security.md](file:///d:/QFlareBot/research/architecture/token-security.md) — 256-bit CSPRNG Token、SHA-256 哈希存储、原子计数与脱敏机制
- [database-schema.md](file:///d:/QFlareBot/research/architecture/database-schema.md) — Cloudflare D1 六表解耦模型、索引设计与迁移回滚方案
- [api-design.md](file:///d:/QFlareBot/research/architecture/api-design.md) — 管理面 API (`/api/*`) 与公开下载面 (`/s/:token`, `/d/:token`) 接口契约
- [lifecycle-design.md](file:///d:/QFlareBot/research/architecture/lifecycle-design.md) — 三层独立有效期（7 天文件 / 24h 分享 / 300s 签名）与 Cron 容错清理状态机
- [security-review.md](file:///d:/QFlareBot/research/architecture/security-review.md) — 威胁建模、攻击面分析与 12 项安全边界逐条核验

### 4. 架构决策记录 (`decisions/`)
- [ADR-001-storage-adapter.md](file:///d:/QFlareBot/research/decisions/ADR-001-storage-adapter.md) — 原生 `R2Bucket` 绑定（写/删）+ `aws4fetch`（读授权签名）双通道存储适配器
- [ADR-002-download-strategy.md](file:///d:/QFlareBot/research/decisions/ADR-002-download-strategy.md) — `/s/:token` 落地页 + `/d/:token` D1 原子鉴权 + `HTTP 302` 短期 R2 Presigned GET URL
- [ADR-003-token-design.md](file:///d:/QFlareBot/research/decisions/ADR-003-token-design.md) — 256-bit CSPRNG 不透明随机 Token + D1 仅存 SHA-256 哈希（放弃自包含无状态 JWT 作为分享链接）
- [ADR-004-database-isolation.md](file:///d:/QFlareBot/research/decisions/ADR-004-database-isolation.md) — 独立 Delivery D1 六表解耦与物理/业务/分享三层隔离
- [ADR-005-file-lifecycle.md](file:///d:/QFlareBot/research/decisions/ADR-005-file-lifecycle.md) — 正式文件 7 天生命周期、分享链接独立有效期与指数退避物理清理

---

## 二、许可证与合规性总表

| 项目名称 | 许可证 | 运行时核心依赖 | 合规风险评估 | 复用策略 |
| --- | --- | --- | --- | --- |
| `QFlareBot` (当前主仓库) | `GPL-3.0-or-later` | Cloudflare Workers, Hono, D1 | 基准宿主协议 | 新增独立子应用 `apps/xiaoman-delivery` |
| `CloudFlare-ImgBed` | **MIT** | `@aws-sdk/client-s3` (Apache-2.0) | 低风险（宽松兼容） | 借鉴到期清理退避算法与前缀区间查询设计，不引入其重型依赖 |
| `CloudPaste` | **Apache-2.0** | `hono` (MIT), `@aws-sdk/client-s3` (Apache-2.0), `cron-parser` (MIT) | 中等注意（直接拷贝需保留 NOTICE 与修改声明；Apache-2.0 单向兼容 GPLv3） | **不直接拷贝代码**，仅吸收控制面/数据面分离与 D1 租约锁思想 |
| `R2-Explorer` | **MIT** | `hono`, `chanfana`, `zod` (全部 MIT) | 低风险 | 借鉴单 Worker 内嵌 Dashboard 拓扑与 RFC 5987 头部构造 |
| `PocketChest` | **MIT** | `jose` (MIT) | 低风险 | 借鉴物理 Key 解耦与未完成分片清理设计 |
| `FlareDrive` | **MIT** | `aws4fetch` (MIT) | 低风险 | 借鉴分类前缀思路，规避其 `Range` 状态码 Bug |
| `r2-web` | **MIT** | `aws4fetch` (MIT) | 低风险 | 借鉴并改造 `encodeS3Key` 与 `response-content-disposition` 签名模式（移至服务端并补齐 `X-Amz-Expires`） |
| `aws4fetch` | **MIT** | **无**（零依赖） | 极低风险 | **直接作为正式生产依赖引入** |
| `hono` | **MIT** | **无**（零依赖） | 极低风险 | **直接作为正式生产依赖引入** |

---

## 三、十个核心架构与选型必答问题（Executive Answers）

### 1. 哪些项目的代码值得直接复用？
- **直接作为生产 npm 依赖引入**：`hono`（MIT，路由、请求 ID、CORS、常量时间比较工具 `timingSafeEqual`）与 `aws4fetch`（MIT，R2 S3 SigV4 短期预签名 URL 生成及 Isolate 级派生密钥缓存）。
- **经服务端化改造后复用的代码模式**：
  1. `r2-web` (`src/js/utils.js:279-281` & `src/js/r2-client.js:332-350`，MIT) 的 `encodeS3Key` 分段编码与 `response-content-disposition` RFC 5987 中文文件名签名参数构造——**移至 Worker 服务端执行，并显式补上 `X-Amz-Expires` (`60..300s`) 修正其默认 24 小时过期陷阱**；
  2. `CloudFlare-ImgBed` (`functions/utils/fileExpiryService.js` & `d1Database.js`，MIT) 的“先删 R2 物理对象 → 失败写入 `next_retry_at` 推迟重试防毒丸阻塞 → 成功后乐观并发更新 D1 状态”清理算法与 `getPrefixUpperBound` 前缀区间扫描算法；
  3. `CloudPaste` (`scheduled/runDueScheduledJobs.js:21-39`，思想借鉴) 基于 D1 条件 `UPDATE` (`meta.changes > 0`) 的无锁并发控制范式。

### 2. 哪些功能应该自己实现？
- **256-bit CSPRNG Token 生成与仅存 SHA-256 哈希的 `TokenService`**（六个开源应用无一达标：不是用 30~40 bit 短码，就是数据库明文存 Token/密码）；
- **基于 D1 单条原子条件 `UPDATE` 的 `ShareService` 下载次数扣减**（彻底解决 `CloudPaste` 与 `R2-Explorer` 的并发 TOCTOU 穿透漏洞）；
- **防 QQ 链接扫描的双入口交付协议（`GET /s/:token` 零消耗落地页 + `HEAD /d/:token` 零消耗元数据探测 + `GET /d/:token` 原子扣次 `302` 跳转）**；
- **Token 全链路脱敏日志中间件与 `download_events` 授权审计表**（替代会打印完整路径 Token 的原生 `hono/logger`）；
- **三层生命周期严格解耦的模型**（7 天文件保留期 vs 24 小时分享有效期 vs 300 秒 R2 下载签名有效期）以及轻量响应式 **`XIAOMAN FILE CENTER` Dashboard**。

### 3. 哪些架构不适合 Cloudflare Workers？
- **Worker 全量字节代理大文件下载**（`PocketChest`、`R2-Explorer`、`FlareDrive`、`CloudFlare-ImgBed` R2 模式均如此）：既浪费 Worker 执行计费与内存缓冲，又极易在手写 `Range` 时写出像 `FlareDrive` `get.ts` 那样把 `206` 返回成 `200` 的协议破坏性 Bug；
- **用 R2 JSON 文件代替关系型数据库维护分享状态与下载计数**（`R2-Explorer`）：对象存储无条件覆盖 `PUT` 无法提供行级原子递增，高并发下必丢计数；
- **引入体积庞大的 `@aws-sdk/client-s3` 或 Node 原生重型模块**（`CloudPaste`、`CloudFlare-ImgBed`）：显著增加 Worker 冷启动体积；
- **浏览器 `localStorage` 直存 R2 S3 AccessKey/SecretKey**（`r2-web`）：完全破坏多租户安全边界。

### 4. 最终选择哪种 R2 访问方案？
采用 **“原生 `R2Bucket` 绑定（服务端写/校验/删） + `aws4fetch` S3 API Presigned GET URL（客户端 `302` 直连下载）”** 混合方案（详见 [ADR-001](file:///d:/QFlareBot/research/decisions/ADR-001-storage-adapter.md) 与 [ADR-002](file:///d:/QFlareBot/research/decisions/ADR-002-download-strategy.md)）：
- 文件入库、头部探测与过期物理删除：在 Worker 内直接通过 `env.ARTIFACTS_BUCKET` 原生绑定执行，零公网回环开销；
- 用户文件下载：Download Worker 在 D1 完成 Token 哈希校验与原子次数扣减后，通过 `aws4fetch` 签发 `60–300` 秒（默认 `300` 秒）的 R2 S3 Presigned GET URL 并返回 `HTTP 302 Found`，用户浏览器直连 Cloudflare R2 边缘节点高速拉取文件字节。

### 5. 如何防止文件泄露？
1. **私有 R2 Bucket**：禁用 `r2.dev` 公开访问与任何静态公开自定义域名绑定；
2. **物理 Key 随机化与分类隔离**：R2 Key 强制为 `artifacts/{generated|user-uploads|previews|exports}/{YYYY}/{MM}/{uuid}`，绝不使用原始文件名，杜绝路径猜测与同名覆盖；
3. **256-bit 密码学随机 Token + D1 仅存 SHA-256 哈希**：即使 D1 只读快照泄露，攻击者也无法反推任何有效下载 Token；
4. **60–300s 超短期签名 + `Cache-Control: private, no-store` + `Referrer-Policy: no-referrer`**：防止 CDN 缓存授权跳转或通过 Referer 外泄签名 URL；
5. **全链路日志脱敏**：自定义 Hono 日志脱敏器 + `wrangler.jsonc` `redact_query_string: true`，绝不打印明文 Token 或 Presigned URL；
6. **严格 `owner_id` 权限隔离**：管理接口与删除/分享操作强制校验文件归属人（或系统管理员身份）。

### 6. 如何处理 QQ 链接预览？
- QQ 发送给用户的统一入口是 **`https://download.xizimist.com/s/<token>`**（下载详情页），而非直接发送 `/d/<token>`；
- 当 Windows QQ / 手机 QQ 的链接安全扫描器或 URL 卡片爬虫抓取 `GET /s/<token>` 时，服务端仅渲染包含文件名、格式图标、大小、有效期的安全 HTML 预览页（含 OpenGraph 元标签），**绝不递增 `download_count`，也不签发 R2 Presigned URL**；
- 当扫描器或下载客户端发送 `HEAD /d/<token>` 探测文件信息时，Worker 在 Hono 处理器首部拦截 `c.req.method === 'HEAD'`，仅返回元数据响应头，**同样不消耗 `download_count`**；
- 只有真实用户在详情页主动点击“立即下载”触发 `GET /d/<token>` 时，才执行原子计数扣减并 `302` 跳转下载；同时辅以 IP 滑窗限流防御高频恶意刷取。

### 7. 如何实现文件撤销？
支持两级即时撤销：
1. **单条分享撤销（`POST /api/shares/:token/revoke` 或按 `shareId` 撤销）**：更新 D1 `file_shares.revoked_at = now`，该分享链接的 `/s/:token` 与 `/d/:token` **立即返回 `410 Gone` 友好提示页**，不影响原始文件本身及其他有效分享链接；
2. **文件级删除/撤销（`DELETE /api/files/:id`）**：在同一事务批处理中将 `artifacts.status` 置为 `deleted`、级联撤销该文件下所有未撤销的 `file_shares`，并同步删除私有 R2 物理对象（失败则入队重试）。
- *架构固有边界透明声明*：在撤销时刻**之前**刚刚签发出去、尚处于 60–300 秒存活窗口内的 R2 S3 Presigned URL 在其自身百秒倒计时结束前仍可读取 R2，因此我们将默认签名 TTL 严格控制在 `300` 秒（敏感场景可配 `60` 秒）。

### 8. 如何保证大文件下载？
- **零 Worker 内存/带宽瓶颈**：Worker 只做毫秒级 D1 鉴权与 `302` 重定向，大文件（数十 MB 乃至数 GB）字节流由客户端直连 Cloudflare R2 S3 边缘传输；
- **原生 `Range` `206 Partial Content` 断点续传**：`aws4fetch` 的 `UNSIGNABLE_HEADERS` 默认不签名 `Range` 请求头，浏览器跟随 `302` 后携带任意 `Range: bytes=start-end` 请求 R2 Presigned GET URL 均可获得 R2 原生 `206 Partial Content` 与精确 `Content-Range`；
- **中文文件名零乱码**：通过预签名参数 `response-content-disposition` 注入 RFC 5987 双编码头（`attachment; filename="..."; filename*=UTF-8''...`），经 SigV4 签名保护由 R2 直接下发；
- **端到端 SHA-256 完整性校验**：入库时计算并持久化 SHA-256 至 `storage_objects` 与 `artifacts`，详情页与 Dashboard 同步展示 SHA-256 供客户端核验。

### 9. 如何与现有 Artifact Engine 解耦？
- **独立运行包与独立 Worker 部署**：Delivery Engine 位于 `d:\QFlareBot\apps\xiaoman-delivery`，拥有独立的 `wrangler.jsonc`、独立的 D1 数据库 Schema、独立的 Hono 路由与 Dashboard，**完全不读取 Agent Runtime 的会话上下文、Memory 或 Skills 内部状态**；
- **窄接口 HTTP / Service Binding 契约**：`d:\qflarebot-plugin-agent` 仅在交付出口层新增轻量的 `XiaomanDeliveryClient` (`src/artifacts/delivery-client.ts`) 并扩展 `ArtifactDelivery` (`src/artifacts/delivery.ts`)，通过标准 REST API (`POST /api/files`、`POST /api/files/:id/shares` 等) 将已生成并通过质检的文件字节交付给 Delivery Engine，**一行不改 `src/artifacts/providers/*` 的任何文件生成逻辑**；
- 未来 Telegram Bot、Web 工作台、桌面客户端均可复用同一套 `/api/files` 与 `/s/:token` 交付底座。

### 10. 开发需要修改 QFlareBot 哪些目录？
- **`d:\QFlareBot` 主仓库**：
  - `[新增]` `research/**` — 21 份开源源码审计、系统架构规范与 ADR 文档；
  - `[新增]` `apps/xiaoman-delivery/**` — 独立的 Xiaoman Delivery Engine Core、D1 迁移脚本、Hono Download Worker、响应式 File Center Dashboard、全套自动化测试与运维文档（利用 `pnpm-workspace.yaml` 已有的 `apps/*` 工作区声明，**不修改 `packages/*`、`plugins/*` 或 `apps/seed` 任何现有源码**）；
- **`d:\qflarebot-plugin-agent` 插件仓库**：
  - `[新增]` `src/artifacts/delivery-client.ts` — 解耦的 Delivery Engine API 客户端；
  - `[扩展]` `src/artifacts/delivery.ts` & `src/artifacts/types.ts` & `src/artifacts/index.ts` — 在保留原有能力基础上接入 Delivery Engine 链接交付、重签发、撤销与状态查询（**不修改 `src/artifacts/providers/*` 文件生成模块**）；
  - `[新增]` `tests/unit/artifacts/delivery-engine-integration.test.ts` — 交付接口集成单元测试。
