/**
 * Effective feature flags for the current caller (Section 22.5). The client
 * uses this to hide surfaces that the deployment or an admin has disabled; the
 * route guards remain authoritative on the server.
 */

import { Router } from 'express';
import { featureSnapshot } from '../services/feature-flags.ts';

export const featuresRouter = Router();

featuresRouter.get('/', (req, res) => {
  res.json({ features: featureSnapshot(req.userId) });
});
