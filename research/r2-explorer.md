# R2-Explorer 源码深度审计报告

- **仓库地址**：`https://github.com/G4brym/R2-Explorer`
- **审计分支 / Commit**：`main` @ `2c09ecb`
- **研究优先级**：P0（R2 原生绑定文件管理、分享链接设计、在线预览与 Hono 模块化组织）

---

## 1. 项目简介

`R2-Explorer` 是一个直接部署在用户自身 Cloudflare Worker 上的轻量级 R2 对象存储可视化管理面板（类似自托管 Google Drive 界面）。后端基于 **Hono + chanfana (OpenAPI 3 生成器) + Zod**，直接操作 Worker 原生 `R2Bucket` 绑定，无需外部服务器即可实现多 Bucket 浏览、分片上传、分享链接创建与文件预览。

---

## 2. 技术栈与许可证核验

| 维度 | 详情 | 核验结论 |
| --- | --- | --- |
| 开源许可证 | **MIT License**（根目录 `LICENSE`） | 宽松商业/开源友好协议，可安全借鉴代码模式 |
| 后端框架 | `hono` + `chanfana` + `zod` + `@hono/cloudflare-access` | 纯 Web Standards API，零 Node 原生模块依赖，Worker 打包极轻量 |
| 前端框架 | Vue 3 (Quasar / Vite SPA，内嵌打包至 Worker 静态资产) | 前后端同 Worker 托管模式非常适合小满独立部署 `File Center Dashboard` |
| 状态存储 | **无 D1 数据库** —— 所有元数据与分享记录全部存放在 R2 自身隐藏目录 `.r2-explorer/` 或 `customMetadata` 中 | 这是其最大架构短板，引发严重并发竞态与跨 Bucket 扫描问题 |

---

## 3. A. 项目结构

```text
R2-Explorer/
├── LICENSE                                                # MIT 许可证
└── packages/
    ├── dashboard/                                         # Vue 3 前端文件管理与预览界面
    └── worker/                                            # Cloudflare Worker 核心包
        └── src/
            ├── index.ts                                   # R2Explorer Hono 工厂入口：挂载 BasicAuth / Cloudflare Access、公开分享路由与 Dashboard
            ├── foundation/
            │   └── middlewares/                           # Basic Auth 与 Cloudflare Zero Trust JWT 校验中间件
            └── modules/
                ├── dashboard/                             # 内嵌前端 SPA 静态资源路由
                └── buckets/                               # R2 核心操作端点
                    ├── getObject.ts                       # 对象读取/下载 + RFC 5987 Content-Disposition
                    ├── putObject.ts                       # 单文件直传 Worker -> bucket.put()
                    ├── deleteObject.ts                    # 对象删除 bucket.delete()
                    ├── headObject.ts                      # 元数据查询 bucket.head()
                    ├── multipart/
                    │   ├── createUpload.ts                # bucket.createMultipartUpload()
                    │   ├── partUpload.ts                  # bucket.resumeMultipartUpload().uploadPart()
                    │   └── completeUpload.ts              # multipart.complete()
                    └── share/                             # 分享链接子模块
                        ├── createShareLink.ts             # 生成分享 JSON 存入 .r2-explorer/sharable-links/
                        ├── getShareLink.ts                # 公开分享下载处理器（密码校验、过期判断、次数累加）
                        ├── deleteShareLink.ts             # 撤销（物理删除分享 JSON 对象）
                        └── listShares.ts                  # 列举 .r2-explorer/sharable-links/ 前缀
```

---

## 4. B. 核心源码定位映射

| 功能模块 | 源码路径 | 关键函数 / 类 |
| --- | --- | --- |
| 文件上传 (Upload Handler) | `packages/worker/src/modules/buckets/putObject.ts` | `PutObject` (`bucket.put(key, c.req.raw.body, ...)`) |
| 文件下载 (Download Handler) | `packages/worker/src/modules/buckets/getObject.ts` | `GetObject` (`bucket.get(filePath)` + RFC 5987 响应头 `L62-68`) |
| 文件删除 (Delete Handler) | `packages/worker/src/modules/buckets/deleteObject.ts` | `DeleteObject` (`bucket.delete(key)`) |
| R2 操作 (Storage Adapter) | `packages/worker/src/modules/buckets/*.ts` | 直接通过 `c.env[bucketName]` 动态索引原生 `R2Bucket` 绑定 |
| 数据库 (D1 Repository) | **无**（以 R2 JSON 文件代替数据库） | `createShareLink.ts` 写入 `.r2-explorer/sharable-links/${shareId}.json` |
| 分享链接 (Share Service) | `packages/worker/src/modules/buckets/share/{createShareLink,getShareLink,deleteShareLink,listShares}.ts` | `CreateShareLink`, `GetShareLink`, `DeleteShareLink`, `ListShares` |
| Token (Token Generator / Validator) | `packages/worker/src/modules/buckets/share/createShareLink.ts` | `crypto.getRandomValues(new Uint8Array(5))` → **仅 10 位 Hex (40-bit)** |
| 权限 (Authorization Middleware) | `packages/worker/src/index.ts`, `foundation/middlewares/*` | Basic Auth / `@hono/cloudflare-access`，公开路由 `/api/shares/:shareId` 免登录 |
| 文件过期 (Expiration / Cleanup) | `packages/worker/src/modules/buckets/share/getShareLink.ts` | 仅在访问时惰性判断 `shareData.expiresAt < Date.now()`，**无后台定时清理** |
| 大文件 (Multipart Upload) | `packages/worker/src/modules/buckets/multipart/{createUpload,partUpload,completeUpload}.ts` | Worker 中转分片调用 `bucket.resumeMultipartUpload(key, uploadId)` |
| 文件预览 (Preview Handler) | `packages/dashboard/src/*` + `getObject.ts` | 前端按扩展名渲染 PDF/图片/Markdown/CSV，后端通过 `getObject` 流式返回 |

---

## 5. 核心实现解析

### 5.1 用 R2 JSON 对象存储分享状态的严重缺陷（`share/createShareLink.ts` & `getShareLink.ts`）

仔细审计 `createShareLink.ts` 与 `getShareLink.ts:46-135`，其分享流程如下：

```mermaid
sequenceDiagram
    participant User as 下载用户
    participant Worker as GetShareLink (Hono)
    participant R2 as 所有绑定的 R2 Buckets

    User->>Worker: GET /api/shares/:shareId?password=xxx
    loop 遍历 c.env 中每一个 R2Bucket
        Worker->>R2: bucket.get(".r2-explorer/sharable-links/${shareId}.json")
    end
    Note over Worker: 1. 校验 expiresAt < Date.now()<br/>2. 校验 maxDownloads && currentDownloads >= maxDownloads<br/>3. 无盐 SHA-256 校验 ?password 查询参数
    Worker->>R2: bucket.put(".r2-explorer/sharable-links/${shareId}.json", currentDownloads + 1)
    Note over Worker,R2: 严重竞态：R2 Object PUT 无条件覆盖，并发请求直接丢失计数！
    Worker->>R2: bucket.get(shareData.key)
    Worker-->>User: 200 OK (全量字节流经 Worker 代理，不支持 Range 206!)
```

1. **Token 熵值严重不足（仅 40 bit）**：`createShareLink.ts` 使用 `new Uint8Array(5)` 转 10 位十六进制字符串作为 `shareId`（总空间 $2^{40} \approx 1.1 \times 10^{12}$），且直接明文作为 R2 JSON 文件名存储，不满足小满 $\ge 256\text{-bit}$ 与数据库仅存哈希的安全标准。
2. **用对象存储充当事务数据库的 TOCTOU 灾难**：`getShareLink.ts` 先 `bucket.get` 读取 `currentDownloads`，在内存中 `+1`，再 `bucket.put` 写回 JSON。R2 是最终一致/对象级覆盖存储，不具备 SQL `UPDATE ... SET count = count + 1 WHERE count < max` 的行级原子性，10 个并发请求可同时读到 `currentDownloads = 0` 并全部下载成功！
3. **存储污染与越权隐患**：将 `.r2-explorer/sharable-links/*.json` 混存在业务 R2 Bucket 内，一旦任何目录列举或前缀同步未严格过滤 `.r2-explorer/`，所有活跃分享的明文 `shareId` 将被一次性全部列出！
4. **URL Query 传密码 + 无盐 SHA-256 + 全量 Worker 字节代理**：`getShareLink.ts` 从 `?password=` 读取密码并用无盐单次 SHA-256 校验，且下载时未传递 `range` 参数，大文件无法断点续传。

### 5.2 值得肯定的细节：RFC 5987 中文文件名编码（`getObject.ts:62-68`）

`getObject.ts` 在构造下载响应头时对含非 ASCII 字符（如中文 Office 文档名）采用了标准双字段兼容写法，确保桌面端与移动端浏览器均不会乱码：
```ts
const encodedFilename = encodeURIComponent(fileName);
headers.set(
  'Content-Disposition',
  `attachment; filename="${encodedFilename}"; filename*=UTF-8''${encodedFilename}`
);
```

---

## 6. C. 架构分析十二问

1. **R2 Bucket 如何绑定？** 通过 `wrangler.toml` 原生 `[[r2_buckets]]` 绑定到 Worker `env`，运行时遍历 `Object.entries(c.env)` 识别 `R2Bucket` 实例。
2. **是否支持私有 Bucket？** 支持，Bucket 无需绑定公开域名，所有访问均经由 Worker 鉴权。
3. **如何实现文件上传？** 小文件 `PUT` 流式转发至 `bucket.put(key, c.req.raw.body)`；大文件前端切块经 Worker 调用 `createMultipartUpload` / `uploadPart` / `complete`。
4. **如何实现文件下载？** 管理端走 `/api/buckets/:bucket/:key`，公开分享走 `/api/shares/:shareId`，均调用 `bucket.get()` 返回 `Response(object.body)`。
5. **是否将文件字节经过 Worker？** **是，100% 经过 Worker 代理**，未使用 S3 Presigned URL `302` 分流。
6. **如何生成分享链接？** 生成 10 位 Hex `shareId`，把 `{ key, bucket, expiresAt, maxDownloads, currentDownloads, passwordHash }` 写成 R2 内部 JSON 文件。
7. **Token 是否随机生成？** 使用了 CSPRNG (`crypto.getRandomValues`)，但长度仅 5 字节（40 bit），远低于安全基线。
8. **Token 是否存储哈希？** **否**，`shareId` 直接作为 R2 JSON 文件名明文存储。
9. **如何实现过期和撤销？** 过期仅在 `getShareLink` 读取时惰性拦截，无定时清理；撤销通过 `deleteShareLink.ts` 删除对应的 `.json` 对象。
10. **是否存在并发下载计数问题？** **存在极严重的并发穿透漏洞**（R2 `get` → `currentDownloads + 1` → `put` 无原子锁）。
11. **是否有文件泄露或越权访问风险？** 分享元数据混存于业务 Bucket `.r2-explorer/` 目录、40-bit 短 ID、URL Query 明文传 `?password=`、分享下载无 `Range` 且无防扫描机制（QQ 预览抓取 `/api/shares/:shareId` 会直接消耗 `currentDownloads`）。
12. **哪些代码适合借鉴，哪些不适合小满？**
    - **适合借鉴**：单一 Hono Worker 同时托管 `/api/*` 管理接口、公开分享入口与内嵌前端 Dashboard 的轻量部署拓扑；RFC 5987 中文 `Content-Disposition` 构造方法。
    - **不适合小满**：无 D1 纯 R2 JSON 元数据存储、40-bit 短 Token、Worker 全量字节代理下载、无后台生命周期清理。

---

## 7. 对 Xiaoman Delivery Engine 的借鉴价值

- **同 Worker 内嵌 Dashboard 架构**：小满 `apps/xiaoman-delivery` 可采用与 `R2-Explorer` 相同的极简部署形态——单个 Hono Worker 同时承载 `XIAOMAN FILE CENTER` 响应式管理界面、受保护的 `/api/*` 管理接口，以及面向终端用户的 `/s/:token` 详情页与 `/d/:token` `302` 授权跳转，无需额外部署独立前端站点。
- **反面教材警示**：彻底印证了任务书要求——**绝不能省掉 D1 而用 R2 JSON 存分享状态**，下载次数控制必须交由 D1 的单条原子条件 `UPDATE` 完成。
