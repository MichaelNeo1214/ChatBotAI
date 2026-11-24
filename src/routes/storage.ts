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

export const storageRouter = Router();

storageRouter.get('/', (_req, res) => {
  const info = engineStorageInfo();
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    storage: {
      durable: info.durable,
      path: info.path,
      reason: info.reason,
      remedy: info.remedy,
    },
  });
});
