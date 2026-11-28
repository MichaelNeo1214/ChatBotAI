/**
 * Project and workspace RBAC (Section 10.3).
 *
 * Three roles, one rule each:
 *
 *   owner      everything, including deleting the project and changing members
 *   editor     add chats/files, edit content, run read-only views
 *   read_only  see chats, files and instructions; every mutation is a 403
 *
 * A project the caller cannot see answers 404, never 403: confirming that a
 * project id exists is itself a leak.
 */

import {
  getProjectMember,
  getProjectAnyState,
  type ProjectMemberRow,
  type ProjectRow,
} from '../../db/repositories/productivity.ts';
import { getWorkspace, getWorkspaceMember } from '../../db/repositories/collaboration.ts';
import { HttpError, notFound } from '../../middleware/errors.ts';

export type ProjectRole = 'owner' | 'editor' | 'read_only';

export interface ProjectAccess {
  project: ProjectRow;
  role: ProjectRole;
}

/** The caller's role on a project, or null when they cannot see it. */
export function projectRole(projectId: string, userId: string): ProjectRole | null {
  const project = getProjectAnyState(projectId, userId);
  if (!project) return null;
  if (project.owner_id === userId) return 'owner';
  const member: ProjectMemberRow | undefined = getProjectMember(projectId, userId);
  return member?.role ?? null;
}

export function canWrite(role: ProjectRole): boolean {
  return role === 'owner' || role === 'editor';
}

/** Resolves a readable project. Missing or foreign ids are a 404. */
export function requireProjectAccess(projectId: string, userId: string): ProjectAccess {
  const project = getProjectAnyState(projectId, userId);
  if (!project) throw notFound('Project not found');
  const role = projectRole(projectId, userId);
  if (role === null) throw notFound('Project not found');
  return { project, role };
}

/** A mutation: read_only members are refused with 403. */
export function requireProjectWrite(projectId: string, userId: string): ProjectAccess {
  const access = requireProjectAccess(projectId, userId);
  if (!canWrite(access.role)) {
    throw new HttpError(403, 'Your role on this project is read-only.', {
      code: 'project_read_only',
    });
  }
  return access;
}

/** Managing members and deleting the project belong to the owner alone. */
export function requireProjectOwner(projectId: string, userId: string): ProjectAccess {
  const access = requireProjectAccess(projectId, userId);
  if (access.role !== 'owner') {
    throw new HttpError(403, 'Only the project owner can do that.', { code: 'project_owner_only' });
  }
  return access;
}

/** A workspace the caller may read, by owner or membership. */
export function requireWorkspaceRole(
  workspaceId: string,
  userId: string,
  options: { write?: boolean; owner?: boolean } = {},
): ProjectRole {
  const workspace = getWorkspace(workspaceId, userId);
  if (!workspace) throw notFound('Workspace not found');
  const role: ProjectRole =
    workspace.owner_id === userId
      ? 'owner'
      : (getWorkspaceMember(workspaceId, userId)?.role ?? 'read_only');

  if (options.owner === true && role !== 'owner') {
    throw new HttpError(403, 'Only the workspace owner can do that.', { code: 'workspace_owner_only' });
  }
  if (options.write === true && !canWrite(role)) {
    throw new HttpError(403, 'Your role on this workspace is read-only.', { code: 'workspace_read_only' });
  }
  return role;
}
