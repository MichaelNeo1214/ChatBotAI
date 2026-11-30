/**
 * ChatBotAI TypeScript SDK — zero dependencies.
 *
 * Covers the public API surface:
 *   GET  /v1/models
 *   POST /v1/chat/completions        (JSON and SSE streaming)
 *   POST /v1/tools/execute
 *
 * Every request carries `Authorization: Bearer <developer key>`. A key is
 * created in the Developer Portal and shown once; store it in a secret manager,
 * never in client-side code.
 */

export interface ChatbotClientOptions {
  /** Developer key (`cb_live_...`). */
  apiKey: string;
  /** API origin, e.g. `https://chat.example.com`. Defaults to localhost:3000. */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. Defaults to 60 seconds. */
  timeoutMs?: number;
  /** Optional fetch implementation (tests, edge runtimes). */
  fetch?: typeof fetch;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ChatParameters {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
  systemPrompt?: string;
  responseFormat?: 'text' | 'json';
  stream?: boolean;
}

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  model?: string;
  parameters?: ChatParameters;
  /** Names of registered custom tools the model may call. */
  tools?: string[];
  /** Force one tool instead of letting the model choose. */
  toolChoice?: string;
}

export interface ChatCompletionUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ChatCompletionResult {
  id: string;
  model: string;
  content: string;
  finishReason: string;
  usage: ChatCompletionUsage;
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
}

export interface ChatCompletionChunk {
  delta: string;
  done: boolean;
  result?: ChatCompletionResult;
}

export interface ModelDescriptor {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  capabilities: string[];
}

export interface ToolExecutionResult {
  tool: string;
  ok: boolean;
  result: unknown;
  error?: string;
}

export class ChatbotApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = 'ChatbotApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

export class ChatbotClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ChatbotClientOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new Error('apiKey is required');
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = trimBase(options.baseUrl ?? 'http://localhost:3000');
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...(init.headers ?? {}),
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(path, init);
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ChatbotApiError(
        response.status,
        error?.code ?? 'request_failed',
        error?.message ?? `HTTP ${response.status}`,
        body,
      );
    }
    return body as T;
  }

  /** Lists the models this key may use. */
  async models(): Promise<ModelDescriptor[]> {
    const body = await this.json<{ data: ModelDescriptor[] }>('/v1/models');
    return body.data;
  }

  /** One non-streaming completion. */
  async chat(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    return this.json<ChatCompletionResult>('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, stream: false }),
    });
  }

  /**
   * A streamed completion as an async iterator.
   *
   *   for await (const chunk of client.stream({ messages })) {
   *     process.stdout.write(chunk.delta);
   *   }
   */
  async *stream(request: ChatCompletionRequest): AsyncGenerator<ChatCompletionChunk, void, void> {
    const response = await this.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ ...request, stream: true }),
    });

    if (!response.ok || response.body === null) {
      const text = await response.text();
      throw new ChatbotApiError(response.status, 'stream_failed', text || `HTTP ${response.status}`, text);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseBlock(rawEvent);
        if (parsed !== null) {
          if (parsed.event === 'delta') {
            const data = parsed.data as { text?: string };
            yield { delta: data.text ?? '', done: false };
          } else if (parsed.event === 'done') {
            yield { delta: '', done: true, result: parsed.data as ChatCompletionResult };
          } else if (parsed.event === 'error') {
            const data = parsed.data as { message?: string };
            throw new ChatbotApiError(500, 'stream_error', data.message ?? 'Stream failed', data);
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  }

  /** Executes one registered custom tool. */
  async executeTool(input: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<ToolExecutionResult> {
    return this.json<ToolExecutionResult>('/v1/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
}

export function parseSseBlock(block: string): { event: string; data: unknown } | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  try {
    return { event, data: JSON.parse(raw) as unknown };
  } catch {
    return { event, data: raw };
  }
}

export default ChatbotClient;
