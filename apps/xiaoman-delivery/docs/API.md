# Xiaoman Delivery Engine V1.0 — HTTP API 参考文档

基准地址：`https://download.xizimist.com`

---

## 1. 认证与错误响应规范

- **管理面接口 (`/api/*`，除 `/api/health` 外)**：必须携带请求头 `Authorization: Bearer <TOKEN>`。
  - 使用 `DASHBOARD_ADMIN_TOKEN` 时拥有全局 `admin` 权限（可通过 `?ownerId=` 筛选或跨租户巡检）；
  - 使用 `DELIVERY_API_KEYS` 时拥有 `service` 权限，请求需通过请求体 `ownerId` 或 `X-Owner-Id` 请求头绑定当前操作用户，系统强制执行租户级越权拦截。
- **公开交付入口 (`/s/:token`, `/d/:token`)**：凭 43 位 Base64URL（256-bit 随机熵）分享 Token 访问，无需 Bearer 头，受单 IP 滑窗速率限制保护。
- **统一响应头**：所有接口返回 `X-Request-Id` 追踪号；所有 `/s/:token` 与 `/d/:token` 响应均强制携带 `Cache-Control: private, no-store, no-cache, must-revalidate` 与 `Referrer-Policy: no-referrer`。

**统一错误 JSON 结构**：
```json
{
  "ok": false,
  "code": "FILE_EXPIRED",
  "message": "文件已超过保留有效期，无法签发新的下载授权",
  "requestId": "c81d4e2e-bcf2-11e6-869b-7df92533d2db"
}
```

---

## 2. 管理控制面 API (`/api/*`)

### 2.1 `GET /api/health`
健康检查（免鉴权）。返回 `{ "ok": true, "service": "xiaoman-delivery-engine", "version": "1.0.0", "timestamp": ... }`。

### 2.2 `GET /api/overview`
获取小满文件中心顶部总览指标（可选 `?ownerId=qq:...`）：
```json
{
  "ok": true,
  "overview": {
    "totalFiles": 128,
    "activeFiles": 86,
    "processingFiles": 0,
    "expiredFiles": 40,
    "deletedFiles": 2,
    "activeShares": 64,
    "totalDownloads": 319,
    "totalBytes": 184549376
  }
}
```

### 2.3 `POST /api/files` — 上传文件并登记元数据（可选一步签发分享 Token）

支持三种 `Content-Type`：
1. **`application/json`**（推荐 Agent / 服务端调用）：
   - `ownerId` (`string`, 必填)：归属用户 ID
   - `filename` (`string`, 必填)：原始文件名（支持中文，服务端自动剥离路径穿越字符）
   - `contentBase64` (`string`, 必填)：文件二进制 Base64
   - `sha256` (`string`, 可选)：期望的 64 位十六进制 SHA-256，若与服务端实算不一致立即返回 `422 INTEGRITY_MISMATCH`
   - `format` (`"docx" | "pdf" | "pptx" | "xlsx" | "other"`, 可选)：缺省按扩展名自动识别
   - `category` (`"generated" | "user-uploads" | "previews" | "exports"`, 默认 `"generated"`)：`generated` 默认保留 7 天，`previews` 默认保留 24 小时
   - `conversationId` / `taskId` / `sourceChannel` (`"qq_c2c" | "qq_group" | "dashboard" | "api"`)
   - `autoCreateShare` (`boolean | { ttlSeconds?: number, maxDownloads?: number | null }`)：传对象或 `true` 时同步创建首条分享链接
2. **`multipart/form-data`**（推荐 Dashboard 网页上传）：包含 `file` 文件流字段与 `metadata` JSON 字符串字段。
3. **`application/octet-stream`**（推荐大文件免 Base64 膨胀直传）：配合请求头 `X-Owner-Id`、`X-File-Name`（`encodeURIComponent` 编码）、`X-Content-Sha256`、`X-Storage-Category`、`X-Auto-Share`。

### 2.4 `GET /api/files` — 多维检索与分页列表
支持查询参数：`ownerId`、`status` (`active | sharing | processing | expired | deleted`)、`format` (`docx | pdf | pptx | xlsx | other`)、`sourceChannel`、`taskId`、`search`（模糊匹配文件名/ID/SHA-256/任务ID）、`minSize`、`maxSize`、`createdAfter`、`createdBefore`、`sortBy` (`created_at | size_bytes | expires_at`)、`sortOrder` (`asc | desc`)、`limit` (1–100)、`offset`。

### 2.5 `GET /api/files/:id` — 查询单文件完整详情
返回 `{ ok: true, file, versions, shares, events }`，包含完整版本修订链、脱敏分享记录（仅含 `tokenPrefix`，无明文 Token）及最近 50 条下载访问审计流水。

### 2.6 `PATCH /api/files/:id` — 管理文件保留有效期
请求体：`{ "extendSeconds": 86400 }` 或 `{ "expiresAt": 1798723200000 }`。

### 2.7 `POST /api/files/:id/versions` — 上传文件新版本
请求体：`{ "contentBase64": "...", "sha256": "...", "changeSummary": "修订第二章表格" }`。自动递增 `currentVersion` 并向 `artifact_versions` 写入历史快照。

### 2.8 `DELETE /api/files/:id` — 删除文件并级联撤销全部关联分享
校验归属权限后将 `artifacts.status` 置为 `deleted`、立即撤销该文件下所有未撤销的 `file_shares`，并同步删除私有 R2 对象（若遇瞬时网络异常自动进入退避重试队列）。

### 2.9 `POST /api/files/:id/shares` — 创建或重新生成分享 Token
请求体：`{ "ttlSeconds": 86400, "maxDownloads": 10, "revokeExisting": false }`。
- 若文件已过期或已删除，返回 `410 FILE_EXPIRED` / `FILE_DELETED`；
- 新签发的分享链接有效期不会延长文件原本的 7 天 `expiresAt`。

### 2.10 `GET /api/shares/:token` — 按 Token 查询分享状态
返回当前分享可用状态 (`state`)、已下载次数与剩余额度（不消耗下载次数）。

### 2.11 `POST /api/shares/:token/revoke` 与 `POST /api/shares/id/:shareId/revoke`
立即撤销单条分享链接（前者供持有 Token 的调用方使用，后者供 File Center Dashboard 直接按 `shareId` 撤销）。撤销单条分享**不会删除**底层原始文件。

### 2.12 `POST /api/maintenance/cleanup`
管理员手动触发一次过期状态同步与 R2 物理垃圾回收，返回 `CleanupRunReport`。

---

## 3. 用户公开交付入口 (`/s/:token` & `/d/:token`)

| 方法与路径 | 行为说明 | 消耗 `download_count` |
| --- | --- | --- |
| `GET /s/:token` | 返回响应式中文下载详情页（带 OpenGraph 预览标签、文件名、大小、SHA-256、有效期与下载按钮）；当请求头带 `Accept: application/json` 时返回 JSON | **0 次**（彻底免疫 QQ 链接预览扫描） |
| `HEAD /s/:token` | 探测分享页可用状态 | **0 次** |
| `HEAD /d/:token` | 返回 `Content-Type`、`Content-Length`、`Accept-Ranges: bytes` 与 RFC 5987 `Content-Disposition` | **0 次** |
| `GET /d/:token` | D1 单条原子条件 SQL 递增 `download_count + 1` → 写入 `grant_issued` 审计日志 → 返回 **`HTTP 302 Found`** 跳转至 `60–300` 秒有效期的 R2 S3 Presigned GET URL（客户端直连 R2，原生支持 `Range: bytes=...` → `206 Partial Content` 断点续传） | **+1 次** |
