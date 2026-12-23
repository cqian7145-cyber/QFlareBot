# Xiaoman Delivery Engine — Isolated Preview

Preview is deliberately isolated from production. Do not replace these identifiers with production resource IDs.

## Resources

| Resource | Preview | Production (reference only) |
|---|---|---|
| Worker | `xiaoman-delivery-preview` | `xiaoman-delivery-engine` |
| D1 | `xiaoman-delivery-preview` / `2ef08aad-a55b-4073-9a51-b4da97228a65` | `xiaoman-delivery-db` |
| R2 | `xiaoman-artifacts-preview` | `xiaoman-artifacts-private` |
| URL | `https://xiaoman-delivery-preview.cqian7145.workers.dev` | `https://delivery.xizimist.com` |

Preview resources were created in APAC. The preview R2 bucket is private; do not enable `r2.dev` public access or attach a public custom domain.

## Configuration and migrations

- Config: `wrangler.preview.jsonc`
- Apply schema: `pnpm exec wrangler d1 migrations apply DELIVERY_DB --remote --config wrangler.preview.jsonc`
- Dry run: `pnpm exec wrangler deploy --dry-run --outdir dist-preview --config wrangler.preview.jsonc`
- Deploy: `pnpm exec wrangler deploy --config wrangler.preview.jsonc`

Never run `wrangler deploy` without an explicit config when working on this package.

## Required secrets

Create a dedicated R2 S3 API token for the preview bucket in Cloudflare. Scope it to `xiaoman-artifacts-preview` only, with Object Read & Write permissions. Do not reuse the production bucket's credentials. Set these Worker secrets using the Cloudflare dashboard or Wrangler with `--config wrangler.preview.jsonc`:

- `R2_ACCOUNT_ID`
- `R2_BUCKET_NAME` (must be `xiaoman-artifacts-preview`)
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `DELIVERY_API_KEYS` (new preview-only random key)
- `DASHBOARD_ADMIN_TOKEN` (new preview-only random token)
- `AUDIT_IP_SALT` (new preview-only random salt)

Do not commit secret values or copy production credentials. Preview API keys and dashboard credentials must be independent of production.

## Validation gates

1. Typecheck, unit tests and both production/preview Wrangler dry-runs pass.
2. Verify D1 tables exist in preview D1 only.
3. Upload a known fixture through the preview API, verify R2 object metadata and SHA-256.
4. Generate a presigned GET URL and validate it with an independent SigV4 verifier, not the same `aws4fetch` implementation used by the Worker.
5. Test UTF-8 filenames, spaces, reserved characters, query encoding, expiry, and GET/HEAD/Range semantics.
6. Download from R2 and compare the bytes and SHA-256 to the fixture.
7. Confirm production D1/R2 object counts and Worker version remain unchanged.

No production deployment is authorized by passing these preview checks.
