/**
 * Public CMS reads (Section 22.4). Only published rows are exposed; drafts and
 * archived items stay in the admin view. No auth is required so the landing and
 * Home surfaces can render before sign-in.
 */

import { Router } from 'express';
import { badRequest } from '../middleware/errors.ts';
import {
  CMS_KINDS,
  ensureCmsDefaults,
  isCmsKind,
  listCmsContent,
  listFeaturedAssistants,
} from '../db/repositories/cms.ts';

export const cmsPublicRouter = Router();

cmsPublicRouter.get('/', (req, res) => {
  const kind = typeof req.query['kind'] === 'string' ? req.query['kind'] : undefined;
  if (kind !== undefined && !isCmsKind(kind)) {
    throw badRequest(`"kind" must be one of ${CMS_KINDS.join(', ')}`);
  }
  ensureCmsDefaults();
  res.json({
    content: listCmsContent({ ...(kind ? { kind } : {}), status: 'published' }),
    kinds: CMS_KINDS,
    featuredAssistants: listFeaturedAssistants(),
  });
});

cmsPublicRouter.get('/:kind', (req, res) => {
  const kind = req.params['kind'];
  if (!isCmsKind(kind)) {
    throw badRequest(`"kind" must be one of ${CMS_KINDS.join(', ')}`);
  }
  ensureCmsDefaults();
  res.json({
    kind,
    content: listCmsContent({ kind, status: 'published' }),
  });
});
