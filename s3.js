const crypto = require('crypto');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function getSignatureKey(secretKey, dateStamp, region, service) {
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function encodeS3Key(key) {
  return key
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()))
    .join('/');
}

function createS3Client(config = {}) {
  const endpoint = (config.endpoint || process.env.S3_ENDPOINT || '').replace(/\/+$/, '');
  const bucket = config.bucket || process.env.S3_BUCKET || '';
  const region = config.region || process.env.S3_REGION || 'us-east-1';
  const accessKeyId = config.accessKeyId || process.env.S3_ACCESS_KEY_ID || '';
  const secretAccessKey = config.secretAccessKey || process.env.S3_SECRET_ACCESS_KEY || '';

  const enabled = Boolean(endpoint && bucket && accessKeyId && secretAccessKey);

  function buildRequest(method, key, body = Buffer.alloc(0), contentType = '') {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);

    const parsedEndpoint = new URL(endpoint);
    const basePath = parsedEndpoint.pathname.replace(/\/+$/, '');
    const encodedKey = encodeS3Key(key.replace(/^\/+/, ''));
    const canonicalUri = `${basePath}/${encodeURIComponent(bucket)}/${encodedKey}`;
    const fullUrl = `${parsedEndpoint.origin}${canonicalUri}`;

    const payloadHash = sha256Hex(body);
    const headers = {
      host: parsedEndpoint.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) {
      headers['content-type'] = contentType;
    }

    const sortedHeaderKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${String(headers[k]).trim()}\n`).join('');
    const signedHeaders = sortedHeaderKeys.join(';');

    const canonicalRequest = [
      method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const signingKey = getSignatureKey(secretAccessKey, dateStamp, region, 's3');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { url: fullUrl, headers };
  }

  async function putObject(key, buffer, contentType = 'application/octet-stream') {
    if (!enabled) throw new Error('S3 is not configured on the server.');
    const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const { url, headers } = buildRequest('PUT', key, body, contentType);
    delete headers.host; // let fetch set Host header cleanly
    const res = await fetch(url, { method: 'PUT', headers, body });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`S3 PUT failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    return { key };
  }

  async function getObject(key) {
    if (!enabled) throw new Error('S3 is not configured on the server.');
    const { url, headers } = buildRequest('GET', key);
    delete headers.host;
    const res = await fetch(url, { method: 'GET', headers });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`S3 GET failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const arrayBuffer = await res.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), contentType };
  }

  async function deleteObject(key) {
    if (!enabled) throw new Error('S3 is not configured on the server.');
    const { url, headers } = buildRequest('DELETE', key);
    delete headers.host;
    const res = await fetch(url, { method: 'DELETE', headers });
    if (!res.ok && res.status !== 404) {
      const txt = await res.text().catch(() => '');
      throw new Error(`S3 DELETE failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    return { ok: true };
  }

  return { enabled, putObject, getObject, deleteObject };
}

module.exports = { createS3Client };
