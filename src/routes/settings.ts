/**
 * User settings & personalization (Sections 8, 17).
 *
 * GET /api/settings — returns the signed-in user's settings row.
 * PATCH /api/settings — updates personalization fields:
 *   preferred_language, response_length, response_style, tone, coding_language,
 *   formatting, custom_instructions, default_model, default_mode,
 *   memory_enabled, temporary_chat_memory_read, allow_byok_fallback_to_free.
 *
 * Strict user_id ownership isolation. The settings row is upserted on first
 * write, so a brand-new account gets defaults.
 */

import { Router } from 'express';
import {
  getUserSettings,
  upsertUserSettings,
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

/** Writable personalization fields. */
type PersonalizationField =
  | 'theme'
  | 'accent_color'
  | 'ui_language'
  | 'response_language'
  | 'timezone'
  | 'font_size'
  | 'density'
  | 'sidebar_collapsed'
  | 'enter_to_send'
  | 'auto_scroll'
  | 'default_mode'
  | 'custom_system_instruction'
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
  'timezone',
  'font_size',
  'density',
  'sidebar_collapsed',
  'enter_to_send',
  'auto_scroll',
  'default_mode',
  'custom_system_instruction',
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

const TONES: readonly string[] = ['formal', 'casual'];
const FONT_SIZES: readonly string[] = ['small', 'medium', 'large'];
const DENSITIES: readonly string[] = ['compact', 'comfortable'];
const THEMES: readonly string[] = ['light', 'dark', 'system'];

/** GET /api/settings — current user's settings. */
settingsRouter.get('/', SETTINGS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const settings = getUserSettings(userId);
    if (!settings) {
      res.status(404).json({ error: { message: 'Settings not found', status: 404 } });
      return;
    }
    res.json({ settings });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/settings — update personalization fields. */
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
      if (field in body) {
        updates[field] = (body as Record<string, unknown>)[field];
      }
    }

    if (Object.keys(updates).length === 0) {
      throw badRequest('No recognized settings fields provided');
    }

    // Validate each writable field.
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
    if (
      updates.custom_system_instruction !== undefined &&
      typeof updates.custom_system_instruction !== 'string'
    ) {
      throw badRequest('"custom_system_instruction" must be a string');
    }
    if (
      updates.custom_system_instruction !== undefined &&
      String(updates.custom_system_instruction).length > 8000
    ) {
      throw badRequest('"custom_system_instruction" must be at most 8000 characters');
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
    for (const b of booleans) {
      if (b in updates) {
        updates[b] = updates[b] === true || updates[b] === 1 || updates[b] === '1' ? 1 : 0;
      }
    }

    const saved = upsertUserSettings(userId, updates);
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
    const settings = getUserSettings(userId);
    if (!settings) {
      res.status(404).json({ error: { message: 'Settings not found', status: 404 } });
      return;
    }
    const personalization = {
      responseLanguage: settings.response_language,
      timezone: settings.timezone,
      fontSize: settings.font_size,
      density: settings.density,
      defaultMode: settings.default_mode,
      customSystemInstruction: settings.custom_system_instruction,
      memoryEnabled: settings.memory_enabled === 1,
      allowByokFallbackToFree: settings.allow_byok_fallback_to_free === 1,
      chatHistoryEnabled: settings.chat_history_enabled === 1,
      enterToSend: settings.enter_to_send === 1,
      autoScroll: settings.auto_scroll === 1,
    };
    res.json({ personalization });
  } catch (error) {
    next(error);
  }
});
