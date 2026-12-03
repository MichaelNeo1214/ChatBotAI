/**
 * GET /api/storage — where the conversation engine keeps its data.
 *
 * A read-only diagnostic. It exists because the most damaging deployment
 * failure in this project is silent: on a platform whose only writable
 * directory is /tmp, the engine runs perfectly and forgets everything on the
 * next cold start. Rather than let that be invisible, it is reported here and
 * in the `X-Engine-Storage` response header of every engine request.
 *
 * Nothing about credentials, keys or file contents is exposed — only the path
 * and whether it survives.
 */

import { Router } from 'express';
import { engineStorageInfo } from '../services/storage-info.ts';
import { durableMirrorInfo } from '../db/durable.ts';

export const storageRouter = Router();

storageRouter.get('/', (_req, res) => {
  const info = engineStorageInfo();
  const mirror = durableMirrorInfo();
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    storage: {
      // A /tmp database is not durable on its own, but a configured mirror makes
      // it survive a cold start. Both facts are reported so an operator can see
      // exactly which one is protecting their data.
      durable: info.durable || mirror.configured,
      path: info.path,
      reason: mirror.configured
        ? 'The database is mirrored to Turso and restored whenever a new instance starts.'
        : info.reason,
      remedy: mirror.configured ? null : info.remedy,
      mirror,
    },
  });
});
