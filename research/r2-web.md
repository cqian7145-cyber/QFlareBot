# r2-web 源码深度审计报告

- **仓库地址**：`https://github.com/vikiboss/r2-web`
- **审计分支 / Commit**：`main` @ `edeede7`
- **研究优先级**：P1（`aws4fetch` R2 S3 Presigned URL 构造、分片并发与断点重试、未完成分片清理）

---

## 1. 项目简介

`r2-web` 是一个纯前端零后端（Static SPA）的 Cloudflare R2 浏览器客户端（`wrangler.jsonc` 仅配置 `assets.directory = "./src"` 托管静态网页）。用户在浏览器填入自己的 R2 S3 API 凭证后，前端直接通过 **`aws4fetch`** 调用 `https://<accountId>.r2.cloudflarestorage.com/<bucket>` S3 REST API 完成对象列表、预签名下载链接生成、大文件多分片并发上传、指数退避重试及孤儿 Multipart Upload 清理。

---

## 2. 技术栈与许可证核验

| 维度 | 详情 | 核验结论 |
| --- | --- | --- |
| 开源许可证 | **MIT License**（根目录 `LICENSE`） | MIT 宽松协议，其中 S3 Key 编码与 `aws4fetch` R2 Presigned GET 构造代码可在保留许可声明下直接改造迁移至服务端 Worker |
| 核心技术栈 | 原生 ES Modules + `aws4fetch` + S3 XML DOM 解析 | 无构建期框架锁定，代码极其清晰易读 |

---

## 3. A. 项目结构

```text
r2-web/
├── LICENSE                         # MIT 许可证
├── wrangler.jsonc                  # 纯静态资源部署配置 (assets: ./src, 无服务端 Worker 脚本)
└── src/
    ├── index.html                  # 单页管理客户端入口
    └── js/
        ├── r2-client.js            # 核心！基于 aws4fetch 的 R2 S3 API 客户端 (Presigned GET/PUT、Multipart、Abort)
        ├── upload-manager.js       # 并发分片队列、断点续传状态管理、指数退避重试、吞吐率计算 (1092 行)
        ├── file-operations.js      # 下载、预览、分享预签名 URL 生成与批量删除交互
        ├── config-manager.js       # 浏览器 localStorage 多 Bucket 密钥配置管理
        └── utils.js                # encodeS3Key、RFC 5987 文件名编码、文件大小与 MIME 工具函数
```

---

## 4. B. 核心源码定位映射

| 功能模块 | 源码路径 | 关键函数 / 类 |
| --- | --- | --- |
| 文件上传 (Upload Handler) | `src/js/r2-client.js`, `src/js/upload-manager.js` | `R2Client.putObject`, `UploadManager.uploadFile` |
| 文件下载 (Download Handler) | `src/js/r2-client.js` (`L332-350`) | `R2Client.getDownloadUrl(key, expiresIn, forceDownload)` |
| 文件删除 (Delete Handler) | `src/js/r2-client.js` | `R2Client.deleteObject`, `R2Client.deleteObjects` (批量 XML Delete) |
| R2 操作 (Storage Adapter) | `src/js/r2-client.js` (`L1-438`) | `R2Client`（纯 `aws4fetch` 驱动完整 S3 API） |
| 数据库 (D1 Repository) | **无** | 纯客户端无服务端数据库 |
| 分享链接 (Share Service) | `src/js/r2-client.js`, `src/js/file-operations.js` | 直接把生成的 S3 Presigned GET URL 当作分享链接复制给他人 |
| Token / 认证 | `src/js/config-manager.js` (`L1-195`) | **反模式**：将 `accessKeyId` 与 `secretAccessKey` 明文存入浏览器 `localStorage` |
| 文件过期 (Expiration / Cleanup) | `src/js/r2-client.js` | 仅支持 `abortAllMultipartUploads` 清理未完成分片，无对象级自动过期 |
| 大文件 (Multipart Upload) | `src/js/upload-manager.js`, `src/js/r2-client.js` | `createMultipartUpload`, `uploadPart`, `completeMultipartUpload`, `listMultipartUploads` |
| 文件预览 (Preview Handler) | `src/js/file-operations.js` | 生成 `inline` 预签名 URL 在浏览器内预览图片/视频/PDF/文本 |

---

## 5. 核心实现解析（高价值代码提取与隐藏 Bug 修正）

### 5.1 `R2Client.getDownloadUrl` 的精妙设计与隐藏的 `X-Amz-Expires` 陷阱！

查看 `src/js/r2-client.js:332-350` 与 `src/js/utils.js:279-281`：
```js
// utils.js:279-281 — 逐段编码 S3 Key，保留 '/' 分隔符同时正确转义特殊字符与中文
export function encodeS3Key(key) {
  return key.split('/').map((part) => encodeURIComponent(part)).join('/');
}

// r2-client.js:332-350 — 生成带 response-content-disposition 覆盖参数的 R2 预签名 URL
async getDownloadUrl(key, { download = false, filename, expiresIn } = {}) {
  const url = new URL(`${this.endpoint}/${this.bucket}/${encodeS3Key(key)}`);
  if (download) {
    const name = filename || key.split('/').pop();
    const encoded = encodeURIComponent(name);
    url.searchParams.set(
      'response-content-disposition',
      `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`
    );
  }
  const signed = await this.client.sign(url.toString(), {
    method: 'GET',
    aws: { signQuery: true },
  });
  return signed.url;
}
```
**跨仓库交叉审计发现的关键细节**：
1. **为什么 `response-content-disposition` 如此重要？**
   小满在 R2 中存储的物理 Key 是随机 UUID（如 `artifacts/generated/2026/12/f47ac10b-...`），不含业务文件名。通过在签发 Presigned GET URL 时向 URL Query 注入 `response-content-disposition=attachment; filename="..."; filename*=UTF-8''...`（以及 `response-content-type`），`aws4fetch` 会将该查询参数纳入 Canonical Query String 进行 SigV4 HMAC 签名，R2 S3 网关验证签名通过后会自动在最终下载响应头中返回中文文件名 `AI商业计划书.docx`！
2. **源码交叉验证发现的陷阱**：
   注意看 `r2-web` 的 `getDownloadUrl` 若未在 `url.searchParams` 上显式设置 `X-Amz-Expires`（或传错了参数位置），根据我们对 `aws4fetch/src/main.js:203-205` 的源码审计：
   ```js
   if (this.signQuery && this.service === 's3' && !url.searchParams.has('X-Amz-Expires')) {
     url.searchParams.set('X-Amz-Expires', 86400) // 默认长达 24 小时！
   }
   ```
   如果不显式调用 `url.searchParams.set('X-Amz-Expires', String(ttlSeconds))`，签发出的 R2 URL 会默认有效 24 小时！在小满 `R2StorageAdapter` 中，我们**必须显式设置 `X-Amz-Expires` 为 `60`–`300` 秒（默认 `300` 秒）** 并做边界钳制！

---

## 6. C. 架构分析十二问

1. **R2 Bucket 如何绑定？** 无服务端 Worker 绑定，前端直接连接 `https://<accountId>.r2.cloudflarestorage.com/<bucket>`（需在 R2 Bucket 配置 CORS）。
2. **是否支持私有 Bucket？** Bucket 本身私有，但需要持有全局 R2 API Key。
3. **如何实现上传与下载？** 全部通过浏览器内 `aws4fetch` 签名 S3 API 直连 R2，零 Worker 字节代理。
4. **如何生成分享链接？** 直接把 S3 Presigned GET URL 当作分享链接发给他人。
5. **严重缺陷（为何不能直接将 Presigned URL 当分享链接发到 QQ）**：
   - **无法主动撤销**：S3 Presigned URL 是无状态 HMAC 签名，一旦发到 QQ 群，在 `X-Amz-Expires` 到期前无法单条撤销；
   - **无法限制下载次数**：任何拿到该 URL 的人（包括 QQ 爬虫）在有效期内可无限次下载，且服务端没有任何审计记录；
   - **URL 极长且丑陋**：包含 `X-Amz-Algorithm`、`X-Amz-Credential`（暴露 AccessKeyId）、`X-Amz-Signature` 与长串转义中文 `response-content-disposition`，在 QQ 聊天框极易被折断或触发反钓鱼误报；
   - **浏览器 `localStorage` 存 R2 根密钥** (`config-manager.js`)：仅适合开发者个人自用工具，绝不可用于多用户 SaaS 或 Bot 交付系统。

---

## 7. 可复用代码与对 Xiaoman Delivery Engine 的借鉴价值

| 复用函数 / 模式 | 源码路径 | 许可证 | 在 Xiaoman Delivery Engine 中的服务端化改造 |
| --- | --- | --- | --- |
| S3 路径分段编码 `encodeS3Key` | `src/js/utils.js:279-281` | MIT | 迁移至 `apps/xiaoman-delivery/src/storage/storage-adapter.ts`（服务端运行，密钥保存在 Worker Secret 中，绝不暴露给前端） |
| Presigned GET + RFC 5987 响应头覆盖 | `src/js/r2-client.js:332-350` | MIT | 迁移至服务端 `R2StorageAdapter.createPresignedDownloadUrl()`，**补齐显式 `X-Amz-Expires` (60–300s) 与 `response-content-type`**，仅在 `/d/:token` 通过 D1 鉴权与原子计数后作为 `HTTP 302` 的 `Location` 短暂下发 |
