# CloudPaste 源码深度审计报告

- **仓库地址**：`https://github.com/ling-drag0n/CloudPaste`
- **审计分支 / Commit**：`main` @ `282ea1c`
- **研究优先级**：P0（分享权限、密码保护、访问次数、多存储驱动与 Hono + D1 分层架构）

---

## 1. 项目简介

`CloudPaste` 是一个基于 **Hono + Cloudflare Workers + Cloudflare D1** 构建的在线文本剪贴板、文件分享与多云存储挂载（S3/R2、WebDAV、OneDrive、Telegram）平台。其后端已完成清晰的 **Route → Middleware (SecurityContext / Authorize) → Service → Repository → StorageDriver** 分层重构，具备分享有效期、访问次数上限、密码保护、预签名直传与后台定时任务锁机制，是本次六个应用项目中服务端分层最完整的参考样本，但通过源码深挖也暴露出多处关键安全与并发缺陷。

---

## 2. 技术栈与许可证核验

| 维度 | 详情 | 核验结论 |
| --- | --- | --- |
| 开源许可证 | **Apache License 2.0**（根目录 `LICENSE`） | **重要合规提示**：Apache-2.0 要求若直接复制源码必须保留版权声明、LICENSE、NOTICE 并标注修改记录；同时 Apache-2.0 单向兼容 `GPL-3.0-or-later`（不可兼容 GPLv2-only）。**决策**：小满不直接拷贝其 JS 文件，仅借鉴其分层模式与 D1 任务租约锁思想，用 TypeScript 全新实现 |
| Web 框架 | `hono` (`^4.7.4`) | 与小满技术选型一致 |
| 数据库 | Cloudflare D1 (`env.DB`)，包含 20+ 张业务表与 FTS5 搜索虚表 | 结构完整，但 `file_passwords` 明文密码表属于严重反模式 |
| 存储与签名依赖 | `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` + Node `crypto` (`nodejs_compat`) | 未使用原生 `R2Bucket` 绑定，且依赖重量级 AWS SDK v3 与 `nodejs_compat` |

---

## 3. A. 项目结构

```text
CloudPaste/
├── LICENSE                                  # Apache-2.0 许可证
├── frontend/                                # Vue 3 + Vite + Tailwind 前端管理与分享提取页
└── backend/                                 # Cloudflare Workers 后端
    ├── wrangler.toml                        # Worker 配置：D1 (DB), Workflows (JOB_WORKFLOW), Cron (*/5 * * * *)
    ├── schema.sql                           # D1 完整表结构 (files, file_passwords, api_keys, storage_configs, upload_sessions, scheduled_jobs 等)
    └── src/
        ├── index.js                         # Hono 主应用入口、结构化请求日志、CORS、全局错误边界
        ├── routes/
        │   ├── filesRoutes.js               # 文件管理总路由
        │   ├── shareUploadRoutes.js         # 预签名/直传分享上传路由
        │   ├── fileViewRoutes.js            # 分享内容流式交付路由 (/api/s/:slug)
        │   └── files/public.js              # 公开分享元数据查询 (/api/share/get/:slug) 与密码校验 (/api/share/verify/:slug)
        ├── services/
        │   ├── fileShareService.js          # 预签名分享上传初始化、提交与配额检查
        │   ├── fileService.js               # 分享过期校验、访问计数递增、公开信息组装
        │   ├── fileViewService.js           # 302 直链 vs Worker 代理决策、到期删除
        │   └── ProxySignatureService.js     # 代理访问 HMAC-SHA256 URL 签名与验签
        ├── repositories/
        │   └── FileRepository.js            # D1 files 表 CRUD 与 incrementViews
        ├── security/middleware/
        │   ├── securityContext.js           # 认证主体 (Admin / ApiKey / Guest) 解析注入
        │   └── authorize.js                 # 统一位标志权限与路径范围授权中间件 + 结构化审计日志
        ├── storage/
        │   ├── object/ObjectLinkStrategy.js # 直链策略决策器 (custom_host vs 驱动预签名)
        │   └── drivers/s3/
        │       ├── S3StorageDriver.js       # S3/R2 驱动封装
        │       └── operations/S3FileOperations.js # GetObject/PutObject 预签名与流描述符
        └── scheduled/
            └── runDueScheduledJobs.js       # 基于 D1 lock_until 乐观锁的定时作业调度器
```

---

## 4. B. 核心源码定位映射

| 功能模块 | 源码路径 | 关键函数 / 类 |
| --- | --- | --- |
| 文件上传 (Upload Handler) | `backend/src/services/fileShareService.js` | `createPresignedShareUpload` (`L176-228`), `commitPresignedShareUpload` (`L231-314`), `uploadDirectToStorageAndShare` (`L317-388`) |
| 文件下载 (Download Handler) | `backend/src/routes/fileViewRoutes.js`, `backend/src/services/fileViewService.js` | `handleShareDelivery` (`L25-62`), `FileViewService.handleFileDownload` (`L73-249`) |
| 文件删除 (Delete Handler) | `backend/src/services/fileViewService.js`, `FileRepository.js` | `checkAndDeleteExpiredFile` (`L34-64`), `FileRepository.deleteFile` (`L166-168`) |
| R2 / S3 操作 (Storage Adapter) | `backend/src/storage/drivers/s3/S3StorageDriver.js`, `S3FileOperations.js` | `S3StorageDriver`, `S3FileOperations.getFileFromS3`, `generateDownloadUrl` (`L250-299`) |
| 数据库 (D1 Repository) | `backend/src/repositories/FileRepository.js`, `backend/schema.sql` | `FileRepository` (`findBySlugWithStorageConfig`, `incrementViews`) |
| 分享链接 (Share Service) | `backend/src/routes/files/public.js`, `backend/src/services/fileService.js` | `getShareFileInfoHandler` (`L11-52`), `guardShareFile` (`L125-141`), `getPublicFileInfo` (`L154-238`) |
| Token / 签名 | `backend/src/services/ProxySignatureService.js` | `generateStorageSignature` (`L117-156`), `verifyStorageSignature` (`L164-197`) |
| 权限 (Authorization Middleware) | `backend/src/security/middleware/authorize.js` | `authorize` (`L150-224`), `emitAuditEvent` (`L69-84`) |
| 文件过期 (Expiration / Cleanup) | `backend/src/services/fileViewService.js`, `scheduled/runDueScheduledJobs.js` | `checkAndDeleteExpiredFile`, `runDueScheduledJobs` (`L219-250+`), `tryAcquireLock` (`L21-39`) |
| 大文件 (Multipart Upload) | `backend/schema.sql` (`upload_sessions`), `S3UploadOperations.js` | `upload_sessions` 表 (`L326-370`) + S3 分片预签名上传 |
| 文件预览 (Preview Handler) | `backend/src/services/fileService.js`, `fileViewRoutes.js` | `resolvePreviewSelection` (`L201-215`), `/api/share/content/:slug` |

---

## 5. 核心实现解析与源码级缺陷发现

### 5.1 控制面与数据面分离设计（及严重的计数错位 Bug）

CloudPaste 将分享访问拆分为两个端点：
1. **控制面 JSON (`GET /api/share/get/:slug`, `routes/files/public.js:11-52`)**：前端页面打开时调用，返回文件名、大小、`previewUrl`、`downloadUrl`。
2. **数据面内容口 (`GET /api/s/:slug`, `routes/fileViewRoutes.js:67-76` → `FileViewService.handleFileDownload`)**：实际拉取文件内容或 `302` 跳转。

**源码验证发现的三大严重缺陷**：

```mermaid
sequenceDiagram
    participant Bot as QQ 链接预览爬虫 / 页面刷新
    participant PublicAPI as GET /api/share/get/:slug
    participant D1 as D1 files 表
    participant DirectS3 as S3/R2 Presigned URL

    Bot->>PublicAPI: 打开分享详情页获取元数据
    PublicAPI->>D1: guardShareFile({ incrementViews: true })
    Note over D1: 1. SELECT file<br/>2. UPDATE views = views + 1 (非条件更新!)<br/>3. SELECT updatedFile (并发竞态 TOCTOU!)
    PublicAPI-->>Bot: 返回 7 天有效期的预签名 downloadUrl (expiresIn=604800s!)
    Note over Bot,DirectS3: 问题A：仅仅打开页面/QQ预览就消耗了访问次数，甚至触发物理删文件！<br/>问题B：拿到 7 天有效期的 S3 URL 后可绕过后端无限次下载，撤销立即失效！
```

1. **预览即消耗次数 & 误删物理文件**：`routes/files/public.js:21` 在**查询分享信息**时就传入 `{ incrementViews: true }`！一旦聊天软件链接预览爬虫（如 QQ URL 扫描器）或用户刷新页面达到 `max_views`，第 30 行直接调用 `checkAndDeleteExpiredFile` **把底层存储对象删掉**（当 `file.file_path` 为空时，`fileViewService.js:43-49` 直接物理删除 R2 对象）——严重混淆了“分享链接生命周期”与“原始文件生命周期”。
2. **并发 TOCTOU 竞态与 Off-by-One**：`fileService.js:94-110` 采用 `SELECT` → 无条件 `UPDATE files SET views = views + 1` → `SELECT` → 判断 `file.views > file.max_views` (`L52`)。不仅高并发下多个请求会同时通过校验突破上限，而且 `/api/s/:slug` 数据面入口 (`fileViewService.js:110`: `let result = { isExpired: false, file }`) 根本没有递增 `views`！
3. **预签名 URL 默认有效期长达 7 天 (`604800` 秒)**：`S3FileOperations.js:251` 中 `generateDownloadUrl(s3SubPath, { expiresIn = 604800 })` 默认签发 **7 天有效期** 的 S3 预签名直链，并在 `getPublicFileInfo` JSON 中直接下发给前端。这意味着即便后台撤销分享或删除记录，已流出的 S3 URL 在 7 天内依然完全敞开可读。

---

## 6. C. 架构分析十二问

1. **R2 Bucket 如何绑定？**
   **未采用 Worker 原生 `R2Bucket` 绑定**（`backend/wrangler.toml` 仅绑定了 `DB` 和 `JOB_WORKFLOW`），而是把 R2 当成通用外部 S3 存储，将 AccessKey/SecretKey 加密后存入 D1 `storage_configs.config_json`。
2. **是否支持私有 Bucket？**
   支持私有 Bucket（通过 S3 预签名 URL 或 Worker 代理流式读取），但若配置了 `custom_host` (`ObjectLinkStrategy.js:69-76`) 则会直接拼接公开域名直链。
3. **如何实现文件上传？**
   支持三种模式（`fileShareService.js`）：① 预签名直传 (`createPresignedShareUpload` + `commitPresignedShareUpload`)；② 流式直传 (`uploadDirectToStorageAndShare`)；③ 大文件分片会话 (`upload_sessions` 表记录 `per_part_url` 进度)。
4. **如何实现文件下载？**
   `FileViewService.handleFileDownload` (`L221-244`) 根据 `use_proxy` 标志决策：`use_proxy = 0` 时生成 S3 直链并返回 `HTTP 302`；`use_proxy = 1` 或文本内联预览时通过 `StorageStreaming` 代理返回 `200/206`。
5. **是否将文件字节经过 Worker？**
   可配置：`use_proxy = 0` 时走 `302` 重定向不经过 Worker；但 `/api/s/:slug` 路由 (`fileViewRoutes.js:75`) 硬编码了 `forceProxy: true`，导致该入口所有字节均经过 Worker。
6. **如何生成分享链接？**
   在 `files` 表生成唯一短码 `slug`（支持用户自定义 `slug`），组合成前端分享页路由与 `/api/share/get/:slug`。
7. **Token 是否随机生成？**
   管理员与 API Key 随机生成，但分享标识 `slug` 允许短字符串或用户自定义，熵值远低于 256-bit，因此依赖额外密码保护。
8. **Token 是否存储哈希？**
   **存在严重反模式**：
   - `admin_tokens` (`schema.sql:65`) 与 `api_keys` (`schema.sql:76`) 均明文存储 Token；
   - 更严重的是 `schema.sql:258-264` 专门建了 `file_passwords (file_id, plain_password)` **明文保存文件分享密码**，且 `routes/files/public.js:94-100` 验证密码后竟将 `plain_password` 返回给客户端！
9. **如何实现过期和撤销？**
   读取时在 `validateFileAccess` 检查 `now > expires_at`，并结合 `*/5 * * * *` Cron 清理；撤销只能删除 `files` 表记录（由于单表耦合，撤销分享即删除文件记录，且无法使已签发的 7 天 S3 URL 失效）。
10. **是否存在并发下载计数问题？**
    **存在严重并发漏洞**（见 5.1 节：`SELECT` → 无条件 `UPDATE views + 1` → `SELECT` 的非原子三步操作，且控制面扣次数、数据面不扣次数）。
11. **是否有文件泄露或越权访问风险？**
    - `wrangler.toml:14` 硬编码默认密钥 `ENCRYPTION_SECRET = "default-encryption-key"`，若部署者未覆盖，D1 中加密存储的 S3 SecretKey 可被轻易解密；
    - `fileViewRoutes.js:38` 支持在 URL Query `?password=xxx` 传递明文密码，而 `index.js:82` 请求日志虽只打 `c.req.path`，但在浏览器历史、Referer 与 Cloudflare 默认边缘日志中极易泄露；
    - `ProxySignatureService.js:184` 使用 `hash === expectedHash` 非常量时间比对 HMAC。
12. **哪些代码适合借鉴，哪些不适合小满？**
    - **适合借鉴**：`authorize.js` 的统一策略授权 + 结构化审计事件模型、`index.js` 的 `errorBoundary` + `X-Request-Id` 错误规范化、`runDueScheduledJobs.js:21-39` 基于 D1 `UPDATE ... WHERE lock_until IS NULL OR lock_until <= ?` 的无外部依赖分布式租约锁、`ObjectLinkStrategy` 抽象思想。
    - **不适合小满**：`files` 单表把“文件资产”与“分享链接”强耦合、`file_passwords` 明文密码表、访问详情页即扣减下载次数、7 天超长预签名 URL、非原子 `incrementViews`、过重的 VFS/WebDAV/多云挂载体系。

---

## 7. 可复用设计与对 Xiaoman Delivery Engine 的借鉴价值

| 借鉴点 | 源码位置 | 改造后在 Xiaoman Delivery Engine 的落地设计 |
| --- | --- | --- |
| 控制面与下载面分离 | `routes/files/public.js` vs `fileViewService.js` | 拆分为 `GET /s/:token`（详情展示面，**绝不扣减次数、绝不预生成 R2 Presigned URL**，彻底免疫 QQ 链接预览爬虫）与 `GET /d/:token`（点击下载时才原子扣减次数并 `302` 跳转 60–300 秒短期 R2 签名 URL） |
| 结构化授权审计与 RequestId 追踪 | `security/middleware/authorize.js:69-84`, `src/index.js:58-100` | 在独立 Download Worker 中注入 `X-Request-Id` + Token 脱敏日志中间件，并将每次授权与拒绝写入 D1 `download_events` 审计表 |
| D1 乐观租约锁 | `scheduled/runDueScheduledJobs.js:21-39` | 在 `ExpirationService` 清理任务中防止多 Worker 实例重复扫描同一批过期对象 |
