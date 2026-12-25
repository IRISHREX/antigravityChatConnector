const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createS3Client } = require('./s3');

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

const PORT = Number(process.env.PORT) || 3000;
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const s3 = createS3Client();

if (!SHARED_SECRET) {
  console.warn('[WARN] SHARED_SECRET is not set! Set SHARED_SECRET in your environment or .env file.');
}
if (!s3.enabled) {
  console.warn('[WARN] S3 is not configured. Image uploads will return 503 until S3_* env vars are set.');
}

// Persistent message store
let messages = [];
let connectorStatus = null;
const sseClients = new Set();

function loadMessages() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        messages = parsed;
      }
    }
  } catch (err) {
    console.error('[ERROR] Failed to load messages:', err.message);
    messages = [];
  }
}

function saveMessages() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(messages, null, 2), 'utf8');
  } catch (err) {
    console.error('[ERROR] Failed to save messages:', err.message);
  }
}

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

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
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

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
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
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  }[ext] || 'application/octet-stream';

  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(fullPath).pipe(res);
}

loadMessages();

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = urlObj;
  const method = req.method || 'GET';

  try {
    // Public health check for Render
    if (method === 'GET' && pathname === '/health') {
      const pending = messages.filter((m) => m.role === 'user' && m.status === 'pending').length;
      const running = messages.filter((m) => m.role === 'user' && m.status === 'running').length;
      return sendJson(res, 200, {
        status: 'ok',
        configured: Boolean(SHARED_SECRET),
        s3Enabled: s3.enabled,
        total: messages.length,
        pending,
        running,
      });
    }

    // All /api/* endpoints require the shared secret token
    if (pathname.startsWith('/api/')) {
      if (!requireAuth(req, res, urlObj)) return;

      if (method === 'POST' && pathname === '/api/auth/verify') {
        return sendJson(res, 200, { ok: true, s3Enabled: s3.enabled });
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
        const cleanBase64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length === 0) {
          return sendJson(res, 400, { error: 'Empty file data.' });
        }
        if (buffer.length > 10 * 1024 * 1024) {
          return sendJson(res, 413, { error: 'File exceeds 10 MB limit.' });
        }
        const rawName = typeof body.filename === 'string' ? body.filename : 'image.png';
        const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'image.png';
        const contentType = typeof body.contentType === 'string' && body.contentType.trim()
          ? body.contentType.trim()
          : 'application/octet-stream';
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
        const key = decodeURIComponent(mediaMatch[1]);
        if (!key || key.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid media key.' });
        }
        try {
          const obj = await s3.getObject(key);
          res.writeHead(200, {
            'Content-Type': obj.contentType,
            'Content-Length': obj.buffer.length,
            'Cache-Control': 'private, max-age=86400',
          });
          res.end(obj.buffer);
        } catch (err) {
          return sendJson(res, 404, { error: err.message || 'Media not found.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/connector/status') {
        const online = Boolean(
          connectorStatus && Date.now() - new Date(connectorStatus.lastSeen).getTime() < 35000
        );
        return sendJson(res, 200, { online, s3Enabled: s3.enabled, ...(connectorStatus || {}) });
      }

      if (method === 'POST' && pathname === '/api/connector/heartbeat') {
        const body = await readJsonBody(req).catch(() => ({}));
        connectorStatus = {
          lastSeen: new Date().toISOString(),
          defaultProject: body.defaultProject || '',
          projects: Array.isArray(body.projects) ? body.projects : [],
          machine: body.machine || '',
        };
        broadcast('connector', { online: true, s3Enabled: s3.enabled, ...connectorStatus });
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/messages') {
        return sendJson(res, 200, { messages });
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
        const attachments = sanitizeAttachments(body.attachments);
        if (!text && attachments.length === 0) {
          return sendJson(res, 400, { error: 'Message text or at least one image is required.' });
        }
        const project = typeof body.project === 'string' ? body.project.trim() : '';
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        const projectPath = typeof body.projectPath === 'string' ? body.projectPath.trim() : '';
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
        const id = decodeURIComponent(claimMatch[1]);
        const msg = messages.find((m) => m.id === id && m.role === 'user');
        if (!msg) return sendJson(res, 404, { error: 'Message not found.' });
        if (msg.status !== 'pending' && msg.status !== 'running') {
          return sendJson(res, 409, { error: `Message is already ${msg.status}.` });
        }
        const body = await readJsonBody(req).catch(() => ({}));
        msg.status = 'running';
        if (body.conversationId) msg.conversationId = String(body.conversationId);
        msg.updatedAt = new Date().toISOString();
        saveMessages();
        broadcast('update', msg);
        return sendJson(res, 200, { message: msg });
      }

      const replyMatch = pathname.match(/^\/api\/messages\/([^/]+)\/reply$/);
      if (method === 'POST' && replyMatch) {
        const id = decodeURIComponent(replyMatch[1]);
        const parent = messages.find((m) => m.id === id && m.role === 'user');
        if (!parent) return sendJson(res, 404, { error: 'Parent message not found.' });
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const attachments = sanitizeAttachments(body.attachments);
        if (!text && attachments.length === 0) {
          return sendJson(res, 400, { error: 'Reply text or attachments required.' });
        }
        const finalStatus = body.status === 'error' ? 'error' : 'done';
        parent.status = finalStatus;
        if (body.conversationId) parent.conversationId = String(body.conversationId);
        parent.updatedAt = new Date().toISOString();

        const reply = {
          id: crypto.randomUUID(),
          role: 'agent',
          replyTo: parent.id,
          text: text || '(See attached image)',
          attachments,
          status: finalStatus,
          conversationId: body.conversationId ? String(body.conversationId) : parent.conversationId,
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
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 25000);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      return sendJson(res, 404, { error: 'API route not found.' });
    }

    // Serve static frontend files
    if (method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    console.error('[ERROR]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal server error.' });
    }
  }
});

server.listen(PORT, () => {
  console.log(`Antigravity Chat Connector server listening on http://localhost:${PORT}`);
});
