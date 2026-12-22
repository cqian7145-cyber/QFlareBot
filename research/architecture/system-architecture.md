# Xiaoman Delivery Engine V1.0 — 系统总体架构规范

## 1. 架构定位与核心设计目标

**Xiaoman Delivery Engine V1.0** 是小满个人 Agent 平台独立的文件资产托管、安全授权分享、多渠道下载交付与全生命周期治理基础设施。其设计严格遵循以下五大铁律：

1. **彻底解耦**：Delivery Engine 作为独立 Cloudflare Worker (`apps/xiaoman-delivery`，绑定自定义域名 `download.xizimist.com`) 运行，不依赖也不读取 QFlareBot Agent Runtime、Skills Engine、Memory Engine 或会话内部状态。
2. **默认全私有**：Cloudflare R2 存储桶完全私有（关闭 `r2.dev` 与静态公开绑定），任何字节读取均须通过短期受控签名。
3. **控制面与数据面分离**：Worker 仅负责毫秒级的 Token 验证、D1 原子计数、审计记录与 `HTTP 302` 重定向签发；大文件二进制流量由客户端直连 R2 S3 边缘网关传输，**不经过 Worker 内存或流代理**。
4. **防预览误伤**：区分展示入口 `GET /s/:token`（零次数消耗，免疫 QQ/微信/Telegram 链接预览机器人）与授权下载入口 `GET /d/:token`（原子扣减 `download_count`）。
5. **三层独立生命周期**：文件实体保留期（7 天）、分享链接有效期（默认 24 小时）、R2 预签名下载授权有效期（60–300 秒，默认 300 秒）三者严格正交解耦。

---

## 2. 系统全局拓扑与调用关系

```mermaid
flowchart TD
    subgraph Channels["多交互渠道层"]
        QQUser["QQ 用户 (Windows QQ / 手机 QQ)"]
        WebAdmin["小满文件中心 (XIAOMAN FILE CENTER)"]
        FutureChannels["未来渠道 (Telegram / Web Chat / Desktop)"]
    end

    subgraph AgentLayer["QFlareBot · Agent 生产层 (解耦外部调用方)"]
        QQBot["QQ Bot 接入层"]
        AgentRuntime["Agent Runtime & Skills Engine"]
        ArtifactEngine["Artifact Engine V1.0<br/>(DOCX / PDF / PPTX / XLSX 生成与质检)"]
        DeliveryClient["XiaomanDeliveryClient<br/>(薄 HTTP / Service 交付客户端)"]
    end

    subgraph DeliveryLayer["Xiaoman Delivery Engine V1.0 (独立 Worker: download.xizimist.com)"]
        HonoApp["Hono Router & Redacted Audit Middleware"]
        AdminAPI["管理面 API (/api/files, /api/shares)"]
        PublicEntry["公开交付面 (/s/:token 详情页, /d/:token 授权口)"]
        DashboardUI["响应式 File Center UI (/dashboard)"]
        TokenSvc["TokenService (256-bit CSPRNG + SHA-256)"]
        ShareSvc["ShareService (D1 原子条件计数 + 撤销)"]
        StorageAdapter["R2StorageAdapter (R2Bucket 绑定 + aws4fetch SigV4)"]
        ExpirySvc["ExpirationService (Cron */15 * * * * 退避清理)"]
    end

    subgraph InfraLayer["Cloudflare 基础设施层"]
        D1[("Cloudflare D1 (DELIVERY_DB)<br/>6 张解耦元数据与审计表")]
        R2[("Cloudflare R2 (私有 ARTIFACTS_BUCKET)<br/>artifacts/{category}/{YYYY}/{MM}/{uuid}")]
    end

    QQUser <-->|"1. 自然语言指令 / 7. 接收 /s/:token 链接"| QQBot
    QQBot --> AgentRuntime --> ArtifactEngine --> DeliveryClient
    FutureChannels -.-> DeliveryClient
    DeliveryClient -->|"2. POST /api/files + POST /api/files/:id/shares (Bearer 鉴权)"| AdminAPI
    WebAdmin <-->|"文件资产检索 / 重签发 / 撤销 / 删除 / 审计"| DashboardUI
    DashboardUI --> AdminAPI

    HonoApp --> AdminAPI
    HonoApp --> PublicEntry
    HonoApp --> DashboardUI

    AdminAPI --> ShareSvc
    AdminAPI --> StorageAdapter
    PublicEntry --> TokenSvc --> ShareSvc --> D1
    StorageAdapter -->|"写/删/Head (原生绑定)"| R2
    StorageAdapter -.->|"本地计算 60-300s SigV4 URL"| PublicEntry
    ExpirySvc --> D1
    ExpirySvc --> R2

    QQUser -->|"8a. 打开详情页 GET /s/:token (0 消耗)"| PublicEntry
    QQUser -->|"8b. 点击下载 GET /d/:token"| PublicEntry
    PublicEntry -->|"9. HTTP 302 Redirect (短期 Presigned GET URL)"| QQUser
    QQUser -->|"10. 直连下载 + Range 206 断点续传 (零 Worker 代理)"| R2
```

---

## 3. 子系统职责边界矩阵

| 子系统 | 核心职责（负责什么） | 明确边界（不负责什么） |
| --- | --- | --- |
| **Agent Runtime** | 理解用户意图、检索 Skills、多步任务规划 | 不直接读写交付 R2 字节、不维护分享 Token |
| **Artifact Engine** | 创建/编辑/校验 DOCX、PDF、PPTX、XLSX 二进制内容 | 不处理下载鉴权、不暴露任何公开 URL |
| **Storage Adapter** | 私有 R2 上传/物理删除、SHA-256 完整性校验、短期 SigV4 URL 本地签发 | 不处理用户对话、不感知业务层分享次数规则 |
| **Delivery Engine Core** | 256-bit Token 签发、SHA-256 哈希核验、原子次数扣减、撤销、审计、Cron 过期回收 | 不生成或修改 Office/PDF 文件内容 |
| **File Center Dashboard** | 文件全生命周期可视化检索、分享管控、撤销/删除、版本与 SHA-256 核查 | 不介入 Agent 推理循环 |
| **Cloudflare D1** | 强结构化存储文件元数据、对象映射、分享哈希、版本链与下载授权审计 | 严禁存入文件二进制内容 |
| **Cloudflare R2** | 持久化私有原始文件字节流并原生响应 S3 `GET` / `Range 206` | 不承担多用户业务权限判断 |

---

## 4. 关键交互时序图（QQ 交付至浏览器/客户端下载全闭环）

```mermaid
sequenceDiagram
    autonumber
    actor User as QQ 用户
    participant Bot as QFlareBot / Artifact Engine
    participant API as Delivery Worker (/api/*)
    participant D1 as Cloudflare D1
    participant R2 as Private Cloudflare R2
    participant Pub as Delivery Worker (/s & /d)
    participant Scanner as QQ 链接安全扫描器

    User->>Bot: "小满，帮我生成一份 AI 商业计划书 Word"
    Bot->>Bot: 生成 DOCX + 质量检查 + 计算 SHA-256
    Bot->>API: POST /api/files (bytes, filename, ownerId, sha256)
    API->>API: 校验 SHA-256，生成随机 Key: artifacts/generated/2026/12/{uuid}
    API->>R2: env.ARTIFACTS_BUCKET.put(storageKey, bytes)
    API->>D1: 写入 storage_objects + artifacts (expires_at = +7d) + artifact_versions (v1)
    API-->>Bot: 201 Created { fileId, sha256, expiresAt }
    Bot->>API: POST /api/files/{fileId}/shares (expiresIn=86400, maxDownloads=10)
    API->>API: CSPRNG 生成 256-bit token，计算 tokenHash = SHA-256(token)
    API->>D1: INSERT INTO file_shares (token_hash, expires_at=+24h, max_downloads=10)
    API-->>Bot: 201 Created { shareId, shareUrl: "https://download.xizimist.com/s/{token}" }
    Bot-->>User: QQ 消息返回下载卡片与入口 /s/{token}

    Scanner->>Pub: GET /s/{token} 或 HEAD /d/{token} (链接预览探测)
    Pub->>D1: 按 SHA-256(token) 查询状态，记录 page_view / head_probe
    Pub-->>Scanner: 200 OK (文件标题/大小卡片，download_count 保持 0!)

    User->>Pub: 浏览器/QQ 内打开 /s/{token} 并点击“立即下载” -> GET /d/{token}
    Pub->>D1: 原子 UPDATE file_shares SET download_count = download_count + 1 WHERE ...
    Pub->>D1: INSERT INTO download_events (event_type = 'grant_issued')
    Pub->>Pub: aws4fetch 本地签发 300s R2 Presigned GET URL (含 RFC 5987 中文文件名)
    Pub-->>User: HTTP 302 Found (Cache-Control: private, no-store)
    User->>R2: GET Presigned URL (支持 Range: bytes=... -> 206 Partial Content)
    R2-->>User: 高速直传文件字节流
```
