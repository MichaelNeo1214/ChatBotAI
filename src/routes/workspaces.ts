/**
 * Collaborative workspaces (Section 10.2).
 *
 *   GET    /api/workspaces                 every workspace the caller can see
 *   POST   /api/workspaces                 create (the first one becomes default)
 *   GET    /api/workspaces/:id             dashboard: summary, projects, members, activity
 *   PATCH  /api/workspaces/:id             name, description, icon, color, instructions
 *   DELETE /api/workspaces/:id             owner only
 *   GET    /api/workspaces/:id/projects
 *   GET    /api/workspaces/:id/members
 *   POST   /api/workspaces/:id/members     invite by email or user id (owner)
 *   PATCH  /api/workspaces/:id/members/:userId
 *   DELETE /api/workspaces/:id/members/:userId
 *   GET    /api/workspaces/:id/activity
 *
 * A workspace is the container above projects: its custom instructions are
 * available to every project inside it, and its dashboard aggregates the
 * projects, conversations, files and members it holds.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  addWorkspaceMember,
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  getWorkspaceMember,
  listVisibleProjects,
  listWorkspaceActivity,
  listWorkspaceMembersDetailed,
  listWorkspaces,
  removeWorkspaceMember,
  updateWorkspace,
  workspaceSummary,
} from '../db/repositories/collaboration.ts';
import { findUserByEmail, findUserById } from '../db/users.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { requireWorkspaceRole } from '../services/projects/access.ts';

export const workspacesRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 180,
  code: 'rate_limited',
  message: 'Too many workspace requests. Please wait a moment.',
});

const ROLES = ['editor', 'read_only'] as const;

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, max = 500): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function parseRole(value: unknown): 'editor' | 'read_only' {
  if (value === undefined || value === null) return 'read_only';
  if (typeof value !== 'string' || !(ROLES as readonly string[]).includes(value)) {
    throw badRequest(`"role" must be one of ${ROLES.join(', ')}`);
  }
  return value as 'editor' | 'read_only';
}

workspacesRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const workspaces = listWorkspaces(userId).map((workspace) => ({
      ...workspace,
      is_default: workspace.is_default === 1,
      summary: workspaceSummary(workspace.id),
    }));
    res.json({ workspaces, total: workspaces.length });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.post('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const name = optionalString(body, 'name', 120);
    if (name === undefined) throw badRequest('"name" is required');
    const workspace = createWorkspace({
      ownerId: userId,
      name,
      ...(optionalString(body, 'description', 2000) !== undefined
        ? { description: optionalString(body, 'description', 2000)! }
        : {}),
      ...(optionalString(body, 'icon', 80) !== undefined ? { icon: optionalString(body, 'icon', 80)! } : {}),
      ...(optionalString(body, 'color', 40) !== undefined ? { color: optionalString(body, 'color', 40)! } : {}),
      ...(optionalString(body, 'customInstructions', 8000) !== undefined
        ? { customInstructions: optionalString(body, 'customInstructions', 8000)! }
        : {}),
    });
    res.status(201).json({ workspace });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const role = requireWorkspaceRole(id, userId);
    const workspace = getWorkspace(id, userId)!;
    res.json({
      workspace,
      role,
      summary: workspaceSummary(id),
      projects: listVisibleProjects({ userId, workspaceId: id, includeArchived: true }),
      members: listWorkspaceMembersDetailed(id),
      activity: listWorkspaceActivity(id),
    });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.patch('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId, { write: true });
    const body = bodyOf(req);

    const fields: Parameters<typeof updateWorkspace>[2] = {};
    for (const [key, max] of [
      ['name', 120],
      ['description', 2000],
      ['icon', 80],
      ['color', 40],
    ] as const) {
      const value = optionalString(body, key, max);
      if (value !== undefined) fields[key] = value;
    }
    const instructions = optionalString(body, 'customInstructions', 8000);
    if (instructions !== undefined) fields.custom_instructions = instructions;
    if (Object.keys(fields).length === 0) throw badRequest('No recognized workspace fields provided');

    // updateWorkspace is owner-scoped; an editor writes through the owner id
    // after the role check above approved the change.
    const workspace = getWorkspace(id, userId)!;
    if (!updateWorkspace(id, workspace.owner_id, fields)) throw notFound('Workspace not found');
    res.json({ workspace: getWorkspace(id, userId) });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId, { owner: true });
    if (!deleteWorkspace(id, userId)) throw notFound('Workspace not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

workspacesRouter.get('/:id/projects', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId);
    const projects = listVisibleProjects({ userId, workspaceId: id, includeArchived: true });
    res.json({ projects, total: projects.length });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.get('/:id/members', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId);
    res.json({ members: listWorkspaceMembersDetailed(id) });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.post('/:id/members', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId, { owner: true });
    const body = bodyOf(req);
    const email = optionalString(body, 'email', 200);
    const inviteeId = optionalString(body, 'userId', 64);
    if (email === undefined && inviteeId === undefined) throw badRequest('Provide "email" or "userId"');
    const invitee = inviteeId !== undefined ? findUserById(inviteeId) : findUserByEmail(email as string);
    if (!invitee) throw notFound('No account matches that email');

    const role = parseRole(body['role']);
    addWorkspaceMember({ workspaceId: id, userId: invitee.id, role, invitedBy: userId });
    res.status(201).json({ members: listWorkspaceMembersDetailed(id) });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.patch('/:id/members/:userId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId, { owner: true });
    const memberId = req.params['userId'] as string;
    const workspace = getWorkspace(id, userId)!;
    if (memberId === workspace.owner_id) throw badRequest('The workspace owner cannot be changed');
    if (!getWorkspaceMember(id, memberId)) throw notFound('Member not found');
    const role = parseRole(bodyOf(req)['role']);
    addWorkspaceMember({ workspaceId: id, userId: memberId, role, invitedBy: userId });
    res.json({ members: listWorkspaceMembersDetailed(id) });
  } catch (error) {
    next(error);
  }
});

workspacesRouter.delete('/:id/members/:userId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId, { owner: true });
    const memberId = req.params['userId'] as string;
    if (!removeWorkspaceMember(id, memberId)) {
      throw badRequest('The owner cannot be removed');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

workspacesRouter.get('/:id/activity', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    requireWorkspaceRole(id, userId);
    const activity = listWorkspaceActivity(id).map((entry) => {
      let detail: unknown = {};
      try {
        detail = JSON.parse(entry.detail) as unknown;
      } catch {
        detail = {};
      }
      return { ...entry, detail };
    });
    res.json({ activity, total: activity.length });
  } catch (error) {
    next(error);
  }
});
