# Antigravity Chat Connector

A lightweight personal chat website hosted on **Render** plus a local **connector script** running on your PC that creates Antigravity conversations for incoming tasks and receives their reports back in the chat.

Zero external npm dependencies (uses Node.js 18+ built-ins).

## How It Works

1. You open your Render website from any browser or phone and enter your `SHARED_SECRET`.
2. You pick a target project (or use the default) and send a message.
3. `connector.js` on your PC polls `GET /api/messages/pending`, claims the message, and calls Antigravity's local `ConversationService/CreateConversation` API.
4. The spawned Antigravity conversation performs the task and POSTs its final report back to `POST /api/messages/:id/reply`.
5. The report appears live in the web chat via Server-Sent Events (SSE).

## Quick Local Test

```powershell
# Terminal 1: start the relay web server
$env:SHARED_SECRET = "my-local-test-secret"
npm start

# Terminal 2: start the connector in dry-run mode
$env:RELAY_URL = "http://localhost:3000"
$env:SHARED_SECRET = "my-local-test-secret"
$env:DRY_RUN = "true"
npm run connector
```

Open `http://localhost:3000`, enter `my-local-test-secret`, and send a test message.

## Deploy to Render

1. Push this folder to a new private GitHub repository.
2. In your Render dashboard (`https://dashboard.render.com`), click **New → Blueprint** (uses `render.yaml`) or **New → Web Service**.
3. Connect the repository. `render.yaml` automatically configures:
   - Runtime: `node` (free plan)
   - Start command: `node server.js`
   - Health check: `/health`
   - Environment variable: `SHARED_SECRET` (auto-generated)
4. Copy the generated `SHARED_SECRET` from Render's **Environment** tab and your service URL (`https://<your-service>.onrender.com`).

## Run the Local Connector

Create a `.env` file locally (never commit it):

```env
RELAY_URL=https://<your-service>.onrender.com
SHARED_SECRET=<same-secret-from-render>
ANTIGRAVITY_MODEL=flash
ANTIGRAVITY_PROJECT_NAME=my-default-project
PROJECTS_JSON=[{"name":"antigravity-chat-connector"},{"name":"BIOMECHASOFT"}]
```

Then run `npm run connector` from an Antigravity shell (where `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set automatically).

> **Note:** On Render's free tier, `data/messages.json` is ephemeral across restarts/redeploys. For permanent history later, you can connect a Postgres database.
