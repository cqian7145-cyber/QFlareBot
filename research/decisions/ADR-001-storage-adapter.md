# ADR-001: 采用原生 R2Bucket 绑定 + aws4fetch 的双通道 Storage Adapter

- **状态**：已采纳（Accepted）
- **日期**：2026-12-22
- **关联模块**：`apps/xiaoman-delivery/src/storage/storage-adapter.ts`

## 背景与问题

Xiaoman Delivery Engine 需要在 Cloudflare Workers 环境中操作私有 R2 Bucket：既要在服务端高效写入 Artifact Engine 交付的 DOCX/PDF/PPTX/XLSX 文件并在到期时可靠物理删除，又要为终端用户生成短期有效的 R2 S3 Presigned GET URL 以实现零 Worker 字节代理直连下载。

在 Phase 1 源码审计中，我们对比了三种主流开源方案：
1. **`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`**（`CloudPaste`、`CloudFlare-ImgBed` 采用）：体积高达数百 KB，拖慢 Worker 冷启动，且在 Worker 内连自身 R2 仍走公网 S3 HTTP 回环。
2. **仅使用 Worker 原生 `R2Bucket` 绑定**（`R2-Explorer`、`PocketChest` 采用）：原生 `R2Bucket` API 读写删极快，但 **Cloudflare 原生 `R2Bucket` 绑定对象不提供生成 S3 Presigned URL 的方法**，导致这两个项目被迫用 Worker 代理所有下载字节流。
3. **纯 `aws4fetch`**（`r2-web`、`FlareDrive` 辅助模块采用）：零依赖、仅 ~5 KB、100% Web Crypto 实现，且内置 Isolate 级 SigV4 派生签名密钥缓存。

## 决策

构建统一的 `StorageAdapter` 接口及其生产实现 `R2StorageAdapter`，采用**双通道协同策略**：
1. **服务端写 / 查头 / 删通道**：优先走 Worker 原生 `env.ARTIFACTS_BUCKET` (`R2Bucket.put / head / delete`)，零外部网络序列化开销，且不占用 S3 公网请求链路。
2. **客户端短期读授权通道**：在服务端内存中使用 `aws4fetch` (`AwsClient`) 对私有 Bucket 域名 `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com/<R2_BUCKET_NAME>/<objectKey>` 执行纯本地 HMAC-SHA256 计算（`signQuery: true`），显式注入 `X-Amz-Expires` (`60..300s`)、`response-content-disposition` (RFC 5987) 与 `response-content-type`。

## 后果与收益

- **正面收益**：Worker 打包体积保持极致轻量（`hono` + `aws4fetch` 合计不足 25 KB）；每次签发 Presigned URL 仅是一次本地 Web Crypto HMAC 运算（命中 `AwsClient.cache` 后 < 0.2 ms，零外部网络 I/O）；用于签名的 R2 S3 API Token 可严格遵循最小权限原则，仅授予该私有 Bucket 的 **Object Read-Only** 权限！
- **注意事项**：部署时除绑定 `ARTIFACTS_BUCKET` 外，需配置一组只读 R2 S3 凭证 Secret (`R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`)，并强制在 `aws.sign()` 前设置 `url.searchParams.set('X-Amz-Expires', ...)` 以规避 `aws4fetch` 默认 86400 秒陷阱。
