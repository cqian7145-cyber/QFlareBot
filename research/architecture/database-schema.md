# Xiaoman Delivery Engine V1.0 — Cloudflare D1 数据库设计规范

## 1. 设计原则与表职责拆分

遵循“单一职责、物理与逻辑解耦、审计可追溯、迁移可回滚”原则，严禁像 `CloudFlare-ImgBed` 那样将核心字段塞入无模式 JSON，也严禁像 `CloudPaste` 那样把“文件资产”与“分享链接”耦合在同一张表中。Delivery Engine 建立 **6 张正交核心数据表**：

| 表名 | 核心职责 | 生命周期策略 |
| --- | --- | --- |
| `storage_objects` | 物理 R2 对象映射、分类前缀、SHA-256、物理清理重试状态机 | R2 对象删除后标记 `cleanup_status = 'deleted'` 保留映射审计 |
| `artifacts` | 业务文件资产主表（归属人、业务文件名、格式、7 天到期时间、当前状态） | 过期或删除后软状态流转 (`expired` / `deleted`)，保留审计元数据 |
| `artifact_versions` | 文件多版本演进历史链（每次创建或编辑修订保留独立物理对象与校验和） | 随所属 `artifact` 生命周期统一治理 |
| `file_shares` | 分享授权 Token 表（仅存 `token_hash`、独立过期时间、最大下载次数、撤销时间） | 分享过期或撤销绝不删除所属 `artifacts` |
| `download_events` | 下载访问与安全拒绝全量审计流水（详情浏览、HEAD 探测、授权签发、拒绝原因） | 追加写审计日志（IP 哈希脱敏） |
| `artifact_jobs` | 交付入库、重新签发、批量生命周期清理等任务执行记录 | 记录任务耗时与失败堆栈，支撑监控与排障 |

---

## 2. 实体关系图（ER Diagram）

```mermaid
erDiagram
    storage_objects ||--o{ artifacts : "storage_key"
    storage_objects ||--o{ artifact_versions : "storage_key"
    artifacts ||--o{ artifact_versions : "artifact_id"
    artifacts ||--o{ file_shares : "file_id"
    artifacts ||--o{ download_events : "file_id"
    file_shares ||--o{ download_events : "share_id"
    artifacts ||--o{ artifact_jobs : "artifact_id"

    storage_objects {
        TEXT object_key PK "artifacts/{category}/{YYYY}/{MM}/{uuid}"
        TEXT bucket
        TEXT category "generated | user-uploads | previews | exports"
        INTEGER size_bytes
        TEXT sha256
        TEXT mime_type
        TEXT r2_etag
        INTEGER ref_count
        TEXT cleanup_status "active | pending_delete | retry_wait | deleted"
        INTEGER cleanup_attempts
        INTEGER next_retry_at
        TEXT last_cleanup_error
        INTEGER created_at
        INTEGER deleted_at
    }

    artifacts {
        TEXT id PK
        TEXT owner_id
        TEXT conversation_id
        TEXT task_id
        TEXT source_channel "qq_c2c | qq_group | dashboard | api"
        TEXT filename
        TEXT format "docx | pdf | pptx | xlsx | other"
        TEXT mime_type
        INTEGER size_bytes
        TEXT sha256
        TEXT storage_key UK
        INTEGER current_version
        TEXT status "processing | active | expired | deleted"
        INTEGER created_at
        INTEGER updated_at
        INTEGER expires_at
        INTEGER deleted_at
    }

    artifact_versions {
        TEXT id PK
        TEXT artifact_id FK
        INTEGER version
        TEXT storage_key FK
        INTEGER size_bytes
        TEXT sha256
        TEXT change_summary
        INTEGER created_at
    }

    file_shares {
        TEXT id PK
        TEXT file_id FK
        TEXT owner_id
        TEXT token_hash UK "64-char hex SHA-256"
        TEXT token_prefix "first 6 chars hint"
        INTEGER expires_at
        INTEGER max_downloads
        INTEGER download_count
        INTEGER revoked_at
        TEXT revoke_reason
        INTEGER last_accessed_at
        INTEGER created_at
        INTEGER updated_at
    }

    download_events {
        TEXT id PK
        TEXT share_id
        TEXT file_id
        TEXT event_type
        TEXT ip_hash
        TEXT user_agent
        TEXT client_hint
        INTEGER http_status
        TEXT detail
        INTEGER created_at
    }

    artifact_jobs {
        TEXT id PK
        TEXT owner_id
        TEXT artifact_id
        TEXT operation
        TEXT status
        TEXT error_message
        TEXT metrics_json
        INTEGER started_at
        INTEGER completed_at
    }
```

---

## 3. 核心 DDL 与高性能索引设计

所有时间戳统一采用 **Unix 毫秒级整数 (`INTEGER`)**，彻底规避 SQLite `DATETIME` 字符串时区不一致与字典序比较陷阱。

```sql
-- 1. R2 物理对象映射表
CREATE TABLE IF NOT EXISTS storage_objects (
  object_key TEXT PRIMARY KEY,
  bucket TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('generated', 'user-uploads', 'previews', 'exports')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  r2_etag TEXT,
  ref_count INTEGER NOT NULL DEFAULT 1,
  cleanup_status TEXT NOT NULL DEFAULT 'active' CHECK (cleanup_status IN ('active', 'pending_delete', 'retry_wait', 'deleted')),
  cleanup_attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_cleanup_error TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_storage_objects_cleanup
  ON storage_objects(cleanup_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_storage_objects_sha256
  ON storage_objects(sha256);

-- 2. 文件资产主表
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  conversation_id TEXT,
  task_id TEXT,
  source_channel TEXT NOT NULL DEFAULT 'api',
  filename TEXT NOT NULL,
  format TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  current_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('processing', 'active', 'expired', 'deleted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER,
  FOREIGN KEY (storage_key) REFERENCES storage_objects(object_key)
);

CREATE INDEX IF NOT EXISTS idx_artifacts_owner_created
  ON artifacts(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_status_expires
  ON artifacts(status, expires_at ASC);
CREATE INDEX IF NOT EXISTS idx_artifacts_format_created
  ON artifacts(format, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_task
  ON artifacts(task_id);

-- 3. 文件版本表
CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  change_summary TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (artifact_id, version),
  FOREIGN KEY (artifact_id) REFERENCES artifacts(id),
  FOREIGN KEY (storage_key) REFERENCES storage_objects(object_key)
);

-- 4. 分享授权 Token 表
CREATE TABLE IF NOT EXISTS file_shares (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  max_downloads INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  revoke_reason TEXT,
  last_accessed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (file_id) REFERENCES artifacts(id)
);

CREATE INDEX IF NOT EXISTS idx_file_shares_file_id
  ON file_shares(file_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_file_shares_active_expiry
  ON file_shares(revoked_at, expires_at);

-- 5. 下载授权与拦截审计流水表
CREATE TABLE IF NOT EXISTS download_events (
  id TEXT PRIMARY KEY,
  share_id TEXT,
  file_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'page_view',
    'head_probe',
    'grant_issued',
    'denied_not_found',
    'denied_expired',
    'denied_revoked',
    'denied_limit',
    'denied_file_unavailable',
    'denied_rate_limit'
  )),
  ip_hash TEXT NOT NULL,
  user_agent TEXT,
  client_hint TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_download_events_file_created
  ON download_events(file_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_download_events_share_created
  ON download_events(share_id, created_at DESC);

-- 6. 交付与维护任务记录表
CREATE TABLE IF NOT EXISTS artifact_jobs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  artifact_id TEXT,
  operation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  error_message TEXT,
  metrics_json TEXT,
  started_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_artifact_jobs_artifact
  ON artifact_jobs(artifact_id, started_at DESC);
```

---

## 4. R2 与 D1 跨服务一致性与补偿设计

由于 Cloudflare R2 与 D1 之间不存在原生分布式两阶段提交（2PC），系统按以下顺序确保强最终一致：
1. **上传登记流程**：先写入 `R2.putObject(objectKey, bytes)`，确认写入成功并校验字节长度后，使用 `D1.batch([...])` 在同一 SQLite 事务内原子写入 `storage_objects`、`artifacts`、`artifact_versions` 与 `artifact_jobs`；若 `D1.batch` 抛出异常，立即在 `catch` 补偿调用 `R2.deleteObject(objectKey)`，消除孤儿 R2 对象。
2. **删除/过期清理流程**：先在 D1 标记状态或定位待删 `object_key`，接着调用 `R2.deleteObject(objectKey)`；只有当 R2 返回成功（R2 对不存在的 Key 执行 `delete` 天然幂等）时，才将 `storage_objects.cleanup_status` 更新为 `'deleted'`；若 R2 网络超时或失败，则递增 `cleanup_attempts` 并推进 `next_retry_at`，交由下一轮 Cron 自动补偿重试。
