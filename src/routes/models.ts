/**
 * GET /api/models — the hybrid model selector feed.
 *
 * Returns the platform-free pool plus (for a signed-in caller) their own BYOK
 * models, each described by capability flags and modes so the UI can hide
 * controls a model cannot honour.
 *
 * Credentials are never part of the response: BYOK rows carry the provider slug
 * and a display hint only.
 */

import { Router } from 'express';
import { listCatalogModels } from '../providers/catalog.ts';

export const modelsRouter = Router();

modelsRouter.get('/', (req, res, next) => {
  try {
    const models = listCatalogModels(req.userId);

    res.json({
      models,
      credential_sources: {
        platform_free: models.some((model) => model.credential_source === 'platform_free'),
        user_byok: models.some((model) => model.credential_source === 'user_byok'),
      },
    });
  } catch (error) {
    next(error);
  }
});
