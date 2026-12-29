const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createS3Client } = require('./s3');
const packageJson = require('./package.json');

/* =====================================================================
   Antigravity Chat Connector — Relay Server v2 (hardened)
   - Persistent chat history on S3 (survives Render free-tier restarts)
   - Atomic local writes + debounced S3 sync
   - Rate limiting, input validation, strict auth on all /api routes
   - SSE live updates with keep-alive
   ===================================================================== */

// Minimal .env loader for local development (no external deps)
function loadDotEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

const APP_VERSION = packageJson.version;
const PORT = Number(process.env.PORT) || 3000;
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONNECTOR_STALE_MS = 35000;
const MAX_TEXT_LENGTH = 50000;
const MAX_MESSAGES = 500;
const MAX_FIELD_LENGTH = 500;
const S3_SYNC_KEY = 'data/messages.json';
const S3_SYNC_DEBOUNCE_MS = 3000;
const RATE_LIMIT_MAX = 60;      // requests per window per IP on /api/*
const RATE_LIMIT_WINDOW_MS = 60000;
const SAFE_IMAGE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp',
  'image/gif', 'image/bmp', 'image/avif', 'image/heic', 'image/heif',
]);
const s3 = createS3Client();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

if (!SHARED_SECRET) {
  console.warn('[WARN] SHARED_SECRET is not set! Set SHARED_SECRET in your environment or .env file.');
}
if (!s3.enabled) {
  console.warn('[WARN] S3 is not configured. Uploads and cloud history sync are disabled until S3_* env vars are set.');
}

/* ---------------- rate limiting (in-memory, per IP) ---------------- */

const rateBuckets = new Map();

function rateLimit(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 1000) {
    for (const [key, b] of rateBuckets) {
      if (now > b.resetAt) rateBuckets.delete(key);
    }
  }
  if (bucket.count > RATE_LIMIT_MAX) {
    sendJson(res, 429, { error: 'Too many requests. Slow down.' });
    return false;
  }
  return true;
}

/* ---------------- message store (local + S3) ---------------- */

let messages = [];
let connectorStatus = null;
let lastConnectorOnline = false;
const sseClients = new Set();
let s3SyncTimer = null;
let s3SyncRunning = false;

function isConnectorOnline() {
  return Boolean(
    connectorStatus && Date.now() - new Date(connectorStatus.lastSeen).getTime() < CONNECTOR_STALE_MS
  );
}

function normalizeMessages(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((m) => m && typeof m.id === 'string' && typeof m.role === 'string');
}

function loadLocalMessages() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      messages = normalizeMessages(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
    }
  } catch (err) {
    console.error('[ERROR] Failed to load local messages:', err.message);
    messages = [];
  }
}

async function loadCloudMessages() {
  if (!s3.enabled) return;
  try {
    const obj = await s3.getObject(S3_SYNC_KEY);
    const cloud = normalizeMessages(JSON.parse(obj.buffer.toString('utf8')));
    // Merge by id (union), keep the newest copy of each message
    const map = new Map();
    for (const m of [...messages, ...cloud]) {
      const prev = map.get(m.id);
      if (!prev || new Date(m.updatedAt || m.createdAt) > new Date(prev.updatedAt || prev.createdAt)) {
        map.set(m.id, m);
      }
    }
    messages = Array.from(map.values()).sort(
      (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
    );
    console.log(`[STORE] Loaded/merged ${cloud.length} cloud + local messages (total ${messages.length})`);
    saveMessages(false);
  } catch (err) {
    if (!String(err.message).includes('404')) {
      console.warn('[WARN] Could not load cloud history:', err.message);
    }
  }
}

function saveMessages(syncToS3 = true) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (messages.length > MAX_MESSAGES) {
      messages = messages.slice(-MAX_MESSAGES);
    }
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(messages, null, 2), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error('[ERROR] Failed to save messages:', err.message);
  }
  if (syncToS3) scheduleS3Sync();
}

function scheduleS3Sync() {
  if (!s3.enabled) return;
  if (s3SyncTimer) clearTimeout(s3SyncTimer);
  s3SyncTimer = setTimeout(syncToS3, S3_SYNC_DEBOUNCE_MS);
}

async function syncToS3() {
  if (!s3.enabled || s3SyncRunning) return;
  s3SyncRunning = true;
  try {
    await s3.putObject(
      S3_SYNC_KEY,
      Buffer.from(JSON.stringify(messages), 'utf8'),
      'application/json'
    );
  } catch (err) {
    console.warn('[WARN] S3 history sync failed:', err.message);
  } finally {
    s3SyncRunning = false;
  }
}

/* ---------------- helpers ---------------- */

function broadcast(event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function safeCompare(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractToken(req, urlObj) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers['x-api-token'];
  if (headerToken) return String(headerToken).trim();
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken) return queryToken.trim();
  return '';
}

function requireAuth(req, res, urlObj) {
  if (!SHARED_SECRET) {
    sendJson(res, 503, { error: 'Server misconfigured: SHARED_SECRET is not set.' });
    return false;
  }
  const provided = extractToken(req, urlObj);
  if (!safeCompare(provided, SHARED_SECRET)) {
    sendJson(res, 401, { error: 'Unauthorized: invalid or missing secret token.' });
    return false;
  }
  return true;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new HttpError(413, 'Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'JSON body must be an object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sanitizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a) => a && typeof a.key === 'string' && a.key.trim())
    .slice(0, 10)
    .map((a) => {
      const key = a.key.trim();
      return {
        key,
        url: typeof a.url === 'string' && a.url.trim() ? a.url.trim() : `/api/media/${encodeURIComponent(key)}`,
        filename: typeof a.filename === 'string' ? a.filename.trim() : path.basename(key),
        contentType: typeof a.contentType === 'string' ? a.contentType.trim() : 'application/octet-stream',
        size: Number(a.size) || 0,
      };
    });
}

function serveStatic(req, res, pathname, headOnly = false) {
  const decoded = safeDecodeURIComponent(pathname);
  if (decoded === null) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }
  const safePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, safePath);
  const insidePublic = fullPath === PUBLIC_DIR || fullPath.startsWith(PUBLIC_DIR + path.sep);
  if (!insidePublic || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  }[ext] || 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': mime,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (headOnly) {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
}

/* ---------------- notify clients when connector goes offline ---------------- */

setInterval(() => {
  if (!connectorStatus || sseClients.size === 0) return;
  const online = isConnectorOnline();
  if (lastConnectorOnline && !online) {
    lastConnectorOnline = false;
    broadcast('connector', { online: false, s3Enabled: s3.enabled, ...connectorStatus });
  }
}, 10000).unref();

/* ---------------- HTTP server ---------------- */

const server = http.createServer(async (req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'Invalid request URL.' });
  }
  const { pathname } = urlObj;
  const method = req.method || 'GET';

  try {
    // Public health check for Render
    if ((method === 'GET' || method === 'HEAD') && pathname === '/health') {
      const pending = messages.filter((m) => m.role === 'user' && m.status === 'pending').length;
      const running = messages.filter((m) => m.role === 'user' && m.status === 'running').length;
      const payload = {
        status: 'ok',
        version: APP_VERSION,
        configured: Boolean(SHARED_SECRET),
        s3Enabled: s3.enabled,
        connectorOnline: isConnectorOnline(),
        total: messages.length,
        pending,
        running,
      };
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return sendJson(res, 200, payload);
    }

    // All /api/* endpoints require the shared secret token
    if (pathname.startsWith('/api/')) {
      if (!rateLimit(req, res)) return;
      if (!requireAuth(req, res, urlObj)) return;

      if (method === 'POST' && pathname === '/api/auth/verify') {
        return sendJson(res, 200, { ok: true, s3Enabled: s3.enabled, version: APP_VERSION });
      }

      if (method === 'POST' && pathname === '/api/upload') {
        if (!s3.enabled) {
          return sendJson(res, 503, { error: 'Image storage (S3) is not configured on Render yet.' });
        }
        const body = await readJsonBody(req, 15 * 1024 * 1024);
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
        if (!dataBase64) {
          return sendJson(res, 400, { error: 'dataBase64 is required.' });
        }
        const cleanBase64 = dataBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        if (!cleanBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
          return sendJson(res, 400, { error: 'Invalid base64 image data.' });
        }
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length === 0) {
          return sendJson(res, 400, { error: 'Empty file data.' });
        }
        if (buffer.length > 10 * 1024 * 1024) {
          return sendJson(res, 413, { error: 'File exceeds 10 MB limit.' });
        }
        const rawName = typeof body.filename === 'string' ? body.filename : 'image.png';
        const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'image.png';
        const rawContentType = typeof body.contentType === 'string' ? body.contentType.split(';')[0].trim().toLowerCase() : '';
        const contentType = SAFE_IMAGE_TYPES.has(rawContentType) ? rawContentType : 'application/octet-stream';
        const datePrefix = new Date().toISOString().slice(0, 10);
        const key = `uploads/${datePrefix}/${crypto.randomUUID()}-${safeName}`;

        await s3.putObject(key, buffer, contentType);
        const attachment = {
          key,
          url: `/api/media/${encodeURIComponent(key)}`,
          filename: safeName,
          contentType,
          size: buffer.length,
        };
        return sendJson(res, 201, { attachment });
      }

      const mediaMatch = pathname.match(/^\/api\/media\/(.+)$/);
      if (method === 'GET' && mediaMatch) {
        if (!s3.enabled) {
          return sendJson(res, 503, { error: 'S3 is not configured on this server.' });
        }
        const key = safeDecodeURIComponent(mediaMatch[1]);
        if (!key || key.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid media key.' });
        }
        try {
          const obj = await s3.getObject(key);
          const mediaType = SAFE_IMAGE_TYPES.has((obj.contentType || '').split(';')[0].trim().toLowerCase())
            ? obj.contentType
            : 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': mediaType,
            'Content-Length': obj.buffer.length,
            'Cache-Control': 'private, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'",
            'Referrer-Policy': 'no-referrer',
          });
          res.end(obj.buffer);
        } catch (err) {
          return sendJson(res, 404, { error: err.message || 'Media not found.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/connector/status') {
        const online = isConnectorOnline();
        return sendJson(res, 200, { online, s3Enabled: s3.enabled, version: APP_VERSION, ...(connectorStatus || {}) });
      }

      if (method === 'POST' && pathname === '/api/connector/heartbeat') {
        const body = await readJsonBody(req).catch(() => ({}));
        connectorStatus = {
          lastSeen: new Date().toISOString(),
          defaultProject: typeof body.defaultProject === 'string' ? body.defaultProject.slice(0, MAX_FIELD_LENGTH) : '',
          projects: Array.isArray(body.projects) ? body.projects.slice(0, 100) : [],
          machine: typeof body.machine === 'string' ? body.machine.slice(0, MAX_FIELD_LENGTH) : '',
        };
        lastConnectorOnline = true;
        broadcast('connector', { online: true, s3Enabled: s3.enabled, ...connectorStatus });
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/messages') {
        return sendJson(res, 200, { messages, version: APP_VERSION });
      }

      if (method === 'DELETE' && pathname === '/api/messages') {
        messages = [];
        saveMessages();
        broadcast('cleared', { at: new Date().toISOString() });
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/messages/pending') {
        const pending = messages.filter((m) => m.role === 'user' && m.status === 'pending');
        return sendJson(res, 200, { messages: pending });
      }

      if (method === 'POST' && pathname === '/api/messages') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (text.length > MAX_TEXT_LENGTH) {
          return sendJson(res, 400, { error: `Message text exceeds ${MAX_TEXT_LENGTH} characters.` });
        }
        const attachments = sanitizeAttachments(body.attachments);
        if (!text && attachments.length === 0) {
          return sendJson(res, 400, { error: 'Message text or at least one image is required.' });
        }
        const project = typeof body.project === 'string' ? body.project.trim().slice(0, MAX_FIELD_LENGTH) : '';
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim().slice(0, MAX_FIELD_LENGTH) : '';
        const projectPath = typeof body.projectPath === 'string' ? body.projectPath.trim().slice(0, MAX_FIELD_LENGTH) : '';
        const msg = {
          id: crypto.randomUUID(),
          role: 'user',
          text: text || '(See attached image)',
          project,
          projectId,
          projectPath,
          attachments,
          status: 'pending',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        messages.push(msg);
        saveMessages();
        broadcast('message', msg);
        return sendJson(res, 201, { message: msg });
      }

      const claimMatch = pathname.match(/^\/api\/messages\/([^/]+)\/claim$/);
      if (method === 'POST' && claimMatch) {
        const id = safeDecodeURIComponent(claimMatch[1]);
        if (!id) return sendJson(res, 400, { error: 'Invalid message ID.' });
        const msg = messages.find((m) => m.id === id && m.role === 'user');
        if (!msg) return sendJson(res, 404, { error: 'Message not found.' });
        if (msg.status !== 'pending' && msg.status !== 'running') {
          return sendJson(res, 409, { error: `Message is already ${msg.status}.` });
        }
        const body = await readJsonBody(req).catch(() => ({}));
        msg.status = 'running';
        if (body.conversationId) msg.conversationId = String(body.conversationId).slice(0, MAX_FIELD_LENGTH);
        msg.updatedAt = new Date().toISOString();
        saveMessages();
        broadcast('update', msg);
        return sendJson(res, 200, { message: msg });
      }

      const replyMatch = pathname.match(/^\/api\/messages\/([^/]+)\/reply$/);
      if (method === 'POST' && replyMatch) {
        const id = safeDecodeURIComponent(replyMatch[1]);
        if (!id) return sendJson(res, 400, { error: 'Invalid message ID.' });
        const parent = messages.find((m) => m.id === id && m.role === 'user');
        if (!parent) return sendJson(res, 404, { error: 'Parent message not found.' });
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (text.length > MAX_TEXT_LENGTH) {
          return sendJson(res, 400, { error: `Reply text exceeds ${MAX_TEXT_LENGTH} characters.` });
        }
        const attachments = sanitizeAttachments(body.attachments);
        if (!text && attachments.length === 0) {
          return sendJson(res, 400, { error: 'Reply text or attachments required.' });
        }
        const finalStatus = body.status === 'error' ? 'error' : 'done';
        parent.status = finalStatus;
        if (body.conversationId) parent.conversationId = String(body.conversationId).slice(0, MAX_FIELD_LENGTH);
        parent.updatedAt = new Date().toISOString();

        const reply = {
          id: crypto.randomUUID(),
          role: 'agent',
          replyTo: parent.id,
          text: text || '(See attached image)',
          attachments,
          status: finalStatus,
          conversationId: body.conversationId ? String(body.conversationId).slice(0, MAX_FIELD_LENGTH) : parent.conversationId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        messages.push(reply);
        saveMessages();
        broadcast('update', parent);
        broadcast('message', reply);
        return sendJson(res, 201, { parent, reply });
      }

      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Referrer-Policy': 'no-referrer',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ at: new Date().toISOString(), version: APP_VERSION })}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 25000);
        const cleanup = () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        };
        req.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }

      return sendJson(res, 404, { error: 'API route not found.' });
    }

    // Serve static frontend files
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res, pathname, method === 'HEAD');
    }

    sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    if (err instanceof HttpError) {
      if (!res.headersSent) {
        return sendJson(res, err.status, { error: err.message });
      }
      return;
    }
    console.error('[ERROR]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal server error.' });
    }
  }
});

/* ---------------- boot ---------------- */

loadLocalMessages();
server.listen(PORT, () => {
  console.log(`Antigravity Chat Connector v${APP_VERSION} listening on http://localhost:${PORT}`);
  loadCloudMessages();
});
