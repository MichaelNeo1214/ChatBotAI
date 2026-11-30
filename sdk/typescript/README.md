# ChatBotAI TypeScript SDK

Zero-dependency TypeScript client for the ChatBotAI public API (`/v1`).
Works in Node 18+, Bun, Deno and edge runtimes that provide `fetch`.

## Install

Copy this folder into your project, or add it as a local dependency:

```json
{ "dependencies": { "@chatbotai/sdk": "file:../chatbotai/sdk/typescript" } }
```

## Authenticate

Create a developer key in the app under **Account → Developer Portal**. The
plaintext key (`cb_live_...`) is shown once; store it in an environment variable.

```ts
import { ChatbotClient } from '@chatbotai/sdk';

const client = new ChatbotClient({
  apiKey: process.env.CHATBOT_API_KEY!,
  baseUrl: 'https://chat.example.com',
});
```

## List models

```ts
const models = await client.models();
console.log(models.map((model) => `${model.id} (${model.provider})`));
```

## Chat (JSON)

```ts
const result = await client.chat({
  messages: [{ role: 'user', content: 'Summarize this changelog in three bullets.' }],
  parameters: { temperature: 0.2, maxTokens: 400 },
});

console.log(result.content, result.usage.totalTokens);
```

## Chat (streaming)

```ts
for await (const chunk of client.stream({
  messages: [{ role: 'user', content: 'Write a haiku about SQLite.' }],
})) {
  if (chunk.done) console.log('\nfinish:', chunk.result?.finishReason);
  else process.stdout.write(chunk.delta);
}
```

## Tools

```ts
const models = await client.chat({
  messages: [{ role: 'user', content: 'What is the weather in Jakarta?' }],
  tools: ['get_weather'],
  toolChoice: 'get_weather',
});

const run = await client.executeTool({
  name: 'get_weather',
  arguments: { city: 'Jakarta' },
});
```

## Errors

Every non-2xx response throws `ChatbotApiError` with `status`, `code`, `message`
and the parsed response `body`. A 401 means the key is missing, revoked or
expired; a 429 includes the same `Retry-After` behaviour the server sends.

## Notes

- The SDK never retries automatically. Retry `429`/`5xx` yourself with backoff,
  reusing the same request body.
- Keys are hashed at rest. If you lose a key, revoke it and create a new one.
- `stream()` returns an async generator; breaking out of the loop cancels the
  underlying HTTP request.
