const fs = require('fs');
const path = require('path');
const os = require('os');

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
const ANTIGRAVITY_MODEL = process.env.ANTIGRAVITY_MODEL || 'flash';
const ANTIGRAVITY_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const ANTIGRAVITY_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const DEFAULT_PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID || '';
const DEFAULT_PROJECT_NAME = process.env.ANTIGRAVITY_PROJECT_NAME || '';
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.dirname(__dirname);
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';

function discoverProjects() {
  const list = [];
  const seen = new Set();

  // 1. Auto-scan PROJECTS_DIR for local project folders
  if (PROJECTS_DIR && fs.existsSync(PROJECTS_DIR)) {
    try {
      const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const key = entry.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          name: entry.name,
          path: path.join(PROJECTS_DIR, entry.name),
        });
      }
    } catch (err) {
      console.warn('[WARN] Could not scan PROJECTS_DIR:', err.message);
    }
  }

  // 2. Merge optional PROJECTS_JSON overrides/additions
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

if (!SHARED_SECRET) {
  console.error('[ERROR] SHARED_SECRET is required. Set it in .env or environment variables.');
  process.exit(1);
}

if (!DRY_RUN && (!ANTIGRAVITY_LS_ADDRESS || !ANTIGRAVITY_CSRF_TOKEN)) {
  console.error(
    '[ERROR] ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are not set.\n' +
    'Run connector.js from an Antigravity shell, provide those env vars, or set DRY_RUN=true to test.'
  );
  process.exit(1);
}

async function relayFetch(route, options = {}) {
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
    throw new Error(`Relay ${route} failed (${res.status}): ${body}`);
  }
  return res.json();
}

async function downloadAttachments(msg) {
  const localFiles = [];
  if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) return localFiles;
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  for (const att of msg.attachments) {
    try {
      const targetUrl = att.url.startsWith('http')
        ? att.url
        : `${RELAY_URL}${att.url}`;
      const res = await fetch(targetUrl, {
        headers: { Authorization: `Bearer ${SHARED_SECRET}` },
      });
      if (!res.ok) {
        console.warn(`[WARN] Failed to download attachment ${att.filename}: ${res.status}`);
        continue;
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const safeName = (att.filename || 'image.png').replace(/[^a-zA-Z0-9._-]/g, '_');
      const localPath = path.join(DOWNLOADS_DIR, `${msg.id.slice(0, 8)}-${safeName}`);
      fs.writeFileSync(localPath, buffer);
      localFiles.push({ filename: safeName, localPath, contentType: att.contentType });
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
  const lines = [
    'This task arrived from the user via their personal Render Chat Connector.',
  ];

  if (msg.project) {
    lines.push(`Target project requested by user: ${msg.project}`);
  } else if (DEFAULT_PROJECT_NAME) {
    lines.push(`Default target project: ${DEFAULT_PROJECT_NAME}`);
  }
  if (msg.projectPath) {
    lines.push(`Target project folder path: ${msg.projectPath}`);
  }

  lines.push('', 'User message:', msg.text);

  if (localFiles.length > 0) {
    lines.push('', 'Attached image(s) downloaded locally (inspect with read_file):');
    for (const f of localFiles) {
      lines.push(`- ${f.localPath} (${f.filename})`);
    }
  }

  lines.push(
    '',
    'When you complete the task, send your concise final report back to the user chat by making a POST request to:',
    `${RELAY_URL}/api/messages/${msg.id}/reply`,
    'with headers:',
    '  Content-Type: application/json',
    `  Authorization: Bearer ${SHARED_SECRET}`,
    'and JSON body:',
    '  {"text": "<your final report>", "status": "done"}',
    '',
    'If you want to send a screenshot/image back to the user:',
    `1. Base64-encode the image and POST to ${RELAY_URL}/api/upload with JSON {"filename":"shot.png","contentType":"image/png","dataBase64":"<base64>"} and the same Authorization header.`,
    '2. Include the returned "attachment" object inside an "attachments": [<attachment>] array in your /reply JSON body.',
    '',
    'If you cannot complete the task, POST with "status": "error" and explain why.'
  );

  return lines.join('\n');
}

async function createAntigravityConversation(msg, localFiles) {
  const projectTag = msg.project || DEFAULT_PROJECT_NAME || '';
  const shortText = msg.text.replace(/\s+/g, ' ').slice(0, 48);
  const title = projectTag ? `[${projectTag}] ${shortText}` : shortText;

  const payload = {
    title,
    model: ANTIGRAVITY_MODEL,
    tags: ['chat-connector'],
    prompt: [{ text: buildTaskPrompt(msg, localFiles) }],
  };

  const targetProjectId = msg.projectId || DEFAULT_PROJECT_ID;
  if (targetProjectId) {
    payload.projectId = targetProjectId;
  }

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
    throw new Error(`CreateConversation failed (${res.status}): ${body}`);
  }
  const data = await res.json();
  return data.conversation;
}

async function handlePendingMessage(msg) {
  console.log(`[TASK] Picked up message ${msg.id}: "${msg.text.slice(0, 80)}"${msg.project ? ` (project: ${msg.project})` : ''}`);

  await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/claim`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

  const localFiles = await downloadAttachments(msg);
  if (localFiles.length > 0) {
    console.log(`[FILES] Downloaded ${localFiles.length} attachment(s) for ${msg.id}`);
  }

  if (DRY_RUN) {
    const report = `[DRY_RUN] Received task${msg.project ? ` for project "${msg.project}"` : ''}: "${msg.text}"` +
      (localFiles.length ? ` (${localFiles.length} image(s) downloaded)` : '');
    await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text: report, status: 'done', conversationId: 'dry-run-conv' }),
    });
    console.log(`[DRY_RUN] Replied to message ${msg.id}`);
    return;
  }

  try {
    const conv = await createAntigravityConversation(msg, localFiles);
    const convId = conv && conv.id ? conv.id : '';
    console.log(`[STARTED] Conversation created: ${convId}`);
    if (convId) {
      await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/claim`, {
        method: 'POST',
        body: JSON.stringify({ conversationId: convId }),
      });
    }
  } catch (err) {
    console.error(`[ERROR] Failed to start conversation for ${msg.id}:`, err.message);
    await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({
        text: `Connector failed to create Antigravity conversation: ${err.message}`,
        status: 'error',
      }),
    }).catch(() => {});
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
      await handlePendingMessage(msg);
    }
  } catch (err) {
    console.warn('[WARN] Poll failed:', err.message);
  } finally {
    polling = false;
  }
}

const initialProjects = discoverProjects();
console.log('Antigravity Local Connector started.');
console.log(`  Relay URL:    ${RELAY_URL}`);
console.log(`  Model:        ${ANTIGRAVITY_MODEL}`);
console.log(`  Dry Run:      ${DRY_RUN}`);
console.log(`  Projects Dir: ${PROJECTS_DIR}`);
console.log(`  Found (${initialProjects.length}): ${initialProjects.map((p) => p.name).join(', ')}`);

sendHeartbeat();
pollOnce();
setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
setInterval(pollOnce, POLL_INTERVAL_MS);
