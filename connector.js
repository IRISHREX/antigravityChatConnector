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
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';

let projects = [];
if (process.env.PROJECTS_JSON) {
  try {
    const parsed = JSON.parse(process.env.PROJECTS_JSON);
    if (Array.isArray(parsed)) projects = parsed;
  } catch (err) {
    console.warn('[WARN] Could not parse PROJECTS_JSON:', err.message);
  }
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

async function sendHeartbeat() {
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

function buildTaskPrompt(msg) {
  const projectLine = msg.project
    ? `Target project requested by user: ${msg.project}`
    : DEFAULT_PROJECT_NAME
      ? `Default target project: ${DEFAULT_PROJECT_NAME}`
      : 'Target project: current default project';

  return [
    'This task arrived from the user via their personal Render Chat Connector.',
    projectLine,
    '',
    'User message:',
    msg.text,
    '',
    'When you complete the task, send your concise final report back to the user chat by making a POST request to:',
    `${RELAY_URL}/api/messages/${msg.id}/reply`,
    'with headers:',
    `  Content-Type: application/json`,
    `  Authorization: Bearer ${SHARED_SECRET}`,
    'and JSON body:',
    '  {"text": "<your final report>", "status": "done"}',
    'If you cannot complete the task, POST with "status": "error" and explain why.',
  ].join('\n');
}

async function createAntigravityConversation(msg) {
  const projectTag = msg.project || DEFAULT_PROJECT_NAME || '';
  const shortText = msg.text.replace(/\s+/g, ' ').slice(0, 48);
  const title = projectTag ? `[${projectTag}] ${shortText}` : shortText;

  const payload = {
    title,
    model: ANTIGRAVITY_MODEL,
    tags: ['chat-connector'],
    prompt: [{ text: buildTaskPrompt(msg) }],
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

  // Atomically claim the message so it won't be picked up twice
  await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/claim`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

  if (DRY_RUN) {
    const report = `[DRY_RUN] Received task${msg.project ? ` for project "${msg.project}"` : ''}: "${msg.text}"`;
    await relayFetch(`/api/messages/${encodeURIComponent(msg.id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text: report, status: 'done', conversationId: 'dry-run-conv' }),
    });
    console.log(`[DRY_RUN] Replied to message ${msg.id}`);
    return;
  }

  try {
    const conv = await createAntigravityConversation(msg);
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

console.log(`Antigravity Local Connector started.`);
console.log(`  Relay URL: ${RELAY_URL}`);
console.log(`  Model:     ${ANTIGRAVITY_MODEL}`);
console.log(`  Dry Run:   ${DRY_RUN}`);
if (DEFAULT_PROJECT_NAME || DEFAULT_PROJECT_ID) {
  console.log(`  Default Project: ${DEFAULT_PROJECT_NAME || DEFAULT_PROJECT_ID}`);
}

sendHeartbeat();
pollOnce();
setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
setInterval(pollOnce, POLL_INTERVAL_MS);
