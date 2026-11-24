import { Router } from 'express';
import { config } from '../config.ts';
import { documentBlock, parseAttachments } from '../providers/attachments.ts';
import { parseChatParametersOrThrow } from '../providers/parameters.ts';
import {
  addMessage,
  createConversation,
  getConversation,
  listMessages,
  renameConversation,
  titleFromMessage,
} from '../db/conversations.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import type { ChatMessage } from '../providers/index.ts';
import { validateForModel } from '../providers/capabilities.ts';
import { descriptorCapabilities } from '../providers/catalog.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import {
  acquirePlatformSlot,
  checkPlatformFreeDailyLimit,
  recordPlatformFreeTurn,
  releasePlatformSlot,
  usageKeyFor,
} from '../services/usage.ts';

export const chatRouter = Router();

const MAX_MESSAGE_LENGTH = 32_000;
/** How much prior conversation to replay to the model. */
const HISTORY_LIMIT = 40;

const RATE_LIMITED = {
  code: 'rate_limited',
  message: 'You are sending messages too quickly. Please wait a moment.',
};

// Owner first so a browser that hits its own cap does not also eat into the
// shared per-IP budget of everyone behind the same NAT.
const ownerLimiter = rateLimit({
  ...RATE_LIMITED,
  windowMs: config.chatRateLimit.windowMs,
  max: config.chatRateLimit.perOwner,
  key: (req) => `owner:${req.ownerId}`,
});
const ipLimiter = rateLimit({
  ...RATE_LIMITED,
  windowMs: config.chatRateLimit.windowMs,
  max: config.chatRateLimit.perIp,
  key: (req) => `ip:${req.ip ?? 'unknown'}`,
});

/**
 * POST /api/chat
 *
 * Body: { message: string, conversationId?: string, model?: string,
 *          parameters?: { systemPrompt?, temperature?, topP?, maxTokens? },
 *          attachments?: { images?, document? } }
 * Responds with Server-Sent Events:
 *   event: meta   — { conversationId, messageId } (sent before any token)
 *   event: delta  — { text } for each chunk
 *   event: done   — { messageId, content }
 *   event: error  — { message }
 *
 * Over the limit: 429 { error: { code: "rate_limited", retryAfter } } with a
 * Retry-After header, before anything is written.
 */
chatRouter.post('/', ownerLimiter, ipLimiter, async (req, res, next) => {
  // A platform-free turn holds a concurrency slot until its response is done.
  let slotKey = '';
  let slotHeld = false;

  try {
    const { message, conversationId, model, attachments, parameters } = req.body ?? {};

    if (typeof message !== 'string' || message.trim() === '') {
      throw badRequest('"message" is required and must be a non-empty string');
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      throw badRequest(`"message" must be at most ${MAX_MESSAGE_LENGTH} characters`);
    }
    // A client that has not started a conversation may send null or omit the key.
    if (conversationId != null && typeof conversationId !== 'string') {
      throw badRequest('"conversationId" must be a string when provided');
    }
    if (model != null && typeof model !== 'string') {
      throw badRequest('"model" must be a string when provided');
    }
    // Same validation as the serverless handler, so a bad slider value is a
    // clean 400 here too rather than a provider-side failure mid-stream.
    const chatParameters = parseChatParametersOrThrow(parameters);

    const text = message.trim();

    // Optional multimodal input. Validated centrally; a plain-text turn is
    // byte-identical to the request this endpoint accepted before.
    const attachment = parseAttachments(attachments);
    let promptText = text;
    if (attachment.documentText !== '') {
      promptText = `${documentBlock(attachment.documentName, attachment.documentText)}\n\n${text}`;
    }

    // The chat endpoints always stream; a client that explicitly asks not to is
    // told so instead of being streamed anyway.
    if (chatParameters.streaming === false) {
      throw badRequest(
        'This endpoint streams its answer; omit parameters.streaming or send true.',
        { code: 'unsupported_streaming' },
      );
    }

    // Resolved before anything is written, so a bad model, a missing key or an
    // unsupported parameter fails as a normal JSON error instead of mid-stream.
    const target = resolveInferenceTarget({
      model,
      headers: req.headers,
      userId: req.userId,
    });

    if (target.catalogModel !== undefined) {
      const gate = validateForModel(chatParameters, descriptorCapabilities(target.catalogModel));
      if (!gate.ok) {
        throw badRequest(gate.error ?? 'Unsupported parameter.', {
          code: 'unsupported_parameter',
        });
      }
    }

    // Free-tier limits are checked before any row is written, so a rejected
    // turn leaves neither a message nor an empty conversation behind.
    const isPlatformFree = target.credentialSource === 'platform_free';
    if (isPlatformFree) {
      const daily = checkPlatformFreeDailyLimit({ userId: req.userId, ownerId: req.ownerId });
      if (!daily.allowed) {
        throw new HttpError(
          429,
          `You have reached today's free message limit (${daily.limit}). Add your own API key in Settings to keep chatting.`,
          { code: 'daily_limit_reached', extra: { limit: daily.limit, used: daily.used } },
        );
      }

      slotKey = usageKeyFor({ userId: req.userId, ownerId: req.ownerId });
      if (!acquirePlatformSlot(slotKey)) {
        throw new HttpError(
          429,
          'You already have the maximum number of free requests in flight. Please wait for one to finish.',
          { code: 'concurrency_limit' },
        );
      }
      slotHeld = true;
    }

    const conversation = conversationId
      ? getConversation(conversationId, req.ownerId)
      : createConversation(req.ownerId, { title: titleFromMessage(text), model: target.modelLabel });

    if (!conversation) throw notFound('Conversation not found');

    // The history the model sees must not include the new message twice.
    const history: ChatMessage[] = listMessages(conversation.id)
      .filter((row) => row.role !== 'system')
      .slice(-HISTORY_LIMIT)
      .map((row) => ({ role: row.role as ChatMessage['role'], content: row.content }));

    // Persist what the user actually typed, never the injected document text:
    // the stored transcript stays readable in the sidebar and on re-open.
    addMessage(conversation.id, 'user', text);

    // First real message in a conversation that was created empty: name it.
    if (history.length === 0 && conversation.title === 'New chat') {
      renameConversation(conversation.id, req.ownerId, titleFromMessage(text));
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('meta', {
      conversationId: conversation.id,
      model: conversation.model,
      credentialSource: target.credentialSource,
    });

    // Stop generating if the browser navigates away or hits stop.
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let answer = '';
    try {
      for await (const chunk of target.provider.streamChat({
        messages: [
          ...history,
          {
            role: 'user',
            content: promptText,
            ...(attachment.images.length > 0 ? { images: attachment.images } : {}),
          },
        ],
        model: target.upstreamModel,
        ...(Object.keys(chatParameters).length > 0 ? { parameters: chatParameters } : {}),
        signal: abort.signal,
      })) {
        answer += chunk;
        send('delta', { text: chunk });
      }
    } catch (streamError) {
      // Persist whatever arrived before the failure so the turn is not lost.
      if (answer !== '') addMessage(conversation.id, 'assistant', answer);
      if (!abort.signal.aborted) {
        console.error('[chat] provider stream failed', streamError);
        // Forward the provider's own reason (e.g. a retired model id) instead
        // of a generic message, so the UI can explain what actually failed.
        const message =
          streamError instanceof Error && streamError.message.trim() !== ''
            ? streamError.message
            : 'The assistant failed to finish this response.';
        send('error', { message });
      }
      res.end();
      return;
    }

    const saved = addMessage(conversation.id, 'assistant', answer);
    send('done', { messageId: saved.id, content: answer });

    // Metered after the turn completes: an aborted or failed turn produced no
    // answer, and the rate limiters already bounded the attempts.
    if (isPlatformFree) {
      recordPlatformFreeTurn({
        userId: req.userId,
        ownerId: req.ownerId,
        conversationId: conversation.id,
        modelIdentifier: target.upstreamModel,
        outputChars: answer.length,
      });
    }

    res.end();
  } catch (error) {
    next(error);
  } finally {
    if (slotHeld) releasePlatformSlot(slotKey);
  }
});
