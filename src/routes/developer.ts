/**
 * Developer portal API (Section 25): account summary, API keys, request logs,
 * custom tools and webhooks. Everything here is scoped to the signed-in account
 * and secrets are only returned at creation (or never, for key plaintext).
 */

import { Router } from 'express';
import type { Request } from 'express';
import { requireAuth } from '../middleware/owner.ts';
import { badRequest, HttpError, notFound } from '../middleware/errors.ts';
import {
  createDeveloperApiKey,
  createDeveloperTool,
  createDeveloperWebhook,
  deleteDeveloperTool,
  deleteDeveloperWebhook,
  developerUsageSummary,
  getDeveloperTool,
  getDeveloperWebhook,
  listDeveloperApiKeys,
  listDeveloperRequestLogs,
  listDeveloperTools,
  listDeveloperWebhooks,
  revokeDeveloperApiKey,
  updateDeveloperTool,
  type DeveloperToolRow,
} from '../db/repositories/developer.ts';
import {
  createWebhookSecret,
  generateDeveloperKey,
  publicDeveloperKey,
  webhookView,
} from '../services/developer-api.ts';
import { encryptApiKey } from '../security/byok.ts';
import { listCatalogModels } from '../providers/catalog.ts';
import { parseChatParametersOrThrow } from '../providers/parameters.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import { createHostnameGuard, SsrfError } from '../services/search/ssrf.ts';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../config.ts';
import { buildZipArchive } from '../services/files/zip-write.ts';

export const developerRouter = Router();
developerRouter.use(requireAuth);

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function str(value: unknown, key: string, max = 500): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function stringArray(value: unknown, key: string, max = 50): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw badRequest(`"${key}" must be an array of strings`);
  }
  return value.slice(0, max) as string[];
}

function parseSchema(value: unknown): string {
  if (value === undefined) return '{"type":"object","properties":{}}';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest('"parametersSchema" must be a JSON Schema object');
  }
  const serialized = JSON.stringify(value);
  if (serialized.length > 20_000) throw badRequest('"parametersSchema" is too large');
  return serialized;
}

function parsePermissions(value: unknown): string[] {
  if (value === undefined) return ['chat'];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string' || entry.length > 40)
  ) {
    throw badRequest('"permissions" must be an array of short strings');
  }
  return value.slice(0, 20) as string[];
}

async function assertPublicUrl(rawUrl: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw badRequest('Enter a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:') throw badRequest('Custom tools and webhooks must use HTTPS');
  try {
    await createHostnameGuard().assertPublic(parsed.toString());
  } catch (error) {
    if (error instanceof SsrfError) throw badRequest(error.message, { code: error.code });
    throw error;
  }
  return parsed.toString();
}

developerRouter.get('/', (req, res) => {
  res.json({
    developer: {
      user_id: req.userId,
      usage: developerUsageSummary(req.userId!),
      keys: listDeveloperApiKeys(req.userId!).map(publicDeveloperKey),
      tools: listDeveloperTools(req.userId!).length,
      webhooks: listDeveloperWebhooks(req.userId!).length,
    },
  });
});

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

developerRouter.get('/keys', (req, res) => {
  res.json({
    keys: listDeveloperApiKeys(req.userId!).map(publicDeveloperKey),
    usage: developerUsageSummary(req.userId!),
  });
});

developerRouter.post('/keys', (req, res, next) => {
  try {
    const name = str(bodyOf(req)['name'], 'name', 120) ?? 'Default key';
    const scopes = stringArray(bodyOf(req)['scopes'], 'scopes', 10) ?? ['models', 'chat'];
    const allowed = new Set(['models', 'chat', 'tools', 'webhooks', '*']);
    for (const scope of scopes) {
      if (!allowed.has(scope)) throw badRequest(`Unknown scope "${scope}"`);
    }
    const generated = generateDeveloperKey();
    const row = createDeveloperApiKey({
      userId: req.userId!,
      name,
      keyHash: generated.keyHash,
      keyHint: generated.keyHint,
      scopes,
    });
    res.status(201).json({
      key: publicDeveloperKey(row),
      // The only time the plaintext key is ever returned.
      plaintext_key: generated.plaintext,
      warning: 'Store this key now. It cannot be shown again.',
    });
  } catch (error) {
    next(error);
  }
});

developerRouter.delete('/keys/:id', (req, res, next) => {
  try {
    if (!revokeDeveloperApiKey(req.params['id'] as string, req.userId!)) {
      throw notFound('API key not found');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Request logs
// ---------------------------------------------------------------------------

developerRouter.get('/logs', (req, res) => {
  const errorsOnly = req.query['errors'] === '1';
  const limit = Math.min(200, Math.max(1, Number(req.query['limit'] ?? 100) || 100));
  res.json({
    logs: listDeveloperRequestLogs({ userId: req.userId!, errorsOnly, limit }),
    usage: developerUsageSummary(req.userId!),
  });
});

// ---------------------------------------------------------------------------
// Custom tools
// ---------------------------------------------------------------------------

function toolView(row: DeveloperToolRow) {
  const record = row as unknown as Record<string, unknown>;
  const parse = (value: unknown, fallback: unknown): unknown => {
    try {
      return typeof value === 'string' ? JSON.parse(value) : fallback;
    } catch {
      return fallback;
    }
  };
  return {
    id: record['id'],
    name: record['name'],
    description: record['description'],
    endpoint_url: record['endpoint_url'],
    http_method: record['http_method'],
    parameters_schema: parse(record['parameters_schema'], {}),
    permissions: parse(record['permissions'], []),
    is_enabled: record['is_enabled'] === 1,
    has_headers: Boolean(record['headers_encrypted']),
    created_at: record['created_at'],
    updated_at: record['updated_at'],
  };
}

developerRouter.get('/tools', (req, res) => {
  res.json({ tools: listDeveloperTools(req.userId!).map((row) => toolView(row)) });
});

developerRouter.post('/tools', async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const name = str(body['name'], 'name', 80);
    if (!name || !/^[a-z][a-z0-9_]{1,79}$/.test(name)) {
      throw badRequest('"name" must be a snake_case tool name of 2–80 characters');
    }
    const endpointUrl = str(body['endpointUrl'], 'endpointUrl', 1000);
    if (!endpointUrl) throw badRequest('"endpointUrl" is required');
    const url = await assertPublicUrl(endpointUrl);
    const method = (str(body['method'], 'method', 10) ?? 'POST').toUpperCase();
    if (method !== 'GET' && method !== 'POST') throw badRequest('"method" must be GET or POST');
    let headersEncrypted: string | undefined;
    if (body['headers'] !== undefined) {
      if (
        typeof body['headers'] !== 'object' ||
        body['headers'] === null ||
        Array.isArray(body['headers'])
      ) {
        throw badRequest('"headers" must be an object of strings');
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(body['headers'] as Record<string, unknown>)) {
        if (typeof value !== 'string') throw badRequest('Header values must be strings');
        if (/\r|\n/.test(key) || /\r|\n/.test(value)) throw badRequest('Headers must not contain newlines');
        headers[key] = value;
      }
      headersEncrypted = encryptApiKey(JSON.stringify(headers));
    }
    const tool = createDeveloperTool({
      userId: req.userId!,
      name,
      description: str(body['description'], 'description', 1000) ?? '',
      endpointUrl: url,
      httpMethod: method as 'GET' | 'POST',
      ...(headersEncrypted ? { headersEncrypted } : {}),
      parametersSchema: parseSchema(body['parametersSchema']),
      permissions: parsePermissions(body['permissions']),
    });
    res.status(201).json({ tool: toolView(tool) });
  } catch (error) {
    next(error);
  }
});

developerRouter.patch('/tools/:id', async (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getDeveloperTool(id, req.userId!)) throw notFound('Tool not found');
    const body = bodyOf(req);
    const fields: Parameters<typeof updateDeveloperTool>[2] = {};
    const description = str(body['description'], 'description', 1000);
    if (description !== undefined) fields.description = description;
    if (body['endpointUrl'] !== undefined) {
      const endpointUrl = str(body['endpointUrl'], 'endpointUrl', 1000);
      if (!endpointUrl) throw badRequest('"endpointUrl" must not be empty');
      fields.endpoint_url = await assertPublicUrl(endpointUrl);
    }
    if (body['method'] !== undefined) {
      const method = String(body['method']).toUpperCase();
      if (method !== 'GET' && method !== 'POST') throw badRequest('"method" must be GET or POST');
      fields.http_method = method as 'GET' | 'POST';
    }
    if (body['parametersSchema'] !== undefined) {
      fields.parameters_schema = parseSchema(body['parametersSchema']);
    }
    if (body['permissions'] !== undefined) {
      fields.permissions = parsePermissions(body['permissions']);
    }
    if (body['isEnabled'] !== undefined) {
      if (typeof body['isEnabled'] !== 'boolean') throw badRequest('"isEnabled" must be a boolean');
      fields.is_enabled = body['isEnabled'];
    }
    if (Object.keys(fields).length === 0) throw badRequest('No recognized tool fields provided');
    updateDeveloperTool(id, req.userId!, fields);
    res.json({ tool: toolView(getDeveloperTool(id, req.userId!)!) });
  } catch (error) {
    next(error);
  }
});

developerRouter.delete('/tools/:id', (req, res, next) => {
  try {
    if (!deleteDeveloperTool(req.params['id'] as string, req.userId!)) {
      throw notFound('Tool not found');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

const WEBHOOK_EVENTS = ['chat.completed', 'image.generated', 'task.executed', 'agent.completed'];

developerRouter.get('/webhooks', (req, res) => {
  res.json({
    webhooks: listDeveloperWebhooks(req.userId!).map(webhookView),
    available_events: WEBHOOK_EVENTS,
  });
});

developerRouter.post('/webhooks', async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const rawUrl = str(body['url'], 'url', 1000);
    if (!rawUrl) throw badRequest('"url" is required');
    const url = await assertPublicUrl(rawUrl);
    const events = stringArray(body['events'], 'events', 10) ?? ['chat.completed'];
    for (const event of events) {
      if (!WEBHOOK_EVENTS.includes(event) && event !== '*') {
        throw badRequest(`Unknown event "${event}"`);
      }
    }
    const secret = createWebhookSecret();
    const webhook = createDeveloperWebhook({
      userId: req.userId!,
      url,
      events,
      secretEncrypted: secret.encrypted,
    });
    res.status(201).json({
      webhook: webhookView(webhook),
      // Returned once so the developer can verify signatures; encrypted at rest.
      signing_secret: secret.plaintext,
    });
  } catch (error) {
    next(error);
  }
});

developerRouter.delete('/webhooks/:id', (req, res, next) => {
  try {
    if (!deleteDeveloperWebhook(req.params['id'] as string, req.userId!)) {
      throw notFound('Webhook not found');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

developerRouter.post('/playground', async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const prompt = str(body['prompt'], 'prompt', 8000);
    if (!prompt) throw badRequest('"prompt" is required');
    const models = listCatalogModels(req.userId!).filter((model) => model.key_enabled);
    const requested = str(body['model'], 'model', 200) ?? '';
    const model =
      models.find((entry) => entry.model_identifier === requested) ??
      models.find((entry) => entry.id === requested) ??
      models.find((entry) => entry.is_default) ??
      models[0];
    if (!model) {
      throw new HttpError(409, 'No model is available for this account', {
        code: 'no_model_available',
      });
    }
    const parameters = parseChatParametersOrThrow(body['parameters']);
    const target = resolveInferenceTarget({
      model: model.id,
      headers: req.headers,
      userId: req.userId,
    });
    let content = '';
    for await (const chunk of target.provider.streamChat({
      messages: [{ role: 'user', content: prompt }],
      model: target.upstreamModel,
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
    })) {
      content += chunk;
    }
    res.json({
      model: model.model_identifier,
      credential_source: target.credentialSource,
      content,
      usage: {
        prompt_tokens: Math.max(1, Math.ceil(prompt.length / 4)),
        completion_tokens: Math.max(1, Math.ceil(content.length / 4)),
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/developer/sdk
 *
 * The packaged client libraries that ship with this deployment. The portal
 * renders a download button per language from this list.
 */
const SDK_LANGUAGES = ['typescript', 'python'] as const;

developerRouter.get('/sdk', (_req, res) => {
  const packages = SDK_LANGUAGES.map((language) => {
    const directory = path.join(ROOT_DIR, 'sdk', language);
    let files: string[] = [];
    try {
      files = readdirSync(directory, { recursive: true })
        .map((entry) => String(entry))
        .filter((entry) => !entry.includes('__pycache__'));
    } catch {
      files = [];
    }
    return {
      language,
      files,
      available: files.length > 0,
      download_path: `/api/developer/sdk/${language}/download`,
    };
  });
  res.json({ packages, total: packages.length });
});

/** GET /api/developer/sdk/:language/download — the package as one zip. */
developerRouter.get('/sdk/:language/download', (req, res, next) => {
  try {
    const language = req.params['language'] as string;
    if (!(SDK_LANGUAGES as readonly string[]).includes(language)) {
      throw notFound('SDK package not found');
    }
    const directory = path.join(ROOT_DIR, 'sdk', language);
    const entries: Array<{ name: string; data: Buffer }> = [];

    const walk = (relative: string): void => {
      for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
        if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
        const childRelative = path.join(relative, entry.name);
        if (entry.isDirectory()) {
          walk(childRelative);
        } else if (entry.isFile()) {
          const file = path.join(directory, childRelative);
          if (statSync(file).size > 512 * 1024) continue;
          entries.push({
            name: `${language}/${childRelative.split(path.sep).join('/')}`,
            data: readFileSync(file),
          });
        }
      }
    };

    walk('.');
    if (entries.length === 0) throw notFound('SDK package not found');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="chatbotai-sdk-${language}.zip"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(buildZipArchive(entries));
  } catch (error) {
    next(error);
  }
});

developerRouter.get('/docs', (_req, res) => {
  res.json({
    version: 'v1',
    base_url: '/api/v1',
    openapi: '/api/v1/openapi.json',
    sdk: {
      javascript: `const key = "cb_live_…";\nconst r = await fetch("/api/v1/chat/completions", {\n  method: "POST",\n  headers: { "Content-Type": "application/json", Authorization: \`Bearer \${key}\` },\n  body: JSON.stringify({ model: "openrouter/free", messages: [{ role: "user", content: "Hello" }] }),\n});\nconsole.log(await r.json());`,
      typescript: `const key = process.env.CHATBOT_API_KEY!;\nconst res = await fetch("https://your-host/api/v1/chat/completions", {\n  method: "POST",\n  headers: { "Content-Type": "application/json", Authorization: \`Bearer \${key}\` },\n  body: JSON.stringify({ model: "openrouter/free", messages: [{ role: "user", content: "Hello" }] }),\n});\nconst data = (await res.json()) as { choices: Array<{ message: { content: string } }> };`,
      python: `import os, requests\nr = requests.post(\n    "https://your-host/api/v1/chat/completions",\n    headers={"Authorization": f"Bearer {os.environ['CHATBOT_API_KEY']}"},\n    json={"model": "openrouter/free", "messages": [{"role": "user", "content": "Hello"}]},\n    timeout=60,\n)\nprint(r.json())`,
    },
  });
});
