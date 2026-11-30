/**
 * Data-retention and privacy policy endpoints (Section 2.3 / 23.2).
 *
 * The policy is served by the API so the privacy page, the export bundle and
 * the admin dashboard all read the same structure instead of three copies of
 * the same prose.
 */

import { Router } from 'express';
import { retentionPolicy } from '../services/backup.ts';

export const privacyRouter = Router();

privacyRouter.get('/retention', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ policy: retentionPolicy() });
});

privacyRouter.get('/policy', (_req, res) => {
  const policy = retentionPolicy();
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({
    policy,
    summary:
      'Temporary chats expire, regular chats last until you delete them, encrypted credentials never leave the server, and backups keep the seven most recent copies.',
  });
});
