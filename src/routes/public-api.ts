/**
 * Public Developer API v1 (Section 25).
 *
 * OpenAI-compatible surface: `GET /models`, `POST /chat/completions` (JSON and
 * SSE), `POST /tools/execute` and a public OpenAPI 3.1 document. Everything
 * except the schema is behind a `cb_live_…` Bearer key; requests are rate
 * limited per key and logged by `requireDeveloperAuth`.
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { badRequest, HttpError, notFound } from '../middleware/errors.ts';
import {
  deliverDeveloperWebhooks,
  executeDeveloperTool,
  requireDeveloperAuth,
  requireDeveloperScope,
} from '../services/developer-api.ts';
import { getDeveloperToolByName, developerUsageSummary } from '../db/repositories/developer.ts';
import { findUserById } from '../db/repositories/users.ts';
import { listCatalogModels, type PublicModel } from '../providers/catalog.ts';
import { parseChatParametersOrThrow } from '../providers/parameters.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import type { ChatMessage } from '../providers/index.ts';

export const publicApiRouter = Router();

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function publicModelView(model: PublicModel) {
  return {
    id: model.model_identifier,
    object: 'model',
    owned_by: model.provider_slug,
    catalog_id: model.id,
    name: model.display_name,
    description: model.description,
    context_window: model.context_window,
    max_output_tokens: model.max_output_tokens,
    is_platform_free: model.is_platform_free,
    is_default: model.is_default,
    modes: model.modes,
    capabilities: {
      streaming: model.supports_streaming,
      vision: model.supports_vision,
      image_generation: model.supports_image_gen,
      web_search: model.supports_web_search,
      audio: model.supports_audio,
      files: model.supports_files,
      tools: model.supports_tools,
      json_mode: model.supports_json_mode,
    },
    min_plan_tier: model.min_plan_tier,
  };
}

/** Resolves the caller's `model` string to a catalogue row they can use. */
function resolvePublicModel(requested: string, userId: string): PublicModel {
  const models = listCatalogModels(userId).filter((model) => model.key_enabled);
  const match =
    models.find((model) => model.id === requested) ??
    models.find((model) => model.model_identifier === requested) ??
    models.find((model) => model.display_name === requested);
  if (match) return match;
  const fallback = models.find((model) => model.is_default) ?? models[0];
  if (requested === '' && fallback) return fallback;
  throw badRequest(`Unknown model "${requested}". Call GET /api/v1/models.`, {
    code: 'unknown_model',
  });
}

function chatParametersFromBody(body: Record<string, unknown>) {
  const explicit =
    typeof body['parameters'] === 'object' && body['parameters'] !== null
      ? (body['parameters'] as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = { ...explicit };
  if (merged['temperature'] === undefined && typeof body['temperature'] === 'number') {
    merged['temperature'] = body['temperature'];
  }
  if (merged['topP'] === undefined && typeof body['top_p'] === 'number') {
    merged['topP'] = body['top_p'];
  }
  if (merged['maxTokens'] === undefined) {
    const rawMax = body['max_tokens'] ?? body['max_completion_tokens'];
    if (typeof rawMax === 'number') merged['maxTokens'] = rawMax;
  }
  if (merged['jsonMode'] === undefined && body['response_format'] !== undefined) {
    const format = body['response_format'];
    merged['jsonMode'] =
      typeof format === 'object' &&
      format !== null &&
      (format as Record<string, unknown>)['type'] === 'json_object';
  }
  if (merged['systemPrompt'] === undefined && typeof body['system'] === 'string') {
    merged['systemPrompt'] = body['system'];
  }
  return parseChatParametersOrThrow(merged);
}

function messagesFromBody(body: Record<string, unknown>): {
  history: ChatMessage[];
  systemPrompt: string;
} {
  const raw = body['messages'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badRequest('"messages" must be a non-empty array', { code: 'invalid_messages' });
  }
  if (raw.length > 200) {
    throw badRequest('"messages" must contain at most 200 entries', { code: 'invalid_messages' });
  }
  const history: ChatMessage[] = [];
  const systems: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw badRequest('Each message must be an object', { code: 'invalid_messages' });
    }
    const record = entry as Record<string, unknown>;
    const role = record['role'];
    const content = record['content'];
    if (typeof content !== 'string' || content.trim() === '') {
      throw badRequest('Each message needs non-empty string content', { code: 'invalid_messages' });
    }
    if (content.length > 32_000) {
      throw badRequest('A message is longer than 32000 characters', { code: 'invalid_messages' });
    }
    if (role === 'system' || role === 'developer') {
      systems.push(content);
    } else if (role === 'user' || role === 'assistant') {
      history.push({ role, content });
    } else {
      throw badRequest(`Unsupported message role "${String(role)}"`, { code: 'invalid_messages' });
    }
  }
  if (history.length === 0) {
    throw badRequest('At least one user or assistant message is required', {
      code: 'invalid_messages',
    });
  }
  return { history, systemPrompt: systems.join('\n\n') };
}

function toolChoiceName(body: Record<string, unknown>): string | undefined {
  const choice = body['tool_choice'];
  if (typeof choice === 'string' && choice !== 'auto' && choice !== 'none') return choice;
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const record = choice as Record<string, unknown>;
    const fn = record['function'];
    if (typeof fn === 'object' && fn !== null) {
      const name = (fn as Record<string, unknown>)['name'];
      if (typeof name === 'string' && name !== '') return name;
    }
    const name = record['name'];
    if (typeof name === 'string' && name !== '') return name;
  }
  return undefined;
}

function toolArguments(body: Record<string, unknown>): Record<string, unknown> {
  const raw = body['arguments'];
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      throw badRequest('"arguments" must be a JSON object', { code: 'invalid_tool_arguments' });
    }
    throw badRequest('"arguments" must be a JSON object', { code: 'invalid_tool_arguments' });
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('"arguments" must be a JSON object', { code: 'invalid_tool_arguments' });
  }
  return raw as Record<string, unknown>;
}

function completionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// ---------------------------------------------------------------------------
// OpenAPI (public: a schema is not a secret)
// ---------------------------------------------------------------------------

publicApiRouter.get('/openapi.json', (_req, res) => {
  res.json({
    openapi: '3.1.0',
    info: {
      title: 'ChatbotAI Developer API',
      version: '1.0.0',
      description:
        'OpenAI-compatible chat completions, model catalogue, custom tools and signed webhooks.',
    },
    servers: [{ url: '/api/v1' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'A cb_live_… key created in the developer portal.',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              required: ['message', 'status'],
              properties: {
                message: { type: 'string' },
                status: { type: 'integer' },
                code: { type: 'string' },
              },
            },
          },
        },
        Message: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant'] },
            content: { type: 'string' },
          },
        },
        ChatCompletionRequest: {
          type: 'object',
          required: ['messages'],
          properties: {
            model: { type: 'string', description: 'Model id from GET /models; defaults to the platform model.' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
            stream: { type: 'boolean', default: false },
            temperature: { type: 'number', minimum: 0, maximum: 2 },
            top_p: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
            max_tokens: { type: 'integer', minimum: 1 },
            response_format: { type: 'object' },
            tool_choice: {
              description:
                'Name of one of your custom tools, or an OpenAI-style function choice. An explicit tool runs deterministically before any model turn.',
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: { function: { type: 'object', properties: { name: { type: 'string' } } } },
                },
              ],
            },
          },
        },
        ChatCompletion: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            object: { type: 'string', const: 'chat.completion' },
            created: { type: 'integer' },
            model: { type: 'string' },
            choices: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer' },
                  message: { $ref: '#/components/schemas/Message' },
                  finish_reason: { type: 'string' },
                },
              },
            },
            usage: {
              type: 'object',
              properties: {
                prompt_tokens: { type: 'integer' },
                completion_tokens: { type: 'integer' },
                total_tokens: { type: 'integer' },
              },
            },
          },
        },
        Model: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            object: { type: 'string', const: 'model' },
            owned_by: { type: 'string' },
            catalog_id: { type: 'string' },
            context_window: { type: 'integer' },
            max_output_tokens: { type: 'integer' },
            is_platform_free: { type: 'boolean' },
            capabilities: { type: 'object' },
          },
        },
      },
    },
    paths: {
      '/models': {
        get: {
          summary: 'List available models',
          responses: {
            '200': {
              description: 'Model catalogue',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      object: { type: 'string', const: 'list' },
                      data: { type: 'array', items: { $ref: '#/components/schemas/Model' } },
                    },
                  },
                },
              },
            },
            '401': { description: 'Missing or invalid key', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '429': { description: 'Rate limited' },
          },
        },
      },
      '/chat/completions': {
        post: {
          summary: 'Create a chat completion',
          description:
            'Returns one JSON completion, or an OpenAI-style SSE stream when `stream` is true.',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } },
            },
          },
          responses: {
            '200': {
              description: 'Completion or event stream',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/ChatCompletion' } },
                'text/event-stream': { schema: { type: 'string' } },
              },
            },
            '400': { description: 'Invalid request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Missing or invalid key' },
            '429': { description: 'Rate limited' },
          },
        },
      },
      '/tools/execute': {
        post: {
          summary: 'Execute one of your custom tools',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string' },
                    arguments: { type: 'object' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'The tool endpoint result' },
            '404': { description: 'Unknown tool' },
          },
        },
      },
      '/me': {
        get: {
          summary: 'Account, key and usage summary',
          responses: { '200': { description: 'Developer account summary' } },
        },
      },
    },
  });
});

// Everything past this point requires a valid key.
publicApiRouter.use(requireDeveloperAuth);

// ---------------------------------------------------------------------------
// Account and models
// ---------------------------------------------------------------------------

publicApiRouter.get('/me', (req, res) => {
  const user = findUserById(req.userId!);
  res.json({
    object: 'developer_account',
    user_id: req.userId,
    name: user?.name ?? null,
    email: user?.email ?? null,
    key: {
      id: req.developerKey?.id,
      name: req.developerKey?.name,
      key_hint: req.developerKey?.key_hint,
      scopes: (() => {
        try {
          const parsed = JSON.parse(req.developerKey?.scopes ?? '[]') as unknown;
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })(),
    },
    usage: developerUsageSummary(req.userId!),
  });
});

publicApiRouter.get('/models', requireDeveloperScope('models'), (req, res) => {
  const models = listCatalogModels(req.userId).filter((model) => model.key_enabled);
  res.json({
    object: 'list',
    data: models.map((model) => publicModelView(model)),
  });
});

// ---------------------------------------------------------------------------
// Chat completions
// ---------------------------------------------------------------------------

publicApiRouter.post('/chat/completions', requireDeveloperScope('chat'), async (req, res, next) => {
  const body = bodyOf(req);
  const started = Date.now();
  let slotKey = '';
  let slotHeld = false;

  try {
    const { history, systemPrompt } = messagesFromBody(body);
    const parameters = chatParametersFromBody(body);
    const requested = typeof body['model'] === 'string' ? body['model'].trim() : '';
    const model = resolvePublicModel(requested, req.userId!);
    const stream = body['stream'] === true;
    const id = completionId();
    const created = Math.floor(Date.now() / 1000);

    // Explicit tool choice is deterministic: execute that tool now and return
    // its result, instead of sending a model turn that may or may not call it.
    const toolName = toolChoiceName(body);
    if (toolName !== undefined) {
      const tool = getDeveloperToolByName(req.userId!, toolName);
      if (!tool) {
        throw new HttpError(404, `Unknown tool "${toolName}"`, { code: 'unknown_tool' });
      }
      const result = await executeDeveloperTool({ tool, arguments: toolArguments(body) });
      const completion = {
        id,
        object: 'chat.completion' as const,
        created,
        model: tool.name,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant' as const,
              content: JSON.stringify(result.result),
            },
            finish_reason: 'tool_calls' as const,
          },
        ],
        usage: {
          prompt_tokens: estimateTokens(JSON.stringify(history)),
          completion_tokens: estimateTokens(JSON.stringify(result.result)),
          total_tokens: 0,
        },
        chatbot_tool: result,
      };
      completion.usage.total_tokens =
        completion.usage.prompt_tokens + completion.usage.completion_tokens;
      res.json(completion);
      void deliverDeveloperWebhooks({
        userId: req.userId!,
        event: 'chat.completed',
        data: { completion_id: id, model: tool.name, tool: result.tool, status: result.status },
      }).catch(() => undefined);
      return;
    }

    const target = resolveInferenceTarget({ model: model.id, headers: req.headers, userId: req.userId });
    const effectiveParameters = {
      ...parameters,
      ...(systemPrompt !== '' && parameters.systemPrompt === undefined
        ? { systemPrompt }
        : parameters.systemPrompt !== undefined
          ? { systemPrompt: `${parameters.systemPrompt}\n\n${systemPrompt}` }
          : {}),
    };

    const promptText = history
      .map((message) => `${message.role}: ${message.content}`)
      .join('\n');

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = (payload: unknown) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model: model.model_identifier,
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
      });

      const abort = new AbortController();
      res.on('close', () => abort.abort());
      let answer = '';
      try {
        for await (const chunk of target.provider.streamChat({
          messages: history,
          model: target.upstreamModel,
          ...(Object.keys(effectiveParameters).length > 0
            ? { parameters: effectiveParameters }
            : {}),
          signal: abort.signal,
        })) {
          answer += chunk;
          send({
            id,
            object: 'chat.completion.chunk',
            created,
            model: model.model_identifier,
            choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
          });
        }
      } catch (streamError) {
        if (!abort.signal.aborted) {
          send({
            error: {
              message:
                streamError instanceof Error && streamError.message !== ''
                  ? streamError.message
                  : 'The model failed to finish this response.',
              status: 502,
              code: 'provider_stream_failed',
            },
          });
        }
        res.end();
        return;
      }
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model: model.model_identifier,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: estimateTokens(promptText),
          completion_tokens: estimateTokens(answer),
          total_tokens: estimateTokens(promptText) + estimateTokens(answer),
        },
      });
      res.write('data: [DONE]\n\n');
      res.end();
      void deliverDeveloperWebhooks({
        userId: req.userId!,
        event: 'chat.completed',
        data: {
          completion_id: id,
          model: model.model_identifier,
          prompt_tokens: estimateTokens(promptText),
          completion_tokens: estimateTokens(answer),
          latency_ms: Date.now() - started,
        },
      }).catch(() => undefined);
      return;
    }

    let answer = '';
    try {
      for await (const chunk of target.provider.streamChat({
        messages: history,
        model: target.upstreamModel,
        ...(Object.keys(effectiveParameters).length > 0
          ? { parameters: effectiveParameters }
          : {}),
      })) {
        answer += chunk;
      }
    } catch (error) {
      throw new HttpError(
        502,
        error instanceof Error && error.message !== ''
          ? error.message
          : 'The model failed to finish this response.',
        { code: 'provider_stream_failed' },
      );
    }

    res.json({
      id,
      object: 'chat.completion',
      created,
      model: model.model_identifier,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: answer },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: estimateTokens(promptText),
        completion_tokens: estimateTokens(answer),
        total_tokens: estimateTokens(promptText) + estimateTokens(answer),
      },
    });
    void deliverDeveloperWebhooks({
      userId: req.userId!,
      event: 'chat.completed',
      data: {
        completion_id: id,
        model: model.model_identifier,
        prompt_tokens: estimateTokens(promptText),
        completion_tokens: estimateTokens(answer),
        latency_ms: Date.now() - started,
      },
    }).catch(() => undefined);
  } catch (error) {
    next(error);
  } finally {
    void slotKey;
    void slotHeld;
  }
});

// ---------------------------------------------------------------------------
// Custom tool execution
// ---------------------------------------------------------------------------

publicApiRouter.post('/tools/execute', requireDeveloperScope('tools'), async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    if (name === '') throw badRequest('"name" is required', { code: 'invalid_tool_name' });
    const tool = getDeveloperToolByName(req.userId!, name);
    if (!tool) throw new HttpError(404, `Unknown tool "${name}"`, { code: 'unknown_tool' });
    const result = await executeDeveloperTool({ tool, arguments: toolArguments(body) });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export function publicApiNotFound(res: Response): void {
  res.status(404).json({ error: { message: 'Not found', status: 404 } });
}
