# PocketChest 源码深度审计报告

- **仓库地址**：`https://github.com/Hzao/PocketChest`
- **审计分支 / Commit**：`master` @ `5e1059e`
- **研究优先级**：P1（临时文件柜、取件码分享、自动过期清理、大文件分片上传）

---

## 1. 项目简介

`PocketChest`（口袋文件柜）是一个纯粹基于 **Cloudflare Workers + D1 + R2** 构建的临时文件/文本快传系统（类似 FileCodeBox 的无服务器实现）。发送方创建上传会话并上传一个或多个文件（支持大文件 R2 原生分片上传），系统生成取件码；接收方凭取件码换取短期 JWT 访问令牌下载文件；后台每小时 Cron 自动清理过期会话、过期 R2 对象以及超时的未完成分片上传。

---

## 2. 技术栈与许可证核验

| 维度 | 详情 | 核验结论 |
| --- | --- | --- |
| 开源许可证 | **MIT License**（根目录 `LICENSE`） | 宽松 MIT 协议，可自由借鉴其架构与清理逻辑 |
| 后端技术栈 | 原生 Cloudflare Workers TypeScript (`fetch` + `scheduled` 处理器，无外部路由框架) + `jose` (JWT) | 零重型依赖，代码紧凑（核心仅 `index.ts` 857 行 + `utils.ts` 317 行） |
| 数据库 & 存储 | 原生绑定 `env.DB` (D1) + `env.R2_STORAGE` (`R2Bucket`) | 完整闭环了 Workers + D1 + R2 + Cron Triggers |

---

## 3. A. 项目结构

```text
PocketChest/
├── LICENSE                                  # MIT 许可证
├── pocket-chest-frontend/                   # 前端 SPA（上传分片调度、取件码输入与下载列表）
└── pocket-chest-backend/                    # Cloudflare Worker 后端
    ├── wrangler.jsonc                       # Worker 配置：D1 (DB), R2 (R2_STORAGE), Cron ("0 * * * *")
    └── src/
        ├── schema.sql                       # D1 表结构：sessions, files, texts, multipart_uploads
        ├── index.ts                         # Worker 全部路由分发、上传/分片/下载/删除处理器与 Cron scheduled 清理
        └── utils.ts                         # 取件码生成、Web Crypto JWT/HMAC 工具、文件名清洗与响应封装
```

---

## 4. B. 核心源码定位映射

| 功能模块 | 源码路径 | 关键函数 / 类 |
| --- | --- | --- |
| 文件上传 (Upload Handler) | `pocket-chest-backend/src/index.ts` | `handleCreateSession`, `handleSimpleUpload` (`env.R2_STORAGE.put`) |
| 文件下载 (Download Handler) | `pocket-chest-backend/src/index.ts` | `handleDownloadFile` (`L475-535`, `env.R2_STORAGE.get(file.storage_key)`) |
| 文件删除 (Delete Handler) | `pocket-chest-backend/src/index.ts` | `handleDeleteSession` (`env.R2_STORAGE.delete(keys)` + D1 级联删除) |
| R2 操作 (Storage Adapter) | `pocket-chest-backend/src/index.ts` | 直接调用 `env.R2_STORAGE.{put,get,delete,createMultipartUpload,resumeMultipartUpload}` |
| 数据库 (D1 Repository) | `pocket-chest-backend/src/schema.sql`, `src/index.ts` | `sessions`, `files` (`storage_key` 与 `original_filename` 分离), `multipart_uploads` |
| 分享链接 / 取件码 | `pocket-chest-backend/src/index.ts` | `handleRetrieveByCode`（凭 6 位取件码签发短期访问 JWT） |
| Token (Token Generator / Validator) | `pocket-chest-backend/src/utils.ts` | `generateRetrievalCode` (`L134-141`), JWT 签发与校验 (`jose`) |
| 权限 (Authorization Middleware) | `pocket-chest-backend/src/index.ts` | 上传使用 `uploadToken` (Bearer)，下载使用 `accessToken` (Header 或 `?token=` Query) |
| 文件过期 (Expiration / Cleanup) | `pocket-chest-backend/src/index.ts` | `scheduled` → `cleanupExpiredContent` (`L750-857`) |
| 大文件 (Multipart Upload) | `pocket-chest-backend/src/index.ts` | `handleMultipartInit` (`L540-610`), `handleMultipartPart`, `handleMultipartComplete`, `handleMultipartAbort` |
| 文件预览 (Preview Handler) | `pocket-chest-backend/src/index.ts` | `handleDownloadFile` 支持 `?inline=true` 切换 `inline` / `attachment` |

---

## 5. 核心实现解析

### 5.1 物理存储 Key 解耦与未完成分片垃圾回收（亮点）

1. **物理 Key 与业务文件名解耦（`src/schema.sql` & `src/index.ts`）**：
   D1 `files` 表分别保存 `original_filename` 与 `storage_key`，R2 对象 Key 统一采用 `${sessionId}/${fileId}`（纯随机 UUID 组合），彻底避免了中文编码冲突、路径穿越 (`../`) 与同名覆盖。
2. **双轨定时垃圾回收（`cleanupExpiredContent`, `src/index.ts:750-857`）**：
   不仅清理 `expires_at < now` 的正式会话文件，还单独维护了 `multipart_uploads` 表，每小时扫描创建超过 48 小时仍未完成的孤儿分片任务，主动调用 `env.R2_STORAGE.resumeMultipartUpload(key, uploadId).abort()` 释放 R2 未合并分片空间！
3. **分片上传上下文签名绑定（`src/index.ts:592-605`）**：
   将 `{ sessionId, fileId, uploadId, storageKey }` 封装进服务端签名的 `multipartToken` JWT 中，上传每个分片时无需查库即可防篡改校验 `uploadId` 与 `storageKey` 的归属关系。

### 5.2 源码审计暴露的五大安全与工程缺陷

1. **取件码使用 `Math.random()` 且仅 ~30.8 bit 熵（`src/utils.ts:134-141`）**：
   ```ts
   const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32~35 字符集，6 位长度
   code += chars.charAt(Math.floor(Math.random() * chars.length));
   ```
   既未使用密码学安全随机数 `crypto.getRandomValues`，熵值也仅有 $6 \times \log_2(35) \approx 30.8\text{ bits}$，且在 D1 `sessions.retrieval_code` 中**明文存储**；若无严格全局 IP 速率限制，极易被暴力穷举。
2. **URL Query 暴露 JWT 且未开启日志脱敏（`wrangler.jsonc` & `src/index.ts:482`）**：
   为了兼容浏览器 `<a href>` 直接下载，`handleDownloadFile` 允许通过 `?token=<accessToken>` 传参，但 `wrangler.jsonc` 开启 `observability.enabled = true` 时**未配置 `redact_query_string: true`**，导致有效下载凭证直接落入 Cloudflare 观测日志。
3. **Worker 全量字节代理 & 无 `Range` 支持（`src/index.ts:512-529`）**：
   `const object = await env.R2_STORAGE.get(file.storage_key)` 后直接 `return new Response(object.body, { status: 200 })`，未解析 `Range` 请求头，大文件一旦网络中断无法 `206` 断点续传。
4. **`Content-Disposition` 直接拼接未编码原始文件名（`src/index.ts:521`）**：
   `headers.set('Content-Disposition', `${disposition}; filename="${file.original_filename}"`)` —— 当 `original_filename` 含中文字符（如 `商业计划书.docx`）或双引号时，在 Cloudflare Workers `Headers` 或部分浏览器/客户端中会直接报 `TypeError: Invalid character in header content` 或乱码！
5. **非原子清理顺序风险**：
   若批量删除过程中部分 R2 删除异常，缺乏像 `CloudFlare-ImgBed` 那样的单对象 `next_retry_at` 退避标记。

---

## 6. C. 架构分析十二问

1. **R2 Bucket 如何绑定？** `wrangler.jsonc` 原生 `r2_buckets` 绑定 `R2_STORAGE`。
2. **是否支持私有 Bucket？** 是，R2 Bucket 完全私有，无公开域名暴露。
3. **如何实现文件上传？** 小文件经 Worker `R2_STORAGE.put`；大文件分片经 Worker `createMultipartUpload` / `uploadPart` / `complete`（分片字节仍流经 Worker）。
4. **如何实现文件下载？** 先凭取件码换取短期 JWT，再请求 `/api/files/:fileId/download?token=...` 由 Worker 读取 `R2_STORAGE.get` 流式返回。
5. **是否将文件字节经过 Worker？** **是**，上传和下载字节均经过 Worker。
6. **如何生成分享链接？** 生成 6 位取件码（可拼入前端提取链接），提取页换取短期下载 JWT。
7. **Token 是否随机生成？** 取件码用了不安全的 `Math.random()`（~30.8 bit）；后续换取的 JWT 由 HMAC 密钥签名。
8. **Token 是否存储哈希？** **否**，`sessions.retrieval_code` 在 D1 明文保存。
9. **如何实现过期和撤销？** 读取时检查 `sessions.expires_at`，每小时 Cron 物理删除过期 R2 对象与超时分片；发送方或阅后即焚模式可主动调用删除接口销毁会话。
10. **是否存在并发下载计数问题？** 未实现精细的单文件 `max_downloads` 原子计数器（仅支持粗糙的会话级销毁，并发下载期间同样存在竞态）。
11. **是否有文件泄露或越权访问风险？** 30.8-bit `Math.random()` 取件码可被爆破、`?token=` 查询参数写入 Worker 观测日志、中文文件名导致 HTTP Header 注入或报错。
12. **哪些代码适合借鉴，哪些不适合小满？**
    - **适合借鉴**：`storage_key` 与 `original_filename` 彻底分离的表设计；两阶段“展示提取页 → 换取短期下载授权”的交互思路；Cron 清理未完成 Multipart Upload 的防泄漏机制。
    - **不适合小满**：短取件码 `Math.random()` 明文存储、Worker 代理下载且不支持 `Range`、未转义中文 `Content-Disposition`。

---

## 7. 对 Xiaoman Delivery Engine 的借鉴价值

- **物理对象与业务元数据解耦**：小满进一步将 `PocketChest` 的 `storage_key` 提升为独立的 `storage_objects` 表，并按 `artifacts/{generated|user-uploads|previews|exports}/{YYYY}/{MM}/{uuid}` 分类隔离。
- **两步式防扫描交付体验**：借鉴其“先进入提取详情页，再触发实际下载”的交互，小满通过 `GET /s/:token` 提供零消耗的详情卡片页，用户点击下载按钮访问 `GET /d/:token` 才真正扣减授权次数并 `302` 跳转至 R2 Presigned GET URL。
