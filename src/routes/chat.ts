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
import { findUserById, getUserSettings } from '../db/repositories/users.ts';
import { buildProjectContext } from '../services/projects/context.ts';
import { resolveAssistantContext } from '../services/assistants/prompt.ts';
import {
  activeMemories,
  buildSystemPrompt,
  memoryBadge,
  memoryGate,
  recordCandidates,
} from '../services/memory/context.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { assertTurnQuota, concurrencyLimit } from '../services/billing/quota.ts';
import type { ChatMessage } from '../providers/index.ts';
import { validateForModel } from '../providers/capabilities.ts';
import { descriptorCapabilities } from '../providers/catalog.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import {
  acquirePlatformSlot,
  checkPlatformFreeDailyLimit,
  recordTurnUsage,
  releasePlatformSlot,
  usageKeyFor,
} from '../services/usage.ts';
import {
  recordSafetyEvent,
  refusalMetadata,
  screenText,
  type ModerationVerdict,
} from '../services/safety/moderation.ts';
import { recordRequestSignal } from '../services/safety/anomaly.ts';

export const chatRouter = Router();

/**
 * Answers a policy refusal without writing a conversation or a provider call.
 *
 * The frame sequence matches a normal turn (meta → delta → done) plus a
 * `refusal` event carrying the structured reason, so an SSE client needs no
 * special transport path.
 */
function streamRefusal(res: Parameters<Parameters<typeof chatRouter.post>[1]>[1], verdict: ModerationVerdict): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const content =
    verdict.message ?? 'I cannot help with that request because it violates the safety policy.';
  const metadata = refusalMetadata(verdict);

  send('meta', { refused: true, ...metadata });
  send('refusal', metadata);
  send('delta', { text: content });
  send('done', { messageId: '', content, memoriesUsed: [], memoryCandidates: [], ...metadata });
  res.end();
}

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
    const {
      message,
      conversationId,
      model,
      attachments,
      parameters,
      allowTemporaryMemory,
      memoryEnabled,
    } = req.body ?? {};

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
    if (allowTemporaryMemory != null && typeof allowTemporaryMemory !== 'boolean') {
      throw badRequest('"allowTemporaryMemory" must be a boolean when provided');
    }
    // Per-conversation Memory switch. A client thread that is not stored on the
    // server sends this per turn; a stored thread also carries the column.
    if (memoryEnabled != null && typeof memoryEnabled !== 'boolean') {
      throw badRequest('"memoryEnabled" must be a boolean when provided');
    }
    // Same validation as the serverless handler, so a bad slider value is a
    // clean 400 here too rather than a provider-side failure mid-stream.
    const chatParameters = parseChatParametersOrThrow(parameters);

    const text = message.trim();

    // Section 23.3 input moderation. A blocked turn never creates a
    // conversation or touches a provider; it answers with the same SSE shape so
    // the client renders an explanation instead of a transport error.
    const inputVerdict = screenText(text, 'input');
    if (!inputVerdict.allowed) {
      recordSafetyEvent({
        verdict: inputVerdict,
        surface: 'chat',
        ...(req.userId !== undefined ? { userId: req.userId } : {}),
        ...(req.ip !== undefined ? { ip: req.ip } : {}),
      });
      streamRefusal(res, inputVerdict);
      return;
    }

    // Section 23.3 abuse/anomaly detection: observe, never block here (the
    // rate limiters own admission control).
    recordRequestSignal({
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      ...(req.ip !== undefined ? { ip: req.ip } : {}),
      tokens: text.length,
    });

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

    // Plan quotas apply to every signed-in turn. The daily platform cap above
    // already answered the platform-free case; this adds the monthly token,
    // per-model and past-due checks, and BYOK turns are metered too.
    if (req.userId !== undefined) {
      assertTurnQuota({
        userId: req.userId,
        credentialSource: target.credentialSource,
        modelIdentifier: target.upstreamModel,
      });
      if (!isPlatformFree) {
        slotKey = usageKeyFor({ userId: req.userId, ownerId: req.ownerId });
        if (!acquirePlatformSlot(slotKey, concurrencyLimit(req.userId))) {
          throw new HttpError(
            429,
            'You already have the maximum number of requests in flight. Please wait for one to finish.',
            { code: 'concurrency_limit' },
          );
        }
        slotHeld = true;
      }
    }

    const conversation = conversationId
      ? getConversation(conversationId, req.ownerId)
      : createConversation(req.ownerId, { title: titleFromMessage(text), model: target.modelLabel });

    if (!conversation) throw notFound('Conversation not found');

    // Memory and personalization (Section 8). The gate is evaluated once, so
    // the read and the write below can never disagree: a Temporary Chat that
    // did not opt in neither consumes nor creates memories.
    const settings = req.userId !== undefined ? getUserSettings(req.userId) : undefined;
    const gate = memoryGate({
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      ...(settings !== undefined ? { settings } : {}),
      isTemporary: conversation.is_temporary === 1,
      conversationMemoryEnabled:
        memoryEnabled === false
          ? 0
          : conversation.memory_enabled !== undefined
            ? conversation.memory_enabled
            : 1,
      allowTemporaryMemory: allowTemporaryMemory === true,
    });
    const memories = gate.allowed && req.userId !== undefined ? activeMemories(req.userId) : [];
    const owner = req.userId !== undefined ? findUserById(req.userId) : undefined;
    const systemPrompt = buildSystemPrompt({
      ...(settings !== undefined ? { settings } : {}),
      memories,
      ...(owner !== undefined ? { userName: owner.name } : {}),
    });
    const usedMemories = memoryBadge(memories);

    // Project context (Section 10.1): a conversation inside a project carries
    // that project's instructions, scoped memories and file names. The block is
    // null when the caller no longer has access, so a removed member stops
    // receiving project context immediately.
    const projectContext =
      conversation.project_id !== undefined &&
      conversation.project_id !== null &&
      req.userId !== undefined
        ? buildProjectContext({ projectId: conversation.project_id, userId: req.userId })
        : null;
    // Assistant context (Section 9.1): a conversation started from a custom
    // assistant carries its instructions, style, enabled tools and
    // knowledge-base file names. Resolved per turn so removing access takes
    // effect immediately.
    const assistantContext =
      conversation.assistant_id !== undefined &&
      conversation.assistant_id !== null &&
      req.userId !== undefined
        ? resolveAssistantContext(conversation.assistant_id, req.userId)
        : null;

    const injectedPrompt = [systemPrompt, projectContext, assistantContext?.prompt ?? null]
      .filter((block): block is string => block !== null && block !== '')
      .join('\n\n');

    // Injected through `parameters.systemPrompt` rather than a system message:
    // that is the channel every provider already understands, and it keeps the
    // persisted transcript free of the injected block. A system prompt the user
    // set themselves is kept first and the memory block appended to it.
    const effectiveParameters =
      injectedPrompt === ''
        ? chatParameters
        : {
            ...chatParameters,
            systemPrompt:
              typeof chatParameters.systemPrompt === 'string' && chatParameters.systemPrompt !== ''
                ? `${chatParameters.systemPrompt}\n\n${injectedPrompt}`
                : injectedPrompt,
          };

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
      // The UI turns these into a "Used memory" badge with clickable details.
      memoriesUsed: usedMemories,
      memoryAllowed: gate.allowed,
      memoryReason: gate.reason,
      ...(assistantContext !== null
        ? {
            assistant: {
              id: assistantContext.assistant.id,
              name: assistantContext.assistant.name,
              allowedTools: assistantContext.allowedTools,
              greeting: assistantContext.greeting,
            },
          }
        : {}),
    });

    // Stop generating if the browser navigates away or hits stop.
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let answer = '';
    let refusedOutput: ModerationVerdict | null = null;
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
        ...(Object.keys(effectiveParameters).length > 0 ? { parameters: effectiveParameters } : {}),
        signal: abort.signal,
      })) {
        answer += chunk;
        send('delta', { text: chunk });

        // Output moderation is checked as text accrues, not only at the end:
        // a response that starts producing prohibited instructions is stopped
        // here and replaced by a refusal.
        if (answer.length % 160 < chunk.length) {
          const outputVerdict = screenText(answer, 'output');
          if (!outputVerdict.allowed) {
            refusedOutput = outputVerdict;
            recordSafetyEvent({
              verdict: outputVerdict,
              surface: 'chat',
              ...(req.userId !== undefined ? { userId: req.userId } : {}),
              ...(req.ip !== undefined ? { ip: req.ip } : {}),
            });
            break;
          }
        }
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

    if (refusedOutput !== null) {
      // The prohibited draft is not persisted. The stored turn is the refusal,
      // so a later re-open of the conversation does not resurrect it.
      const refusalText =
        refusedOutput.message ??
        'I cannot finish that response because it would violate the safety policy.';
      const saved = addMessage(conversation.id, 'assistant', refusalText);
      send('refusal', refusalMetadata(refusedOutput));
      send('done', {
        messageId: saved.id,
        content: refusalText,
        memoriesUsed: usedMemories,
        memoryCandidates: [],
        ...refusalMetadata(refusedOutput),
      });
      if (req.userId !== undefined) {
        recordTurnUsage({
          userId: req.userId,
          credentialSource: target.credentialSource,
          conversationId: conversation.id,
          modelIdentifier: target.upstreamModel,
          inputChars: text.length,
          outputChars: refusalText.length,
        });
      }
      res.end();
      return;
    }

    const saved = addMessage(conversation.id, 'assistant', answer);

    // Auto-detected candidates are stored as pending memories; the UI offers
    // approve/reject, and they shape no answer until approved.
    const candidates =
      gate.allowed && req.userId !== undefined
        ? recordCandidates({ userId: req.userId, conversationId: conversation.id, text })
        : [];

    send('done', {
      messageId: saved.id,
      content: answer,
      memoriesUsed: usedMemories,
      memoryCandidates: candidates.map((memory) => ({
        id: memory.id,
        category: memory.category,
        content: memory.content,
      })),
    });

    // Metered after the turn completes: an aborted or failed turn produced no
    // answer, and the rate limiters already bounded the attempts.
    if (req.userId !== undefined) {
      recordTurnUsage({
        userId: req.userId,
        credentialSource: target.credentialSource,
        conversationId: conversation.id,
        modelIdentifier: target.upstreamModel,
        inputChars: text.length,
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
