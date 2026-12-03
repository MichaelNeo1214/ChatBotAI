# ChatBot AI — Multi-Provider Web AI Chatbot

> An API-key-powered web AI chatbot built for flexibility. Start chatting
> immediately using built-in **Free Models** hosted on the server, or plug in
> your own API keys (BYOK) from OpenAI, Google, Anthropic, DeepSeek, Groq, and
> any OpenAI-compatible provider.

## What it does

- **Built-in Free Models (Ready out of the box).** Visitors can open the app
  and chat immediately with zero sign-up or API key setup. The platform provides
  a curated pool of free models powered by the host's server-side API key.
- **Bring Your Own Key (BYOK).** Connect your own API keys for OpenAI, Google
  Gemini, Anthropic Claude, DeepSeek, Groq, or any custom OpenAI-compatible
  endpoint in **Settings → API Key** to unlock all frontier models. Keys are
  stored in your browser's IndexedDB and sent only on the requests that use
  them.
- **Rich replies.** Full Markdown support, tables, syntax-highlighted code
  blocks with one-click copy, and LaTeX math rendering powered by KaTeX.
- **Your history, on your device.** Conversations are saved locally in
  IndexedDB and grouped by date, with optional cloud persistence via Express +
  SQLite or Supabase.
- **Installable PWA.** Works as an installable Progressive Web App with an
  offline shell and maskable icons—no app store required.

---

## Quick start (local)

```bash
git clone [https://github.com/MichaelNeo1214/ChatBotAI.git](https://github.com/MichaelNeo1214/ChatBotAI.git)
cd ChatBotAI
npm install
npm run dev
```

Open <http://localhost:3000>. With no `.env` configured, the server runs in
**demo mode** and streams canned replies—useful for UI development and clearly
badged in the interface so it is never mistaken for a live model.

To activate the built-in free models, set one environment variable:

```bash
AI_API_KEY=your-api-key-here
```

That is the entire configuration needed for production. See `.env.example` for
additional options.

---

## Deployment (Vercel)

The canonical deployment target is **Vercel**, running as a static PWA paired
with serverless API functions.

1. Push the repository to GitHub and import it into Vercel (no custom build
   step required).
2. Add **one** environment variable in your Vercel project settings:

   | Variable | Value |
   | --- | --- |
   | `AI_API_KEY` | Server API key used to power the built-in free models (e.g., from <https://openrouter.ai/keys>) |

3. Deploy. Your domain (such as `chat.michaelap.my.id`) will immediately serve
   both the built-in free models and BYOK providers.

No external database is required to boot: the browser stores conversation
history in IndexedDB and sends the recent context with each turn, keeping
visitor data on the client.

### Persistent cloud storage on Vercel (zero data loss)

Vercel mounts the project read-only, so the account and conversation engine
keeps its SQLite file in `/tmp`. `/tmp` is per-instance: after a cold start a
fresh instance begins with an empty database and every account, chat and
encrypted BYOK record written by the previous instance is gone. To make the
deployment durable, set two variables (Turso's free tier is enough):

| Variable | Value |
| --- | --- |
| `TURSO_DATABASE_URL` | `libsql://your-db-your-name.turso.io` |
| `TURSO_AUTH_TOKEN` | a database token from `turso db tokens create` |

With them set, `src/db/durable.ts` restores the last snapshot into `/tmp`
before the engine opens the database and uploads a consistent copy (`VACUUM
INTO`) after every write. A request served from a mirrored instance returns
`X-Engine-Storage: mirrored`, and `GET /api/storage` reports the mirror's
state. Without them nothing breaks: the app still serves, and `/api/storage`
reports `durable: false` so the risk is visible instead of silent.

Serverless routing detail: in a plain `@vercel/node` project a
`[...path].ts` function matches only one path segment, so `vercel.json`
rewrites every engine family (`/api/auth/:path*` included) to
`/api/[...path]`. That is what makes the deployed build run the same Express
engine, sessions and storage as a local `npm start`; `api/auth/*` no longer
exists, so there is exactly one authentication implementation.

`.vercelignore` is load-bearing, not cosmetic. Because `vercel.json` sets
`outputDirectory: "."`, anything not excluded in `.vercelignore` is bundled and
served publicly—including `.env` and `data/chatbot.db`. Keep `.vercelignore`
updated whenever you add new local files.

### Self-hosting with Express + SQLite

`src/` includes a full Express server with SQLite persistence, email/password
authentication, and server-side sessions. Run it with `npm start` on any Node
22+ host or VPS. It serves the exact same frontend and API contract, and is
validated directly by the test suite.

---

## Built-in Free Models (Hosted Tier)

To make the chatbot accessible without requiring every visitor to obtain an API
key first, the server includes a hosted **Free Models** tier backed by an
OpenRouter API key configured by the site owner.

By default, `AI_MODEL` uses `openrouter/free` (the Free Models Router), which
automatically routes requests across available `:free` models at runtime—so
the app stays online even when individual free models are rotated or retired.
Because the gateway speaks the standard `/chat/completions` format, it shares
the exact same adapter as every other provider.

### Upstream rate limits & fair-use protection

- **Shared daily quota:** The upstream free pool allows roughly **50 requests
  per day** per account (rising to **~1,000 requests/day** after a one-time
  $10 credit top-up), capped at **20 requests per minute**.
- **Server-side key protection:** The host's API key stays strictly on the
  server and is never exposed to the browser.
- **Burst protection:** `CHAT_RATE_LIMIT_*` enforces a **per-minute** sliding
  window per visitor/account to prevent a single user from exhausting the
  shared daily pool. If the upstream daily limit is reached, the API surfaces
  the upstream `429` cleanly as a toast with a retry option.

For heavy or uninterrupted daily usage, users can switch to their own API key
at any time in **Settings → API Key**.

### Pinning a specific free model

`AI_MODEL` accepts any valid model ID supported by your gateway. Popular
`:free` model options:

| Model | Context | Notes |
| --- | --- | --- |
| `openrouter/free` | 200K | Auto-router across available free models (Default). |
| `thinkingmachines/inkling:free` | 1M | Reasoning + vision. |
| `nvidia/nemotron-3.5-lightning:free` | 1M | Fast responses, tool support. |
| `qwen/qwen3.8-27b:free` | 262K | Vision + tool support. |
| `cohere/north-mini-code:free` | 256K | Optimized for coding. |

Verify active model IDs on <https://openrouter.ai/models> before pinning, as
free rosters change periodically. Leave `AI_REASONING_EFFORT` empty when using
free models, since not all `:free` endpoints accept a `reasoning` parameter.

---

## Bring Your Own Key (BYOK)

Users can connect their own keys for **OpenAI (GPT-4o)**, **Google (Gemini)**,
**Anthropic (Claude)**, **DeepSeek**, **Groq**, or any **custom
OpenAI-compatible endpoint** via `src/providers/presets.ts`. Selecting a BYOK
model attaches your key via request headers:

| Header | Required | Purpose |
| --- | --- | --- |
| `X-Provider-Key` | yes | Your personal provider API key. |
| `X-Provider-Base-Url` | no | Custom base URL for self-hosted or compatible gateways. |
| `X-Provider-Model` | no | Override or pin a specific model ID. |

**Stateless key handling:** In stateless mode, your BYOK key is never saved in
a server database, never written to logs, and never echoed in responses or
errors—it is instantiated only for the duration of that single request and
discarded immediately afterward. On the client, keys remain in your browser's
local IndexedDB.

Selecting a provider preset without supplying a key returns
`400 {"code":"missing_api_key"}`; requesting an unrecognized model returns
`400 {"code":"unknown_model"}`.

---

## API Reference

| Method | Path | Availability | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Both | Liveness check, active provider, and demo mode status. |
| `POST` | `/api/chat` | Both | Send a chat turn; streams tokens via Server-Sent Events (SSE). |
| `POST` | `/api/image` | Both | Generate an image (requires a compatible BYOK key). |
| `GET` | `/api/auth/me` | Both | Return the signed-in user, or `null`. |
| `POST` | `/api/auth/signup` | Both | Register a new account. |
| `POST` | `/api/auth/login` | Both | Authenticate and start a session. |
| `POST` | `/api/auth/logout` | Both | End the active session. |
| `GET` | `/api/auth/firebase-config` | Both | Public Firebase web config, or `{ enabled: false }`. |
| `POST` | `/api/auth/google` | Both | Exchange a Firebase ID token for a session. |
| `POST` | `/api/auth/password-reset/request` | Both | Email a single-use reset link (always `200`). |
| `POST` | `/api/auth/password-reset/confirm` | Both | Set the new password, revoke old sessions. |
| `GET` | `/api/conversations` | Both | List saved conversations. |
| `GET` | `/api/conversations/:id` | Both | Fetch a conversation and its messages. |
| `PATCH` | `/api/conversations/:id` | Both | Rename a conversation. |
| `DELETE` | `/api/conversations/:id` | Both | Delete a conversation. |
| `GET` | `/api/conversations/sync` | Both | Every conversation plus its transcript (account hydration). |
| `POST` | `/api/conversations/sync` | Both | Upload local chats, idempotently, scoped to the caller. |

The frontend treats Express-only routes as optional: if they return `404` (as
in stateless Vercel mode), the app seamlessly operates in guest mode with
IndexedDB storage.

### `POST /api/chat`

```json
{ "message": "Hello", "model": "OpenRouter Free", "history": [] }
```

Responses stream back as Server-Sent Events:

```text
event: meta
data: {"model":"openrouter/free"}

event: delta
data: {"text":"Hello"}

event: done
data: {"content":"Hello there"}
```

- Errors occurring **before** the first streamed token return a standard
  non-2xx JSON response carrying the upstream status and message.
- Errors occurring **after** streaming begins emit `event: error` while
  preserving all tokens already rendered.
- Rate-limited requests return `429` with a `Retry-After` header and surface a
  countdown toast with a retry button in the UI.

---

## Configuration

All environment variables are documented in `.env.example`. Key settings:

| Variable | Default | Notes |
| --- | --- | --- |
| `AI_PROVIDER` | *(empty)* | Auto-selects live provider when `AI_API_KEY` is set, or `mock` when empty. |
| `AI_API_KEY` | *(empty)* | Server API key powering the built-in free models. |
| `AI_MODEL` | `openrouter/free` | Default model ID for the built-in free tier. |
| `AI_BASE_URL` | `https://openrouter.ai/api/v1` | Upstream OpenAI-compatible gateway URL. |
| `AI_REASONING_EFFORT` | *(empty)* | `low`…`max` (omitted when empty). |
| `CHAT_RATE_LIMIT_PER_OWNER` | `5` | Maximum requests per minute per browser/account. |
| `TRUST_PROXY` | `0` | See security note below before enabling. |
| `CORS_ORIGINS` | localhost only | Comma-separated origin allowlist. |

### `TRUST_PROXY` warning

`TRUST_PROXY` is **disabled (`0`) by default**. Setting a non-zero value
instructs Express to trust client-supplied `X-Forwarded-For` headers when
determining `req.ip`, which would allow callers to spoof IP addresses and
bypass per-IP rate limits if exposed directly to the internet. Enable it only
when running behind a trusted reverse proxy and set it to the exact hop count.

---

## Security notes

- **Static file allowlist:** The server exposes only an explicit allowlist
  (`css/`, `js/`, `icons/`, `components/`, `manifest.json`, `sw.js`) rather
  than the repository root, keeping `data/chatbot.db`, `.env`, `src/`, and
  `test/` inaccessible over HTTP.
- **Authentication & sessions:** Passwords are hashed with `scrypt` from
  `node:crypto`. Session tokens are stored only as SHA-256 hashes inside
  `httpOnly`, `sameSite=lax` cookies.
- **Google Sign-In:** The browser receives a Firebase ID token; the server
  verifies the RS256 signature against Google's public JWKS and checks `aud`,
  `iss`, `exp`, `sub` and `email_verified` before creating or linking an
  account. No service-account key is stored anywhere.
- **Password reset:** Links carry 32 random bytes; only the SHA-256 digest is
  stored (`password_reset_tokens`), links expire after 30 minutes and are
  single-use, the request endpoint answers identically for unknown addresses,
  and confirming a reset deletes every existing session before issuing a new
  one.
- **Timing-safe login:** Failed logins validate against a dummy hash when an
  account does not exist to prevent email enumeration via response timing.
- **XSS & KaTeX hardening:** All rendered model output is sanitized with
  DOMPurify before DOM insertion, and KaTeX executes with `trust: false` to
  block `\href` and `\htmlClass` markup injection.

---

## Development

```bash
npm run dev        # Start local dev server in watch mode
npm run typecheck  # Run TypeScript compiler check (tsc --noEmit)
npm test           # Run the automated test suite (node --test)
```

### Project layout

```text
index.html              Application shell
css/style.css           Dark & light theme styles
js/ui.js                Toasts, error boundaries, and server-status banners
js/markdown-math.js     LaTeX extraction and KaTeX rendering
js/script.js            Core chat client, streaming, and BYOK key manager
sw.js                   PWA service worker
api/                    Stateless Vercel serverless entrypoints
src/                    Express server, provider adapters, SQLite, and auth
test/                   Automated test suite (node:test)
```

---

## Accounts: Google Sign-In and email password reset

Sign-in and sign-up offer exactly two methods: email + password, and Google.

### Firebase Spark (free)

1. Create a project at <https://console.firebase.google.com> (Spark plan).
2. Authentication -> Sign-in method -> enable **Google**.
3. Project settings -> General -> add a **Web app** and copy the config into
   `.env`:

```bash
FIREBASE_API_KEY=...
FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
FIREBASE_PROJECT_ID=your-project
FIREBASE_APP_ID=1:1234567890:web:abcdef
```

4. Authentication -> Settings -> **Authorized domains**: add `localhost` and
   your deployment host.

The browser SDK is vendored under `vendor/firebase/13.1.0/`, so the auth page
keeps `script-src 'self'`; the popup itself runs on `<project>.firebaseapp.com`,
which the auth page's CSP allows in `frame-src`.

### Free SMTP for reset links

Any standard SMTP relay works — a Gmail App Password, Brevo's free tier, or
Resend's SMTP bridge:

```bash
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=you@gmail.com
SMTP_PASS=your-16-character-app-password
SMTP_FROM=you@gmail.com
```

With no SMTP configured, the reset link is printed to the server log and, when
`NODE_ENV` is not `production`, returned as `devResetUrl` so the flow can be
completed without a mailbox.

---

## Roadmap / Not yet wired

- Billing, Usage, Analytics, 2FA, and password change panels in Settings are UI
  scaffolds awaiting backend service integration.
- Plugins and Skills menus are placeholders.

---

## License

No license has been specified yet. Add a `LICENSE` file before distributing
this project or accepting external contributions.
