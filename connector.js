const fs = require('fs');
const path = require('path');
const os = require('os');

/* =====================================================================
   Antigravity Local Connector v2 (hardened)
   - Retries with exponential backoff on relay calls
   - Atomic claim prevents duplicate task runs
   - Downloads user screenshots for Antigravity to inspect
   - Instructs Antigravity how to reply (text + optional images)
   - Stale-task cleanup, graceful shutdown, crash logging
   ===================================================================== */

// Minimal .env loader (no external deps)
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

const RELAY_URL = (process.env.RELAY_URL || 'http://localhost:3000').replace(/\/+$/, '');
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 5000;
const HEARTBEAT_INTERVAL_MS = 15000;
const STALE_MESSAGE_MINUTES = Number(process.env.STALE_MESSAGE_MINUTES) || 60;
const MAX_RETRIES = Number(process.env.MAX_RETRIES) || 3;
const RETRY_BASE_MS = Number(process.env.RETRY_BASE_MS) || 1000;
const ANTIGRAVITY_MODEL = process.env.ANTIGRAVITY_MODEL || 'flash';
const ANTIGRAVITY_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const ANTIGRAVITY_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const DEFAULT_PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID || '';
const DEFAULT_PROJECT_NAME = process.env.ANTIGRAVITY_PROJECT_NAME || '';
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.dirname(__dirname);
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';

if (!SHARED_SECRET) {
  console.error('[FATAL] SHARED_SECRET is required. Set it in .env or environment variables.');
  process.exit(1);
}

if (!DRY_RUN && (!ANTIGRAVITY_LS_ADDRESS || !ANTIGRAVITY_CSRF_TOKEN)) {
  console.error(
    '[FATAL] ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are not set.\n' +
    'Run connector.js from an Antigravity shell, provide those env vars, or set DRY_RUN=true to test.'
  );
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function relayFetch(route, options = {}, attempt = 0) {
  try {
    const res = await fetch(`${RELAY_URL}${route}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SHARED_SECRET}`,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    try {
      return await res.json();
    } catch {
      return {};
    }
  } catch (err) {
    const retriable = err.status === undefined || err.status === 429 || err.status >= 500;
    if (attempt < MAX_RETRIES && retriable) {
      const waitMs = RETRY_BASE_MS * Math.pow(2, attempt);
      console.warn(`[RETRY] ${route} failed (${err.message}), retrying in ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
      await sleep(waitMs);
      return relayFetch(route, options, attempt + 1);
    }
    throw err;
  }
}

function discoverProjects() {
  const list = [];
  const seen = new Set();

  if (PROJECTS_DIR && fs.existsSync(PROJECTS_DIR)) {
    try {
      const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const key = entry.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ name: entry.name, path: path.join(PROJECTS_DIR, entry.name) });
      }
    } catch (err) {
      console.warn('[WARN] Could not scan PROJECTS_DIR:', err.message);
    }
  }

  if (process.env.PROJECTS_JSON) {
    try {
      const parsed = JSON.parse(process.env.PROJECTS_JSON);
      if (Array.isArray(parsed)) {
        for (const p of parsed) {
          if (!p || (!p.name && !p.id)) continue;
          const label = p.name || p.id;
          const key = label.toLowerCase();
          if (seen.has(key)) {
            const idx = list.findIndex((item) => item.name.toLowerCase() === key);
            if (idx >= 0) list[idx] = { ...list[idx], ...p };
          } else {
            seen.add(key);
            list.push(p);
          }
        }
      }
    } catch (err) {
      console.warn('[WARN] Could not parse PROJECTS_JSON:', err.message);
    }
  }

  return list.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

async function downloadAttachments(msg) {
  const localFiles = [];
  if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) return localFiles;
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  for (const att of msg.attachments) {
    try {
      const targetUrl = att.url.startsWith('http') ? att.url : `${RELAY_URL}${att.url}`;
      const res = await fetch(targetUrl, {
        headers: { Authorization: `Bearer ${SHARED_SECRET}` },
      });
      if (!res.ok) {
        console.warn(`[WARN] Failed to download attachment ${att.filename}: HTTP ${res.status}`);
        continue;
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const safeName = (att.filename || 'image.png').replace(/[^a-zA-Z0-9._-]/g, '_');
      const localPath = path.join(DOWNLOADS_DIR, `${msg.id.slice(0, 8)}-${safeName}`);
      fs.writeFileSync(localPath, buffer);
      localFiles.push({ filename: safeName, localPath, contentType: att.contentType, size: buffer.length });
      console.log(`[DOWNLOAD] ${att.filename} -> ${localPath} (${buffer.length} bytes)`);
    } catch (err) {
      console.warn(`[WARN] Error downloading attachment ${att.filename}:`, err.message);
    }
  }
  return localFiles;
}

async function sendHeartbeat() {
  const projects = discoverProjects();
  try {
    await relayFetch('/api/connector/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        defaultProject: DEFAULT_PROJECT_NAME || DEFAULT_PROJECT_ID || 'Default',
        projects,
        machine: os.hostname(),
      }),
    });
  } catch (err) {
    console.warn('[WARN] Heartbeat failed:', err.message);
  }
}

function buildTaskPrompt(msg, localFiles) {
  const lines = ['This task arrived from the user via their personal Render Chat Connector.', ''];

  if (msg.project) lines.push(`Target project requested by user: ${msg.project}`);
  if (msg.projectPath) lines.push(`Target project folder path: ${msg.projectPath}`);
  if (!msg.project && DEFAULT_PROJECT_NAME) lines.push(`Default target project: ${DEFAULT_PROJECT_NAME}`);

  lines.push('', 'User message:', msg.text || '(see attached image)', '');

  if (localFiles.length > 0) {
    lines.push('Attached image(s) downloaded locally (inspect them with read_file):');
    for (const f of localFiles) lines.push(`- ${f.localPath} (${f.filename}, ${f.size} bytes)`);
    lines.push('');
  }

  lines.push(
    'How to send your final report back to the user chat:',
    `POST ${RELAY_URL}/api/messages/${msg.id}/reply`,
    'Headers:',
    '  Content-Type: application/json',
    `  Authorization: Bearer ${SHARED_SECRET}`,
    'JSON body:',
    '  {"text": "<your final report>", "status": "done"}',
    '',
    'To include a screenshot/image in your report:',
    `1. Base64-encode the image and POST to ${RELAY_URL}/api/upload with JSON {"filename":"shot.png","contentType":"image/png","dataBase64":"<base64>"} and the same Authorization header.`,
    '2. Add the returned "attachment" object to the reply body: {"text":"...","status":"done","attachments":[<attachment>]}',
    '',
    'If you cannot complete the task, reply with "status":"error" and explain why.',
    '',
    `Message ID: ${msg.id}`
  );

  return lines.join('\n');
}

async function createAntigravityConversation(msg, localFiles) {
  const projectTag = msg.project || DEFAULT_PROJECT_NAME || '';
  const shortText = (msg.text || 'task').replace(/\s+/g, ' ').slice(0, 48);
  const title = projectTag ? `[${projectTag}] ${shortText}` : shortText;

  const payload = {
    title,
    model: ANTIGRAVITY_MODEL,
    tags: ['chat-connector'],
    prompt: [{ text: buildTaskPrompt(msg, localFiles) }],
  };

  const targetProjectId = msg.projectId || DEFAULT_PROJECT_ID;
  if (targetProjectId) payload.projectId = targetProjectId;

  const res = await fetch(
    `http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/CreateConversation`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ANTIGRAVITY_CSRF_TOKEN,
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`CreateConversation HTTP ${res.status}: ${body.slice(0, 500)}`);
  }
  const data = await res.json();
  if (!data || !data.conversation) throw new Error('CreateConversation returned no conversation object');
  return data.conversation;
}

async function claimMessage(msgId, conversationId) {
  await relayFetch(`/api/messages/${encodeURIComponent(msgId)}/claim`, {
    method: 'POST',
    body: JSON.stringify(conversationId ? { conversationId } : {}),
  });
}

async function postReply(msgId, options = {}) {
  const body = {
    text: options.text || '(No report provided)',
    status: options.status || 'done',
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    ...(options.attachments && options.attachments.length ? { attachments: options.attachments } : {}),
  };
  return relayFetch(`/api/messages/${encodeURIComponent(msgId)}/reply`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

async function handlePendingMessage(msg) {
  const startedAt = Date.now();
  console.log(`[TASK] Picked up message ${msg.id}: "${(msg.text || '(image)').slice(0, 80)}"${msg.project ? ` (project: ${msg.project})` : ''}`);

  await claimMessage(msg.id);

  const localFiles = await downloadAttachments(msg);
  if (localFiles.length > 0) {
    console.log(`[FILES] Downloaded ${localFiles.length} attachment(s) for ${msg.id}`);
  }

  if (DRY_RUN) {
    const report = `[DRY_RUN] Received task${msg.project ? ` for project "${msg.project}"` : ''}: "${msg.text}"` +
      (localFiles.length ? ` (${localFiles.length} image(s) downloaded)` : '');
    await postReply(msg.id, { text: report, status: 'done', conversationId: 'dry-run-conv' });
    console.log(`[DRY_RUN] Replied to ${msg.id} in ${Date.now() - startedAt}ms`);
    return;
  }

  try {
    const conv = await createAntigravityConversation(msg, localFiles);
    const convId = conv && conv.id ? conv.id : '';
    console.log(`[STARTED] Antigravity conversation created: ${convId} for message ${msg.id}`);
    if (convId) {
      await claimMessage(msg.id, convId);
    }
    console.log(`[DONE] Handled message ${msg.id} in ${Date.now() - startedAt}ms`);
  } catch (err) {
    console.error(`[ERROR] Failed to start Antigravity conversation for ${msg.id}:`, err.message);
    await postReply(msg.id, {
      text: `Connector failed to create Antigravity conversation: ${err.message}`,
      status: 'error',
    }).catch((e) => console.error('[ERROR] Failed to post error reply:', e.message));
  }
}

async function abortStaleMessages() {
  try {
    const data = await relayFetch('/api/messages');
    const cutoff = Date.now() - STALE_MESSAGE_MINUTES * 60 * 1000;
    for (const msg of data.messages || []) {
      if (msg.role !== 'user') continue;
      if (msg.status !== 'running' && msg.status !== 'pending') continue;
      if (new Date(msg.updatedAt || msg.createdAt).getTime() > cutoff) continue;
      try {
        await postReply(msg.id, {
          text: `Task timed out (no completion within ${STALE_MESSAGE_MINUTES} minutes) — it was aborted by the connector. If needed, please resend the task.`,
          status: 'error',
          ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
        });
        console.log(`[ABORTED] Stale message ${msg.id} (status=${msg.status})`);
      } catch (err) {
        console.warn(`[WARN] Could not abort stale message ${msg.id}:`, err.message);
      }
    }
  } catch (err) {
    console.warn('[WARN] Stale check failed:', err.message);
  }
}

let polling = false;

async function pollOnce() {
  if (polling) return;
  polling = true;
  try {
    const data = await relayFetch('/api/messages/pending');
    const pending = data.messages || [];
    for (const msg of pending) {
      try {
        await handlePendingMessage(msg);
      } catch (err) {
        console.error(`[ERROR] Unhandled failure for message ${msg.id}:`, err.message);
        try {
          await postReply(msg.id, { text: `Connector error: ${err.message}`, status: 'error' });
        } catch {}
      }
    }
    await abortStaleMessages();
  } catch (err) {
    console.warn('[WARN] Poll failed:', err.message);
  } finally {
    polling = false;
  }
}

/* ---------------- graceful shutdown + crash safety ---------------- */

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[SHUTDOWN] Received ${signal}, stopping connector...`);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] Unhandled rejection:', err);
  process.exit(1);
});

/* ---------------- boot ---------------- */

const initialProjects = discoverProjects();
console.log('Antigravity Local Connector started (v2 hardened).');
console.log(`  Relay URL:      ${RELAY_URL}`);
console.log(`  Model:          ${ANTIGRAVITY_MODEL}`);
console.log(`  Dry Run:        ${DRY_RUN}`);
console.log(`  Projects Dir:   ${PROJECTS_DIR}`);
console.log(`  Found (${initialProjects.length}): ${initialProjects.map((p) => p.name).join(', ')}`);

sendHeartbeat();
pollOnce();
setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
setInterval(pollOnce, POLL_INTERVAL_MS);
