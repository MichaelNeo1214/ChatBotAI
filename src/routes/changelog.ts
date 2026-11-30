/**
 * Release notes and the "What's New" badge (Section 21).
 *
 *   GET  /api/changelog        releases + this account's unseen state
 *   GET  /api/changelog/latest only the newest release
 *   POST /api/changelog/seen   acknowledge a version, clearing the badge
 */

import { Router } from 'express';
import type { Request } from 'express';
import { markChangelogSeen } from '../db/repositories/feedback.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { RELEASES, changelogFor } from '../services/changelog.ts';

export const changelogRouter = Router();

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

changelogRouter.get('/', (req, res) => {
  res.json(changelogFor(req.userId));
});

changelogRouter.get('/latest', (req, res) => {
  const view = changelogFor(req.userId);
  res.json({ release: view.latest, unseen: view.unseen });
});

changelogRouter.post('/seen', (req, res) => {
  const userId = requireUser(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const requested = body['version'];
  const version =
    requested === undefined ? RELEASES[0]!.version : typeof requested === 'string' ? requested : '';
  if (version === '' || !RELEASES.some((release) => release.version === version)) {
    throw badRequest('"version" must be a published release version.');
  }
  markChangelogSeen(userId, version);
  res.json({ seen: true, version, changelog: changelogFor(userId) });
});
