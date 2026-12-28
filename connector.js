const fs = require('fs');
const path = require('path');
const os = require('os');

/* =====================================================================
   Antigravity Local Connector — hardened production build
   Receives tasks from Render chat relay, starts Antigravity conversations,
   downloads user screenshots, and posts reports back into the chat.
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
const STALE_MESSAGE_MINUTES = Number(process.env.STALE_MESSAGE_MINUTES) || 30; // auto-abort long-running tasks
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

/* ---------------- resilient HTTP wrapper with retries ---------------- */

async function fetchWithRetry(url, options = {}, attempt = 0) {
  const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
  try {
    const res = await fetch(url, options);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    try {
      return res.json();
    } catch {
      return await res.text();
    }
  } catch (err) {
    if (attempt < MAX_RETRIES && (err.message.includes('fetch failed') || err.message.startsWith('HTTP 429') || err.message.startsWith('HTTP 5'))) {
      await sleep(backoff);
      return fetchWithRetry(url, options, attempt + 1);
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function relayFetch(route, options = {}, attempt = 0) {
  return fetchWithRetry(`${RELAY_URL}${route}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SHARED_SECRET}`,
      ...(options.headers || {}),
    },
  }, attempt);
}

/* ---------------- project discovery ---------------- */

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

/* ---------------- attachments (download + upload back to chat) ---------------- */

function ensureDownloadsDir() {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

async function downloadAttachments(msg) {
  const localFiles = [];
  if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) return localFiles;
  ensureDownloadsDir();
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

async function uploadAttachmentToChat(filename, buffer, contentType) {
  const dataBase64 = buffer.toString('base64');
  try {
    const result = await relayFetch('/api/upload', {
      method: 'POST',
      body: JSON.stringify({ filename, contentType, dataBase64 }),
    });
    return result.attachment || null;
  } catch (err) {
    console.error('[ERROR] Failed to upload attachment to chat:', err.message);
    return null;
  }
}

async function postReplyToChat(msgId, options = {}) {
  const body = {
    text: options.text || '(No report provided)',
    status: options.status || 'done',
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
  };
  if (options.attachments && options.attachments.length) {
    body.attachments = options.attachments;
  }
  return relayFetch(`/api/messages/${encodeURIComponent(msgId)}/reply`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/* ---------------- Antigravity conversation API ---------------- */

function buildTaskPrompt(msg, localFiles) {
  const lines = [
    'This task arrived from the user via their personal Render Chat Connector.',
    '',
  ];

  if (msg.project) lines.push(`Target project requested by user: ${msg.project}`);
  if (msg.projectPath) lines.push(`Target project folder path: ${msg.projectPath}`);
  if (!msg.project && DEFAULT_PROJECT_NAME) lines.push(`Default target project: ${DEFAULT_PROJECT_NAME}`);

  lines.push('', 'User message:', msg.text || '(see attached image)', '');

  if (localFiles.length > 0) {
    lines.push('Attached image(s) downloaded locally (inspect with read_file):');
    for (const f of localFiles) lines.push(`- ${f.localPath} (${f.filename}, ${f.size} bytes)`);
    lines.push('');
  }

  lines.push(
    'Task reply instructions:',
    '- Once you finish the task, send your final report back to the user chat:',
    `POST ${RELAY_URL}/api/messages/${msg.id}/reply`,
    'Headers: Content-Type: application/json, Authorization: Bearer <shared-secret>',
    'Body: {"text": "<final report>", "status": "done"}',
    '',
    '- To send a screenshot/image back to the user:',
    `1. Base64-encode the image, POST ${RELAY_URL}/api/upload with JSON {"filename":"shot.png","contentType":"image/png","dataBase64":"<base64>"} and the same Authorization header.`,
    '2. Include the returned attachment object in the reply body:',
    '   {"text":"...","status":"done","attachments":[{"key":"...","url":"...","filename":"..."}]}',
    '',
    '- If you cannot complete the task, reply with "status":"error" and explain why.',
    '',
    `Message ID: ${msg.id}`,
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

/* ---------------- message lifecycle handlers ---------------- */

async function claimMessage(msgId, conversationId) {
  await relayFetch(`/api/messages/${encodeURIComponent(msgId)}/claim`, {
    method: 'POST',
    body: JSON.stringify(conversationId ? { conversationId } : {}),
  });
}

async function handlePendingMessage(msg) {
  const startedAt = Date.now();
  console.log(`[TASK] Picked up message ${msg.id}: "${(msg.text || '(image)').slice(0, 80)}"${msg.project ? ` (project: ${msg.project})` : ''}`);

  // Atomically claim so no other connector instance picks it up
  await claimMessage(msg.id);

  const localFiles = await downloadAttachments(msg);
  if (localFiles.length > 0) {
    console.log(`[FILES] Downloaded ${localFiles.length} attachment(s) for ${msg.id}`);
  }

  if (DRY_RUN) {
    const report = `[DRY_RUN] Received task${msg.project ? ` for project "${msg.project}"` : ''}: "${msg.text}"` +
      (localFiles.length ? ` (${localFiles.length} image(s) downloaded)` : '');
    await postReplyToChat(msg.id, { text: report, status: 'done', conversationId: 'dry-run-conv' });
    console.log(`[DRY_RUN] Replied to message ${msg.id} in ${Date.now() - startedAt}ms`);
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
    await postReplyToChat(msg.id, {
      text: `Connector failed to create Antigravity conversation: ${err.message}`,
      status: 'error',
    }).catch((e) => console.error('[ERROR] Failed to post error reply:', e.message));
  }
}

/* ---------------- stale message cleanup ---------------- */

async function abortStaleMessages(messages) {
  const cutoff = Date.now() - STALE_MESSAGE_MINUTES * 60 * 1000;
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    if (msg.status !== 'running' && msg.status !== 'pending') continue;
    if (msg.status === 'pending' && new Date(msg.updatedAt).getTime() > cutoff) continue;

    try {
      await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/claim`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await postReplyToChat(msg.id, {
        text: `Connector task timed out (no completion within ${STALE_MESSAGE_MINUTES} minutes). Task aborted.`,
        status: 'error',
      });
      console.log(`[ABORTED] Stale message ${msg.id} (status=${msg.status})`);
    } catch (err) {
      console.warn(`[WARN] Could not abort stale message ${msg.id}:`, err.message);
    }
  }
}

/* ---------------- polling loop ---------------- */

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
          await postReplyToChat(msg.id, { text: `Connector error: ${err.message}`, status: 'error' }).catch(() => {});
        } catch {}
      }
    }
    // Abort any tasks left running too long (from prior connector crashes)
    await abortStaleMessages(data.messages || []);
  } catch (err) {
    console.warn('[WARN] Poll failed:', err.message);
  } finally {
    polling = false;
  }
}

/* ---------------- heartbeat ---------------- */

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

/* ---------------- graceful shutdown ---------------- */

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
console.log('Antigravity Local Connector started (hardened).');
console.log(`  Relay URL:      ${RELAY_URL}`);
console.log(`  Model:          ${ANTIGRAVITY_MODEL}`);
console.log(`  Dry Run:        ${DRY_RUN}`);
console.log(`  Projects Dir:   ${PROJECTS_DIR}`);
console.log(`  Found (${initialProjects.length}): ${initialProjects.map((p) => p.name).join(', ')}`);

sendHeartbeat();
pollOnce();
setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
setInterval(pollOnce, POLL_INTERVAL_MS);
