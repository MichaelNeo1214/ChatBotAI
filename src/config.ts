import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env if present. Absent is fine — every value below has a usable default.
const envFile = path.join(ROOT_DIR, '.env');
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

function str(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Environment variable ${name} must be an integer, got "${raw}"`);
  }
  return parsed;
}

function positiveInt(name: string, fallback: number): number {
  const value = int(name, fallback);
  if (value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer, got "${value}"`);
  }
  return value;
}

/**
 * How much of the X-Forwarded-For chain to believe when resolving req.ip.
 *
 * Off by default on purpose. A hop count above zero makes Express trust a
 * client-supplied X-Forwarded-For header, which anyone can forge to dodge the
 * per-IP rate limits. Only turn it on when the app really does sit behind a
 * proxy you control (nginx, Vercel, Cloudflare) — otherwise every visitor
 * collapses into one shared bucket.
 *
 *   TRUST_PROXY=false            off (default; req.ip is the socket address)
 *   TRUST_PROXY=1                trust exactly one hop
 *   TRUST_PROXY=loopback         trust loopback/CIDR entries only
 */
export function parseTrustProxy(raw: string): boolean | number | string {
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'false' || value === 'off' || value === 'no') return false;
  if (value === 'true' || value === 'on' || value === 'yes') return true;
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10);
  return raw;
}

/**
 * True when this process runs on Vercel.
 *
 * `VERCEL=1` is set for builds and functions; `VERCEL_ENV` (production,
 * preview, development) is set for deployed functions. Either is enough.
 */
export function isServerlessDeployment(): boolean {
  return process.env['VERCEL'] === '1' || (process.env['VERCEL_ENV'] ?? '') !== '';
}

/**
 * Resolves the SQLite file for this process, tolerating a read-only deployment.
 *
 * A serverless host mounts the project directory read-only, so the default
 * `./data/chatbot.db` can be neither created nor opened there — every engine
 * request answered 503. `/tmp` is the one writable location, so the path falls
 * back to it when DATABASE_PATH is unset *or* still points inside the project
 * directory. A path the operator chose elsewhere (a mounted volume) is kept
 * as-is, and a local build never changes.
 *
 * This has to run while `config` is built. config is a snapshot taken at import
 * time, so assigning `process.env.DATABASE_PATH` later (as the request handler
 * used to) never reached `config.databasePath` that had already been frozen.
 */
export function resolveDatabasePath(raw: string, serverless = isServerlessDeployment()): string {
  const absolute = path.isAbsolute(raw) ? raw : path.join(ROOT_DIR, raw);
  if (!serverless) return absolute;

  const relative = path.relative(ROOT_DIR, absolute);
  const insideProject = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  return insideProject || raw.trim() === '' ? '/tmp/chatbotai.db' : absolute;
}

const databasePath = resolveDatabasePath(str('DATABASE_PATH', './data/chatbot.db'));

/**
 * Where the free tier talks to by default.
 *
 * OpenRouter is both the gateway and the free-model catalogue. `openrouter/free`
 * is its Free Models Router: it picks among the :free endpoints at request time,
 * so the app survives an individual free model going down and needs no change
 * when OpenRouter's free roster rotates. Swap AI_MODEL for a fixed id
 * (e.g. `qwen/qwen3.8-27b:free`) if you would rather pin one.
 *
 * The whole free tier is bounded by OpenRouter's own per-account limits — see
 * the note on chatRateLimit below. Nothing this app does can raise them.
 */
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_FREE_MODEL = 'openrouter/free';

/**
 * Reasoning effort levels accepted by Space Bunny Alpha. Sent only when
 * AI_REASONING_EFFORT is set: gateways that do not know the field reject the
 * whole request, so this stays opt-in.
 */
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

function parseReasoningEffort(raw: string): ReasoningEffort | undefined {
  const value = raw.trim().toLowerCase();
  if (value === '') return undefined;
  if ((REASONING_EFFORTS as readonly string[]).includes(value)) return value as ReasoningEffort;
  throw new Error(
    `AI_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(', ')}, got "${raw}"`,
  );
}

/**
 * Picks the boot provider.
 *
 * An explicit AI_PROVIDER always wins. Otherwise the server adapts to what it
 * was given: with a key it serves Space Bunny Alpha (the keyless-to-the-visitor
 * free tier), and with no key at all it falls back to the mock provider so a
 * fresh clone still runs offline instead of failing every request with a 401.
 */
function resolveProviderName(explicit: string, apiKey: string): string {
  const name = explicit.trim();
  if (name !== '') return name;
  return apiKey !== '' ? 'openai-compatible' : 'mock';
}

function parseModelMap(raw: string): Readonly<Record<string, string>> {
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('AI_MODEL_MAP must be a JSON object, e.g. {"GPT-4o":"gpt-4o"}');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('AI_MODEL_MAP must be a JSON object, e.g. {"GPT-4o":"gpt-4o"}');
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  for (const [label, model] of entries) {
    if (typeof model !== 'string') {
      throw new Error(`AI_MODEL_MAP entry "${label}" must map to a string model id`);
    }
  }
  return Object.fromEntries(entries as [string, string][]);
}

const providerApiKey = str('AI_API_KEY', '');

function parseBool(name: string, fallback: boolean): boolean {
  const raw = str(name, fallback ? 'true' : 'false');
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'no' || value === 'off') return false;
  return fallback;
}

/** Lazily validated by the BYOK module; config just holds the raw base64 string. */
export function byokEncryptionKey(): string | undefined {
  const raw = str('BYOK_ENCRYPTION_KEY', '');
  return raw === '' ? undefined : raw;
}

export const config = {
  env: str('NODE_ENV', 'development'),
  port: int('PORT', 3000),

  /** Absolute path to the SQLite file (see resolveDatabasePath). */
  databasePath,

  provider: {
    name: resolveProviderName(str('AI_PROVIDER', ''), providerApiKey),
    apiKey: providerApiKey,
    model: str('AI_MODEL', OPENROUTER_FREE_MODEL),

    /** Base URL for the openai-compatible provider, without a trailing slash. */
    baseUrl: str('AI_BASE_URL', OPENROUTER_BASE_URL).replace(/\/+$/, ''),

    /**
     * Maps a frontend picker label ("GPT-4o", "DeepSeek", ...) to the model id
     * the upstream API expects. Anything unmapped falls back to AI_MODEL.
     */
    modelMap: parseModelMap(str('AI_MODEL_MAP', '')),

    /** Passed to the upstream as `reasoning.effort`; undefined means omit it. */
    reasoningEffort: parseReasoningEffort(str('AI_REASONING_EFFORT', '')),

    /** Overrides the adapter's built-in system prompt. */
    systemPrompt: str('AI_SYSTEM_PROMPT', ''),
  },

  /**
   * Fixed-window limits on POST /api/chat. Each turn spends the server's own
   * key, so the per-owner cap stops one browser or account from looping, and
   * the per-IP cap is the backstop when cookies are cleared to dodge it.
   * Per-IP is looser because an office or campus shares one address.
   *
   * These are deliberately much lower than the old 20/60 defaults. OpenRouter's
   * free tier allows roughly 50 requests per DAY for the whole account, so a
   * 20-per-minute ceiling lets one visitor exhaust the entire daily budget in
   * three minutes and every other visitor then gets upstream 429s until the
   * quota resets.
   *
   * Important: a per-minute window cannot express a daily budget. These caps
   * limit burst damage, not total spend — the daily ceiling is OpenRouter's,
   * and it is shared across every visitor of the deployment. To serve real
   * traffic, either add credits to the OpenRouter account or use BYOK.
   */
  chatRateLimit: {
    windowMs: positiveInt('CHAT_RATE_LIMIT_WINDOW_MS', 60_000),
    perOwner: positiveInt('CHAT_RATE_LIMIT_PER_OWNER', 5),
    perIp: positiveInt('CHAT_RATE_LIMIT_PER_IP', 10),
  },

  /** Platform-free tier caps (per-user, sliding window enforced by the gateway). */
  platformFree: {
    dailyMessageCap: positiveInt('PLATFORM_FREE_DAILY_MESSAGE_CAP', 50),
    maxConcurrent: positiveInt('PLATFORM_FREE_MAX_CONCURRENT', 2),
  },

  /** Dynamic feature flags. Admin can override at runtime via the Admin API. */
  featureFlags: {
    imageGeneration: parseBool('ENABLE_IMAGE_GENERATION', true),
    webSearch: parseBool('ENABLE_WEB_SEARCH', true),
    temporaryChat: parseBool('ENABLE_TEMPORARY_CHAT', true),
    memory: parseBool('ENABLE_MEMORY', true),
    scheduledTasks: parseBool('ENABLE_SCHEDULED_TASKS', true),
    voiceMode: parseBool('ENABLE_VOICE_MODE', true),
    projects: parseBool('ENABLE_PROJECTS', true),
    customAssistants: parseBool('ENABLE_CUSTOM_ASSISTANTS', true),
    codeInterpreter: parseBool('ENABLE_CODE_INTERPRETER', true),
  },

  /**
   * How long a Temporary Chat survives before it is purged.
   *
   * Temporary Chat is a retention policy, not "never stored": the rows exist so
   * the session can be continued, and are deleted once this window passes.
   */
  temporaryChatRetentionHours: positiveInt('TEMPORARY_CHAT_RETENTION_HOURS', 24),

  /** Emails promoted to admin on first authenticated admin request. */
  adminEmails: str('ADMIN_EMAILS', '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),

  corsOrigins: str('CORS_ORIGINS', 'http://localhost:3000,http://127.0.0.1:3000,https://chat.michaelap.my.id')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),

  /** See parseTrustProxy. Only enable behind a proxy you control. */
  trustProxy: parseTrustProxy(str('TRUST_PROXY', 'false')),

  /** Raw base64 BYOK master key (validated lazily by src/security/byok.ts). */
  byokEncryptionKey: byokEncryptionKey(),

  /**
   * Web search and page reading.
   *
   * `provider` selects an adapter; "auto" uses whichever API key is present and
   * otherwise falls back to DuckDuckGo Lite, which needs no credentials. That
   * fallback is why search works on a fresh clone.
   */
  search: {
    provider: str('SEARCH_PROVIDER', 'auto').toLowerCase(),
    tavilyApiKey: str('TAVILY_API_KEY', ''),
    braveApiKey: str('BRAVE_API_KEY', ''),
    serperApiKey: str('SERPER_API_KEY', ''),
    searxngUrl: str('SEARXNG_URL', '').replace(/\/+$/, ''),
    timeoutMs: positiveInt('SEARCH_TIMEOUT_MS', 12_000),
    maxResults: positiveInt('SEARCH_MAX_RESULTS', 8),
    /** Pages read per research subtopic. */
    researchPagesPerSubtopic: positiveInt('RESEARCH_PAGES_PER_SUBTOPIC', 2),
    researchMaxSubtopics: positiveInt('RESEARCH_MAX_SUBTOPICS', 5),
  },

  /**
   * Image generation and editing.
   *
   * Image work is metered and paid for separately from chat, so it never falls
   * back to the chat key. With no key here and no user key, the app renders a
   * deterministic placeholder (only in the documented offline mode) or explains
   * which key is missing — it never spends a credential it was not given.
   */
  images: {
    /** Deployment credential for image calls; empty means "users bring their own". */
    apiKey: str('IMAGE_API_KEY', ''),
    provider: str('IMAGE_PROVIDER', 'openai').toLowerCase(),
    /** Optional model id; empty means the adapter's own default. */
    model: str('IMAGE_MODEL', ''),
    /** Optional base URL override for a self-hosted OpenAI-compatible endpoint. */
    baseUrl: str('IMAGE_BASE_URL', '').replace(/\/+$/, ''),
    /** Hard ceiling on one batch, regardless of what a client asks for. */
    maxBatch: Math.min(4, positiveInt('IMAGE_MAX_BATCH', 4)),
    /** Decoded bytes accepted for one uploaded image (base64 inflates this by 4/3). */
    maxUploadBytes: positiveInt('IMAGE_MAX_UPLOAD_BYTES', 8 * 1024 * 1024),
  },

  /**
   * Voice chat and audio (Section 11).
   *
   * The deployment can pay for speech-to-text/text-to-speech with VOICE_API_KEY,
   * exactly like IMAGE_API_KEY. When that key is absent every caller is expected
   * to bring their own (X-Provider-Key) or, in the documented offline mode, the
   * deterministic adapter answers so the UI still works. The browser's Web
   * Speech API is the last fallback and lives entirely in js/voice.js.
   */
  voice: {
    /** Deployment credential for audio calls; empty means "bring your own". */
    apiKey: str('VOICE_API_KEY', ''),
    /** Default provider slug when a request does not name one. */
    provider: str('VOICE_PROVIDER', 'openai').toLowerCase(),
    /** Optional OpenAI-compatible base URL for a self-hosted endpoint. */
    baseUrl: str('VOICE_BASE_URL', '').replace(/\/+$/, ''),
    /** Empty means the adapter's own default model. */
    transcriptionModel: str('VOICE_TRANSCRIBE_MODEL', ''),
    speechModel: str('VOICE_SPEECH_MODEL', ''),
    /** Voice used when the client does not pick one. */
    speechVoice: str('VOICE_SPEECH_VOICE', 'alloy'),
    /** Decoded bytes accepted for one recording or upload. */
    maxUploadBytes: positiveInt('VOICE_MAX_UPLOAD_BYTES', 15 * 1024 * 1024),
    /** Characters accepted for one read-aloud request. */
    maxTextLength: positiveInt('VOICE_MAX_TEXT_LENGTH', 24_000),
  },

  /**
   * The deployment's own credential for the platform-free pool.
   *
   * OPENROUTER_API_KEY wins when set so a deployment can serve the free pool on
   * a dedicated key while AI_API_KEY stays pointed at another vendor. When it is
   * absent the boot provider's key is reused, which is the common shape.
   */
  openrouterApiKey: str('OPENROUTER_API_KEY', providerApiKey),

  /**
   * Whether a BYOK model whose stored credential is unusable may fall back to
   * the platform-free pool.
   *
   * Off by default: a user who picked their own key must not silently spend the
   * deployment's quota, and the client is told `byok_key_unavailable` instead.
   * The reverse never happens — a platform-free turn never borrows a user key.
   */
  allowByokFallbackToFree: parseBool('ALLOW_BYOK_FALLBACK_TO_FREE', false),
} as const;

/**
 * The only top-level entries the static file server is allowed to expose.
 *
 * Everything else in the repo — data/chatbot.db (password + session hashes and
 * every stored message), src/, test/, node_modules/, package.json, .env
 * backups — must never be served. Keep this list in sync when adding an asset
 * directory to the frontend.
 */
export const STATIC_MOUNTS: readonly string[] = ['css', 'js', 'icons', 'components', 'vendor'];

/** Individual files served straight from the repo root. */
export const STATIC_FILES: readonly string[] = [
  'manifest.json',
  'robots.txt',
  'sw.js',
  'favicon.ico',
  // Public legal pages. They are linked from the sign-in screen and from
  // Settings, so they must resolve without a session (OAuth branding review
  // fetches them before anyone signs in).
  'privacy.html',
  'terms.html',
];

export const isProduction = config.env === 'production';
