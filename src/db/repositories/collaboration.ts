/**
 * Workspaces, project folders, collections, global-search history and the
 * project activity log (Sections 10, 15 and 19.2).
 *
 * Every query is scoped to the account that owns the row. Membership is the
 * one exception, and it is always an explicit join so a caller cannot read a
 * workspace or project they were not invited to.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export interface WorkspaceRow {
  id: string;
  owner_id: string;
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  custom_instructions?: string;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceMemberRow {
  workspace_id: string;
  user_id: string;
  role: 'owner' | 'editor' | 'read_only';
  invited_by?: string;
  joined_at: string;
}

export interface ProjectFolderRow {
  id: string;
  workspace_id?: string;
  user_id: string;
  name: string;
  position: number;
  created_at: string;
}

export interface CollectionRow {
  id: string;
  user_id: string;
  name: string;
  description?: string;
  kind: 'chat' | 'document' | 'mixed';
  created_at: string;
}

export interface CollectionItemRow {
  collection_id: string;
  item_id: string;
  item_type: 'conversation' | 'document' | 'file';
  added_at: string;
}

export interface SearchHistoryRow {
  id: string;
  user_id: string;
  query: string;
  scope: string;
  result_count: number;
  created_at: string;
}

export interface ProjectActivityRow {
  id: string;
  project_id: string;
  user_id?: string;
  action: string;
  detail: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export function createWorkspace(input: {
  ownerId: string;
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  customInstructions?: string;
  isDefault?: boolean;
}): WorkspaceRow {
  const id = randomUUID();
  // The first workspace an account creates becomes its default, so a project
  // created without an explicit workspace always has somewhere to live.
  const existing = db
    .prepare(`SELECT COUNT(*) AS c FROM workspaces WHERE owner_id = ?`)
    .get(input.ownerId) as unknown as { c: number };
  const isDefault = input.isDefault ?? Number(existing.c) === 0;

  db.prepare(
    `INSERT INTO workspaces
       (id, owner_id, name, description, icon, color, custom_instructions, is_default)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.ownerId,
    input.name,
    input.description ?? null,
    input.icon ?? null,
    input.color ?? null,
    input.customInstructions ?? null,
    isDefault ? 1 : 0,
  );
  db.prepare(
    `INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, invited_by)
     VALUES (?, ?, 'owner', ?)`,
  ).run(id, input.ownerId, input.ownerId);

  const row = getWorkspace(id, input.ownerId);
  if (!row) throw new Error(`Workspace ${id} vanished immediately after insert`);
  return row;
}

/** One workspace the caller owns or belongs to. */
export function getWorkspace(id: string, userId: string): WorkspaceRow | undefined {
  return db
    .prepare(
      `SELECT w.* FROM workspaces w
       LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
       WHERE w.id = ? AND (w.owner_id = ? OR wm.user_id IS NOT NULL)`,
    )
    .get(userId, id, userId) as unknown as WorkspaceRow | undefined;
}

export function listWorkspaces(userId: string): WorkspaceRow[] {
  return db
    .prepare(
      `SELECT DISTINCT w.* FROM workspaces w
       LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
       WHERE w.owner_id = ? OR wm.user_id IS NOT NULL
       ORDER BY w.is_default DESC, w.created_at ASC`,
    )
    .all(userId, userId) as unknown as WorkspaceRow[];
}

export function updateWorkspace(
  id: string,
  userId: string,
  fields: Partial<Pick<WorkspaceRow, 'name' | 'description' | 'icon' | 'color' | 'custom_instructions'>>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  return (
    db
      .prepare(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`)
      .run(...values).changes > 0
  );
}

export function deleteWorkspace(id: string, userId: string): boolean {
  return (
    db.prepare(`DELETE FROM workspaces WHERE id = ? AND owner_id = ?`).run(id, userId).changes > 0
  );
}

export function getWorkspaceMember(
  workspaceId: string,
  userId: string,
): WorkspaceMemberRow | undefined {
  return db
    .prepare(`SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?`)
    .get(workspaceId, userId) as unknown as WorkspaceMemberRow | undefined;
}

export function listWorkspaceMembers(workspaceId: string): WorkspaceMemberRow[] {
  return db
    .prepare(`SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY joined_at ASC`)
    .all(workspaceId) as unknown as WorkspaceMemberRow[];
}

export function addWorkspaceMember(input: {
  workspaceId: string;
  userId: string;
  role?: 'owner' | 'editor' | 'read_only';
  invitedBy?: string;
}): WorkspaceMemberRow {
  db.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, role, invited_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role`,
  ).run(input.workspaceId, input.userId, input.role ?? 'read_only', input.invitedBy ?? null);
  const row = getWorkspaceMember(input.workspaceId, input.userId);
  if (!row) throw new Error('Workspace member vanished immediately after insert');
  return row;
}

export function removeWorkspaceMember(workspaceId: string, userId: string): boolean {
  return (
    db
      .prepare(`DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND role <> 'owner'`)
      .run(workspaceId, userId).changes > 0
  );
}

/** Counts the dashboard shows for one workspace. */
export function workspaceSummary(workspaceId: string): {
  projects: number;
  conversations: number;
  files: number;
  members: number;
} {
  const projects = db
    .prepare(`SELECT COUNT(*) AS c FROM projects WHERE workspace_id = ? AND is_archived = 0`)
    .get(workspaceId) as unknown as { c: number };
  const conversations = db
    .prepare(
      `SELECT COUNT(*) AS c FROM conversations
       WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)
         AND deleted_at IS NULL AND is_temporary = 0`,
    )
    .get(workspaceId) as unknown as { c: number };
  const files = db
    .prepare(
      `SELECT COUNT(*) AS c FROM project_files
       WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)`,
    )
    .get(workspaceId) as unknown as { c: number };
  const members = db
    .prepare(`SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ?`)
    .get(workspaceId) as unknown as { c: number };
  return {
    projects: Number(projects.c),
    conversations: Number(conversations.c),
    files: Number(files.c),
    members: Number(members.c),
  };
}

// ---------------------------------------------------------------------------
// Project folders
// ---------------------------------------------------------------------------

export function createProjectFolder(input: {
  userId: string;
  name: string;
  workspaceId?: string;
  position?: number;
}): ProjectFolderRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO project_folders (id, workspace_id, user_id, name, position)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.workspaceId ?? null, input.userId, input.name, input.position ?? 0);
  const row = db
    .prepare(`SELECT * FROM project_folders WHERE id = ?`)
    .get(id) as unknown as ProjectFolderRow | undefined;
  if (!row) throw new Error('Project folder vanished immediately after insert');
  return row;
}

export function listProjectFolders(userId: string, workspaceId?: string): ProjectFolderRow[] {
  if (workspaceId !== undefined) {
    return db
      .prepare(
        `SELECT * FROM project_folders WHERE user_id = ? AND workspace_id = ?
         ORDER BY position ASC, created_at ASC`,
      )
      .all(userId, workspaceId) as unknown as ProjectFolderRow[];
  }
  return db
    .prepare(`SELECT * FROM project_folders WHERE user_id = ? ORDER BY position ASC, created_at ASC`)
    .all(userId) as unknown as ProjectFolderRow[];
}

export function renameProjectFolder(id: string, userId: string, name: string): boolean {
  return (
    db
      .prepare(`UPDATE project_folders SET name = ? WHERE id = ? AND user_id = ?`)
      .run(name, id, userId).changes > 0
  );
}

export function deleteProjectFolder(id: string, userId: string): boolean {
  return (
    db.prepare(`DELETE FROM project_folders WHERE id = ? AND user_id = ?`).run(id, userId).changes >
    0
  );
}

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------

export function createCollection(input: {
  userId: string;
  name: string;
  description?: string;
  kind?: 'chat' | 'document' | 'mixed';
}): CollectionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO collections (id, user_id, name, description, kind) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.name, input.description ?? null, input.kind ?? 'chat');
  const row = getCollection(id, input.userId);
  if (!row) throw new Error('Collection vanished immediately after insert');
  return row;
}

export function getCollection(id: string, userId: string): CollectionRow | undefined {
  return db
    .prepare(`SELECT * FROM collections WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as CollectionRow | undefined;
}

export function listCollections(userId: string): CollectionRow[] {
  return db
    .prepare(`SELECT * FROM collections WHERE user_id = ? ORDER BY created_at DESC`)
    .all(userId) as unknown as CollectionRow[];
}

/** Renames a collection or changes its description/kind. */
export function updateCollection(
  id: string,
  userId: string,
  fields: Partial<Pick<CollectionRow, 'name' | 'description' | 'kind'>>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id, userId);
  return (
    db.prepare(`UPDATE collections SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...values)
      .changes > 0
  );
}

/**
 * The title of a collection item, or undefined when the caller does not own it.
 *
 * Membership is checked on write and on read: a collection cannot be used to
 * read a conversation, file or canvas document belonging to someone else.
 */
export function collectionItemDetail(
  itemId: string,
  itemType: CollectionItemRow['item_type'],
  userId: string,
): { title: string; subtitle: string } | undefined {
  if (itemType === 'conversation') {
    const row = db
      .prepare(
        `SELECT title, model_id FROM conversations
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .get(itemId, userId) as unknown as { title: string; model_id?: string } | undefined;
    return row === undefined ? undefined : { title: row.title, subtitle: row.model_id ?? 'conversation' };
  }
  if (itemType === 'file') {
    const row = db
      .prepare(`SELECT original_filename, mime_type FROM uploaded_files WHERE id = ? AND user_id = ?`)
      .get(itemId, userId) as unknown as { original_filename: string; mime_type: string } | undefined;
    return row === undefined
      ? undefined
      : { title: row.original_filename, subtitle: row.mime_type };
  }
  const row = db
    .prepare(`SELECT title, mode FROM canvas_documents WHERE id = ? AND user_id = ?`)
    .get(itemId, userId) as unknown as { title: string; mode: string } | undefined;
  return row === undefined ? undefined : { title: row.title, subtitle: `canvas · ${row.mode}` };
}

export function deleteCollection(id: string, userId: string): boolean {
  return (
    db.prepare(`DELETE FROM collections WHERE id = ? AND user_id = ?`).run(id, userId).changes > 0
  );
}

export function addCollectionItem(input: {
  collectionId: string;
  itemId: string;
  itemType?: CollectionItemRow['item_type'];
}): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO collection_items (collection_id, item_id, item_type) VALUES (?, ?, ?)`,
    )
    .run(input.collectionId, input.itemId, input.itemType ?? 'conversation');
  return Number(result.changes) > 0;
}

export function removeCollectionItem(input: {
  collectionId: string;
  itemId: string;
  itemType?: CollectionItemRow['item_type'];
}): boolean {
  return (
    db
      .prepare(
        `DELETE FROM collection_items WHERE collection_id = ? AND item_id = ? AND item_type = ?`,
      )
      .run(input.collectionId, input.itemId, input.itemType ?? 'conversation').changes > 0
  );
}

export function listCollectionItems(collectionId: string): CollectionItemRow[] {
  return db
    .prepare(`SELECT * FROM collection_items WHERE collection_id = ? ORDER BY added_at DESC`)
    .all(collectionId) as unknown as CollectionItemRow[];
}

// ---------------------------------------------------------------------------
// Global-search history
// ---------------------------------------------------------------------------

const MAX_HISTORY_PER_USER = 50;

export function recordSearch(input: {
  userId: string;
  query: string;
  scope?: string;
  resultCount?: number;
}): SearchHistoryRow {
  // Re-running the same query moves it to the top instead of duplicating it.
  db.prepare(`DELETE FROM search_history WHERE user_id = ? AND query = ? AND scope = ?`).run(
    input.userId,
    input.query,
    input.scope ?? 'all',
  );
  const id = randomUUID();
  db.prepare(
    `INSERT INTO search_history (id, user_id, query, scope, result_count) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.query, input.scope ?? 'all', input.resultCount ?? 0);

  db.prepare(
    `DELETE FROM search_history WHERE user_id = ? AND id NOT IN (
       SELECT id FROM search_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?
     )`,
  ).run(input.userId, input.userId, MAX_HISTORY_PER_USER);

  const row = db
    .prepare(`SELECT * FROM search_history WHERE id = ?`)
    .get(id) as unknown as SearchHistoryRow | undefined;
  if (!row) throw new Error('Search history entry vanished immediately after insert');
  return row;
}

export function listSearchHistory(userId: string, limit = 20): SearchHistoryRow[] {
  return db
    .prepare(`SELECT * FROM search_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(userId, limit) as unknown as SearchHistoryRow[];
}

export function deleteSearchHistoryEntry(id: string, userId: string): boolean {
  return (
    db.prepare(`DELETE FROM search_history WHERE id = ? AND user_id = ?`).run(id, userId).changes > 0
  );
}

export function clearSearchHistory(userId: string): number {
  return Number(db.prepare(`DELETE FROM search_history WHERE user_id = ?`).run(userId).changes);
}

// ---------------------------------------------------------------------------
// Project activity log
// ---------------------------------------------------------------------------

export function appendProjectActivity(input: {
  projectId: string;
  userId?: string;
  action: string;
  detail?: Record<string, unknown>;
}): ProjectActivityRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO project_activity_logs (id, project_id, user_id, action, detail)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.projectId, input.userId ?? null, input.action, JSON.stringify(input.detail ?? {}));
  const row = db
    .prepare(`SELECT * FROM project_activity_logs WHERE id = ?`)
    .get(id) as unknown as ProjectActivityRow | undefined;
  if (!row) throw new Error('Project activity vanished immediately after insert');
  return row;
}

export interface WorkspaceActivityRow extends ProjectActivityRow {
  project_name: string;
}

/** Recent project activity across every project in one workspace. */
export function listWorkspaceActivity(workspaceId: string, limit = 100): WorkspaceActivityRow[] {
  return db
    .prepare(
      `SELECT pal.*, p.name AS project_name
       FROM project_activity_logs pal
       JOIN projects p ON p.id = pal.project_id
       WHERE p.workspace_id = ?
       ORDER BY pal.created_at DESC LIMIT ?`,
    )
    .all(workspaceId, limit) as unknown as WorkspaceActivityRow[];
}

export function listProjectActivity(projectId: string, limit = 100): ProjectActivityRow[] {
  return db
    .prepare(
      `SELECT * FROM project_activity_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(projectId, limit) as unknown as ProjectActivityRow[];
}

// ---------------------------------------------------------------------------
// Project views used by the routes
// ---------------------------------------------------------------------------

export interface ProjectChatRow {
  id: string;
  title: string;
  updated_at: string;
  model_id?: string;
  is_pinned: number;
  is_archived: number;
  tags: string;
}

/** Conversations inside one project, newest first. Temporary chats excluded. */
export function listProjectConversations(projectId: string): ProjectChatRow[] {
  return db
    .prepare(
      `SELECT id, title, updated_at, model_id, is_pinned, is_archived, tags
       FROM conversations
       WHERE project_id = ? AND deleted_at IS NULL AND is_temporary = 0
       ORDER BY is_pinned DESC, updated_at DESC`,
    )
    .all(projectId) as unknown as ProjectChatRow[];
}

export interface ProjectFileRow {
  file_id: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  parse_status: string;
  tags: string;
  added_by: string;
  created_at: string;
  is_owner: number;
}

/** Files attached to a project, joined with the upload they point at. */
export function listProjectFilesDetailed(projectId: string, userId: string): ProjectFileRow[] {
  return db
    .prepare(
      `SELECT pf.file_id, uf.original_filename, uf.mime_type, uf.size_bytes, uf.parse_status,
              uf.tags, pf.added_by, pf.created_at,
              CASE WHEN uf.user_id = ? THEN 1 ELSE 0 END AS is_owner
       FROM project_files pf
       JOIN uploaded_files uf ON uf.id = pf.file_id
       WHERE pf.project_id = ?
       ORDER BY pf.created_at DESC`,
    )
    .all(userId, projectId) as unknown as ProjectFileRow[];
}

export interface MemberDetailRow {
  user_id: string;
  email: string;
  name: string;
  role: 'owner' | 'editor' | 'read_only';
  joined_at: string;
}

/** Project members with the account details the UI shows. */
export function listProjectMembersDetailed(projectId: string): MemberDetailRow[] {
  return db
    .prepare(
      `SELECT pm.user_id, u.email, u.name, pm.role, pm.joined_at
       FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ?
       ORDER BY CASE pm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, pm.joined_at ASC`,
    )
    .all(projectId) as unknown as MemberDetailRow[];
}

/** Workspace members with the account details the UI shows. */
export function listWorkspaceMembersDetailed(workspaceId: string): MemberDetailRow[] {
  return db
    .prepare(
      `SELECT wm.user_id, u.email, u.name, wm.role, wm.joined_at
       FROM workspace_members wm JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = ?
       ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, wm.joined_at ASC`,
    )
    .all(workspaceId) as unknown as MemberDetailRow[];
}

/** Projects the user can see, optionally filtered by text, folder or archive. */
export function listVisibleProjects(input: {
  userId: string;
  workspaceId?: string;
  folderId?: string;
  search?: string;
  includeArchived?: boolean;
  favoritesOnly?: boolean;
  sort?: 'newest' | 'oldest' | 'alphabetical' | 'updated';
}): Array<Record<string, unknown>> {
  const params: SQLInputValue[] = [input.userId, input.userId];
  let sql = `
    SELECT DISTINCT p.*, pm.role AS member_role,
      (SELECT COUNT(*) FROM conversations c
        WHERE c.project_id = p.id AND c.deleted_at IS NULL AND c.is_temporary = 0) AS conversation_count,
      (SELECT COUNT(*) FROM project_files pf WHERE pf.project_id = p.id) AS file_count
    FROM projects p
    LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
    WHERE (p.owner_id = ? OR pm.user_id IS NOT NULL)`;

  if (!input.includeArchived) sql += ` AND p.is_archived = 0`;
  if (input.favoritesOnly) sql += ` AND p.is_favorite = 1`;
  if (input.workspaceId !== undefined) {
    sql += ` AND p.workspace_id = ?`;
    params.push(input.workspaceId);
  }
  if (input.folderId !== undefined) {
    sql += ` AND p.folder_id = ?`;
    params.push(input.folderId);
  }
  if (input.search !== undefined && input.search !== '') {
    sql += ` AND (LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.description, '')) LIKE ?)`;
    const like = `%${input.search.trim().toLowerCase()}%`;
    params.push(like, like);
  }
  switch (input.sort) {
    case 'oldest':
      sql += ` ORDER BY p.created_at ASC`;
      break;
    case 'alphabetical':
      sql += ` ORDER BY p.name COLLATE NOCASE ASC`;
      break;
    case 'updated':
      // A pre-migration row has an empty updated_at, so it falls back to the
      // creation time instead of sorting last for no reason.
      sql += ` ORDER BY COALESCE(NULLIF(p.updated_at, ''), p.created_at) DESC`;
      break;
    default:
      sql += ` ORDER BY p.is_favorite DESC, p.created_at DESC`;
  }
  return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
}
