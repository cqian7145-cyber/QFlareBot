# Xiaoman Delivery Engine V1.0 — 私有 R2 存储与适配器设计规范

## 1. 私有存储安全基线

1. **Bucket 访问策略**：使用专用私有 R2 Bucket（绑定名 `ARTIFACTS_BUCKET`），**严禁开启 `*.r2.dev` 公共子域**，**严禁配置无鉴权的静态 Custom Domain 直通 R2**。
2. **双通道访问架构**：
   - **服务端内部通道（写 / 元数据探测 / 物理删除）**：直接调用 Cloudflare Worker 原生 `env.ARTIFACTS_BUCKET` (`R2Bucket`) 接口，走 Cloudflare 内部骨干网，免除公网 S3 HTTP 往返与签名开销。
   - **客户端下载授权通道（读直连）**：服务端使用 `aws4fetch` 基于专用最小权限 R2 S3 API Token（仅授予该 Bucket 的 `Object Read` 权限！）在内存中纯计算生成 `60–300` 秒有效期的 S3 Presigned GET URL，通过 `HTTP 302` 下发给终端浏览器直连下载。

---

## 2. 物理对象命名与多业务域隔离

为彻底防止**文件名冲突、路径穿越注入 (`../`)、URL 穷举猜测以及不同用户同名文件相互覆盖**，系统严格解耦业务文件名 (`artifacts.filename`) 与底层 R2 对象键 (`storage_objects.object_key`)：

```text
Private R2 Bucket (xiaoman-artifacts-private)
└── artifacts/
    ├── generated/       # Agent / Artifact Engine 自动生成的正式交付文件 (7 天保留)
    │   └── 2026/
    │       └── 12/
    │           └── f47ac10b-58cc-4372-a567-0e02b2c3d479
    ├── user-uploads/    # 用户上传供分析/转换的源资料文件
    │   └── 2026/
    │       └── 12/
    │           └── 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d
    ├── previews/        # PDF 渲染截图、缩略图及转换中间临时文件 (24 小时保留)
    │   └── 2026/
    │       └── 12/
    │           └── 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed
    └── exports/         # 批量打包导出或归档副本文件
        └── 2026/
            └── 12/
                └── 6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b
```

### 命名生成规则
- **路径格式**：`artifacts/{category}/{YYYY}/{MM}/{objectUuid}`
- `category` 枚举严格限定于：`'generated' | 'user-uploads' | 'previews' | 'exports'`；
- `{YYYY}/{MM}` 取 UTC 创建年月，便于按时间前缀巡检与成本核算；
- `{objectUuid}` 使用 `crypto.randomUUID()`（122-bit CSPRNG UUIDv4），**不包含任何原始文件名、扩展名或用户 ID**；
- 原始文件名（如 `AI商业计划书（终版）.docx`）仅保存在 D1 `artifacts.filename` 中，并在签发 Presigned GET URL 时通过受 SigV4 签名保护的 `response-content-disposition` 动态还原。

---

## 3. `StorageAdapter` 统一接口契约

```ts
export type StorageCategory = 'generated' | 'user-uploads' | 'previews' | 'exports';

export interface PutStorageObjectInput {
  readonly category: StorageCategory;
  readonly body: Uint8Array | ArrayBuffer;
  readonly mimeType: string;
  readonly expectedSha256?: string;
  readonly customMetadata?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export interface StoredObjectReceipt {
  readonly objectKey: string;
  readonly bucket: string;
  readonly category: StorageCategory;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly etag: string | null;
}

export interface PresignDownloadInput {
  readonly objectKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly ttlSeconds?: number;       // 强制钳制在 [60, 300]，默认 300
  readonly disposition?: 'attachment' | 'inline';
  readonly now?: Date;
}

export interface PresignedDownloadGrant {
  readonly url: string;
  readonly expiresAt: number;         // Unix ms
  readonly ttlSeconds: number;
}

export interface StorageAdapter {
  putObject(input: PutStorageObjectInput): Promise<StoredObjectReceipt>;
  headObject(objectKey: string): Promise<{ sizeBytes: number; etag: string | null; mimeType: string | null } | null>;
  deleteObject(objectKey: string): Promise<boolean>;
  createPresignedDownloadUrl(input: PresignDownloadInput): Promise<PresignedDownloadGrant>;
}
```

---

## 4. 中文文件名编码与 Range 断点续传协议保障

### 4.1 RFC 5987 / RFC 6266 双段兼容 `Content-Disposition`
针对 Windows QQ 内置浏览器、移动端 WebView、Safari、Chrome 与 Edge 的兼容性差异，`R2StorageAdapter.createPresignedDownloadUrl` 构造如下 `response-content-disposition` 查询参数：
1. 生成 ASCII 安全回退名 `asciiFallback`（将非 ASCII 字符替换为 `_` 并过滤控制字符与双引号，保留扩展名，例如 `AI_____.docx`）；
2. 生成严格 RFC 5987 编码名 `encodedUtf8 = encodeRFC5987ValueChars(filename)`（转义 `' ( ) *`）；
3. 组装：`attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`；
4. 同时写入 `response-content-type=${mimeType}` 与 **`X-Amz-Expires=${clampedTtl}`**（防止 `aws4fetch` 回退到默认 `86400` 秒）。

### 4.2 `Range` 请求与 `206 Partial Content` 验证
由于 `aws4fetch` 在计算 `X-Amz-SignedHeaders` 时排除了 `Range` 与 `User-Agent`（仅签名 `host`），客户端拿到 `302` 后的 R2 Presigned URL 发起：
- `GET <presignedUrl>` → R2 原生返回 `200 OK`、`Accept-Ranges: bytes`、`Content-Length: <total>`；
- `GET <presignedUrl>` + `Range: bytes=0-1048575` → R2 原生返回 `206 Partial Content`、`Content-Range: bytes 0-1048575/<total>`、`Content-Length: 1048576`；
- 畸形或越界 `Range` → R2 原生返回 `416 Range Not Satisfiable`。
