# Xiaoman Delivery Engine V1.0 — Worker API 接口契约规范

## 1. 接口分区与鉴权模型

为严格隔离**内部管理控制面**与**普通下载用户访问面**，Download Worker (`download.xizimist.com`) 划分为三大路由分区：

| 路由分区 | 路径前缀 | 调用方 | 鉴权方式 |
| --- | --- | --- | --- |
| **管理控制面 API** | `/api/*` | Artifact Engine 交付客户端、File Center Dashboard | `Authorization: Bearer <DELIVERY_API_KEY 或 DASHBOARD_ADMIN_TOKEN>`（常量时间 SHA-256 比对）+ `X-Owner-Id` 租户权限校验 |
| **用户公开交付面** | `/s/:token`, `/d/:token` | QQ 用户浏览器、Windows QQ、手机 QQ、预览扫描器 | 256-bit 分享 Token（D1 SHA-256 哈希核验 + IP 滑窗限流） |
| **管理控制台 UI** | `/dashboard`, `/` | 管理员桌面端 / 移动端浏览器 | 页面静态骨架加载后，API 请求携带管理员 Bearer Token 鉴权 |

---

## 2. 接口清单总览

| HTTP 方法 | 路径 | 职责说明 | 是否消耗 `download_count` |
| --- | --- | --- | --- |
| `GET` | `/api/health` | 服务健康探测 | 否 |
| `GET` | `/api/overview` | File Center 顶部指标统计（全部/有效/处理中/已过期/已删除/活跃分享） | 否 |
| `POST` | `/api/files` | 上传文件至私有 R2 并在 D1 登记元数据（支持 `multipart/form-data`、二进制流或 JSON Base64，可选一步签发初始分享链接） | 否 |
| `GET` | `/api/files` | 分页检索与多维筛选文件列表（类型、状态、时间、大小、任务 ID、来源、关键词） | 否 |
| `GET` | `/api/files/:id` | 查询单文件详情（含版本链 `versions`、分享列表 `shares`、下载审计 `events`） | 否 |
| `PATCH` | `/api/files/:id` | 管理文件状态或调整有效期（需显式管理员权限） | 否 |
| `DELETE` | `/api/files/:id` | 删除/撤销文件（级联撤销所有关联 `file_shares` 并物理删除 R2 对象） | 否 |
| `POST` | `/api/files/:id/versions` | 为已有文件上传新版本（递增 `current_version` 并写入 `artifact_versions`） | 否 |
| `POST` | `/api/files/:id/shares` | 为指定有效文件创建新的 256-bit 分享 Token（支持自定义 TTL 与 `maxDownloads`） | 否 |
| `GET` | `/api/shares/:token` | 通过明文 Token 查询脱敏后的分享元数据与剩余可用状态 | 否 |
| `POST` | `/api/shares/:token/revoke` | 按明文 Token 立即撤销分享链接 | 否 |
| `POST` | `/api/shares/id/:shareId/revoke` | Dashboard 按 `shareId` 立即撤销分享链接（无需持有明文 Token！） | 否 |
| `POST` | `/api/maintenance/cleanup` | 手动触发一次过期文件与待重试存储对象回收（仅供管理员/测试验收调用） | 否 |
| `GET` / `HEAD` | `/s/:token` | **公开下载详情页**（展示文件名、格式、大小、SHA-256、有效期与下载按钮；支持 `Accept: application/json`） | **绝不消耗** |
| `HEAD` | `/d/:token` | **下载探测端点**（返回 `Content-Type`、`Content-Length`、RFC 5987 `Content-Disposition`） | **绝不消耗** |
| `GET` | `/d/:token` | **授权下载端点**（原子递增 `download_count`、记审计日志、`302` 重定向至 60–300s R2 Presigned GET URL） | **消耗 1 次** |

---

## 3. 核心接口请求与响应 Schema

### 3.1 `POST /api/files` — 登记并上传交付文件

支持两种高效载荷格式：
1. **JSON 模式 (`application/json`)**：适合 Worker-to-Worker 内部调用（含 Base64 内容与显式 `sha256` 校验）：
```json
{
  "ownerId": "qq:296440001",
  "filename": "AI创业商业计划书.docx",
  "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "format": "docx",
  "category": "generated",
  "contentBase64": "UEsDBBQAAAAIA...",
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "conversationId": "conv_9da21e",
  "taskId": "task_bp_01",
  "sourceChannel": "qq_c2c",
  "ttlSeconds": 604800,
  "autoCreateShare": {
    "ttlSeconds": 86400,
    "maxDownloads": 20
  }
}
```
2. **Multipart / Raw Binary 模式**：`multipart/form-data`（字段 `file` + `metadata` JSON）或 `application/octet-stream`（配合 `X-Owner-Id`、`X-File-Name` URL 编码头、`X-Content-Sha256` 头），支持大文件免 Base64 膨胀直传。

**成功响应 (`201 Created`)**：
```json
{
  "ok": true,
  "requestId": "6f9d2a11-...",
  "file": {
    "id": "fil_01J...",
    "ownerId": "qq:296440001",
    "filename": "AI创业商业计划书.docx",
    "format": "docx",
    "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "sizeBytes": 2481920,
    "sha256": "e3b0c442...",
    "storageKey": "artifacts/generated/2026/12/f47ac10b-...",
    "currentVersion": 1,
    "status": "active",
    "createdAt": 1798032000000,
    "expiresAt": 1798636800000
  },
  "share": {
    "id": "shr_01J...",
    "token": "8fK9aB2x...43chars...",
    "tokenPrefix": "8fK9aB",
    "sharePageUrl": "https://download.xizimist.com/s/8fK9aB2x...43chars...",
    "directDownloadUrl": "https://download.xizimist.com/d/8fK9aB2x...43chars...",
    "expiresAt": 1798118400000,
    "maxDownloads": 20,
    "downloadCount": 0
  }
}
```

### 3.2 `POST /api/files/:id/shares` — 创建或重新生成分享 Token

**请求体**：
```json
{
  "ttlSeconds": 86400,
  "maxDownloads": 10,
  "revokeExisting": false
}
```
- **核心业务规则校验**：
  - 若目标文件 `status !== 'active'` 或 `now >= file.expires_at` 或 `file.deleted_at !== null`，立即拒绝并返回 `410 Gone` (`FILE_EXPIRED` / `FILE_DELETED`)——**过期或已删文件严禁签发新下载授权**；
  - 新生成的分享链接默认有效期 24 小时 (`86400s`)，**绝不延长底层文件自身的 7 天 `file.expires_at`**。

### 3.3 `GET /d/:token` — 授权验证与 `HTTP 302` 跳转响应头规范

**成功授权响应 (`302 Found`)**：
```http
HTTP/1.1 302 Found
Location: https://<account>.r2.cloudflarestorage.com/<bucket>/artifacts/generated/2026/12/<uuid>?response-content-disposition=attachment%3B...&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=300&...
Cache-Control: private, no-store, no-cache, must-revalidate
Pragma: no-cache
Referrer-Policy: no-referrer
X-Robots-Tag: noindex, nofollow, noarchive
X-Content-Type-Options: nosniff
X-Request-Id: <uuid>
```

### 3.4 统一错误码语义

| HTTP 状态码 | 错误码 `code` | 触发场景与 `/s/:token` 浏览器端提示文案 |
| --- | --- | --- |
| `401` | `UNAUTHORIZED` | `/api/*` 缺少或提供了无效的 Bearer 管理密钥 |
| `403` | `FORBIDDEN_OWNER` | 用户 A 试图查询、分享或删除用户 B 的文件 |
| `403` | `DOWNLOAD_LIMIT_REACHED` | 下载次数已达上限（提示：“该分享链接下载次数已达上限，请联系小满重新生成分享链接”） |
| `404` | `SHARE_NOT_FOUND` / `FILE_NOT_FOUND` | Token 格式非法或不存在（提示：“未找到对应的分享文件，请确认链接是否完整”） |
| `410` | `SHARE_EXPIRED` | 分享链接已超过 24h 有效期（提示：“该分享链接已过期，若文件仍在 7 天保留期内可重新生成链接”） |
| `410` | `SHARE_REVOKED` | 分享已被主动撤销（提示：“该分享链接已被创建者撤销，无法继续下载”） |
| `410` | `FILE_EXPIRED` / `FILE_DELETED` | 底层文件已满 7 天自动清理或已被删除（提示：“原始文件已过期清理或已被删除”） |
| `429` | `RATE_LIMITED` | 单 IP 触发高频限流保护 |
