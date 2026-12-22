# FlareDrive 源码深度审计报告

- **仓库地址**：`https://github.com/longern/FlareDrive`
- **审计分支 / Commit**：`main` @ `17e74e5`
- **研究优先级**：P1（R2 文件上传、客户端缩略图生成、WebDAV 接口与 S3 预签名辅助直传）

---

## 1. 项目简介

`FlareDrive` 是基于 Cloudflare Pages Functions + Cloudflare R2 的轻量级个人云盘与 WebDAV 服务。前端（Vue 3）直接通过 WebDAV 协议接口（`PROPFIND`、`GET`、`PUT`、`DELETE`、`MKCOL`、`MOVE`、`COPY`）管理 R2 Bucket 中的对象，并在浏览器端利用 Canvas 与 `pdf.js` 生成图片/视频/PDF 缩略图存入隐藏前缀 `_%24flaredrive%24/thumbnails/`，同时在超出单次请求大小限制时可选调用 `aws4fetch` 生成 S3 Presigned PUT URL 直传 R2。

---

## 2. 技术栈与许可证核验

| 维度 | 详情 | 核验结论 |
| --- | --- | --- |
| 开源许可证 | **MIT License**（根目录 `LICENSE`） | MIT 宽松协议，无开源传染风险 |
| 后端运行时 | Cloudflare Pages Functions (`functions/webdav/[[path]].ts`) | 原生绑定 `env.BUCKET` (`R2Bucket`)，无 D1 数据库 |
| 签名库 | `aws4fetch`（`utils/s3.ts`，用于大文件直传 Presigned PUT） | 验证了 `aws4fetch` 在 Cloudflare Workers 环境下签发 R2 S3 Presigned URL 的极简可行性 |

---

## 3. A. 项目结构

```text
FlareDrive/
├── LICENSE                             # MIT 许可证
├── wrangler.toml                       # Pages + R2 BUCKET 绑定配置
├── utils/
│   └── s3.ts                           # 基于 aws4fetch 的 R2 Presigned PUT 生成辅助模块
├── functions/
│   └── webdav/
│       ├── [[path]].ts                 # WebDAV 入口分发器 + HTTP Basic Auth 鉴权
│       ├── utils.ts                    # R2 路径解析、Basic Auth 校验、XML 属性构造
│       ├── propfind.ts                 # 目录列举与搜索 (bucket.list)
│       ├── get.ts                      # 文件读取 (bucket.get 含 Range 参数，但存在状态码 Bug!)
│       ├── put.ts                      # 小文件上传与 R2 Multipart 分片上传支持
│       ├── post.ts                     # 调用 aws4fetch 签发大文件直传 Presigned URL
│       ├── delete.ts                   # 删除对象 (bucket.delete)
│       ├── move.ts / copy.ts / mkcol.ts# WebDAV 目录与移动复制语义模拟
└── src/                                # Vue 3 前端界面
    └── app/
        └── transfer.ts                 # 上传调度、分片并发与浏览器端 PDF/图片/视频缩略图生成 (SHA-1 命名)
```

---

## 4. B. 核心源码定位映射

| 功能模块 | 源码路径 | 关键函数 / 类 |
| --- | --- | --- |
| 文件上传 (Upload Handler) | `functions/webdav/put.ts`, `functions/webdav/post.ts` | `handleRequestPut`, `handleRequestPost` (Presigned PUT) |
| 文件下载 (Download Handler) | `functions/webdav/get.ts` | `handleRequestGet` (`L9-21`) |
| 文件删除 (Delete Handler) | `functions/webdav/delete.ts` | `handleRequestDelete` |
| R2 操作 (Storage Adapter) | `functions/webdav/*.ts`, `utils/s3.ts` | `env.BUCKET.{get,put,delete,list}` + `aws4fetch` `AwsClient` |
| 数据库 (D1 Repository) | **无** | 直接以 R2 对象 Key 作为目录树路径 |
| 分享链接 / Token | **无** | 无单文件分享 Token 体系，仅支持配置全局匿名只读开关 (`WEBDAV_PUBLIC_READ`) |
| 权限 (Authorization Middleware) | `functions/webdav/utils.ts` | HTTP Basic Auth (`WEBDAV_USERNAME` / `WEBDAV_PASSWORD` 明文 `!==` 比对) |
| 文件过期 (Expiration / Cleanup) | **无** | 无生命周期与过期清理机制 |
| 大文件 (Multipart Upload) | `functions/webdav/put.ts`, `src/app/transfer.ts` | 自定义查询参数驱动 `createMultipartUpload` / `uploadPart` |
| 文件预览 / 缩略图 | `src/app/transfer.ts` (`L52-101`) | `generateThumbnail`（浏览器端 Canvas + `pdf.js` 渲染首页存为 `<sha1>.png`） |

---

## 5. 核心实现解析与关键缺陷警示

### 5.1 极具警示意义的 Range 下载 Bug（`functions/webdav/get.ts:9-21`）

阅读 `functions/webdav/get.ts` 源码发现了一个极易在 Cloudflare Workers R2 开发中踩坑的严重 Bug：
```ts
const obj = await bucket.get(path, {
  range: request.headers,
  onlyIf: request.headers,
});
if (obj === null) return notFound();
if (!("body" in obj)) return new Response("Preconditions failed", { status: 412 });
const headers = new Headers();
obj.writeHttpMetadata(headers);
return new Response(obj.body, { headers }); // <-- 严重 Bug：状态码恒为默认 200，且缺失 Content-Range！
```
**原因剖析**：当客户端发送 `Range: bytes=1024-2047` 时，`bucket.get(path, { range: request.headers })` 确实只返回了 1024 字节的部分流，但 `new Response(obj.body, { headers })` **默认返回 `HTTP 200 OK` 且没有设置 `Content-Range` 头**！任何符合 RFC 9110 的浏览器或断点续传下载器在收到 `200 OK`（而非 `206 Partial Content`）时，会将这 1024 字节误认为“整个完整文件”，直接导致断点续传文件损坏或截断！
- **对小满的架构启示**：小满采用 `HTTP 302` 重定向到 **R2 原生 S3 API Presigned GET URL**，由 Cloudflare R2 官方 S3 边缘网关原生处理 `Range`、`If-Range`、`206 Partial Content`、`416 Range Not Satisfiable` 与 `Content-Range`，既避免了 Worker 字节代理开销，又从根源上杜绝了手写 Range 解析的协议兼容性 Bug！

### 5.2 其他安全缺陷

- **直接以用户输入路径作为 R2 Object Key**：无 D1 映射层，文件名冲突即静默覆盖旧文件。
- **Basic Auth 非常量时间字符串比较** (`!==`)，且无细粒度多租户用户隔离、无单文件临时授权链接。
- **缩略图混存于同一 Bucket 特殊前缀** (`_$flaredrive$/thumbnails/`)，无服务端引用计数与级联清理。

---

## 6. C. 架构分析十二问简表

| 问题 | FlareDrive 源码核验结论 |
| --- | --- |
| 1. R2 如何绑定？ | `env.BUCKET` 原生绑定 + 可选环境变量 S3 凭证配合 `aws4fetch` |
| 2. 支持私有 Bucket？ | 支持（未开 `WEBDAV_PUBLIC_READ` 时需 Basic Auth），无细粒度分享 |
| 3. 如何实现上传？ | 小文件 WebDAV `PUT`，大文件 S3 Presigned PUT 或 Multipart |
| 4. 如何实现下载？ | WebDAV `GET` 调用 `bucket.get` 流式返回 |
| 5. 文件字节经 Worker？ | **是**（下载 100% 经过 Pages Functions Worker 代理） |
| 6–10. 分享/Token/哈希/过期/并发计数？ | **均未实现**（无分享表、无 Token、无 D1、无自动过期、无下载次数限制） |
| 11. 泄露与越权风险？ | 同名覆盖、Basic Auth 单账号共享无多用户隔离、`Range` 返回 `200` 导致断点续传损坏 |
| 12. 借鉴与取舍？ | 借鉴 `aws4fetch` 轻量签名与 `previews/` 独立存储分类思路；**摒弃** WebDAV 协议栈（任务书第九部分明确指出第一版无需 WebDAV）与 Worker 代理下载 |
