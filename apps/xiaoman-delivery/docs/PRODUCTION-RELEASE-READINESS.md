# Xiaoman Delivery Engine — Production Release Readiness

**Status: HOLD — audit completed, release gates remain.**  
This document is a production-readiness record only. It does not authorize or perform a Production deployment.

## 1. Audited Cloudflare resources

| Resource | Production | Preview |
|---|---|---|
| Worker | `xiaoman-delivery-engine` | `xiaoman-delivery-preview` |
| D1 | `xiaoman-delivery-db` (`1c973993-c4b1-4b10-a75a-619052919b7d`) | `xiaoman-delivery-preview` |
| R2 | `xiaoman-artifacts-private` | `xiaoman-artifacts-preview` |
| Region | APAC | APAC |

Production D1 currently has the six expected business tables and one migration ledger entry:
- `0001_delivery_engine_v1.sql`
- Observed row counts at audit time: storage_objects 1; artifacts 1; artifact_versions 1; file_shares 3; download_events 22; artifact_jobs 1.

The production bucket is private by design in Wrangler configuration. Confirm its public r2.dev domain and custom-domain exposure remain disabled immediately before release.

## 2. Secret inventory (names only; values were not read)

Production Worker has bindings:
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_ACCOUNT_ID`
- `R2_BUCKET_NAME`
- `DELIVERY_API_KEYS`
- `DASHBOARD_ADMIN_TOKEN`
- `AUDIT_IP_SALT`

Preview Worker has the five application secrets used by the Preview workflow; account and bucket identifiers are non-secret Wrangler vars there.

**Not yet proven:** Cloudflare does not return secret values for audit. Presence does not prove that the production S3 key is distinct from Preview or scoped to the production bucket. An owner must verify the key's bucket scope in the R2 API token dashboard without exposing the secret, and confirm key separation.

## 3. D1 backup and rollback runbook

Before any Production migration or code deployment:

1. Freeze schema-changing writes/deployments for the release window.
2. Record the current D1 time-travel bookmark for `xiaoman-delivery-db`.
3. Start a full D1 SQL export using Cloudflare's D1 Export API (`output_format: polling`, default D1 compatibility, include schema and data). Poll to completion; securely download the signed export URL.
4. Store the dump in an encrypted, access-restricted backup location outside the production database and record SHA-256, export timestamp, database UUID and migration ledger.
5. Restore the dump into a separate temporary D1 database and run integrity checks plus row-count/schema comparisons. Do not treat an untested dump as a backup.
6. For a failed additive migration, stop traffic/writes and use a forward-fix migration where possible. Use the recorded D1 time-travel bookmark only after assessing data-loss impact; restoration rewinds data and must be an explicitly approved recovery action.
7. Keep the previous Worker deployment/version available for code rollback. Worker rollback does not reverse D1 schema changes; database rollback is a separate operation.

No Production backup or restore was executed during this audit.

## 4. SigV4 implementation parity

Production and Preview use the same repository source at the audited `main` revision. The shared `R2StorageAdapter`:
- Uses `aws4fetch` with service `s3` and region `auto`.
- Pre-populates `X-Amz-Expires` before signing, clamped to 60–300 seconds.
- Encodes S3 key path segments independently.
- Generates RFC 5987 UTF-8 `filename*` and ASCII fallback.
- Uses the same signing method for both environments.

Preview passed a real R2 test: upload, SigV4 URL (300 seconds), Chinese filename, full GET 200, SHA-256 equality, Range 206, and cleanup. This validates Preview credentials and bucket only; it does not validate Production credentials or Production R2 access.

## 5. Release blockers / required evidence

- [ ] Verify production R2 key is a separate key, restricted to `xiaoman-artifacts-private`, with required object read/write/delete permissions.
- [ ] Confirm production Worker secret bindings are populated and correspond to the production account/bucket; do not reveal values in CI logs.
- [ ] Review Worker observability settings. The live Production script settings currently report `redact_query_string: false`; this differs from the desired no-query-string logging policy. Resolve and verify this before release.
- [ ] Create and restore-test a full Production D1 backup.
- [ ] Run an explicitly approved, isolated Production smoke test with a disposable object and owner-approved cleanup; do not reuse Preview credentials.
- [ ] Confirm private bucket exposure settings, custom domains, Worker routes, and DNS behavior.
- [ ] Obtain human review/approval of this release PR and a separately approved deployment window.

## 6. Deployment guardrails

- This PR is documentation/checklist only.
- No Production Worker deployment, D1 migration, secret rotation, R2 write, or DNS/custom-domain change is authorized by this PR.
- Keep Production deployment as a separate, explicit workflow dispatch with an environment approval gate.

## 7. Follow-up audit evidence (2026-12-24)

- GitHub PR checks for this documentation-only change completed: `check`, `verify`, and Cloudflare Workers Builds succeeded; the application `deploy-preview` job was skipped. This does not constitute a Production deployment.
- A full D1 SQL export was started and Cloudflare reported `status: complete`, with a signed download URL and the export bookmark recorded below. The signed URL is temporary and the audit session could not retrieve the SQL bytes into a controlled backup location. Therefore this export is **not yet a verified, retained backup** and no restore test has been performed.
- Export bookmark: `00000073-00000000-0000514a-9c726ba2406d12d91c55b57dd3de19bc`.
- The account-owned Cloudflare API token listing returned zero visible tokens. This API does not enumerate the R2 S3 Access Key pair used by the Worker; it cannot establish whether the production S3 key is distinct or bucket-scoped. Verify the R2 S3 API token in the Cloudflare dashboard.

Do not mark the backup gate complete until the SQL file is downloaded to an approved private location, its SHA-256 is recorded, and a restore to a disposable D1 database succeeds.


## 8. Target Worker configuration verification (2026-12-24)

The target was explicitly checked as `xiaoman-delivery-engine` (not the separate `qqbot` host Worker). Its live settings confirm:
- D1 binding `DELIVERY_DB` points to `xiaoman-delivery-db`, UUID `1c973993-c4b1-4b10-a75a-619052919b7d`. This matches the database exported in section 7.
- R2 binding `ARTIFACTS_BUCKET` points to `xiaoman-artifacts-private`; the account bucket listing confirms that bucket exists.
- `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`, and `R2_BUCKET_NAME` exist as secret bindings. Values were not read.
- Live observability settings for this target Worker confirm `redact_query_string: false`, with persistent invocation logs enabled. This is a real release blocker; the earlier `qqbot` Worker setting of `true` is unrelated and must not be used as evidence for this service.
- A fresh GitHub Actions check for the follow-up commit completed with CI and Xiaoman Delivery Engine workflows both successful. PR #8 remains open and mergeable; no Production deployment was performed.

The full SQL export in section 7 is for the correct production D1 UUID. However, it has not been downloaded into a controlled retained backup, hashed, or restored into a disposable database. Backup/restore gate therefore remains open.

### Updated release gates
- [ ] Set `redact_query_string: true` on the `xiaoman-delivery-engine` Worker and read back the live setting.
- [ ] Verify the R2 S3 API token in the dashboard is unique to Production and restricted to `xiaoman-artifacts-private`; the ordinary Cloudflare API-token listing does not prove S3 key scope.
- [ ] Download the completed SQL export to an approved private location, record SHA-256, and restore-test against a disposable D1 database.
- [ ] Verify bucket public access/custom-domain exposure and complete a separately approved isolated Production smoke test.


## 9. Production log-redaction change and bucket exposure check (2026-12-24)

Owner-authorized Cloudflare settings change completed on the target Worker `xiaoman-delivery-engine`:
- PATCH settings succeeded with no API errors.
- Immediate GET read-back confirms `observability.redact_query_string: true`.
- Existing observability, log persistence, invocation logs and sampling settings were preserved; traces remain disabled.
- This was a Worker settings update only: no code deployment, D1 mutation, R2 object mutation, or secret rotation.

Production R2 bucket exposure check for `xiaoman-artifacts-private`:
- Managed `r2.dev` domain: `enabled: false`.
- Custom domains: none configured.
- This confirms no managed public r2.dev endpoint and no R2 custom domain at the time of audit. The application download domain `delivery.xizimist.com` is served by the Worker and is separate from direct bucket exposure.

Remaining blockers: S3 Access Key uniqueness/scope is not inspectable through the available account API; completed SQL export has not been retained and restore-tested; Production isolated R2 smoke test remains unperformed pending credential verification and explicit test approval.


## 10. Fresh production re-verification (2026-12-24)

This section supersedes any earlier point-in-time statements above where the live settings or D1 state differ.

### D1 identity, schema, migration and row counts

A fresh read against the production database UUID `1c973993-c4b1-4b10-a75a-619052919b7d` confirmed:
- Database: `xiaoman-delivery-db`.
- Seven tables including the migration ledger: `storage_objects`, `artifacts`, `artifact_versions`, `file_shares`, `download_events`, `artifact_jobs`, and `d1_migrations`.
- The six business tables remain present.
- Migration ledger contains exactly `0001_delivery_engine_v1.sql` (applied at `2026-12-22 15:54:44`). No `0002` migration is recorded.
- Fresh row counts: storage_objects 1; artifacts 1; artifact_versions 1; file_shares 3; download_events 22; artifact_jobs 1.

### Worker observability read-back

A fresh GET of `xiaoman-delivery-engine` script settings confirms `observability.redact_query_string: true`. Observability remains enabled; logs and invocation logs remain enabled and persisted with 100% sampling; traces remain disabled. This supersedes the earlier false setting recorded in sections 5 and 8. No code deployment was performed for this settings read-back.

### New full D1 export attempt

A new full D1 SQL export was initiated for the exact production database UUID above using `output_format: polling` and D1-compatible schema-and-data defaults.
- Cloudflare export status: `complete`.
- Export bookmark: `00000074-00000000-0000514a-f45e1cbde55807778cde2ca78bbe3ab8`.
- Export filename: `1c973993-c4b1-4b10-a75a-619052919b7d-00000074-00000000-0000514a-f45e1cbde55807778cde2ca78bbe3ab8.sql`.
- The API returned a time-limited signed download URL. The current connected execution path could not retrieve the SQL bytes from that external signed object URL into the controlled artifact workspace. The signed URL is deliberately not recorded here because it is a bearer credential and expires.
- Consequently, the export is complete on Cloudflare's side but is not yet a retained, hashed, restore-tested backup. No restore/import was attempted and no disposable database was created.

### Current release gate status

- [x] Production Worker query-string redaction enabled and read back as true.
- [x] Production D1 identity, six business tables, migration ledger and current row counts re-verified.
- [ ] Retain the SQL export in an approved private backup location, record SHA-256 and metadata, and restore it into a disposable D1 database with schema/integrity/row-count checks.
- [ ] Verify the Production R2 S3 Access Key is distinct from Preview and scoped to `xiaoman-artifacts-private`; secret values remain intentionally unread.
- [ ] Complete a separately approved isolated Production R2 upload/download/range/cleanup smoke test.
- [ ] Complete final route/DNS and production release review before any Production code deployment.

**Release remains HOLD.** A completed export job alone is not accepted as a recoverable backup, and this documentation PR does not authorize a Production deployment.


## 11. Latest export and CI verification (2026-12-24)

- A further full D1-compatible export of production database `1c973993-c4b1-4b10-a75a-619052919b7d` reached Cloudflare status `complete`.
- Latest export bookmark: `00000075-00000000-0000514a-b579f2ac35b112de80ff802eb250ad41`.
- Filename: `1c973993-c4b1-4b10-a75a-619052919b7d-00000075-00000000-0000514a-b579f2ac35b112de80ff802eb250ad41.sql`.
- Cloudflare returned a temporary signed download URL. It is intentionally not persisted in this public repository because it is a bearer URL. The SQL file has not yet been downloaded into the controlled backup workspace; therefore no SHA-256 or restore-test evidence exists.
- The execution container has no outbound DNS/network access to the signed R2 host, and the Cloudflare connector's fetch capability is restricted to Cloudflare API endpoints. The owner must download the SQL using the temporary URL while valid (or re-run export and download from Cloudflare) and provide the file for controlled hashing and restore verification.
- GitHub Actions for commit `38e4d613b5c82b86b2ae757629f6b858d864285d` completed successfully: CI run 27 and Xiaoman Delivery Engine verify run 41 both passed. The `deploy-preview` job was skipped. These checks do not represent a Production deployment.

**Release remains HOLD** until the SQL file is retained, hashed and restored into a disposable D1 database, and the R2 key/scope and isolated Production smoke-test gates are completed.
