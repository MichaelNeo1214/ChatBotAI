/**
 * Projects and project folders (Sections 10.1 and 10.3).
 *
 *   GET    /api/projects                     list (?q=&workspaceId=&folderId=&favorites=&archived=)
 *   POST   /api/projects                     create
 *   GET    /api/projects/folders             list folders
 *   POST   /api/projects/folders             create folder
 *   PATCH  /api/projects/folders/:folderId   rename
 *   DELETE /api/projects/folders/:folderId   delete
 *   GET    /api/projects/:id                 detail (chats, files, memory, members, activity)
 *   PATCH  /api/projects/:id                 edit (editor or owner)
 *   DELETE /api/projects/:id                 delete (owner only)
 *   GET    /api/projects/:id/chats
 *   POST   /api/projects/:id/chats           add or move a chat
 *   DELETE /api/projects/:id/chats/:chatId   remove a chat
 *   GET    /api/projects/:id/files
 *   POST   /api/projects/:id/files           attach an existing upload
 *   DELETE /api/projects/:id/files/:fileId
 *   GET    /api/projects/:id/memory
 *   POST   /api/projects/:id/memory          project-scoped memory
 *   DELETE /api/projects/:id/memory/:memoryId
 *   GET    /api/projects/:id/members
 *   POST   /api/projects/:id/members         invite by email or user id (owner)
 *   PATCH  /api/projects/:id/members/:userId change role (owner)
 *   DELETE /api/projects/:id/members/:userId revoke (owner)
 *   GET    /api/projects/:id/activity
 *
 * Stored procedures do the ownership checks; the route layer decides the role
 * needed for each verb, so a read_only member can read every view and mutate
 * nothing.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  addProjectFile,
  addProjectMember,
  createProject,
  createUserMemory,
  deleteProject,
  deleteUserMemory,
  getProjectMember,
  listUserMemories,
  removeProjectFile,
  removeProjectMember,
  updateProject,
  updateProjectMemberRole,
  type ProjectRow,
} from '../db/repositories/productivity.ts';
import { getUploadedFile } from '../db/repositories/knowledge.ts';
import {
  appendProjectActivity,
  createProjectFolder,
  deleteProjectFolder,
  listProjectActivity,
  listProjectConversations,
  listProjectFilesDetailed,
  listProjectFolders,
  listProjectMembersDetailed,
  listVisibleProjects,
  renameProjectFolder,
} from '../db/repositories/collaboration.ts';
import { setConversationProject } from '../db/repositories/conversations.ts';
import { getThread } from '../db/repositories/threads.ts';
import { findUserByEmail, findUserById } from '../db/users.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { recordActivity } from '../services/activity.ts';
import {
  requireProjectAccess,
  requireProjectOwner,
  requireProjectWrite,
} from '../services/projects/access.ts';

export const projectsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 180,
  code: 'rate_limited',
  message: 'Too many project requests. Please wait a moment.',
});

const ROLES = ['owner', 'editor', 'read_only'] as const;
type Role = (typeof ROLES)[number];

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

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function queryBool(req: Request, key: string): boolean {
  const value = queryString(req, key);
  return value === '1' || value === 'true' || value === 'yes';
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

function publicProject(project: ProjectRow, role: Role | null) {
  return {
    ...project,
    role,
    is_favorite: project.is_favorite === 1,
    is_archived: project.is_archived === 1,
  };
}

function parseRole(value: unknown, fallback: Role = 'read_only'): Role {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !(ROLES as readonly string[]).includes(value)) {
    throw badRequest(`"role" must be one of ${ROLES.join(', ')}`);
  }
  return value as Role;
}

// ---------------------------------------------------------------------------
// Folders (registered before /:id so "folders" is not read as a project id)
// ---------------------------------------------------------------------------

projectsRouter.get('/folders', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const workspaceId = queryString(req, 'workspaceId');
    res.json({ folders: listProjectFolders(userId, workspaceId) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/folders', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const name = optionalString(body, 'name', 80);
    if (name === undefined) throw badRequest('"name" is required');
    const folder = createProjectFolder({
      userId,
      name,
      ...(optionalString(body, 'workspaceId', 64) !== undefined
        ? { workspaceId: optionalString(body, 'workspaceId', 64)! }
        : {}),
    });
    res.status(201).json({ folder });
  } catch (error) {
    next(error);
  }
});

projectsRouter.patch('/folders/:folderId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const name = optionalString(bodyOf(req), 'name', 80);
    if (name === undefined) throw badRequest('"name" is required');
    if (!renameProjectFolder(req.params['folderId'] as string, userId, name)) {
      throw notFound('Folder not found');
    }
    res.json({ folder: listProjectFolders(userId).find((f) => f.id === req.params['folderId']) ?? null });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/folders/:folderId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    if (!deleteProjectFolder(req.params['folderId'] as string, userId)) {
      throw notFound('Folder not found');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

projectsRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projects = listVisibleProjects({
      userId,
      ...(queryString(req, 'workspaceId') !== undefined
        ? { workspaceId: queryString(req, 'workspaceId')! }
        : {}),
      ...(queryString(req, 'folderId') !== undefined
        ? { folderId: queryString(req, 'folderId')! }
        : {}),
      ...(queryString(req, 'q') !== undefined ? { search: queryString(req, 'q')! } : {}),
      includeArchived: queryBool(req, 'archived'),
      favoritesOnly: queryBool(req, 'favorites'),
      ...((): { sort?: 'newest' | 'oldest' | 'alphabetical' | 'updated' } => {
        const sort = queryString(req, 'sort');
        return sort === 'oldest' || sort === 'alphabetical' || sort === 'updated'
          ? { sort }
          : {};
      })(),
    });
    res.json({ projects, total: projects.length });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const name = optionalString(body, 'name', 120);
    if (name === undefined) throw badRequest('"name" is required');

    const project = createProject({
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
      ...(optionalString(body, 'workspaceId', 64) !== undefined
        ? { workspaceId: optionalString(body, 'workspaceId', 64)! }
        : {}),
    });

    appendProjectActivity({
      projectId: project.id,
      userId,
      action: 'created',
      detail: { name: project.name },
    });
    recordActivity({
      userId,
      type: 'project_update',
      title: `Project created: ${project.name}`,
      status: 'completed',
      entityType: 'project',
      entityId: project.id,
      actionUrl: '/projects',
      metadata: { action: 'created' },
    });

    res.status(201).json({ project: publicProject(project, 'owner') });
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project, role } = requireProjectAccess(req.params['id'] as string, userId);
    res.json({
      project: publicProject(project, role),
      chats: listProjectConversations(project.id),
      files: listProjectFilesDetailed(project.id, userId),
      memories: listUserMemories({
        userId,
        projectId: project.id,
        approvalStatus: 'approved',
      }),
      members: listProjectMembersDetailed(project.id),
      activity: listProjectActivity(project.id),
      folders: listProjectFolders(userId),
    });
  } catch (error) {
    next(error);
  }
});

projectsRouter.patch('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    const body = bodyOf(req);

    const fields: Parameters<typeof updateProject>[2] = {};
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
    if (typeof body['isFavorite'] === 'boolean') fields.is_favorite = body['isFavorite'] ? 1 : 0;
    if (typeof body['isArchived'] === 'boolean') fields.is_archived = body['isArchived'] ? 1 : 0;
    if (fields.is_archived === 1) fields.is_favorite = 0;

    if (Object.keys(fields).length === 0) throw badRequest('No recognized project fields provided');
    const access = requireProjectAccess(projectId, userId);
    // updateProject scopes its UPDATE to the owner column, so an editor's write
    // is applied through the project's owner id — the role check above already
    // decided that this caller may edit.
    if (!updateProject(projectId, access.project.owner_id, fields)) {
      throw notFound('Project not found');
    }

    appendProjectActivity({
      projectId,
      userId,
      action: 'updated',
      detail: { fields: Object.keys(fields) },
    });
    recordActivity({
      userId,
      type: 'project_update',
      title: `Project updated: ${optionalString(body, 'name', 120) ?? 'project'}`,
      status: 'completed',
      entityType: 'project',
      entityId: projectId,
      actionUrl: '/projects',
      metadata: { fields: Object.keys(fields) },
    });

    const updated = requireProjectAccess(projectId, userId);
    res.json({ project: publicProject(updated.project, updated.role) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    const { project } = requireProjectOwner(projectId, userId);
    if (!deleteProject(projectId, userId)) throw notFound('Project not found');
    recordActivity({
      userId,
      type: 'project_update',
      title: `Project deleted: ${project.name}`,
      status: 'completed',
      entityType: 'project',
      entityId: projectId,
      metadata: { action: 'deleted' },
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Chats in a project
// ---------------------------------------------------------------------------

projectsRouter.get('/:id/chats', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project } = requireProjectAccess(req.params['id'] as string, userId);
    const chats = listProjectConversations(project.id);
    res.json({ chats, total: chats.length });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/chats', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    const conversationId = optionalString(bodyOf(req), 'conversationId', 64);
    if (conversationId === undefined) throw badRequest('"conversationId" is required');

    const thread = getThread(conversationId, userId);
    if (!thread) throw notFound('Conversation not found');
    if (thread.is_temporary === 1) throw badRequest('A temporary chat cannot be moved into a project');

    if (!setConversationProject(thread.id, userId, projectId)) {
      throw notFound('Conversation not found');
    }
    appendProjectActivity({
      projectId,
      userId,
      action: 'chat_added',
      detail: { conversationId: thread.id, title: thread.title },
    });
    recordActivity({
      userId,
      type: 'project_update',
      title: `Chat added to project: ${thread.title}`,
      status: 'completed',
      entityType: 'project',
      entityId: projectId,
      conversationId: thread.id,
      actionUrl: '/projects',
      metadata: { action: 'chat_added' },
    });
    res.status(201).json({ conversationId: thread.id, project_id: projectId });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id/chats/:chatId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    const chatId = req.params['chatId'] as string;
    const thread = getThread(chatId, userId);
    if (!thread || thread.project_id !== projectId) throw notFound('Conversation not found in this project');
    if (!setConversationProject(chatId, userId, null)) throw notFound('Conversation not found');
    appendProjectActivity({ projectId, userId, action: 'chat_removed', detail: { conversationId: chatId } });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

projectsRouter.get('/:id/files', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project } = requireProjectAccess(req.params['id'] as string, userId);
    const files = listProjectFilesDetailed(project.id, userId);
    res.json({ files, total: files.length });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/files', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    const fileId = optionalString(bodyOf(req), 'fileId', 64);
    if (fileId === undefined) throw badRequest('"fileId" is required');

    // The upload must belong to the caller: attaching someone else's file would
    // leak its contents to every project member.
    const file = getUploadedFile(fileId, userId);
    if (!file) throw notFound('File not found');
    addProjectFile({ projectId, fileId, addedBy: userId });

    appendProjectActivity({ projectId, userId, action: 'file_added', detail: { fileId } });
    recordActivity({
      userId,
      type: 'file_upload',
      title: `File added to project: ${file.original_filename}`,
      status: 'completed',
      entityType: 'project',
      entityId: projectId,
      actionUrl: '/projects',
      metadata: { fileId },
    });
    res.status(201).json({ files: listProjectFilesDetailed(projectId, userId) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id/files/:fileId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    if (!removeProjectFile(projectId, req.params['fileId'] as string)) {
      throw notFound('File not found in this project');
    }
    appendProjectActivity({
      projectId,
      userId,
      action: 'file_removed',
      detail: { fileId: req.params['fileId'] },
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

projectsRouter.get('/:id/memory', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project } = requireProjectAccess(req.params['id'] as string, userId);
    res.json({
      memories: listUserMemories({ userId, projectId: project.id, approvalStatus: 'approved' }),
    });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/memory', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    const body = bodyOf(req);
    const content = optionalString(body, 'content', 1000);
    if (content === undefined) throw badRequest('"content" is required');
    const categoryRaw = optionalString(body, 'category', 40) ?? 'projects';
    const memory = createUserMemory({
      userId,
      content,
      category: categoryRaw as Parameters<typeof createUserMemory>[0]['category'],
      projectId,
      approvalStatus: 'approved',
    });
    appendProjectActivity({ projectId, userId, action: 'memory_added', detail: { memoryId: memory.id } });
    res.status(201).json({ memory });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id/memory/:memoryId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectWrite(projectId, userId);
    if (!deleteUserMemory(req.params['memoryId'] as string, userId)) {
      throw notFound('Memory not found');
    }
    appendProjectActivity({
      projectId,
      userId,
      action: 'memory_removed',
      detail: { memoryId: req.params['memoryId'] },
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Members (owner only)
// ---------------------------------------------------------------------------

projectsRouter.get('/:id/members', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project } = requireProjectAccess(req.params['id'] as string, userId);
    res.json({ members: listProjectMembersDetailed(project.id) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/members', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    requireProjectOwner(projectId, userId);
    const body = bodyOf(req);
    const email = optionalString(body, 'email', 200);
    const inviteeId = optionalString(body, 'userId', 64);
    if (email === undefined && inviteeId === undefined) {
      throw badRequest('Provide "email" or "userId"');
    }
    const invitee =
      inviteeId !== undefined ? findUserById(inviteeId) : findUserByEmail(email as string);
    if (!invitee) throw notFound('No account matches that email');

    const role = parseRole(body['role'], 'read_only');
    if (role === 'owner') {
      throw badRequest('Ownership cannot be granted through an invite');
    }
    const existing = getProjectMember(projectId, invitee.id);
    if (existing) {
      updateProjectMemberRole(projectId, invitee.id, role);
    } else {
      addProjectMember({ projectId, userId: invitee.id, role, invitedBy: userId });
    }

    appendProjectActivity({
      projectId,
      userId,
      action: existing ? 'member_role_changed' : 'member_invited',
      detail: { memberId: invitee.id, role },
    });
    recordActivity({
      userId,
      type: 'project_update',
      title: `Project shared with ${invitee.name}`,
      status: 'completed',
      entityType: 'project',
      entityId: projectId,
      metadata: { memberId: invitee.id, role },
    });
    res.status(existing ? 200 : 201).json({ members: listProjectMembersDetailed(projectId) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.patch('/:id/members/:userId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    const { project } = requireProjectOwner(projectId, userId);
    const memberId = req.params['userId'] as string;
    if (memberId === project.owner_id) throw badRequest('The project owner cannot be changed');
    const role = parseRole(bodyOf(req)['role']);
    if (role === 'owner') throw badRequest('Ownership cannot be transferred');
    if (!updateProjectMemberRole(projectId, memberId, role)) throw notFound('Member not found');
    appendProjectActivity({
      projectId,
      userId,
      action: 'member_role_changed',
      detail: { memberId, role },
    });
    res.json({ members: listProjectMembersDetailed(projectId) });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id/members/:userId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const projectId = req.params['id'] as string;
    const { project } = requireProjectOwner(projectId, userId);
    const memberId = req.params['userId'] as string;
    if (memberId === project.owner_id) throw badRequest('The owner cannot be removed');
    if (!removeProjectMember(projectId, memberId)) throw notFound('Member not found');
    appendProjectActivity({ projectId, userId, action: 'member_removed', detail: { memberId } });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

projectsRouter.get('/:id/activity', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const { project } = requireProjectAccess(req.params['id'] as string, userId);
    const activity = listProjectActivity(project.id).map((entry) => {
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

