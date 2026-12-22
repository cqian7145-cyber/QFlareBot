-- Xiaoman Delivery Engine V1.0 — Initial Schema Migration (0001)
-- 六表正交解耦设计：storage_objects, artifacts, artifact_versions, file_shares, download_events, artifact_jobs

-- 1. R2 物理对象映射与容错清理状态机表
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

-- 3. 文件多版本历史表
CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  change_summary TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (artifact_id, version),
  FOREIGN KEY (artifact_id) REFERENCES artifacts(id),
  FOREIGN KEY (storage_key) REFERENCES storage_objects(object_key)
);

CREATE INDEX IF NOT EXISTS idx_artifact_versions_artifact
  ON artifact_versions(artifact_id, version DESC);

-- 4. 文件分享 Token 表（仅保存 Token 的 SHA-256 哈希，永不落盘明文 Token）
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

-- 5. 下载授权与访问安全审计表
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

-- 6. 交付入库与生命周期维护任务记录表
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
