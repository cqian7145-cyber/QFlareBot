import { createHash } from 'node:crypto';

const baseUrl = process.env.PREVIEW_DELIVERY_BASE_URL?.replace(/\\/+$/, '');
const apiKey = process.env.PREVIEW_DELIVERY_API_KEY;
if (!baseUrl || !apiKey) {
  throw new Error('PREVIEW_DELIVERY_BASE_URL and PREVIEW_DELIVERY_API_KEY are required');
}

const filename = '英语日常地道口语交际30句-SigV4验收.docx';
const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ownerId = `preview-r2-smoke-${Date.now()}`;
const payload = Buffer.from(
  'Xiaoman Delivery Engine Preview R2 SigV4 smoke test\\n' +
  'This payload validates byte-for-byte transport and Chinese Content-Disposition.\\n',
  'utf8'
);
const sha256 = createHash('sha256').update(payload).digest('hex');
const headers = {
  authorization: `Bearer ${apiKey}`,
  'content-type': 'application/json',
  'x-owner-id': ownerId,
};

let fileId;
let failure;
try {
  const upload = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ownerId,
      filename,
      format: 'docx',
      mimeType,
      category: 'previews',
      sourceChannel: 'api',
      contentBase64: payload.toString('base64'),
      sha256,
      autoCreateShare: { ttlSeconds: 600, maxDownloads: 5 },
    }),
  });
  const uploadBody = await upload.json().catch(() => ({}));
  if (upload.status !== 201 || !uploadBody.file?.id || !uploadBody.share?.directDownloadUrl) {
    throw new Error(`Upload failed: HTTP ${upload.status} ${JSON.stringify(uploadBody)}`);
  }
  fileId = uploadBody.file.id;
  console.log(`UPLOAD_OK fileId=${fileId} size=${payload.length} sha256=${sha256}`);

  const grantResponse = await fetch(uploadBody.share.directDownloadUrl, { redirect: 'manual' });
  if (grantResponse.status !== 302) {
    throw new Error(`Expected HTTP 302 from direct download route, got ${grantResponse.status}`);
  }
  const location = grantResponse.headers.get('location');
  if (!location) throw new Error('302 response did not include Location');
  const signedUrl = new URL(location, baseUrl);
  const query = signedUrl.searchParams;
  if (signedUrl.hostname !== `${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`) {
    throw new Error(`Unexpected signed URL host: ${signedUrl.hostname}`);
  }
  if (query.get('X-Amz-Expires') !== '300') {
    throw new Error(`Expected X-Amz-Expires=300, got ${query.get('X-Amz-Expires')}`);
  }
  if (!query.get('X-Amz-Signature') || !query.get('X-Amz-Credential')?.includes('/auto/s3/aws4_request')) {
    throw new Error('SigV4 query parameters are missing or have an unexpected credential scope');
  }
  const disposition = query.get('response-content-disposition') ?? '';
  if (!disposition.includes("filename*=UTF-8''") || !disposition.includes('%E8%8B%B1')) {
    throw new Error(`Chinese RFC 5987 filename parameter missing: ${disposition}`);
  }
  console.log('SIGV4_URL_OK ttl=300 credentialScope=auto/s3/aws4_request chineseFilename=present');

  const fullResponse = await fetch(signedUrl);
  if (fullResponse.status !== 200) {
    throw new Error(`Signed full download expected HTTP 200, got ${fullResponse.status}`);
  }
  const downloaded = Buffer.from(await fullResponse.arrayBuffer());
  const downloadedSha256 = createHash('sha256').update(downloaded).digest('hex');
  if (downloadedSha256 !== sha256 || !downloaded.equals(payload)) {
    throw new Error(`SHA256 mismatch expected=${sha256} actual=${downloadedSha256}`);
  }
  console.log(`FULL_DOWNLOAD_OK status=200 bytes=${downloaded.length} sha256=${downloadedSha256}`);

  const rangeResponse = await fetch(signedUrl, { headers: { range: 'bytes=0-7' } });
  if (rangeResponse.status !== 206) {
    throw new Error(`Range download expected HTTP 206, got ${rangeResponse.status}`);
  }
  const rangeBytes = Buffer.from(await rangeResponse.arrayBuffer());
  if (!rangeBytes.equals(payload.subarray(0, 8))) {
    throw new Error('Range response bytes do not match the first 8 source bytes');
  }
  console.log(`RANGE_OK status=206 contentRange=${rangeResponse.headers.get('content-range')}`);
} catch (error) {
  failure = error;
} finally {
  if (fileId) {
    const cleanup = await fetch(`${baseUrl}/api/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers,
    });
    if (!cleanup.ok) {
      const detail = await cleanup.text().catch(() => '');
      const cleanupError = new Error(`Cleanup failed: HTTP ${cleanup.status} ${detail}`);
      if (!failure) failure = cleanupError;
      else console.error(cleanupError.message);
    } else {
      console.log('CLEANUP_OK preview artifact and R2 object deleted');
    }
  }
}
if (failure) throw failure;
console.log('PREVIEW_R2_SIGV4_SMOKE_TEST=PASS');
