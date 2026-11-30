/**
 * Strict admin authorization (Sections 22 and 26.4).
 *
 * 401 for a missing session, 403 for a signed-in non-admin. `ADMIN_EMAILS` is
 * the bootstrap hook: a matching account is promoted once, with an audit row,
 * so a fresh deployment can reach the dashboard without a manual SQL edit.
 */

import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.ts';
import { createAuditLog } from '../db/repositories/admin.ts';
import { findUserById, updateUser } from '../db/repositories/users.ts';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      adminRole?: 'admin' | 'superadmin';
    }
  }
}

export function adminIpHash(req: Request): string {
  return createHash('sha256')
    .update(String(req.ip ?? 'unknown'))
    .digest('hex')
    .slice(0, 32);
}

export function auditAdmin(input: {
  req: Request;
  action: string;
  resourceType: string;
  resourceId?: string;
  metadata?: Record<string, unknown>;
}): void {
  try {
    createAuditLog({
      ...(input.req.userId !== undefined ? { actorUserId: input.req.userId } : {}),
      action: input.action,
      resourceType: input.resourceType,
      ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
      ipHash: adminIpHash(input.req),
      metadata: input.metadata,
    });
  } catch {
    // Audit failure must not turn a successful mutation into a 500.
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  try {
    if (!req.userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    let user = findUserById(req.userId);
    if (!user || user.status !== 'active') {
      res.status(403).json({ error: { message: 'Administrator access required', status: 403 } });
      return;
    }

    if (
      user.role === 'user' &&
      config.adminEmails.includes(user.email.trim().toLowerCase())
    ) {
      updateUser(user.id, { role: 'admin' });
      createAuditLog({
        actorUserId: user.id,
        action: 'admin.bootstrap_promotion',
        resourceType: 'user',
        resourceId: user.id,
        ipHash: adminIpHash(req),
        metadata: { source: 'ADMIN_EMAILS' },
      });
      user = findUserById(user.id);
    }

    if (!user || (user.role !== 'admin' && user.role !== 'superadmin')) {
      res.status(403).json({ error: { message: 'Administrator access required', status: 403 } });
      return;
    }

    // A superadmin is required to grant or remove superadmin. The route checks
    // this too; putting it on the request keeps that decision in one place.
    req.adminRole = user.role;
    next();
  } catch (error) {
    next(error);
  }
}
