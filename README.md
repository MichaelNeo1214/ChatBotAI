# ChatBotAI — Enterprise Multi-Model AI Workspace

> One installable workspace that combines a multi-provider chat engine, a
> multimodal AI toolkit, and a productivity/developer platform — on a single
> Node process with SQLite, or on Vercel's serverless runtime.

ChatBotAI is not a chat demo with extra buttons. It is a full application:
accounts, streaming conversations, retrieval over your own files, web research,
image and voice tools, a document canvas, scheduled automation, team
workspaces, an admin console, and a versioned public API with TypeScript and
Python SDKs. It runs offline in a deterministic demo mode, serves a sponsored
free tier from the deployment's OpenRouter key, and lets every user attach
their own provider keys when they want more.

---

## Table of contents

1. [Project overview & vision](#1-project-overview--vision)
2. [Hybrid API key architecture](#2-hybrid-api-key-architecture)
3. [Complete feature breakdown](#3-complete-feature-breakdown)
4. [Tech stack & repository structure](#4-tech-stack--repository-structure)
5. [Database architecture](#5-database-architecture)
6. [Environment variables reference](#6-environment-variables-reference)
7. [Getting started, tests & deployment](#7-getting-started-tests--deployment)
8. [Security & AI safety model](#8-security--ai-safety-model)
9. [Developer API & SDK quickstart](#9-developer-api--sdk-quickstart)
10. [Operational notes & known limits](#10-operational-notes--known-limits)

---

## 1. Project overview & vision

The product has three layers that share one identity, one database and one API:

| Layer | What it gives the user |
| --- | --- |
| **AI Conversation Engine** | Streaming chat with branching message trees, temporary chats, retrieval-augmented answers, web search, deep research, memory and personalization. |
| **Multimodal AI Tools** | Image generation/editing, vision analysis, brush-based inpainting/outpainting, speech-to-text, text-to-speech, live voice mode, a Python sandbox and spreadsheet analysis. |
| **Productivity & Developer Ecosystem** | Projects and workspaces with RBAC, a split-screen canvas, scheduled tasks, notifications, assistants and agents, a marketplace, integrations, billing, admin, and `/api/v1` + SDKs. |

The design goals are deliberate:

- **Runs with no credentials.** With an empty environment the server selects a
  mock provider, so `npm start` streams labelled canned replies and every UI
  surface can be exercised offline.
- **One process, no external database.** SQLite through Node's built-in
  `node:sqlite`; no ORM, no migration tool, no Docker requirement.
- **Self-hosted dependencies.** DOMPurify, KaTeX, PDF.js, the Supabase client,
  Inter and Font Awesome are vendored under `vendor/`, so CSP stays at
  `script-src 'self'` and the app works offline.
- **Deterministic fallbacks.** Image, voice, push, email and sandbox adapters
  degrade to documented local behaviour instead of failing a control.

### High-level architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                              BROWSER (installable PWA)                       │
│  index.html · css/style.css · js/*.js (27 modules) · sw.js · IndexedDB cache  │
│  ┌───────────────┬────────────────┬─────────────────┬──────────────────────┐ │
│  │ Chat surface  │ Workspace      │ Settings modal  │ Drawers / modals     │ │
│  │ messages,     │ nav: Memory,   │ 15 panels,      │ Admin, Developer,    │ │
│  │ composer, SSE │ Images,        │ account, MFA,   │ Projects, Tasks,     │ │
│  │ branching     │ Projects, …    │ feedback        │ Memory, Canvas, …    │ │
│  └───────────────┴────────────────┴─────────────────┴──────────────────────┘ │
└───────────────────────────────────┬──────────────────────────────────────────┘
                                    │  fetch / EventSource (same origin)
┌───────────────────────────────────▼──────────────────────────────────────────┐
│                         HTTP API (Express or Vercel functions)               │
│  security headers · CORS · body limits · owner identification · route mounts  │
├──────────────┬──────────────┬──────────────┬──────────────┬──────────────────┤
│ 1 AUTH       │ 2 CONVERSA-  │ 3 AI GATEWAY │ 4 AI TOOLS   │ 5 PRODUCTIVITY   │
│ sessions,    │   TION       │ provider     │ image, voice │ projects, tasks, │
│ scrypt, TOTP │   ENGINE     │ routing,     │ sandbox,     │ canvas, memory,  │
│ email verify │ messages,    │ free pool,   │ research,    │ assistants,      │
│              │ branches,    │ BYOK decrypt │ knowledge    │ notifications    │
│              │ shares       │ rate limits  │ RAG          │ integrations     │
├──────────────┼──────────────┼──────────────┼──────────────┼──────────────────┤
│ 6 STORAGE    │ 7 ACCOUNT    │ 8 ADMIN      │ 9 DEVELOPER  │                  │
│ files, RAG   │ settings,    │ metrics,     │ API keys,    │                  │
│ chunks,      │ usage,       │ flags, CMS,  │ webhooks,    │                  │
│ backups      │ billing      │ moderation   │ /api/v1      │                  │
└──────────────┴──────────────┴──────────────┴──────────────┴──────────────────┘
                                    │
┌───────────────────────────────────▼──────────────────────────────────────────┐
│  SQLite (node:sqlite) — 71 tables, idempotent schema, per-owner isolation     │
│  users · conversations · messages · knowledge_chunks · tasks · usage_logs …   │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Hybrid API key architecture

Every chat turn is served by exactly one of two credential tiers. The tier is
resolved server-side; the browser never receives a platform key.

### Tier 1 — Platform-sponsored free pool

- Powered by the deployment's `OPENROUTER_API_KEY` (falling back to
  `AI_API_KEY` when unset).
- The default model is `openrouter/free`, OpenRouter's **Free Models Router**,
  which selects among `:free` endpoints at request time. Pinning a model is
  possible with `AI_MODEL`.
- Guarded by three independent limits:
  - fixed-window request limits (`CHAT_RATE_LIMIT_PER_OWNER`,
    `CHAT_RATE_LIMIT_PER_IP`, `CHAT_RATE_LIMIT_WINDOW_MS`);
  - a per-user daily cap (`PLATFORM_FREE_DAILY_MESSAGE_CAP`, default 50);
  - a per-user concurrency cap (`PLATFORM_FREE_MAX_CONCURRENT`, default 2).
- It never borrows a user's key, and a user's BYOK failure never silently
  charges the platform pool unless `ALLOW_BYOK_FALLBACK_TO_FREE=true`.

### Tier 2 — User Bring Your Own Key (BYOK)

Users can attach keys for OpenRouter, OpenAI, Anthropic, Google Gemini,
DeepSeek, Groq, Mistral, xAI, Together, Fireworks, or any custom
OpenAI/Anthropic-compatible base URL.

- Keys are encrypted at rest with **AES-256-GCM** envelope encryption using
  `BYOK_ENCRYPTION_KEY` (base64, exactly 32 bytes). Plaintext keys are never
  stored, logged, or returned to the client. The API only ever reports a
  masked hint and a `hasKey` flag.
- A BYOK turn bypasses the platform daily free-message cap because the user is
  paying for it, while still passing through validation and moderation.
- Provider selection is recorded per conversation; a stored key is decrypted
  only inside the gateway request that needs it.

### Resolution order

```
explicit BYOK provider + usable key  ──►  that provider, user's quota
        │  key unavailable
        ▼
ALLOW_BYOK_FALLBACK_TO_FREE=true ?  ──►  platform free pool
        │  false (default)
        ▼
      client receives byok_key_unavailable (no hidden spend)

no BYOK choice                       ──►  platform free pool
no platform key at all               ──►  mock provider (offline demo mode)
```

Model labels shown in the composer are mapped to real upstream ids with
`AI_MODEL_MAP` (JSON). Unmapped labels fall back to `AI_MODEL`.

---

## 3. Complete feature breakdown

### 3.1 Core chat & conversation engine

- **SSE streaming** (`POST /api/chat`) with `meta`, `delta`, `refusal`,
  `done` and error frames; the client renders tokens as they arrive.
- **Message-tree branching** — regenerate or edit any turn and page through
  sibling responses with the `< 1/N >` switcher. The full tree is persisted,
  not just the visible path.
- **Temporary chat** — excluded from history and purged after
  `TEMPORARY_CHAT_RETENTION_HOURS` (default 24) by the retention service.
- **Fork conversation**, rename, archive, delete, and full-text search across
  titles and message bodies.
- **Exports** — JSON (complete tree), Markdown, plain text, styled HTML, PDF,
  DOCX, CSV, and a ZIP of attachments. PDF/DOCX writers are dependency-free
  implementations in `src/services/pdf.ts` and the export helpers.
- **Sharing** — PII-redacted, password-protected links with expiry, revocable
  from the share dialog.
- **Composer** — attachments, tool palette, web/research toggles, dictation,
  per-conversation memory toggle, model picker.

### 3.2 Multimodal input, retrieval & research

- **File ingest** — PDF, DOCX, XLSX, PPTX, CSV, Markdown, source code, audio
  and video. Parsers extract text and page/sheet/slide coordinates; images are
  routed to vision models.
- **Knowledge bases** — upload, list, select per message, delete. Documents
  are chunked, embedded, and retrieved with page-level citations rendered
  beside the answer. A same-origin, SSRF-guarded proxy serves remote image
  thumbnails under the CSP's `img-src 'self'`.
- **Web search** — adapter selected by `SEARCH_PROVIDER` (`auto`, Tavily,
  Brave, Serper, SearXNG, or credential-free DuckDuckGo Lite). Filters cover
  type (web/news/images), date range, include/exclude domains.
- **Deep research** — multi-step plan, per-subtopic page reading, progress
  panel, resume/history, citation report, and PDF/DOCX export.
- **Vision modes** — describe, OCR, screenshot, chart, diagram, scanned
  document, graph, product photo, and image comparison.
- **Image studio** — generation batches, reference-image editing, mask brush
  with inpainting and outpainting, saved image library.

### 3.3 Memory & personalization

- Persistent memories with category, confidence and source.
- Automatic candidate detection after a conversation, with an approval queue;
  nothing enters long-term memory without consent (unless the user enables
  auto-approve).
- Conflict resolution when a new fact contradicts an old one, edit/delete,
  per-conversation opt-out, and a temporary-chat override.
- Personalization settings (nickname, occupation, instructions, response
  style) are injected into the system prompt and never leak into exports.

### 3.4 Voice

- **Input** — push-to-talk, voice activity detection, live transcript editing
  before send, and audio-file transcription.
- **Output** — read-aloud for any message with per-message stop, playback
  history, and voice/speed selection.
- **Live voice mode** — continuous listen → transcribe → answer → speak loop
  with barge-in. Server adapters use `VOICE_API_KEY` or the caller's own key;
  the browser Web Speech API is the final fallback.

### 3.5 Canvas & documents

Split-screen editor with rich text, Markdown and code modes; autosave;
version history with diff; inline AI transforms (rewrite, shorten, expand,
translate, fix grammar); export to Markdown/HTML/text; and "open in canvas"
from a chat answer.

### 3.6 Automation, activity & notifications

- Server-side scheduled tasks: one-off and recurring, timezone-aware, with
  idempotency keys, exponential backoff, retry limits, execution history and
  cancellation of running executions.
- **Notification center** and **activity feed** with unread badges, filters and
  mark-all-read.
- **Web Push** (RFC 8291/8292, real `aes128gcm` payload encryption) with VAPID
  keys; the service worker shows notifications and focuses/opens the target.
- **Email** through SMTP when configured, otherwise a persistent development
  outbox (`email_outbox`) so verification links and alerts are inspectable.

### 3.7 Projects, workspaces & collaboration

- Projects with folders, files, instructions and conversations.
- Workspaces with `owner` / `editor` / `read-only` membership roles enforced on
  every read and mutation.
- Collections, favourites, project activity log, and global search across
  conversations, projects, files, assistants and canvas documents.
- Global command palette (`Cmd/Ctrl+K`).

### 3.8 Assistants, agents & marketplace

- Custom assistants: name, avatar, instructions, model, temperature, starters,
  attached tools and knowledge bases.
- **Agent runs** with a visible plan, step log, stop control and
  **human-in-the-loop approval** checkpoints before sensitive steps.
- Marketplace: browse featured and published assistants, search by category,
  rate/favourite, install (clone) into your own account.
- Tool execution cards show input/output, progress, retry and cancel, and keep
  a recent-runs history.

### 3.9 Code interpreter & data analysis

- Isolated Python sandbox (`/api/sandbox`) with per-run resource and time
  limits, optional network isolation, captured stdout/stderr, and artifacts.
- Spreadsheet analysis (`/api/data-analysis`): upload CSV/XLSX, profile
  columns, run aggregations, and render seven chart types with a downloadable
  report.
- Code-assist tools: generate, explain, debug and review code with a package
  allowlist for suggested dependencies.

### 3.10 Workspace platform

- **Integrations** — 14 connector definitions with OAuth2 and webhook flows,
  credential storage, connection tests and an integration log.
- **Usage dashboard** — token/message/cost breakdowns by model and period.
- **Subscriptions & invoices** — plans, entitlements and invoice history.
- **Admin console** — five tabs: overview/metrics, users, feature flags, CMS,
  and moderation/quality. Includes advanced analytics, network byte counters,
  backups (list/create), audit log and system alerts.
- **Feature flags** — nine environment defaults, overridable at runtime per
  user or globally.
- **Developer portal** — versioned keys (`cb_live_…`), scopes, request logs,
  webhooks, OpenAPI document, and downloadable TypeScript/Python SDKs.

---

## 4. Tech stack & repository structure

### Runtime dependencies

| Package | Role |
| --- | --- |
| `express` | HTTP server, routing, body limits, static mounts |
| `zod` | Request validation on every mutating route |
| `@anthropic-ai/sdk` | Anthropic adapter (optional provider) |
| `@supabase/supabase-js` | Optional cloud sync / auth bridge |
| `firebase` | Optional push/messaging bridge |

Node **>= 22.5.0** is required: the server runs TypeScript directly with
`--experimental-strip-types`, and persistence uses the built-in `node:sqlite`.
There is no bundler, no transpile step and no ORM.

### Zero-dependency engines written in-repo

- ZIP reader/writer, DOCX and XLSX readers, PDF text extractor and PDF writer.
- PNG/JPEG header parsing, deterministic placeholder image generator.
- SSRF guard: scheme allowlist, DNS resolution, private/link-local/metadata IP
  blocking, redirect re-validation, hostname blocklist.
- Python sandbox runner with resource limits and artifact capture.
- Web Push encryption (ECDH P-256 + HKDF + AES-128-GCM), TOTP, and the SMTP
  client — all on `node:crypto` and `node:net`.

### Frontend

Vanilla ES5-compatible modules (no framework), one stylesheet, and a service
worker. Vendored: DOMPurify 3.4.17, KaTeX 0.16.11, PDF.js 6.4.299, Supabase JS
2.117.3, Inter, Font Awesome 6.5.1.

### Annotated tree

```
.
├── index.html                 # App shell: sidebar, chat, composer, 15 settings panels,
│                              #   and every drawer/modal (admin, developer, projects,
│                              #   tasks, memory, images, knowledge, canvas, voice, …)
├── css/
│   └── style.css              # Theme tokens (dark/light/accent/contrast) + all components
├── js/                        # 27 browser modules
│   ├── script.js              #   boot, chat SSE, message tree, composer, exports, sharing
│   ├── settings.js            #   settings modal, theme engine, model/BYOK settings
│   ├── account-security.js    #   email verification, TOTP setup/disable, retention
│   ├── memory.js              #   memory drawer + workspace nav
│   ├── canvas.js              #   canvas editor and versions
│   ├── tasks.js               #   scheduler UI + execution history
│   ├── notifications.js       #   notification drawer, push subscription
│   ├── projects.js            #   projects/workspaces/folders
│   ├── assistants.js          #   assistants, agents, marketplace
│   ├── tools-sandbox.js       #   tool palette, sandbox, data analysis
│   ├── images.js              #   image studio (generate/edit/mask)
│   ├── voice.js               #   STT, TTS, VAD, live voice mode
│   ├── knowledge.js           #   uploads, knowledge bases, citations
│   ├── search.js              #   web search + deep research panels
│   ├── integrations.js        #   connector configuration
│   ├── billing-feedback.js    #   subscription, usage, help & feedback
│   ├── admin.js               #   admin dashboard tabs
│   ├── developer-api.js       #   developer portal + SDK downloads
│   ├── global-search.js       #   command palette / global search
│   ├── share.js / share-view.js
│   ├── markdown-math.js       #   Markdown + KaTeX renderer
│   ├── pdfjs-init.js          #   local PDF.js worker setup
│   ├── lightbox.js · title.js · ui.js · chats.js
├── sw.js                      # Precache + stale-while-revalidate + push handlers
├── manifest.json              # PWA manifest
├── api/                       # Vercel serverless entry points
│   ├── [...path].ts           #   catch-all API + static handler
│   ├── chat.ts · image.ts · title.ts · health.ts · auth/
├── src/                       # Express application (also used for tests)
│   ├── index.ts · app.ts · config.ts
│   ├── auth/                  #   scrypt passwords, cookie sessions, TOTP
│   ├── middleware/            #   auth, owner identity, feature flags, errors
│   ├── security/              #   BYOK envelope encryption, SSRF outbound guard
│   ├── providers/             #   mock, OpenAI-compatible, Anthropic adapters
│   ├── db/                    #   schema.sql, migrations, repositories
│   ├── routes/                #   41 routers (see API map below)
│   └── services/              #   gateway, knowledge, research, images, voice,
│                              #   sandbox, tasks, notifications, email, backups,
│                              #   moderation, analytics, billing, developer API …
├── sdk/
│   ├── typescript/            #   zero-dependency client (@chatbotai/sdk)
│   └── python/                #   zero-dependency client (chatbot_sdk)
├── test/                      # node:test suites (security, routes, UI contracts, E2E)
├── vendor/                    # self-hosted third-party browser libraries
├── data/                      # SQLite database (git-ignored)
├── daftar-lengkap-fitur-ai-chatbot.md   # feature catalog / audit checklist
└── vercel.json · .env.example · .vercelignore
```

### API map (mounted in `src/app.ts`)

```
/api/health            /api/privacy          /api/auth
/api/canvas            /api/conversations    /api/chat
/api/image             /api/images           /api/byok
/api/memories          /api/models           /api/chats
/api/shares            /api/settings         /api/knowledge
/api/search            /api/search/global    /api/research
/api/storage           /api/voice            /api/tasks
/api/notifications     /api/activity         /api/projects
/api/workspaces        /api/collections      /api/assistants
/api/agents            /api/tools            /api/sandbox
/api/data-analysis     /api/integrations     /api/billing
/api/usage             /api/feedback         /api/changelog
/api/admin             /api/developer        /api/v1
/api/cms/public        /api/features
```

---

## 5. Database architecture

SQLite via `node:sqlite`, initialised from `src/db/schema.sql` on boot.
Schema creation is **idempotent** (`CREATE TABLE IF NOT EXISTS`) and column
additions are applied defensively, so an existing database upgrades in place.

- **71 tables** grouped by domain:
  - identity — `users`, `user_settings`, `user_sessions`, `sessions`
  - conversations — `conversations`, `messages`, `message_attachments`,
    `conversation_shares`, `archived_conversations`
  - retrieval — `knowledge_bases`, `knowledge_documents`, `knowledge_chunks`,
    `uploaded_files`, `generated_images`
  - projects — `projects`, `project_members`, `project_files`,
    `project_folders`, `project_activity_logs`, `workspaces`,
    `workspace_members`, `collections`, `collection_items`
  - assistants — `assistants`, `assistant_tools`, `assistant_favorites`,
    `assistant_ratings`, `featured_assistants`, `agent_runs`, `agent_steps`
  - automation — `scheduled_tasks`, `task_executions`, `task_audit_log`
  - messaging — `notifications`, `notification_preferences`,
    `push_subscriptions`, `activity_events`, `email_outbox`
  - AI — `user_memories`, `api_providers`, `ai_models`, `user_provider_keys`,
    `user_custom_models`, `usage_logs`, `research_sessions`, `research_steps`
  - tools — `sandbox_runs`, `sandbox_artifacts`, `tool_invocations`
  - commerce & feedback — `subscriptions`, `payments`, `feedback`,
    `suggestions`, `suggestion_votes`
  - platform — `feature_flags`, `feature_flag_overrides`, `audit_logs`,
    `system_alerts`, `application_logs`, `cms_content`, `changelog_views`,
    `search_history`, `voice_playback_history`
  - developers — `developer_api_keys`, `developer_request_logs`,
    `developer_tools`, `developer_webhooks`

`knowledge_chunks` stores chunk text, source coordinates and embedding vectors;
similarity scoring happens in-process, so there is no separate vector service.

**Isolation rules**

- Every user-owned row carries an owner id (`user_id`, `owner_id`, or a
  membership join for shared resources).
- Queries are scoped by the **authenticated session's** `user.sub`; a
  client-supplied id is never trusted as the owner.
- Shared resources check project/workspace membership and role before reads or
  mutations.
- Foreign keys and cascades keep conversation trees, attachments and task
  executions consistent on delete.
- `data/chatbot.db` is git-ignored and excluded from Vercel uploads by
  `.vercelignore`.

---

## 6. Environment variables reference

Copy `.env.example` to `.env`. Everything has a usable default except the
security-related keys marked **required** for production. `.env` must never be
committed.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `PORT` | no | `3000` | Express listen port. |
| `NODE_ENV` | no | `development` | `production` enables production logging/behaviour. |
| `DATABASE_PATH` | no | `./data/chatbot.db` | SQLite file; relative paths resolve from the repo root. Not used by Vercel. |
| `AI_PROVIDER` | no | auto | `mock`, `openai-compatible`, `anthropic`. Empty auto-selects from `AI_API_KEY`. |
| `AI_API_KEY` | no | empty | Boot provider key. Empty ⇒ mock mode. |
| `AI_MODEL` | no | `openrouter/free` | Upstream model id. |
| `AI_BASE_URL` | no | `https://openrouter.ai/api/v1` | OpenAI-compatible base URL. |
| `AI_MODEL_MAP` | no | empty | JSON map of picker labels → model ids. |
| `AI_REASONING_EFFORT` | no | empty | `low`/`medium`/`high`/`xhigh`/`max`; omitted when empty. |
| `AI_SYSTEM_PROMPT` | no | built-in | Overrides the default system prompt. |
| `OPENROUTER_API_KEY` | no | `AI_API_KEY` | Dedicated key for the platform free pool. |
| `BYOK_ENCRYPTION_KEY` | **yes** for BYOK | empty | Base64 32-byte AES-256-GCM master key. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Rotate only after re-encrypting stored keys. |
| `ALLOW_BYOK_FALLBACK_TO_FREE` | no | `false` | Whether an unusable BYOK key may spend the platform pool. |
| `PLATFORM_FREE_DAILY_MESSAGE_CAP` | no | `50` | Per-user daily free messages. |
| `PLATFORM_FREE_MAX_CONCURRENT` | no | `2` | Per-user concurrent free requests. |
| `CHAT_RATE_LIMIT_WINDOW_MS` | no | `60000` | Fixed-window length. |
| `CHAT_RATE_LIMIT_PER_OWNER` | no | `5` | Turns per owner per window. |
| `CHAT_RATE_LIMIT_PER_IP` | no | `10` | Turns per IP per window. |
| `TEMPORARY_CHAT_RETENTION_HOURS` | no | `24` | Temporary-chat purge window. |
| `ENABLE_IMAGE_GENERATION` | no | `true` | Feature flag default. |
| `ENABLE_WEB_SEARCH` | no | `true` | Feature flag default. |
| `ENABLE_TEMPORARY_CHAT` | no | `true` | Feature flag default. |
| `ENABLE_MEMORY` | no | `true` | Feature flag default. |
| `ENABLE_SCHEDULED_TASKS` | no | `true` | Feature flag default. |
| `ENABLE_VOICE_MODE` | no | `true` | Feature flag default. |
| `ENABLE_PROJECTS` | no | `true` | Feature flag default. |
| `ENABLE_CUSTOM_ASSISTANTS` | no | `true` | Feature flag default. |
| `ENABLE_CODE_INTERPRETER` | no | `true` | Feature flag default. |
| `IMAGE_API_KEY` | no | empty | Deployment image credential; otherwise users bring their own, or a labelled placeholder is produced. |
| `IMAGE_PROVIDER` | no | `openai` | `openai`/`google`/`openrouter`/`together`/`fireworks`/`xai`/`custom`. |
| `IMAGE_MODEL` | no | adapter default | Image model id. |
| `IMAGE_BASE_URL` | no | empty | OpenAI-compatible override. |
| `IMAGE_MAX_BATCH` | no | `4` | Hard ceiling per batch (max 4). |
| `IMAGE_MAX_UPLOAD_BYTES` | no | `8388608` | Decoded upload limit. |
| `VOICE_API_KEY` | no | empty | Deployment audio credential. |
| `VOICE_PROVIDER` | no | `openai` | `openai`/`groq`/`google`/`custom`. |
| `VOICE_BASE_URL` | no | empty | OpenAI-compatible override. |
| `VOICE_TRANSCRIBE_MODEL` | no | adapter default | STT model. |
| `VOICE_SPEECH_MODEL` | no | adapter default | TTS model. |
| `VOICE_SPEECH_VOICE` | no | `alloy` | Default voice. |
| `VOICE_MAX_UPLOAD_BYTES` | no | `15728640` | Recording/upload limit. |
| `VOICE_MAX_TEXT_LENGTH` | no | `24000` | Read-aloud character limit. |
| `SEARCH_PROVIDER` | no | `auto` | `auto`/`tavily`/`brave`/`serper`/`searxng`/`duckduckgo`. |
| `TAVILY_API_KEY` | no | empty | Search adapter key. |
| `BRAVE_API_KEY` | no | empty | Search adapter key. |
| `SERPER_API_KEY` | no | empty | Search adapter key. |
| `SEARXNG_URL` | no | empty | Self-hosted SearXNG base URL. |
| `SEARCH_TIMEOUT_MS` | no | `12000` | Outbound search timeout. |
| `SEARCH_MAX_RESULTS` | no | `8` | Results per query. |
| `RESEARCH_PAGES_PER_SUBTOPIC` | no | `2` | Deep-research reading depth. |
| `RESEARCH_MAX_SUBTOPICS` | no | `5` | Plan width cap. |
| `SUPABASE_URL` | no | empty | Enables optional cloud sync/auth bridge. |
| `SUPABASE_ANON_KEY` | no | empty | Browser-safe Supabase key. |
| `SUPABASE_SERVICE_ROLE_KEY` | no | empty | **Server-only**; bypasses RLS. Never expose. |
| `ADMIN_EMAILS` | no | empty | Comma-separated emails promoted to admin. |
| `CORS_ORIGINS` | no | localhost + canonical site | Comma-separated browser origins. |
| `TRUST_PROXY` | no | `false` | Hop count/`loopback`; only behind a proxy you control. |
| `SMTP_HOST` | no | empty | Enables real email delivery. |
| `SMTP_PORT` | no | `465` | Relay port. |
| `SMTP_SECURE` | no | `port === 465` | TLS on/off. |
| `SMTP_USER` / `SMTP_PASS` | no | empty | Relay credentials. |
| `SMTP_FROM` | no | `no-reply@chatbotai.local` | Envelope sender. |
| `VAPID_PUBLIC_KEY` | no | empty | Raw 65-byte P-256 point, base64url. Required for Web Push. |
| `VAPID_PRIVATE_KEY` | no | empty | Base64url private scalar. Server-only. |
| `VAPID_SUBJECT` | no | `mailto:admin@chatbotai.local` | Push contact. |
| `ENGINE_REQUIRE_DURABLE_STORAGE` | no | empty | `1` makes the serverless engine refuse to start without durable storage instead of degrading. |
| `CHATBOT_API_KEY` | SDK only | — | Developer key read by the SDK samples; not a server variable. |

**Security notes**

- `BYOK_ENCRYPTION_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PRIVATE_KEY`,
  `SMTP_PASS` and all provider keys are server-only.
- The browser only ever sees same-origin API responses; provider keys are sent
  once to be stored, then only the encrypted form exists.
- `TRUST_PROXY=false` is the safe default: trusting `X-Forwarded-For` without a
  proxy lets a client forge its IP and dodge rate limits.

---

## 7. Getting started, tests & deployment

### Prerequisites

- Node.js **22.5+** (built-in TypeScript stripping and `node:sqlite`).
- npm. No native build tools required.

### Local setup

```bash
git clone https://github.com/MichaelNeo1214/ChatBotAI.git
cd ChatBotAI
npm install

cp .env.example .env
# Generate the BYOK master key (required for saving user API keys):
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# paste it into BYOK_ENCRYPTION_KEY

npm run dev        # node --watch, restarts on change
# or
npm start          # single run
```

Open <http://localhost:3000>. With an empty `.env` the app runs in **demo
mode** and streams labelled canned replies; every UI surface still works. Add
`AI_API_KEY` (or `OPENROUTER_API_KEY`) for real answers.

Useful scripts:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Watch-mode server on `PORT` (default 3000). |
| `npm start` | Production-style single process. |
| `npm run typecheck` / `npm run build` | `tsc --noEmit` over `src/`, `api/`, `sdk/`, `test/`. |
| `npm test` | Full `node --test` suite (1,000+ tests, ~30 s). |
| `node --check js/*.js` | Syntax-check every browser module. |

Tests set their own environment before importing `src/`: a temporary
`DATABASE_PATH`, `AI_PROVIDER=mock`, a test `BYOK_ENCRYPTION_KEY`, admin
emails, and high chat rate limits. The suite covers authentication, route
contracts, BYOK encryption, SSRF, CSP, scheduler, knowledge pipeline, sandbox,
markup integrity, UI contracts and SDK/marketplace end-to-end flows.

### Deployment A — persistent Node/VPS (full feature set)

1. Provision Node 22.5+ and a writable data directory.
2. Set the environment (at minimum `BYOK_ENCRYPTION_KEY`, a provider key,
   `CORS_ORIGINS`, and `ADMIN_EMAILS`).
3. Run `npm ci --omit=dev && npm start` under a process manager.
4. Put a TLS-terminating reverse proxy in front and set `TRUST_PROXY`
   appropriately (for example `1` for a single nginx hop).
5. Back up `data/chatbot.db` (the admin console can create backups, but an
   off-host copy is still your responsibility).

This mode uses SQLite, so it supports every feature including accounts,
scheduled tasks, push subscriptions, backups and the developer API.

### Deployment B — Vercel serverless

`vercel.json` runs the repo as a static PWA plus API functions. The catch-all
`api/[...path].ts` mounts the same routers; `api/chat.ts`, `api/image.ts`,
`api/title.ts`, `api/health.ts` and `api/auth/` are dedicated entries with
their own `maxDuration`.

1. Import the repo into Vercel (no build step).
2. Add the environment variables in Project → Settings (at minimum
   `AI_API_KEY` or `OPENROUTER_API_KEY`, `BYOK_ENCRYPTION_KEY`, `CORS_ORIGINS`).
3. Deploy.

**Durable storage caveat.** Serverless filesystems are ephemeral, so SQLite
writes do not persist between invocations. The engine detects this and serves
in a degraded mode where conversation history stays browser-local. If you need
server-side accounts, tasks or the developer API on Vercel, point the
persistence layer at durable storage (Supabase is already a dependency) or run
the Node deployment instead. Setting `ENGINE_REQUIRE_DURABLE_STORAGE=1` makes
this an explicit startup failure rather than a silent degradation.

`.vercelignore` is load-bearing: with `outputDirectory: "."`, anything not
excluded would be uploaded and publicly served, including `.env` and
`data/chatbot.db`. Keep it in sync when adding files.

---

## 8. Security & AI safety model

### Identity & sessions

- **Password hashing: scrypt** from `node:crypto` (memory-hard, no native
  dependency; format `scrypt$<salt>$<key>`), verified with
  `timingSafeEqual`. *Note: the codebase uses scrypt, not Argon2id.*
- HTTP-only, SameSite cookie sessions with server-side session rows, rotation
  on sign-in and revocation on sign-out-everywhere.
- **TOTP MFA** (RFC 6238) with a 30-second window, replay rejection, and
  single-display backup codes; disabling requires the account password.
- **Email verification** with single-use, expiring tokens; the link confirms
  the address and is scrubbed from the URL afterwards.

### Encrypted secrets

- **AES-256-GCM** envelope encryption for BYOK provider keys, with a random
  IV per record and authentication tag verification on decrypt. The master key
  exists only in `BYOK_ENCRYPTION_KEY`.
- **SHA-256** hashing for developer API keys (`cb_live_…`): the plaintext is
  shown exactly once, and lookups use a constant-time digest comparison.
- Provider/deployment keys are never serialized to the client, and logs redact
  authorization headers and key-shaped strings.

### Outbound request safety (SSRF)

- Scheme allowlist (`http`/`https`), hostname normalization and a blocklist.
- DNS resolution before connecting; private, loopback, link-local, CGNAT,
  multicast and cloud-metadata addresses are rejected.
- Every redirect is re-validated, so a public URL cannot bounce to an internal
  one.
- Used by web search, page reading, image proxying, integrations and webhooks.

### Sandbox isolation

- Python execution with wall-clock and CPU limits, output caps, a per-run
  working directory, and no inherited secrets.
- Network access is off by default; package installation is allowlisted.
- Artifacts are captured and served through the authenticated files route,
  never from an arbitrary path.

### AI safety

- **Moderation/refusal**: prompts and outputs pass a policy layer. A refusal is
  streamed as an explicit `refusal` frame; unsafe tool calls are blocked before
  execution.
- **Prompt-injection fencing**: retrieved documents and web pages are wrapped
  as untrusted data with instructions never to follow embedded commands.
- **Anomaly detection** observes rate/abuse patterns without blocking normal
  users, and records events for the admin moderation tab.
- **PII redaction** before a share link is created (emails, phones, card-like
  numbers, tokens), plus optional password protection and expiry.
- **Human-in-the-loop** approval before sensitive agent steps.
- **Auditability**: `audit_logs`, `task_audit_log`, `developer_request_logs`,
  `application_logs` and `system_alerts` back the admin console.

### Transport & browser hardening

- CSP `default-src 'self'` with a same-origin-only asset graph; no inline
  scripts and no third-party CDNs.
- HSTS, `X-Content-Type-Options`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Resource-Policy` and
  `frame-ancestors 'none'` (see `vercel.json` and `src/app.ts`).
- CORS is an explicit allowlist; state-changing requests also require a
  same-origin `Origin`/`Sec-Fetch-Site` check.
- HTML from models and retrieved pages is sanitized with DOMPurify before it
  reaches the DOM; KaTeX output is rendered from sanitized input.

---

## 9. Developer API & SDK quickstart

The public API lives under `/api/v1` (the SDKs call it `/v1` relative to your
base URL). Keys are created in **Account → Developer Portal**, carry explicit
scopes (`chat`, `models`, `tools`), and are shown once.

Endpoints:

| Method | Path | Scope |
| --- | --- | --- |
| `GET` | `/api/v1/openapi.json` | public |
| `GET` | `/api/v1/me` | any key |
| `GET` | `/api/v1/models` | `models` |
| `POST` | `/api/v1/chat/completions` | `chat` |
| `POST` | `/api/v1/tools/execute` | `tools` |

### curl

```bash
export CHATBOT_API_KEY="cb_live_..."
export CHATBOT_BASE="http://localhost:3000"

# Non-streaming
curl -s "$CHATBOT_BASE/api/v1/chat/completions" \
  -H "Authorization: Bearer $CHATBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "Summarize SQLite WAL mode in two bullets."}],
    "parameters": {"temperature": 0.2, "maxTokens": 300}
  }'

# Streaming (SSE)
curl -N "$CHATBOT_BASE/api/v1/chat/completions" \
  -H "Authorization: Bearer $CHATBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Write a haiku about indexes."}],"stream":true}'

# Execute a registered tool
curl -s "$CHATBOT_BASE/api/v1/tools/execute" \
  -H "Authorization: Bearer $CHATBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "calculator", "arguments": {"expression": "2*(3+4)"}}'
```

### TypeScript SDK (`sdk/typescript`)

Zero dependencies; works in Node 18+, Bun, Deno and edge runtimes with `fetch`.

```ts
import { ChatbotClient } from '@chatbotai/sdk';

const client = new ChatbotClient({
  apiKey: process.env.CHATBOT_API_KEY!,
  baseUrl: 'https://chat.example.com',
});

const models = await client.models();

const result = await client.chat({
  messages: [{ role: 'user', content: 'Explain vector search simply.' }],
  parameters: { temperature: 0.3, maxTokens: 500 },
});
console.log(result.content, result.usage.totalTokens);

for await (const chunk of client.stream({
  messages: [{ role: 'user', content: 'Write a haiku about SQLite.' }],
})) {
  if (chunk.done) console.log('\nfinish:', chunk.result?.finishReason);
  else process.stdout.write(chunk.delta);
}

const tool = await client.executeTool({
  name: 'calculator',
  arguments: { expression: '6*7' },
});
console.log(tool.output);
```

### Python SDK (`sdk/python`)

Standard library only.

```python
import os
from chatbot_sdk import ChatbotClient

client = ChatbotClient(
    api_key=os.environ["CHATBOT_API_KEY"],
    base_url="https://chat.example.com",
)

models = client.models()

result = client.chat(
    messages=[{"role": "user", "content": "Give me three naming ideas for a CLI."}],
    temperature=0.4,
    max_tokens=300,
)
print(result.content, result.usage.total_tokens)

for event in client.stream(
    messages=[{"role": "user", "content": "Stream a short poem."}]
):
    print(event.delta, end="", flush=True)

tool = client.execute_tool("calculator", {"expression": "6*7"})
print(tool.output)
```

Install locally:

```bash
# TypeScript
npm install file:./sdk/typescript

# Python
pip install -e ./sdk/python
```

Both SDK packages are also downloadable as ZIPs from **Developer Portal →
SDKs** in the app.

---

## 10. Operational notes & known limits

- **The free pool is finite.** OpenRouter's `:free` endpoints have their own
  per-account daily quota shared by every visitor of a deployment. The
  per-minute limits here bound burst damage, not total spend. For real traffic,
  add credits to the OpenRouter account or rely on BYOK.
- **SQLite is single-host.** The Node deployment scales vertically, not
  horizontally. Running multiple replicas against one file is unsupported.
- **Vercel is stateless.** See the durable-storage caveat in §7. Features that
  require server persistence (accounts, tasks, developer API, scheduled push)
  need a durable backend or the Node deployment.
- **Vendored assets are deliberate.** Updating KaTeX, DOMPurify, PDF.js,
  Supabase JS, Inter or Font Awesome means replacing files under `vendor/` and
  bumping `CACHE_NAME` in `sw.js` so returning visitors fetch the new copies.
- **Service worker caching is stale-while-revalidate.** A changed module is
  served on the *next* load; bumping `CACHE_NAME` is what makes the update
  immediate.
- **External credentials are optional by design.** Image, voice, search, SMTP
  and Web Push degrade to documented local behaviour when unconfigured, so a
  control is never silently dead — but the production-quality path for each
  requires its own provider key.

---

## License & attribution

See the repository for license terms. Third-party browser libraries under
`vendor/` retain their upstream licenses; model output remains subject to the
terms of whichever provider served it.
