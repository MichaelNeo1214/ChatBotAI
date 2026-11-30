/**
 * Admin dashboard API (Sections 22.1–22.5, 26.4).
 *
 * Every route in this router is behind `requireAdmin`: 401 without a session,
 * 403 for a normal account. Mutations write an audit row, and provider secrets
 * are encrypted before storage and never serialized back.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { config } from '../config.ts';
import { badRequest, HttpError, notFound } from '../middleware/errors.ts';
import { auditAdmin, requireAdmin } from '../middleware/admin.ts';
import {
  countActiveAdmins,
  countAdminUsers,
  createSystemAlert,
  deleteAdminUser,
  getAdminUserDetail,
  listAdminUsers,
  listAuditLogRows,
  listSystemAlerts,
  updateAdminUser,
  updateUserCustomQuotas,
} from '../db/repositories/admin-management.ts';
import {
  createAiModel,
  createApiProvider,
  deleteAiModel,
  deleteApiProvider,
  getAiModel,
  getApiProvider,
  listAiModels,
  listApiProviders,
  updateAiModel,
  updateApiProvider,
  updateProviderHealth,
  type AiModelRow,
  type ApiProviderRow,
} from '../db/repositories/providers.ts';
import {
  CMS_KINDS,
  createCmsContent,
  deleteCmsContent,
  featureAssistant,
  getCmsContent,
  isCmsKind,
  listCmsContent,
  listFeaturedAssistants,
  unfeatureAssistant,
  updateCmsContent,
} from '../db/repositories/cms.ts';
import {
  deleteFeatureFlagOverride,
  isFeatureFlagKey,
  listFeatureFlagOverrides,
  setFeatureFlagOverride,
  updateFeatureFlag,
} from '../db/repositories/feature-flags.ts';
import { featureFlagAdminList, ensureRuntimeFeatureFlags } from '../services/feature-flags.ts';
import { systemMetrics, logSnapshot } from '../services/monitoring.ts';
import { advancedAnalytics } from '../services/analytics.ts';
import {
  backupRetentionCount,
  createBackup,
  listBackups,
} from '../services/backup.ts';
import { listOutbox, retryOutbox } from '../services/email.ts';
import { decryptApiKey, encryptApiKey, keyHint } from '../security/byok.ts';
import { fetchPublicRequest, SsrfError } from '../services/search/ssrf.ts';
import { logApplication } from '../services/application-log.ts';

export const adminRouter = Router();
adminRouter.use(requireAdmin);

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

function integer(value: unknown, key: string, fallback: number, min = 0, max = 1_000_000): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw badRequest(`"${key}" must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function bool(value: unknown, key: string, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw badRequest(`"${key}" must be a boolean`);
  return value;
}

function stringArray(value: unknown, key: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw badRequest(`"${key}" must be an array of strings`);
  }
  return value as string[];
}

function userView(row: Awaited<ReturnType<typeof listAdminUsers>>[number]) {
  let quotas: unknown = {};
  try {
    quotas = row.custom_quotas ? JSON.parse(row.custom_quotas) : {};
  } catch {
    quotas = {};
  }
  return {
    ...row,
    email_verified: row.email_verified === 1,
    custom_quotas: quotas,
  };
}

function providerView(row: ApiProviderRow) {
  const { encrypted_api_key: encrypted, ...safe } = row as unknown as Record<string, unknown>;
  return {
    ...safe,
    has_api_key: typeof encrypted === 'string' && encrypted !== '',
    is_enabled: safe['is_enabled'] === 1,
    is_platform_free_pool: safe['is_platform_free_pool'] === 1,
    capabilities_config: safe['capabilities_config'],
  };
}

function modelView(row: AiModelRow) {
  const record = row as unknown as Record<string, unknown>;
  const parse = (value: unknown): unknown => {
    try {
      return typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      return [];
    }
  };
  return {
    ...record,
    modes: parse(record['modes']),
    supported_params: parse(record['supported_params']),
    fallback_model_ids: parse(record['fallback_model_ids']),
    is_platform_free: record['is_platform_free'] === 1,
    is_default: record['is_default'] === 1,
    is_enabled: record['is_enabled'] === 1,
    supports_streaming: record['supports_streaming'] === 1,
    supports_vision: record['supports_vision'] === 1,
    supports_image_gen: record['supports_image_gen'] === 1,
    supports_web_search: record['supports_web_search'] === 1,
    supports_audio: record['supports_audio'] === 1,
    supports_files: record['supports_files'] === 1,
    supports_tools: record['supports_tools'] === 1,
    supports_json_mode: record['supports_json_mode'] === 1,
  };
}

adminRouter.get('/', (req, res) => {
  res.json({
    admin: systemMetrics(),
    role: req.adminRole ?? 'admin',
  });
});

// ---------------------------------------------------------------------------
// 22.1 Users & quotas
// ---------------------------------------------------------------------------

adminRouter.get('/users', (req, res, next) => {
  try {
    const search = typeof req.query['search'] === 'string' ? req.query['search'].trim() : undefined;
    const role = typeof req.query['role'] === 'string' ? req.query['role'] : undefined;
    const status = typeof req.query['status'] === 'string' ? req.query['status'] : undefined;
    const page = Math.max(1, Number.parseInt(String(req.query['page'] ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query['limit'] ?? '25'), 10) || 25));
    const filters = {
      ...(search ? { search } : {}),
      ...(role && role !== 'all' ? { role } : {}),
      ...(status && status !== 'all' ? { status } : {}),
    };
    const users = listAdminUsers({ ...filters, limit, offset: (page - 1) * limit }).map(userView);
    res.json({
      users,
      total: countAdminUsers(filters),
      page,
      limit,
      pages: Math.max(1, Math.ceil(countAdminUsers(filters) / limit)),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get('/users/:id', (req, res, next) => {
  try {
    const detail = getAdminUserDetail(req.params['id'] as string);
    if (!detail) throw notFound('User not found');
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

adminRouter.patch('/users/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    const target = getAdminUserDetail(id);
    if (!target) throw notFound('User not found');
    const body = bodyOf(req);
    const role = str(body['role'], 'role', 20);
    const status = str(body['status'], 'status', 20);
    const customQuotas = body['customQuotas'];

    if (role !== undefined && !['user', 'admin', 'superadmin'].includes(role)) {
      throw badRequest('"role" must be user, admin or superadmin');
    }
    if (status !== undefined && !['active', 'suspended'].includes(status)) {
      throw badRequest('"status" must be active or suspended');
    }
    if (
      (role === 'superadmin' || target.user.role === 'superadmin') &&
      req.adminRole !== 'superadmin'
    ) {
      throw new HttpError(403, 'Only a superadmin can change a superadmin role', {
        code: 'superadmin_required',
      });
    }
    const lastAdmin = countActiveAdmins() <= 1 && target.user.status === 'active';
    if (lastAdmin && role !== undefined && role === 'user') {
      throw new HttpError(409, 'The last active administrator cannot be demoted', {
        code: 'last_admin',
      });
    }
    if (lastAdmin && status === 'suspended') {
      throw new HttpError(409, 'The last active administrator cannot be suspended', {
        code: 'last_admin',
      });
    }
    if (id === req.userId && status === 'suspended') {
      throw new HttpError(409, 'You cannot suspend your own account', { code: 'self_lockout' });
    }

    const fields: Parameters<typeof updateAdminUser>[1] = {};
    if (role !== undefined) fields.role = role as 'user' | 'admin' | 'superadmin';
    if (status !== undefined) fields.status = status as 'active' | 'suspended';
    if (Object.keys(fields).length > 0 && !updateAdminUser(id, fields)) {
      throw new HttpError(500, 'The user could not be updated');
    }
    if (customQuotas !== undefined) {
      if (
        typeof customQuotas !== 'object' ||
        customQuotas === null ||
        Array.isArray(customQuotas)
      ) {
        throw badRequest('"customQuotas" must be an object');
      }
      updateUserCustomQuotas(id, customQuotas as Record<string, unknown>);
    }
    auditAdmin({
      req,
      action: 'admin.user.update',
      resourceType: 'user',
      resourceId: id,
      metadata: { fields, customQuotasChanged: customQuotas !== undefined },
    });
    res.json(getAdminUserDetail(id));
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/users/:id/suspend', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    const target = getAdminUserDetail(id);
    if (!target) throw notFound('User not found');
    if (id === req.userId) throw new HttpError(409, 'You cannot suspend yourself', { code: 'self_lockout' });
    if (
      target.user.status === 'active' &&
      countActiveAdmins() <= 1 &&
      (target.user.role === 'admin' || target.user.role === 'superadmin')
    ) {
      throw new HttpError(409, 'The last active administrator cannot be suspended', {
        code: 'last_admin',
      });
    }
    updateAdminUser(id, { status: 'suspended' });
    auditAdmin({ req, action: 'admin.user.suspend', resourceType: 'user', resourceId: id });
    res.json({ user: getAdminUserDetail(id)?.user ?? null });
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/users/:id/reactivate', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getAdminUserDetail(id)) throw notFound('User not found');
    updateAdminUser(id, { status: 'active' });
    auditAdmin({ req, action: 'admin.user.reactivate', resourceType: 'user', resourceId: id });
    res.json({ user: getAdminUserDetail(id)?.user ?? null });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/users/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    const target = getAdminUserDetail(id);
    if (!target) throw notFound('User not found');
    if (id === req.userId) throw new HttpError(409, 'You cannot delete your own account here', { code: 'self_lockout' });
    if (
      target.user.status === 'active' &&
      countActiveAdmins() <= 1 &&
      (target.user.role === 'admin' || target.user.role === 'superadmin')
    ) {
      throw new HttpError(409, 'The last active administrator cannot be deleted', {
        code: 'last_admin',
      });
    }
    deleteAdminUser(id);
    auditAdmin({ req, action: 'admin.user.delete', resourceType: 'user', resourceId: id });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// 22.2 Providers & models
// ---------------------------------------------------------------------------

adminRouter.get('/providers', (_req, res) => {
  res.json({ providers: listApiProviders().map((row) => providerView(row)) });
});

adminRouter.post('/providers', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const name = str(body['name'], 'name', 120);
    const slug = str(body['slug'], 'slug', 60);
    const baseUrl = str(body['baseUrl'], 'baseUrl', 500);
    if (!name || !slug || !baseUrl) throw badRequest('"name", "slug" and "baseUrl" are required');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
      throw badRequest('"slug" must be lowercase letters, numbers, dashes or underscores');
    }
    if (!/^https?:\/\//i.test(baseUrl)) throw badRequest('"baseUrl" must be an http(s) URL');
    const apiKey = str(body['apiKey'], 'apiKey', 2000);
    const provider = createApiProvider({
      name,
      slug,
      baseUrl,
      ...(apiKey ? { encryptedApiKey: encryptApiKey(apiKey) } : {}),
      isEnabled: bool(body['isEnabled'], 'isEnabled', true),
      isPlatformFreePool: bool(body['isPlatformFreePool'], 'isPlatformFreePool', false),
      priority: integer(body['priority'], 'priority', 100, 0, 10_000),
      rateLimitRpm: integer(body['rateLimitRpm'], 'rateLimitRpm', 60, 1, 100_000),
      ...(body['capabilities'] !== undefined
        ? {
            capabilitiesConfig:
              typeof body['capabilities'] === 'object' && body['capabilities'] !== null
                ? (body['capabilities'] as Record<string, unknown>)
                : {},
          }
        : {}),
    });
    auditAdmin({
      req,
      action: 'admin.provider.create',
      resourceType: 'api_provider',
      resourceId: provider.id,
      metadata: { slug, credentialSet: Boolean(apiKey) },
    });
    res.status(201).json({ provider: providerView(provider) });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch('/providers/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    const existing = getApiProvider(id);
    if (!existing) throw notFound('Provider not found');
    const body = bodyOf(req);
    const fields: Parameters<typeof updateApiProvider>[1] = {};
    const name = str(body['name'], 'name', 120);
    const baseUrl = str(body['baseUrl'], 'baseUrl', 500);
    if (name) fields.name = name;
    if (baseUrl) {
      if (!/^https?:\/\//i.test(baseUrl)) throw badRequest('"baseUrl" must be an http(s) URL');
      fields.base_url = baseUrl;
    }
    if (body['isEnabled'] !== undefined) fields.is_enabled = bool(body['isEnabled'], 'isEnabled') ? 1 : 0;
    if (body['isPlatformFreePool'] !== undefined) {
      fields.is_platform_free_pool = bool(body['isPlatformFreePool'], 'isPlatformFreePool') ? 1 : 0;
    }
    if (body['priority'] !== undefined) {
      fields.priority = integer(body['priority'], 'priority', 100, 0, 10_000);
    }
    if (body['rateLimitRpm'] !== undefined) {
      fields.rate_limit_rpm = integer(body['rateLimitRpm'], 'rateLimitRpm', 60, 1, 100_000);
    }
    if (body['capabilities'] !== undefined) {
      if (typeof body['capabilities'] !== 'object' || body['capabilities'] === null || Array.isArray(body['capabilities'])) {
        throw badRequest('"capabilities" must be an object');
      }
      fields.capabilities_config = body['capabilities'] as unknown as string;
    }
    const apiKey = str(body['apiKey'], 'apiKey', 2000);
    if (apiKey) fields.encrypted_api_key = encryptApiKey(apiKey);
    if (body['removeApiKey'] === true) fields.encrypted_api_key = null as unknown as string;
    if (Object.keys(fields).length === 0) throw badRequest('No recognized provider fields provided');
    updateApiProvider(id, fields);
    auditAdmin({
      req,
      action: 'admin.provider.update',
      resourceType: 'api_provider',
      resourceId: id,
      metadata: { credentialChanged: Boolean(apiKey), credentialRemoved: body['removeApiKey'] === true },
    });
    res.json({ provider: providerView(getApiProvider(id)!) });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/providers/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getApiProvider(id)) throw notFound('Provider not found');
    deleteApiProvider(id);
    auditAdmin({ req, action: 'admin.provider.delete', resourceType: 'api_provider', resourceId: id });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/providers/:id/test', async (req, res, next) => {
  const started = Date.now();
  try {
    const id = req.params['id'] as string;
    const provider = getApiProvider(id);
    if (!provider) throw notFound('Provider not found');
    let credential = '';
    if (provider.encrypted_api_key) {
      try {
        credential = decryptApiKey(provider.encrypted_api_key);
      } catch {
        throw new HttpError(409, 'The stored credential cannot be decrypted', {
          code: 'provider_credential_corrupt',
        });
      }
    } else if (provider.is_platform_free_pool === 1) {
      credential = config.openrouterApiKey || config.provider.apiKey;
    }
    if (credential === '') {
      throw badRequest('This provider has no API key. Save a key before testing.', {
        code: 'provider_key_missing',
      });
    }

    try {
      const result = await fetchPublicRequest(`${provider.base_url.replace(/\/$/, '')}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${credential}` },
        timeoutMs: 8_000,
        maxBytes: 256 * 1024,
      });
      const latency = Date.now() - started;
      const healthy = result.status >= 200 && result.status < 300;
      updateProviderHealth(id, healthy ? 'healthy' : 'down', latency, healthy ? undefined : `HTTP ${result.status}`);
      auditAdmin({
        req,
        action: 'admin.provider.test',
        resourceType: 'api_provider',
        resourceId: id,
        metadata: { status: result.status, latency_ms: latency },
      });
      res.status(healthy ? 200 : 502).json({
        ok: healthy,
        status: result.status,
        latency_ms: latency,
        message: healthy ? 'Provider answered successfully' : `Provider answered HTTP ${result.status}`,
      });
    } catch (error) {
      const latency = Date.now() - started;
      const message = error instanceof SsrfError ? error.message : 'Provider connection failed';
      updateProviderHealth(id, 'down', latency, message);
      logApplication({
        level: 'warn',
        scope: 'admin.provider.test',
        message,
        metadata: { providerId: id },
      });
      res.status(502).json({ ok: false, status: 0, latency_ms: latency, message });
    }
  } catch (error) {
    next(error);
  }
});

adminRouter.get('/models', (req, res) => {
  const providerId = typeof req.query['provider'] === 'string' ? req.query['provider'] : undefined;
  res.json({
    models: listAiModels({
      ...(providerId ? { providerId } : {}),
      enabledOnly: false,
    }).map((row) => modelView(row)),
  });
});

adminRouter.post('/models', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const providerId = str(body['providerId'], 'providerId', 80);
    const modelIdentifier = str(body['modelIdentifier'], 'modelIdentifier', 200);
    const displayName = str(body['displayName'], 'displayName', 160);
    if (!providerId || !modelIdentifier || !displayName) {
      throw badRequest('"providerId", "modelIdentifier" and "displayName" are required');
    }
    if (!getApiProvider(providerId)) throw notFound('Provider not found');
    const model = createAiModel({
      providerId,
      modelIdentifier,
      displayName,
      description: str(body['description'], 'description', 1000),
      isPlatformFree: bool(body['isPlatformFree'], 'isPlatformFree', false),
      contextWindow: integer(body['contextWindow'], 'contextWindow', 128_000, 1),
      maxOutputTokens: integer(body['maxOutputTokens'], 'maxOutputTokens', 4096, 1),
      modes: stringArray(body['modes'], 'modes'),
      supportsStreaming: bool(body['supportsStreaming'], 'supportsStreaming', true),
      supportsVision: bool(body['supportsVision'], 'supportsVision'),
      supportsImageGen: bool(body['supportsImageGen'], 'supportsImageGen'),
      supportsWebSearch: bool(body['supportsWebSearch'], 'supportsWebSearch'),
      supportsAudio: bool(body['supportsAudio'], 'supportsAudio'),
      supportsFiles: bool(body['supportsFiles'], 'supportsFiles'),
      supportsTools: bool(body['supportsTools'], 'supportsTools'),
      supportsJsonMode: bool(body['supportsJsonMode'], 'supportsJsonMode'),
      supportedParams: stringArray(body['supportedParams'], 'supportedParams'),
      fallbackModelId: str(body['fallbackModelId'], 'fallbackModelId', 80),
      fallbackModelIds: stringArray(body['fallbackModelIds'], 'fallbackModelIds'),
      isDefault: bool(body['isDefault'], 'isDefault'),
      isEnabled: bool(body['isEnabled'], 'isEnabled', true),
      minPlanTier: (str(body['minPlanTier'], 'minPlanTier', 20) ?? 'free') as
        | 'free'
        | 'basic'
        | 'pro'
        | 'premium'
        | 'enterprise',
    });
    auditAdmin({ req, action: 'admin.model.create', resourceType: 'ai_model', resourceId: model.id });
    res.status(201).json({ model: modelView(model) });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch('/models/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getAiModel(id)) throw notFound('Model not found');
    const body = bodyOf(req);
    const fields: Parameters<typeof updateAiModel>[1] = {};
    const displayName = str(body['displayName'], 'displayName', 160);
    const modelIdentifier = str(body['modelIdentifier'], 'modelIdentifier', 200);
    const description = str(body['description'], 'description', 1000);
    const providerId = str(body['providerId'], 'providerId', 80);
    if (displayName) fields.display_name = displayName;
    if (modelIdentifier) fields.model_identifier = modelIdentifier;
    if (description) fields.description = description;
    if (providerId) {
      if (!getApiProvider(providerId)) throw notFound('Provider not found');
      fields.provider_id = providerId;
    }
    for (const [bodyKey, column, fallback] of [
      ['isPlatformFree', 'is_platform_free', false],
      ['supportsStreaming', 'supports_streaming', true],
      ['supportsVision', 'supports_vision', false],
      ['supportsImageGen', 'supports_image_gen', false],
      ['supportsWebSearch', 'supports_web_search', false],
      ['supportsAudio', 'supports_audio', false],
      ['supportsFiles', 'supports_files', false],
      ['supportsTools', 'supports_tools', false],
      ['supportsJsonMode', 'supports_json_mode', false],
      ['isDefault', 'is_default', false],
      ['isEnabled', 'is_enabled', true],
    ] as const) {
      if (body[bodyKey] !== undefined) {
        (fields as Record<string, unknown>)[column] = bool(body[bodyKey], bodyKey, fallback) ? 1 : 0;
      }
    }
    for (const [bodyKey, column] of [
      ['contextWindow', 'context_window'],
      ['maxOutputTokens', 'max_output_tokens'],
    ] as const) {
      if (body[bodyKey] !== undefined) {
        (fields as Record<string, unknown>)[column] = integer(body[bodyKey], bodyKey, 1, 1);
      }
    }
    const modes = stringArray(body['modes'], 'modes');
    if (modes) fields.modes = JSON.stringify(modes);
    const supportedParams = stringArray(body['supportedParams'], 'supportedParams');
    if (supportedParams) fields.supported_params = JSON.stringify(supportedParams);
    const fallbackIds = stringArray(body['fallbackModelIds'], 'fallbackModelIds');
    if (fallbackIds) fields.fallback_model_ids = JSON.stringify(fallbackIds);
    const fallbackId = str(body['fallbackModelId'], 'fallbackModelId', 80);
    if (fallbackId) fields.fallback_model_id = fallbackId;
    const minPlanTier = str(body['minPlanTier'], 'minPlanTier', 20);
    if (minPlanTier) fields.min_plan_tier = minPlanTier as typeof fields.min_plan_tier;
    if (Object.keys(fields).length === 0) throw badRequest('No recognized model fields provided');
    updateAiModel(id, fields);
    auditAdmin({ req, action: 'admin.model.update', resourceType: 'ai_model', resourceId: id });
    res.json({ model: modelView(getAiModel(id)!) });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/models/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getAiModel(id)) throw notFound('Model not found');
    deleteAiModel(id);
    auditAdmin({ req, action: 'admin.model.delete', resourceType: 'ai_model', resourceId: id });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// 22.3 Monitoring & logs
// ---------------------------------------------------------------------------

adminRouter.get('/monitoring/overview', (_req, res) => {
  res.json(systemMetrics());
});

adminRouter.get('/monitoring/logs', (req, res) => {
  const type = typeof req.query['type'] === 'string' ? req.query['type'] : 'all';
  const action = typeof req.query['action'] === 'string' ? req.query['action'] : undefined;
  const audit = listAuditLogRows({
    ...(action ? { action } : {}),
    limit: Math.min(200, Math.max(1, Number(req.query['limit'] ?? 100) || 100)),
  });
  const logs = logSnapshot();
  res.json({
    type,
    audit,
    application: logs.application,
    errors: logs.errors,
    alerts: listSystemAlerts(50),
  });
});

adminRouter.post('/monitoring/alerts', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const message = str(body['message'], 'message', 1000);
    if (!message) throw badRequest('"message" is required');
    createSystemAlert({
      severity: (str(body['severity'], 'severity', 20) ?? 'warning') as 'info' | 'warning' | 'critical',
      type: str(body['type'], 'type', 80) ?? 'manual',
      message,
      metadata: { createdBy: req.userId },
    });
    auditAdmin({ req, action: 'admin.alert.create', resourceType: 'system_alert' });
    res.status(201).json({ alerts: listSystemAlerts(50) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/monitoring/backup
 *
 * Takes a consistent `VACUUM INTO` copy and prunes everything past the
 * retention count. The audit row records the filename and size, never data.
 */
adminRouter.post('/monitoring/backup', (req, res, next) => {
  try {
    const backup = createBackup();
    auditAdmin({
      req,
      action: 'admin.backup.create',
      resourceType: 'database_backup',
      resourceId: backup.filename,
      metadata: { size_bytes: backup.size_bytes },
    });
    res.status(201).json({
      backup: { filename: backup.filename, size_bytes: backup.size_bytes, created_at: backup.created_at },
      retention_count: backupRetentionCount(),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get('/monitoring/backups', (_req, res) => {
  const backups = listBackups().map((entry) => ({
    filename: entry.filename,
    size_bytes: entry.size_bytes,
    created_at: entry.created_at,
  }));
  res.json({ backups, total: backups.length, retention_count: backupRetentionCount() });
});

/** Transactional email delivery records, including the dev transport. */
adminRouter.get('/monitoring/outbox', (req, res) => {
  const limit = integer(req.query['limit'], 'limit', 50, 1, 200);
  const messages = listOutbox(limit).map((row) => ({
    id: row.id,
    to: row.to_email,
    subject: row.subject,
    category: row.category,
    status: row.status,
    attempts: row.attempts,
    transport: row.transport,
    last_error: row.last_error,
    sent_at: row.sent_at,
    created_at: row.created_at,
    // The body is omitted from the listing: a verification link is a secret.
    preview: row.body.slice(0, 80),
  }));
  res.json({ messages, total: messages.length });
});

adminRouter.post('/monitoring/outbox/retry', async (req, res, next) => {
  try {
    const outcome = await retryOutbox(integer(req.query['limit'], 'limit', 20, 1, 100));
    auditAdmin({
      req,
      action: 'admin.email.retry',
      resourceType: 'email_outbox',
      metadata: outcome,
    });
    res.json(outcome);
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Advanced analytics (Section 22.3, Phase 4)
// ---------------------------------------------------------------------------

adminRouter.get('/analytics/advanced', (req, res) => {
  const days = integer(req.query['days'], 'days', 14, 1, 90);
  res.json({ analytics: advancedAnalytics(days) });
});

// ---------------------------------------------------------------------------
// 22.4 CMS
// ---------------------------------------------------------------------------

adminRouter.get('/cms', (req, res, next) => {
  try {
    const kind = typeof req.query['kind'] === 'string' ? req.query['kind'] : undefined;
    if (kind !== undefined && !isCmsKind(kind)) {
      throw badRequest(`"kind" must be one of ${CMS_KINDS.join(', ')}`);
    }
    res.json({
      content: listCmsContent(kind ? { kind } : {}),
      kinds: CMS_KINDS,
      featuredAssistants: listFeaturedAssistants(),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/cms', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const kind = str(body['kind'], 'kind', 30);
    const slug = str(body['slug'], 'slug', 120);
    const title = str(body['title'], 'title', 200);
    if (!kind || !isCmsKind(kind)) throw badRequest(`"kind" must be one of ${CMS_KINDS.join(', ')}`);
    if (!slug || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
      throw badRequest('"slug" must be lowercase letters, numbers, dashes or underscores');
    }
    if (!title) throw badRequest('"title" is required');
    const content = createCmsContent({
      kind,
      slug,
      title,
      body: str(body['body'], 'body', 20_000) ?? '',
      metadata:
        typeof body['metadata'] === 'object' && body['metadata'] !== null
          ? (body['metadata'] as Record<string, unknown>)
          : {},
      status: (str(body['status'], 'status', 20) ?? 'published') as 'draft' | 'published' | 'archived',
      sortOrder: integer(body['sortOrder'], 'sortOrder', 0, 0, 10_000),
    });
    auditAdmin({
      req,
      action: 'admin.cms.create',
      resourceType: 'cms_content',
      resourceId: content.id,
      metadata: { kind, slug },
    });
    res.status(201).json({ content });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch('/cms/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getCmsContent(id)) throw notFound('Content not found');
    const body = bodyOf(req);
    const fields: Parameters<typeof updateCmsContent>[1] = {};
    const title = str(body['title'], 'title', 200);
    const bodyText = str(body['body'], 'body', 20_000);
    const slug = str(body['slug'], 'slug', 120);
    const status = str(body['status'], 'status', 20);
    if (title) fields.title = title;
    if (bodyText !== undefined) fields.body = bodyText;
    if (slug) fields.slug = slug;
    if (status) {
      if (!['draft', 'published', 'archived'].includes(status)) {
        throw badRequest('"status" must be draft, published or archived');
      }
      fields.status = status as 'draft' | 'published' | 'archived';
    }
    if (body['sortOrder'] !== undefined) {
      fields.sort_order = integer(body['sortOrder'], 'sortOrder', 0, 0, 10_000);
    }
    if (body['metadata'] !== undefined) {
      if (typeof body['metadata'] !== 'object' || body['metadata'] === null || Array.isArray(body['metadata'])) {
        throw badRequest('"metadata" must be an object');
      }
      fields.metadata = body['metadata'] as Record<string, unknown>;
    }
    if (Object.keys(fields).length === 0) throw badRequest('No recognized CMS fields provided');
    updateCmsContent(id, fields);
    auditAdmin({ req, action: 'admin.cms.update', resourceType: 'cms_content', resourceId: id });
    res.json({ content: getCmsContent(id) });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/cms/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!getCmsContent(id)) throw notFound('Content not found');
    deleteCmsContent(id);
    auditAdmin({ req, action: 'admin.cms.delete', resourceType: 'cms_content', resourceId: id });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/cms/assistants/:id/feature', (req, res, next) => {
  try {
    const assistantId = req.params['id'] as string;
    featureAssistant({
      assistantId,
      featuredBy: req.userId!,
      category: str(bodyOf(req)['category'], 'category', 40),
      position: integer(bodyOf(req)['position'], 'position', 0, 0, 10_000),
    });
    auditAdmin({
      req,
      action: 'admin.cms.feature_assistant',
      resourceType: 'assistant',
      resourceId: assistantId,
    });
    res.json({ featuredAssistants: listFeaturedAssistants() });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/cms/assistants/:id/feature', (req, res, next) => {
  try {
    const assistantId = req.params['id'] as string;
    unfeatureAssistant(assistantId);
    auditAdmin({
      req,
      action: 'admin.cms.unfeature_assistant',
      resourceType: 'assistant',
      resourceId: assistantId,
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// 22.5 Feature flags
// ---------------------------------------------------------------------------

adminRouter.get('/feature-flags', (_req, res) => {
  ensureRuntimeFeatureFlags();
  res.json({ flags: featureFlagAdminList() });
});

adminRouter.patch('/feature-flags/:key', (req, res, next) => {
  try {
    const key = req.params['key'] as string;
    if (!isFeatureFlagKey(key)) throw notFound('Feature flag not found');
    const body = bodyOf(req);
    const enabled = body['enabled'] === undefined ? undefined : bool(body['enabled'], 'enabled');
    const rollout =
      body['rolloutPercentage'] === undefined
        ? undefined
        : integer(body['rolloutPercentage'], 'rolloutPercentage', 100, 0, 100);
    if (enabled === undefined && rollout === undefined) {
      throw badRequest('Provide "enabled" or "rolloutPercentage"');
    }
    updateFeatureFlag({
      key,
      ...(enabled !== undefined ? { enabled } : {}),
      ...(rollout !== undefined ? { rolloutPercentage: rollout } : {}),
      ...(req.userId !== undefined ? { updatedBy: req.userId } : {}),
    });
    auditAdmin({
      req,
      action: 'admin.feature_flag.update',
      resourceType: 'feature_flag',
      resourceId: key,
      metadata: { enabled, rolloutPercentage: rollout },
    });
    const flags = featureFlagAdminList().filter((flag) => flag.key === key);
    res.json({ flag: flags[0] });
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/feature-flags/:key/overrides', (req, res, next) => {
  try {
    const key = req.params['key'] as string;
    if (!isFeatureFlagKey(key)) throw notFound('Feature flag not found');
    const body = bodyOf(req);
    const scope = str(body['scope'], 'scope', 10);
    const scopeId = str(body['scopeId'], 'scopeId', 120);
    if (scope !== 'plan' && scope !== 'user') throw badRequest('"scope" must be "plan" or "user"');
    if (!scopeId) throw badRequest('"scopeId" is required');
    if (typeof body['enabled'] !== 'boolean') throw badRequest('"enabled" must be a boolean');
    const override = setFeatureFlagOverride({
      flagKey: key,
      scope,
      scopeId,
      enabled: body['enabled'],
    });
    auditAdmin({
      req,
      action: 'admin.feature_flag.override',
      resourceType: 'feature_flag',
      resourceId: key,
      metadata: { scope, scopeId, enabled: body['enabled'] },
    });
    res.status(201).json({ override: { ...override, enabled: override.enabled === 1 } });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/feature-flags/overrides/:id', (req, res, next) => {
  try {
    const id = req.params['id'] as string;
    if (!deleteFeatureFlagOverride(id)) throw notFound('Override not found');
    auditAdmin({
      req,
      action: 'admin.feature_flag.override_delete',
      resourceType: 'feature_flag_override',
      resourceId: id,
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminRouter.get('/feature-flags/overrides', (req, res) => {
  const key = typeof req.query['key'] === 'string' ? req.query['key'] : undefined;
  const rows = isFeatureFlagKey(key)
    ? listFeatureFlagOverrides(key)
    : listFeatureFlagOverrides();
  res.json({
    overrides: rows.map((row) => ({ ...row, enabled: row.enabled === 1 })),
  });
});
