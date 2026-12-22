-- Xiaoman Delivery Engine V1.0 — Rollback Script for 0001_delivery_engine_v1.sql
-- 按外键依赖逆序安全回滚

DROP INDEX IF EXISTS idx_artifact_jobs_artifact;
DROP TABLE IF EXISTS artifact_jobs;

DROP INDEX IF EXISTS idx_download_events_share_created;
DROP INDEX IF EXISTS idx_download_events_file_created;
DROP TABLE IF EXISTS download_events;

DROP INDEX IF EXISTS idx_file_shares_active_expiry;
DROP INDEX IF EXISTS idx_file_shares_file_id;
DROP TABLE IF EXISTS file_shares;

DROP INDEX IF EXISTS idx_artifact_versions_artifact;
DROP TABLE IF EXISTS artifact_versions;

DROP INDEX IF EXISTS idx_artifacts_task;
DROP INDEX IF EXISTS idx_artifacts_format_created;
DROP INDEX IF EXISTS idx_artifacts_status_expires;
DROP INDEX IF EXISTS idx_artifacts_owner_created;
DROP TABLE IF EXISTS artifacts;

DROP INDEX IF EXISTS idx_storage_objects_sha256;
DROP INDEX IF EXISTS idx_storage_objects_cleanup;
DROP TABLE IF EXISTS storage_objects;
