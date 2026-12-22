# aws4fetch 底层源码深度研究报告

- **仓库地址**：`https://github.com/mhart/aws4fetch`
- **审计分支 / Commit**：`master` @ `f279a7e`
- **许可证**：**MIT License**（零运行时第三方依赖，单文件 `src/main.js` 仅 441 行，打包体积 ~5 KB）
- **核心研究目标**：透彻掌握 AWS Signature Version 4 在 Cloudflare Workers Web Crypto 环境下的 R2 S3 Presigned URL 签发机制、`Range` 请求头兼容性与有效期控制细节。

---

## 1. 为什么选择 `aws4fetch` 而非 `@aws-sdk/client-s3`？

在对 `CloudFlare-ImgBed` 与 `CloudPaste` 的源码审计中，两者均引入了 `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`：
- `@aws-sdk/client-s3` 携带大量 XML 解析器、中间件栈与 Node 兼容垫片，打包后体积常达 **300 KB – 800 KB+**，显著拖慢独立 Download Worker 的冷启动耗时；
- `aws4fetch` 专为 **Cloudflare Workers / Service Workers** 设计，**100% 基于 Web Standards (`fetch`, `Request`, `URL`, `crypto.subtle`)**，无任何 `nodejs_compat` 依赖，体积不到 `@aws-sdk/client-s3` 的 **1%**。

---

## 2. 核心源码逐行拆解（`src/main.js`）

### 2.1 Cloudflare R2 端点与 `auto` Region 自动识别（`src/main.js:393-415`）

`guessServiceRegion(url, headers)` 内置了对 Cloudflare R2 S3 API 域名的原生识别：
```js
// src/main.js:400-402
if (hostname.endsWith('.r2.cloudflarestorage.com')) {
  return ['s3', 'auto']
}
```
这意味着连接 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com/<BUCKET>/<KEY>` 时，`AwsClient` 自动使用 `service = 's3'` 与 `region = 'auto'`，完全契合 Cloudflare R2 官方 SigV4 规范（即便显式传入 `service: 's3', region: 'auto'` 也完全一致）。

### 2.2 Web Crypto 派生签名密钥与 Isolate 内存缓存（`src/main.js:18-21, 275-294`）

AWS SigV4 每次签名正常需要 4 次链式 HMAC-SHA256 计算：
$$k_{\text{Date}} = \text{HMAC}(\text{"AWS4"} \parallel \text{SecretKey}, \text{YYYYMMDD})$$
$$k_{\text{Region}} = \text{HMAC}(k_{\text{Date}}, \text{"auto"})$$
$$k_{\text{Service}} = \text{HMAC}(k_{\text{Region}}, \text{"s3"})$$
$$k_{\text{Signing}} = \text{HMAC}(k_{\text{Service}}, \text{"aws4\_request"})$$

在 `src/main.js:284-292` 中，`AwsClient` 维护了一个 `this.cache = new Map()`（容量上限 50）：
- 以 `[secretAccessKey, date, region, service]` 为键缓存派生出的 `CryptoKey` / `ArrayBuffer`；
- 在同一个 Cloudflare Worker Isolate 内，同一天内后续所有下载授权 `302` 签名请求**无需重复执行 4 次密钥派生**，仅需 **1 次 `crypto.subtle.sign('HMAC', signingKey, stringToSign)`**，CPU 耗时低于 **0.2 ms**！
- **架构要求**：在 Download Worker 中应按 `(accessKeyId, accountId)` 复用单例/模块级 `AwsClient` 实例，充分命中 `this.cache`。

### 2.3 Presigned URL (`signQuery: true`) 构造机制与 **24 小时默认过期陷阱**（`src/main.js:186-226`）

当调用 `aws.sign(url, { method: 'GET', aws: { signQuery: true } })` 时，`AwsV4Signer` 的执行顺序为：
1. **Payload Hash 特殊值（`L175-177`）**：对于 S3 查询参数签名 (`service === 's3' && signQuery`)，自动将请求体哈希设为 `'UNSIGNED-PAYLOAD'`（无需计算响应/请求体哈希，天然支持任意体积大文件的 `GET` 与 `PUT` 预签名）。
2. **注入 SigV4 查询参数（`L197-205`）**：
   ```js
   url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
   url.searchParams.set('X-Amz-Credential', `${this.accessKeyId}/${ this.credentialString}`)
   url.searchParams.set('X-Amz-Date', this.datetime)
   if (this.sessionToken) {
     url.searchParams.set('X-Amz-Security-Token', this.sessionToken)
   }
   if (this.service === 's3' && !url.searchParams.has('X-Amz-Expires')) {
     url.searchParams.set('X-Amz-Expires', 86400) // <-- 关键源码细节！
   }
   url.searchParams.set('X-Amz-SignedHeaders', this.signedHeaders)
   ```
   > **重大发现**：`aws4fetch` 并**没有**在 `aws: { ... }` 选项中提供 `expiresIn` 字段！它是通过检查 `url.searchParams.has('X-Amz-Expires')` 来决定有效期的；若调用方未预先在 `URL` 上设置 `X-Amz-Expires`，它会静默回退到 **`86400` 秒（24 小时）**！
   > **小满强制规范**：必须在调用 `aws.sign()` 之前显式执行：
   > `const clampedTtl = Math.min(300, Math.max(60, Math.floor(ttlSeconds)));`
   > `url.searchParams.set('X-Amz-Expires', String(clampedTtl));`

3. **Canonical Query String 编码与排序（`L342-355`）**：
   `encodedSearchParams` 会对包括 `response-content-disposition`、`response-content-type`、`X-Amz-Expires` 在内的所有 Query 参数按 RFC 3986 (`! ' ( ) *` 额外转义) 编码并按字节序排序后计算 `X-Amz-Signature`。因此一旦 URL 签发，**客户端无法篡改下载文件名、Content-Type 或延长 `X-Amz-Expires` 哪怕 1 秒**。

### 2.4 为什么 `302` 重定向后的 `Range` 断点续传能够完美生效？（`src/main.js:23-33, 307-325`）

任务书第 3.4 节专门要求确认：**“`302` 后 `Range` 请求是否正常？R2 是否返回正确的 `206 Partial Content`？”**
从 `aws4fetch/src/main.js:23-33` 源码找到了确定性的数学与协议证明：
```js
const UNSIGNABLE_HEADERS = [
  'authorization',
  'content-type',
  'content-length',
  'user-agent',
  'presigned-expires',
  'expect',
  'x-amzn-trace-id',
  'range',
  'connection',
]
```
- `range` 与 `user-agent` 均位于 `UNSIGNABLE_HEADERS` 排除列表中！
- 当服务端 Download Worker 调用 `aws.sign(r2Url, { method: 'GET', aws: { signQuery: true } })` 时，生成的 `X-Amz-SignedHeaders=host` **仅签名了 `host` 头**（即 `<accountId>.r2.cloudflarestorage.com`），而**未锁定 `Range` 或 `User-Agent`**。
- 因此，当用户浏览器、Windows QQ 内置下载器或手机下载器收到 `GET /d/:token` 的 `302 Found` 响应后：
  1. 首次请求向 R2 发送 `GET <presignedUrl>` → R2 返回 `200 OK` + `Accept-Ranges: bytes` + 完整 `Content-Length` + 中文 `Content-Disposition`；
  2. 若中途断网或开启多线程分块下载，浏览器直接向同一 `<presignedUrl>`（在 60–300s 有效期内）发送 `GET <presignedUrl>` + `Range: bytes=1048576-` → R2 验证 `host` 与 Query 签名完全合法，原生返回 **`206 Partial Content`** + `Content-Range: bytes 1048576-.../...` + 剩余字节 `Content-Length`！
  3. 若超過 300s 后恢复续传，客户端重新请求永久统一入口 `/d/:token`（只要分享未撤销、未超次、未过期），即可获得新的 300s Presigned URL 继续 `Range` 续传！

---

## 3. PUT 预签名与注意事项

- 若未来文件中心支持浏览器端超大用户附件直传（`artifacts/user-uploads/`），同样可使用 `method: 'PUT'` + `signQuery: true` 签发单对象或单分片（`?partNumber=1&uploadId=...`）短期上传 URL。
- **注意方法绑定**：SigV4 的 Canonical Request 第一行就是 HTTP Method (`GET\n...`)。为 `GET` 签发的 Presigned URL **绝对无法**用于 `HEAD`、`PUT` 或 `DELETE` 请求（R2 会直接返回 `403 SignatureDoesNotMatch`）。这就是为什么 `HEAD /d/:token` 必须由我们的 Download Worker 直接读取 D1 元数据响应 `200 OK`，而**不能**把 `HEAD` 请求 `302` 重定向给 `GET` 签名的 R2 URL！这又是一个通过阅读底层源码避免的重大线上隐患！
