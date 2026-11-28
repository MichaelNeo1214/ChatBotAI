/**
 * Project context for a chat turn (Section 10.1).
 *
 * When a conversation belongs to a project, the turn carries the project's
 * custom instructions, its scoped memories and the names of its files. The
 * block is injected through the system prompt, so the persisted transcript
 * stays what the user typed.
 *
 * Nothing is injected unless the caller can still see the project: a member
 * removed mid-conversation stops receiving its context immediately.
 */

import { listProjectFilesDetailed } from '../../db/repositories/collaboration.ts';
import { listUserMemories, type UserMemoryRow } from '../../db/repositories/productivity.ts';
import { requireProjectAccess } from './access.ts';
import { isExpired } from '../memory/context.ts';

export const MAX_PROJECT_CONTEXT_CHARS = 6000;

export interface ProjectContextInput {
  projectId: string;
  userId: string;
  maxChars?: number;
}

/**
 * Renders the project block, or null when there is nothing to inject or the
 * caller no longer has access.
 */
export function buildProjectContext(input: ProjectContextInput): string | null {
  let access;
  try {
    access = requireProjectAccess(input.projectId, input.userId);
  } catch {
    return null;
  }

  const { project, role } = access;
  const lines: string[] = [];
  lines.push(`Project: ${project.name}`);
  if (project.description !== undefined && project.description !== null && project.description !== '') {
    lines.push(project.description);
  }
  lines.push(`Your role on this project: ${role}.`);

  const instructions = (project.custom_instructions ?? '').trim();
  if (instructions !== '') {
    lines.push('', 'Project instructions:', instructions);
  }

  const memories: UserMemoryRow[] = listUserMemories({
    userId: input.userId,
    projectId: project.id,
    approvalStatus: 'approved',
  }).filter((memory) => !isExpired(memory));

  if (memories.length > 0) {
    lines.push('', 'Project memories:');
    for (const memory of memories.slice(0, 20)) lines.push(`- ${memory.content}`);
  }

  const files = listProjectFilesDetailed(project.id, input.userId);
  if (files.length > 0) {
    lines.push('', 'Project files:');
    for (const file of files.slice(0, 20)) lines.push(`- ${file.original_filename} (${file.mime_type})`);
  }

  const text = lines.join('\n').trim();
  if (text === '') return null;

  const max = input.maxChars ?? MAX_PROJECT_CONTEXT_CHARS;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
