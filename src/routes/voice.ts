/**
 * Voice chat and audio (Section 11).
 *
 *   GET    /api/voice/capabilities      what this deployment can do right now
 *   POST   /api/voice/transcribe        speech to text (11.1)
 *   POST   /api/voice/speak             text to speech (11.2)
 *   GET    /api/voice/playback-history  audio playback history (11.2)
 *   POST   /api/voice/playback-history/:id/replay
 *   DELETE /api/voice/playback-history[ /:id]
 *   POST   /api/voice/live-turn         one conversational voice turn (11.3)
 *   POST   /api/voice/tools             the seven audio workflows (11.4)
 *
 * Ownership: audio history and live conversations are scoped by `req.ownerId`
 * (account id when signed in, browser id otherwise). Nothing here ever returns
 * another caller's transcript or history row.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { config } from '../config.ts';
import {
  addMessage,
  createConversation,
  getConversation,
  listMessages,
  renameConversation,
  titleFromMessage,
} from '../db/conversations.ts';
import {
  clearVoicePlayback,
  createVoicePlayback,
  deleteVoicePlayback,
  getVoicePlayback,
  listVoicePlayback,
  type VoiceOwner,
} from '../db/repositories/voice.ts';
import { findUserById, getUserSettings } from '../db/repositories/users.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { isDemoProvider } from '../providers/index.ts';
import type { ChatMessage } from '../providers/index.ts';
import { headerReader } from '../providers/index.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import {
  activeMemories,
  buildSystemPrompt,
  memoryBadge,
  memoryGate,
  recordCandidates,
} from '../services/memory/context.ts';
import { audioProviderSupport } from '../services/voice/adapters.ts';
import { parseAudioBody } from '../services/voice/audio.ts';
import {
  AUDIO_TOOLS,
  VoiceError,
  isTtsVoice,
  normalizeSpeed,
  type AudioTool,
} from '../services/voice/types.ts';
import {
  liveVoiceTurn,
  runAudioTool,
  storedAudioKey,
  storedAudioProviders,
  synthesizeSpeech,
  transcribeAudio,
  voiceCapabilities,
} from '../services/voice/index.ts';
import {
  acquirePlatformSlot,
  checkPlatformFreeDailyLimit,
  recordPlatformFreeTurn,
  releasePlatformSlot,
  usageKeyFor,
} from '../services/usage.ts';

export const voiceRouter = Router();

const VOICE_LIMITED = {
  code: 'rate_limited',
  message: 'You are using voice too quickly. Please wait a moment.',
};

const transcribeLimiter = rateLimit({ ...VOICE_LIMITED, windowMs: 60_000, max: 30, key: (req) => `voice:tx:${req.ownerId}` });
const speakLimiter = rateLimit({ ...VOICE_LIMITED, windowMs: 60_000, max: 30, key: (req) => `voice:tts:${req.ownerId}` });
const liveLimiter = rateLimit({ ...VOICE_LIMITED, windowMs: 60_000, max: 20, key: (req) => `voice:live:${req.ownerId}` });
const toolsLimiter = rateLimit({ ...VOICE_LIMITED, windowMs: 60_000, max: 20, key: (req) => `voice:tools:${req.ownerId}` });
const historyLimiter = rateLimit({ ...VOICE_LIMITED, windowMs: 60_000, max: 60, key: (req) => `voice:history:${req.ownerId}` });

const MAX_TRANSCRIPT_LENGTH = 100_000;

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** The owner a history row belongs to. */
function ownerOf(req: Request): VoiceOwner {
  return {
    ...(req.userId !== undefined ? { userId: req.userId } : {}),
    anonymousId: req.anonymousId,
  };
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided.`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** BYOK header first, then the caller's stored key, then the deployment key. */
function resolveKey(req: Request, slug: string): string | undefined {
  const header = (headerReader(req.headers).get('X-Provider-Key') ?? '').trim();
  if (header !== '') return header;
  return storedAudioKey(req.userId, slug);
}

/**
 * Picks the provider for one operation.
 *
 * An explicit request wins. Otherwise: the deployment's configured provider
 * when it has a key, then the first audio-capable provider the account already
 * stored a key for. Without the second step a signed-in user whose key is for
 * Groq would get `missing_api_key` while the capabilities endpoint reported
 * audio as available.
 */
function providerFrom(
  body: Record<string, unknown>,
  req: Request,
  operation: 'transcribe' | 'speak',
): string {
  const explicit = optionalString(body, 'provider');
  if (explicit !== undefined) return explicit;

  const configured = audioProviderSupport(config.voice.provider).slug;
  if (config.voice.apiKey !== '' || req.userId === undefined) return configured;
  if (storedAudioKey(req.userId, configured) !== undefined) return configured;

  const capable = storedAudioProviders(req.userId).filter((slug) => {
    const support = audioProviderSupport(slug);
    return operation === 'speak' ? support.supportsSpeech : support.supportsTranscription;
  });
  return capable[0] ?? configured;
}

function baseUrlFrom(body: Record<string, unknown>): string | undefined {
  return optionalString(body, 'baseUrl');
}

/** Maps a VoiceError onto the HTTP contract; other errors go to the handler. */
function fail(next: (error?: unknown) => void): (error: unknown) => void {
  return (error) => {
    if (error instanceof VoiceError) {
      next(new HttpError(error.status, error.message, { code: error.code }));
      return;
    }
    next(error);
  };
}

voiceRouter.get('/capabilities', (req, res) => {
  const capabilities = voiceCapabilities(req.userId);
  res.json({
    ...capabilities,
    enabled: config.featureFlags.voiceMode,
    available: capabilities.available && config.featureFlags.voiceMode,
  });
});

voiceRouter.post('/transcribe', transcribeLimiter, async (req, res, next) => {
  try {
    if (!config.featureFlags.voiceMode) {
      throw new HttpError(403, 'Voice mode is disabled on this deployment.', { code: 'voice_disabled' });
    }
    const body = bodyOf(req);
    const audio = parseAudioBody(body);
    const language = optionalString(body, 'language');
    const provider = providerFrom(body, req, 'transcribe');
    const key = resolveKey(req, provider);
    const model = optionalString(body, 'model');

    const result = await transcribeAudio({
      audio,
      ...(language !== undefined ? { language } : {}),
      provider,
      ...(key !== undefined ? { apiKey: key } : {}),
      ...(baseUrlFrom(body) !== undefined ? { baseUrl: baseUrlFrom(body)! } : {}),
      ...(model !== undefined ? { model } : {}),
    });

    res.json({
      ...result,
      audio: {
        format: audio.format,
        mimeType: audio.mimeType,
        size: audio.size,
        durationMs: audio.durationMs,
      },
    });
  } catch (error) {
    fail(next)(error);
  }
});

voiceRouter.post('/speak', speakLimiter, async (req, res, next) => {
  try {
    if (!config.featureFlags.voiceMode) {
      throw new HttpError(403, 'Voice mode is disabled on this deployment.', { code: 'voice_disabled' });
    }
    const body = bodyOf(req);
    const text = optionalString(body, 'text');
    if (text === undefined) throw badRequest('"text" is required and must be a non-empty string.');

    const voice = optionalString(body, 'voice');
    if (voice !== undefined && !isTtsVoice(voice)) {
      throw badRequest('"voice" is not one of the supported voices.', { code: 'invalid_voice' });
    }
    const speed = normalizeSpeed(body['speed'], 1);
    const language = optionalString(body, 'language') ?? 'en';
    const provider = providerFrom(body, req, 'speak');
    const key = resolveKey(req, provider);
    const model = optionalString(body, 'model');

    const speech = await synthesizeSpeech({
      text,
      ...(voice !== undefined ? { voice } : {}),
      language,
      speed,
      format: optionalString(body, 'format') ?? 'mp3',
      provider,
      ...(key !== undefined ? { apiKey: key } : {}),
      ...(baseUrlFrom(body) !== undefined ? { baseUrl: baseUrlFrom(body)! } : {}),
      ...(model !== undefined ? { model } : {}),
    });

    // Every read-aloud is history, signed in or not. Guests keep their entries
    // under the browser id and can clear them at any time.
    const history = createVoicePlayback({
      owner: ownerOf(req),
      text,
      voice: speech.voice,
      language: speech.language,
      speed: speech.speed,
      provider: speech.provider,
      model: speech.model,
      durationMs: speech.durationMs,
      conversationId: optionalString(body, 'conversationId') ?? null,
      messageId: optionalString(body, 'messageId') ?? null,
    });

    res.json({
      transcript: text,
      audio: { dataUrl: speech.audio.dataUrl, mimeType: speech.audio.mimeType },
      voice: speech.voice,
      language: speech.language,
      speed: speech.speed,
      durationMs: speech.durationMs,
      provider: speech.provider,
      model: speech.model,
      mode: speech.mode,
      historyId: history.id,
    });
  } catch (error) {
    fail(next)(error);
  }
});

voiceRouter.get('/playback-history', historyLimiter, (req, res, next) => {
  try {
    const limitParam = queryString(req, 'limit');
    const limit = limitParam !== undefined ? Number(limitParam) : 50;
    const items = listVoicePlayback({
      owner: ownerOf(req),
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(queryString(req, 'search') !== undefined ? { search: queryString(req, 'search')! } : {}),
    });
    res.json({ items, total: items.length });
  } catch (error) {
    next(error);
  }
});

voiceRouter.post('/playback-history/:id/replay', historyLimiter, async (req, res, next) => {
  try {
    const id = req.params['id'];
    if (id === undefined) throw notFound('Audio history entry not found');
    const entry = getVoicePlayback(id, ownerOf(req));
    if (!entry) throw notFound('Audio history entry not found');

    const speech = await synthesizeSpeech({
      text: entry.text,
      voice: entry.voice,
      language: entry.language,
      speed: entry.speed,
      format: 'mp3',
    });

    res.json({
      id: entry.id,
      text: entry.text,
      audio: { dataUrl: speech.audio.dataUrl, mimeType: speech.audio.mimeType },
      voice: entry.voice,
      language: entry.language,
      speed: entry.speed,
      durationMs: speech.durationMs,
      provider: speech.provider,
      mode: speech.mode,
    });
  } catch (error) {
    fail(next)(error);
  }
});

voiceRouter.delete('/playback-history', historyLimiter, (req, res, next) => {
  try {
    res.json({ cleared: clearVoicePlayback(ownerOf(req)) });
  } catch (error) {
    next(error);
  }
});

voiceRouter.delete('/playback-history/:id', historyLimiter, (req, res, next) => {
  try {
    const id = req.params['id'];
    if (id === undefined || !deleteVoicePlayback(id, ownerOf(req))) {
      throw notFound('Audio history entry not found');
    }
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});

/**
 * A model-backed translator, when one is configured.
 *
 * Missing credentials are not fatal: the tool then reports an offline preview
 * instead of failing a request whose transcript is still useful.
 */
function translatorFor(req: Request): ((text: string, target: string) => Promise<string>) | undefined {
  if (isDemoProvider()) return undefined;
  return async (text, target) => {
    const resolved = resolveInferenceTarget({ model: undefined, headers: req.headers, userId: req.userId });
    let output = '';
    for await (const chunk of resolved.provider.streamChat({
      messages: [
        {
          role: 'user',
          content:
            `Translate the following transcript into language code "${target}". ` +
            'Reply with the translation only.\n\n' +
            text.slice(0, 20_000),
        },
      ],
      model: resolved.upstreamModel,
    })) {
      output += chunk;
    }
    return output.trim() === '' ? text : output.trim();
  };
}

voiceRouter.post('/tools', toolsLimiter, async (req, res, next) => {
  try {
    if (!config.featureFlags.voiceMode) {
      throw new HttpError(403, 'Voice mode is disabled on this deployment.', { code: 'voice_disabled' });
    }
    const body = bodyOf(req);
    const operation = optionalString(body, 'operation');
    if (operation === undefined || !(AUDIO_TOOLS as readonly string[]).includes(operation)) {
      throw badRequest(`"operation" must be one of ${AUDIO_TOOLS.join(', ')}.`, {
        code: 'invalid_operation',
      });
    }

    const transcript = optionalString(body, 'transcript');
    if (transcript !== undefined && transcript.length > MAX_TRANSCRIPT_LENGTH) {
      throw badRequest(`"transcript" must be at most ${MAX_TRANSCRIPT_LENGTH} characters.`);
    }
    const audio = body['audio'] !== undefined ? parseAudioBody(body) : undefined;
    if (audio === undefined && transcript === undefined) {
      throw badRequest('Send "audio" or "transcript" to run an audio tool.', { code: 'missing_audio' });
    }

    const provider = providerFrom(body, req, 'transcribe');
    const key = resolveKey(req, provider);
    const language = optionalString(body, 'language');
    const targetLanguage = optionalString(body, 'targetLanguage');
    const translate = operation === 'translate' ? translatorFor(req) : undefined;

    const result = await runAudioTool({
      operation: operation as AudioTool,
      ...(audio !== undefined ? { audio } : {}),
      ...(transcript !== undefined ? { transcript } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(targetLanguage !== undefined ? { targetLanguage } : {}),
      ...(translate !== undefined ? { translate } : {}),
      transcribe: (input, lang, signal) =>
        transcribeAudio({
          audio: input,
          provider,
          ...(lang !== undefined ? { language: lang } : {}),
          ...(key !== undefined ? { apiKey: key } : {}),
          ...(signal !== undefined ? { signal } : {}),
        }),
    });

    res.json(result);
  } catch (error) {
    fail(next)(error);
  }
});

voiceRouter.post('/live-turn', liveLimiter, async (req, res, next) => {
  let slotKey = '';
  let slotHeld = false;

  try {
    if (!config.featureFlags.voiceMode) {
      throw new HttpError(403, 'Voice mode is disabled on this deployment.', { code: 'voice_disabled' });
    }
    const body = bodyOf(req);
    const transcript = optionalString(body, 'transcript');
    const audio = body['audio'] !== undefined ? parseAudioBody(body) : undefined;
    if (audio === undefined && transcript === undefined) {
      throw badRequest('Send "audio" or "transcript" for a live turn.', { code: 'missing_audio' });
    }

    const conversationId = optionalString(body, 'conversationId');
    const language = optionalString(body, 'language');
    const provider = providerFrom(body, req, 'transcribe');
    const key = resolveKey(req, provider);

    // Memory and personalization, resolved exactly as the text chat route does.
    const settings = req.userId !== undefined ? getUserSettings(req.userId) : undefined;
    const existing = conversationId !== undefined ? getConversation(conversationId, req.ownerId) : undefined;
    if (conversationId !== undefined && existing === undefined) {
      throw notFound('Conversation not found');
    }
    const gate = memoryGate({
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      ...(settings !== undefined ? { settings } : {}),
      isTemporary: existing?.is_temporary === 1,
      conversationMemoryEnabled:
        body['memoryEnabled'] === false
          ? 0
          : existing?.memory_enabled !== undefined
            ? existing.memory_enabled
            : 1,
      allowTemporaryMemory: body['allowTemporaryMemory'] === true,
    });
    const memories = gate.allowed && req.userId !== undefined ? activeMemories(req.userId) : [];
    const owner = req.userId !== undefined ? findUserById(req.userId) : undefined;
    const memoryPrompt = buildSystemPrompt({
      ...(settings !== undefined ? { settings } : {}),
      memories,
      ...(owner !== undefined ? { userName: owner.name } : {}),
    });

    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let modelLabel: string | undefined;
    let credentialSource = 'none';
    const generateReply = isDemoProvider()
      ? undefined
      : async (turn: { transcript: string; systemPrompt: string | null; signal: AbortSignal }) => {
          const resolved = resolveInferenceTarget({
            model: optionalString(body, 'model'),
            headers: req.headers,
            userId: req.userId,
          });
          modelLabel = resolved.modelLabel;
          credentialSource = resolved.credentialSource;

          if (resolved.credentialSource === 'platform_free') {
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

          let output = '';
          for await (const chunk of resolved.provider.streamChat({
            messages: [{ role: 'user', content: turn.transcript }],
            model: resolved.upstreamModel,
            ...(turn.systemPrompt !== null ? { parameters: { systemPrompt: turn.systemPrompt } } : {}),
            signal: turn.signal,
          })) {
            output += chunk;
          }
          return output;
        };

    const result = await liveVoiceTurn({
      ...(audio !== undefined ? { audio } : {}),
      ...(transcript !== undefined ? { transcript } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(optionalString(body, 'voice') !== undefined ? { voice: optionalString(body, 'voice')! } : {}),
      ...(body['speed'] !== undefined ? { speed: normalizeSpeed(body['speed'], 1) } : {}),
      systemPrompt: memoryPrompt,
      signal: abort.signal,
      transcription: { provider, ...(key !== undefined ? { apiKey: key } : {}) },
      speech: { provider, ...(key !== undefined ? { apiKey: key } : {}) },
      ...(generateReply !== undefined ? { generateReply } : {}),
    });

    // Persist the turn so a spoken exchange is a normal conversation in the
    // sidebar and can be continued as text with one click.
    const conversation = existing ??
      createConversation(req.ownerId, {
        title: titleFromMessage(result.transcript.transcript),
        model: modelLabel,
      });
    addMessage(conversation.id, 'user', result.transcript.transcript);
    const saved = addMessage(conversation.id, 'assistant', result.reply);
    if (existing !== undefined && listMessages(conversation.id).length <= 2) {
      renameConversation(conversation.id, req.ownerId, titleFromMessage(result.transcript.transcript));
    }

    const candidates = gate.allowed && req.userId !== undefined
      ? recordCandidates({
          userId: req.userId,
          conversationId: conversation.id,
          text: result.transcript.transcript,
        })
      : [];

    if (slotHeld && credentialSource === 'platform_free') {
      recordPlatformFreeTurn({
        userId: req.userId,
        ownerId: req.ownerId,
        conversationId: conversation.id,
        modelIdentifier: modelLabel ?? 'voice',
        outputChars: result.reply.length,
      });
    }

    res.json({
      conversationId: conversation.id,
      transcript: result.transcript,
      reply: result.reply,
      audio: result.speech === null
        ? null
        : { dataUrl: result.speech.audio.dataUrl, mimeType: result.speech.audio.mimeType },
      speech: result.speech === null
        ? null
        : {
            voice: result.speech.voice,
            language: result.speech.language,
            speed: result.speech.speed,
            durationMs: result.speech.durationMs,
            provider: result.speech.provider,
            mode: result.speech.mode,
          },
      messageId: saved.id,
      memoriesUsed: memoryBadge(memories),
      memoryAllowed: gate.allowed,
      memoryReason: gate.reason,
      memoryCandidates: candidates.map((memory) => ({
        id: memory.id,
        category: memory.category,
        content: memory.content,
      })),
      model: modelLabel ?? 'offline',
      credentialSource,
    });
  } catch (error) {
    fail(next)(error);
  } finally {
    if (slotHeld) releasePlatformSlot(slotKey);
  }
});
