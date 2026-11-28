/**
 * User settings & personalization (Sections 8, 17).
 *
 * GET   /api/settings                  — the signed-in user's settings row.
 * PATCH /api/settings                  — raw (snake_case) settings fields.
 * GET   /api/settings/personalization  — the personalization subset (camelCase).
 * PATCH /api/settings/personalization  — update that subset, validated.
 *
 * Personalization covers how answers are written (language, length, style,
 * tone, coding language, formatting, custom instructions, default model/mode)
 * and the optional profile details that are injected with memory.
 *
 * Strict user_id isolation: the row is read and written for `req.userId` only,
 * and is upserted on first write so a brand-new account gets defaults.
 */

import { Router } from 'express';
import {
  getUserSettings,
  upsertUserSettings,
  type UserSettingsRow,
} from '../db/repositories/users.ts';
import { badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const settingsRouter = Router();

const SETTINGS_LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many settings requests. Please try again shortly.',
});

/** Writable personalization fields, in the row's own (snake_case) names. */
type PersonalizationField =
  | 'theme'
  | 'accent_color'
  | 'ui_language'
  | 'response_language'
  | 'preferred_language'
  | 'response_length'
  | 'response_style'
  | 'tone'
  | 'coding_language'
  | 'formatting'
  | 'timezone'
  | 'font_size'
  | 'density'
  | 'sidebar_collapsed'
  | 'enter_to_send'
  | 'auto_scroll'
  | 'default_mode'
  | 'default_model_id'
  | 'custom_system_instruction'
  | 'custom_instructions'
  | 'profile_display_name'
  | 'profile_occupation'
  | 'profile_location'
  | 'profile_about'
  | 'data_usage_opt_in'
  | 'allow_byok_fallback_to_free'
  | 'chat_history_enabled'
  | 'memory_enabled'
  | 'temporary_chat_memory_read';

const PERSONALIZATION_FIELDS: readonly PersonalizationField[] = [
  'theme',
  'accent_color',
  'ui_language',
  'response_language',
  'preferred_language',
  'response_length',
  'response_style',
  'tone',
  'coding_language',
  'formatting',
  'timezone',
  'font_size',
  'density',
  'sidebar_collapsed',
  'enter_to_send',
  'auto_scroll',
  'default_mode',
  'default_model_id',
  'custom_system_instruction',
  'custom_instructions',
  'profile_display_name',
  'profile_occupation',
  'profile_location',
  'profile_about',
  'data_usage_opt_in',
  'allow_byok_fallback_to_free',
  'chat_history_enabled',
  'memory_enabled',
  'temporary_chat_memory_read',
];

const MODES: readonly string[] = [
  'fast',
  'reasoning',
  'high-quality',
  'coding',
  'creative',
  'low-latency',
];
const TONES: readonly string[] = ['neutral', 'formal', 'casual'];
const LENGTHS: readonly string[] = ['short', 'balanced', 'detailed'];
const STYLES: readonly string[] = ['balanced', 'concise', 'explanatory', 'creative'];
const FORMATTING: readonly string[] = ['markdown', 'plain', 'bullets'];
const FONT_SIZES: readonly string[] = ['small', 'medium', 'large'];
const DENSITIES: readonly string[] = ['compact', 'comfortable'];
const THEMES: readonly string[] = ['light', 'dark', 'system'];

const TEXT_LIMITS: Partial<Record<PersonalizationField, number>> = {
  profile_display_name: 80,
  profile_occupation: 120,
  profile_location: 120,
  profile_about: 1000,
  coding_language: 40,
  preferred_language: 40,
  response_language: 40,
  custom_instructions: 8000,
  custom_system_instruction: 8000,
  default_model_id: 200,
  timezone: 60,
  accent_color: 32,
};

/** camelCase personalization keys → stored columns. */
const CAMEL_COLUMNS: ReadonlyArray<{
  key: string;
  column: PersonalizationField;
  kind: 'string' | 'boolean' | 'nullable-string';
}> = [
  { key: 'preferredLanguage', column: 'preferred_language', kind: 'string' },
  { key: 'responseLanguage', column: 'response_language', kind: 'string' },
  { key: 'responseLength', column: 'response_length', kind: 'string' },
  { key: 'responseStyle', column: 'response_style', kind: 'string' },
  { key: 'tone', column: 'tone', kind: 'string' },
  { key: 'codingLanguage', column: 'coding_language', kind: 'string' },
  { key: 'formatting', column: 'formatting', kind: 'string' },
  { key: 'customInstructions', column: 'custom_instructions', kind: 'nullable-string' },
  { key: 'defaultModel', column: 'default_model_id', kind: 'nullable-string' },
  { key: 'defaultMode', column: 'default_mode', kind: 'string' },
  { key: 'memoryEnabled', column: 'memory_enabled', kind: 'boolean' },
  { key: 'temporaryChatMemoryRead', column: 'temporary_chat_memory_read', kind: 'boolean' },
  { key: 'profileDisplayName', column: 'profile_display_name', kind: 'nullable-string' },
  { key: 'profileOccupation', column: 'profile_occupation', kind: 'nullable-string' },
  { key: 'profileLocation', column: 'profile_location', kind: 'nullable-string' },
  { key: 'profileAbout', column: 'profile_about', kind: 'nullable-string' },
];

function personalizationBody(settings: NonNullable<ReturnType<typeof getUserSettings>>) {
  return {
    preferredLanguage: settings.preferred_language ?? settings.response_language,
    responseLanguage: settings.response_language,
    responseLength: settings.response_length ?? 'balanced',
    responseStyle: settings.response_style ?? 'balanced',
    tone: settings.tone ?? 'neutral',
    codingLanguage: settings.coding_language ?? 'auto',
    formatting: settings.formatting ?? 'markdown',
    customInstructions: settings.custom_instructions ?? settings.custom_system_instruction ?? '',
    defaultModel: settings.default_model_id ?? '',
    defaultMode: settings.default_mode,
    memoryEnabled: settings.memory_enabled === 1,
    temporaryChatMemoryRead: settings.temporary_chat_memory_read === 1,
    chatHistoryEnabled: settings.chat_history_enabled === 1,
    allowByokFallbackToFree: settings.allow_byok_fallback_to_free === 1,
    enterToSend: settings.enter_to_send === 1,
    autoScroll: settings.auto_scroll === 1,
    timezone: settings.timezone,
    font_size: settings.font_size,
    density: settings.density,
    profile: {
      displayName: settings.profile_display_name ?? '',
      occupation: settings.profile_occupation ?? '',
      location: settings.profile_location ?? '',
      about: settings.profile_about ?? '',
    },
  };
}

/** GET /api/settings — current user's settings. */
settingsRouter.get('/', SETTINGS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    // A row can be missing for an account created before settings were
    // materialized; defaults are what the app already renders, so create them
    // rather than answering 404 and leaving the UI unable to save.
    const settings = getUserSettings(userId) ?? upsertUserSettings(userId, {});
    res.json({ settings });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/settings — update settings fields (snake_case). */
settingsRouter.patch('/', SETTINGS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || body === null) {
      throw badRequest('Request body must be an object');
    }

    const updates: Record<string, unknown> = {};
    for (const field of PERSONALIZATION_FIELDS) {
      if (field in body) updates[field] = (body as Record<string, unknown>)[field];
    }
    if (Object.keys(updates).length === 0) {
      throw badRequest('No recognized settings fields provided');
    }

    if (updates.theme !== undefined && !THEMES.includes(String(updates.theme))) {
      throw badRequest(`"theme" must be one of ${THEMES.join(', ')}`);
    }
    if (updates.font_size !== undefined && !FONT_SIZES.includes(String(updates.font_size))) {
      throw badRequest(`"font_size" must be one of ${FONT_SIZES.join(', ')}`);
    }
    if (updates.density !== undefined && !DENSITIES.includes(String(updates.density))) {
      throw badRequest(`"density" must be one of ${DENSITIES.join(', ')}`);
    }
    if (updates.default_mode !== undefined && !MODES.includes(String(updates.default_mode))) {
      throw badRequest(`"default_mode" must be one of ${MODES.join(', ')}`);
    }
    if (updates.response_length !== undefined && !LENGTHS.includes(String(updates.response_length))) {
      throw badRequest(`"response_length" must be one of ${LENGTHS.join(', ')}`);
    }
    if (updates.response_style !== undefined && !STYLES.includes(String(updates.response_style))) {
      throw badRequest(`"response_style" must be one of ${STYLES.join(', ')}`);
    }
    if (updates.tone !== undefined && !TONES.includes(String(updates.tone))) {
      throw badRequest(`"tone" must be one of ${TONES.join(', ')}`);
    }
    if (updates.formatting !== undefined && !FORMATTING.includes(String(updates.formatting))) {
      throw badRequest(`"formatting" must be one of ${FORMATTING.join(', ')}`);
    }

    for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
      const value = updates[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
      if (value.length > limit!) {
        throw badRequest(`"${field}" must be at most ${limit} characters`);
      }
    }

    // Coerce booleans to 0/1 for SQLite storage.
    const booleans = [
      'sidebar_collapsed',
      'enter_to_send',
      'auto_scroll',
      'data_usage_opt_in',
      'allow_byok_fallback_to_free',
      'chat_history_enabled',
      'memory_enabled',
      'temporary_chat_memory_read',
    ];
    for (const key of booleans) {
      if (key in updates) {
        updates[key] = updates[key] === true || updates[key] === 1 || updates[key] === '1' ? 1 : 0;
      }
    }

    // Keep the duplicated columns coherent: language and instructions have a
    // legacy name and a personalization name, and the prompt reads either.
    if (updates.preferred_language !== undefined && updates.response_language === undefined) {
      updates.response_language = updates.preferred_language;
    }
    if (updates.response_language !== undefined && updates.preferred_language === undefined) {
      updates.preferred_language = updates.response_language;
    }
    if (updates.custom_instructions !== undefined && updates.custom_system_instruction === undefined) {
      updates.custom_system_instruction = updates.custom_instructions;
    }

    const saved = upsertUserSettings(userId, updates as Partial<UserSettingsRow>);
    res.json({ settings: saved });
  } catch (error) {
    next(error);
  }
});

/** GET /api/settings/personalization — personalization subset. */
settingsRouter.get('/personalization', SETTINGS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const settings = getUserSettings(userId) ?? upsertUserSettings(userId, {});
    res.json({ personalization: personalizationBody(settings) });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/settings/personalization — update the personalization subset. */
settingsRouter.patch('/personalization', SETTINGS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || body === null) {
      throw badRequest('Request body must be an object');
    }

    const updates: Record<string, unknown> = {};
    const profile = (body as Record<string, unknown>).profile;
    const flat: Record<string, unknown> = { ...(body as Record<string, unknown>) };

    // Accept a nested profile object as well as flat keys, so a form can submit
    // either shape without the caller reshaping it first.
    if (profile !== undefined) {
      if (typeof profile !== 'object' || Array.isArray(profile) || profile === null) {
        throw badRequest('"profile" must be an object');
      }
      const nested = profile as Record<string, unknown>;
      if ('displayName' in nested) flat.profileDisplayName = nested.displayName;
      if ('occupation' in nested) flat.profileOccupation = nested.occupation;
      if ('location' in nested) flat.profileLocation = nested.location;
      if ('about' in nested) flat.profileAbout = nested.about;
    }

    for (const { key, column, kind } of CAMEL_COLUMNS) {
      if (!(key in flat)) continue;
      const value = flat[key];
      if (kind === 'boolean') {
        if (typeof value !== 'boolean') throw badRequest(`"${key}" must be a boolean`);
        updates[column] = value ? 1 : 0;
        continue;
      }
      if (value === null) {
        if (kind === 'string') throw badRequest(`"${key}" must be a string`);
        updates[column] = null;
        continue;
      }
      if (typeof value !== 'string') throw badRequest(`"${key}" must be a string`);
      const limit = TEXT_LIMITS[column];
      if (limit !== undefined && value.length > limit) {
        throw badRequest(`"${key}" must be at most ${limit} characters`);
      }
      updates[column] = value;
    }

    if (Object.keys(updates).length === 0) {
      throw badRequest('No recognized personalization fields provided');
    }

    if (updates.response_length !== undefined && !LENGTHS.includes(String(updates.response_length))) {
      throw badRequest(`"responseLength" must be one of ${LENGTHS.join(', ')}`);
    }
    if (updates.response_style !== undefined && !STYLES.includes(String(updates.response_style))) {
      throw badRequest(`"responseStyle" must be one of ${STYLES.join(', ')}`);
    }
    if (updates.tone !== undefined && !TONES.includes(String(updates.tone))) {
      throw badRequest(`"tone" must be one of ${TONES.join(', ')}`);
    }
    if (updates.formatting !== undefined && !FORMATTING.includes(String(updates.formatting))) {
      throw badRequest(`"formatting" must be one of ${FORMATTING.join(', ')}`);
    }
    if (updates.default_mode !== undefined && !MODES.includes(String(updates.default_mode))) {
      throw badRequest(`"defaultMode" must be one of ${MODES.join(', ')}`);
    }

    // Mirror the prompt-visible duplicates.
    if (updates.preferred_language !== undefined && updates.response_language === undefined) {
      updates.response_language = updates.preferred_language;
    }
    if (updates.response_language !== undefined && updates.preferred_language === undefined) {
      updates.preferred_language = updates.response_language;
    }
    if (updates.custom_instructions !== undefined) {
      updates.custom_system_instruction = updates.custom_instructions;
    }

    const saved = upsertUserSettings(userId, updates as Partial<UserSettingsRow>);
    res.json({ personalization: personalizationBody(saved) });
  } catch (error) {
    next(error);
  }
});
