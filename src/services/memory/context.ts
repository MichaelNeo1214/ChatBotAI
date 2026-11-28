/**
 * Memory gating, prompt injection and candidate recording (Section 8).
 *
 * The rules, in one place so the chat route cannot get them subtly wrong:
 *
 * - A signed-out caller never reads or writes memory.
 * - `user_settings.memory_enabled = 0` disables both directions globally.
 * - `conversations.memory_enabled = 0` disables both directions for one thread.
 * - A Temporary Chat is isolated unless the session explicitly opts in with
 *   `allowTemporaryMemory` (or the account set `temporary_chat_memory_read`).
 * - Only approved, non-expired memories are injected.
 *
 * Deleting a conversation never reaches this module's data: memories live in
 * `user_memories`, keyed by user, and only `source_conversation_id` points at
 * the chat — that column is `ON DELETE SET NULL`, not cascade.
 */

import {
  createUserMemory,
  listUserMemories,
  type UserMemoryRow,
} from '../../db/repositories/productivity.ts';
import type { UserSettingsRow } from '../../db/repositories/users.ts';
import { extractMemoryCandidates, isDuplicate } from './extract.ts';

export type MemoryGateReason =
  | 'signed_out'
  | 'global_off'
  | 'conversation_off'
  | 'temporary_isolated'
  | 'enabled';

export interface MemoryGateInput {
  userId?: string;
  settings?: UserSettingsRow;
  isTemporary?: boolean;
  /** `conversations.memory_enabled` — 1/0 or undefined for a thread created now. */
  conversationMemoryEnabled?: number;
  /** Explicit "Use personal memory" switch for this temporary session. */
  allowTemporaryMemory?: boolean;
}

export interface MemoryGate {
  allowed: boolean;
  reason: MemoryGateReason;
}

/** Decides whether this turn may read and write memories. */
export function memoryGate(input: MemoryGateInput): MemoryGate {
  if (input.userId === undefined || input.userId === '') {
    return { allowed: false, reason: 'signed_out' };
  }
  if (input.settings !== undefined && input.settings.memory_enabled === 0) {
    return { allowed: false, reason: 'global_off' };
  }
  if (input.conversationMemoryEnabled === 0) {
    return { allowed: false, reason: 'conversation_off' };
  }
  if (input.isTemporary === true) {
    const optedIn =
      input.allowTemporaryMemory === true ||
      (input.settings !== undefined && input.settings.temporary_chat_memory_read === 1);
    if (!optedIn) return { allowed: false, reason: 'temporary_isolated' };
  }
  return { allowed: true, reason: 'enabled' };
}

/** True when the memory's expiry has already passed. */
export function isExpired(memory: Pick<UserMemoryRow, 'expires_at'>, now = new Date()): boolean {
  const value = memory.expires_at;
  if (value === undefined || value === null || value === '') return false;
  const stamp = Date.parse(String(value).replace(' ', 'T'));
  if (Number.isNaN(stamp)) return false;
  return stamp <= now.getTime();
}

/** Approved, non-expired memories, newest first. */
export function activeMemories(userId: string, limit = 60): UserMemoryRow[] {
  return listUserMemories({ userId, approvalStatus: 'approved' })
    .filter((memory) => !isExpired(memory))
    .slice(0, limit);
}

/** The subset the UI may show in a "Used memory" badge. */
export function memoryBadge(memories: UserMemoryRow[]): Array<{
  id: string;
  category: string;
  content: string;
}> {
  return memories.map((memory) => ({
    id: memory.id,
    category: memory.category,
    content: memory.content,
  }));
}

/**
 * Builds the system prompt from personalization settings and approved memory.
 *
 * Returns null when there is nothing to say, so a plain chat keeps its exact
 * previous request shape (no empty system message on every turn).
 */
export function buildSystemPrompt(input: {
  settings?: UserSettingsRow;
  memories: readonly UserMemoryRow[];
  userName?: string;
}): string | null {
  const parts: string[] = [];
  const settings = input.settings;

  if (settings !== undefined) {
    const personal: string[] = [];
    // Every column below is nullable in an older row, so a plain `!== undefined`
    // check is not enough — null would be stringified into the prompt.
    const text = (value: unknown): string =>
      typeof value === 'string' && value.trim() !== '' ? value.trim() : '';

    const displayName = text(settings.profile_display_name) || text(input.userName);
    if (displayName !== '') personal.push(`- The user's name is ${displayName}.`);
    if (text(settings.profile_occupation) !== '') {
      personal.push(`- Occupation: ${text(settings.profile_occupation)}.`);
    }
    if (text(settings.profile_location) !== '') {
      personal.push(`- Location: ${text(settings.profile_location)}.`);
    }
    if (text(settings.profile_about) !== '') {
      personal.push(`- About: ${text(settings.profile_about)}.`);
    }

    const preferences: string[] = [];
    const language = text(settings.preferred_language) || text(settings.response_language);
    if (language !== '' && language !== 'auto') {
      preferences.push(`- Reply in ${language === 'en' ? 'English' : language}.`);
    }
    if (text(settings.response_length) !== '' && settings.response_length !== 'balanced') {
      preferences.push(`- Response length: ${settings.response_length}.`);
    }
    if (text(settings.response_style) !== '' && settings.response_style !== 'balanced') {
      preferences.push(`- Response style: ${settings.response_style}.`);
    }
    if (text(settings.tone) !== '' && settings.tone !== 'neutral') {
      preferences.push(`- Tone: ${settings.tone}.`);
    }
    if (text(settings.coding_language) !== '' && settings.coding_language !== 'auto') {
      preferences.push(`- Code examples in ${settings.coding_language}.`);
    }
    if (text(settings.formatting) !== '' && settings.formatting !== 'markdown') {
      preferences.push(
        settings.formatting === 'plain'
          ? '- Plain text only, no Markdown syntax.'
          : '- Prefer short bullet lists over paragraphs.',
      );
    }

    if (personal.length > 0) parts.push(`## User profile\n${personal.join('\n')}`);
    if (preferences.length > 0) parts.push(`## Response preferences\n${preferences.join('\n')}`);

    const instructions = text(settings.custom_instructions) || text(settings.custom_system_instruction);
    if (instructions !== '') {
      parts.push(`## Custom instructions\n${instructions.slice(0, 4000)}`);
    }
  }

  if (input.memories.length > 0) {
    const lines = input.memories.map(
      (memory) => `- [${memory.category}] ${memory.content}`,
    );
    parts.push(
      '## What you remember about this user\n' +
        lines.join('\n') +
        '\nUse these only when they make an answer more relevant; never recite them unprompted.',
    );
  }

  return parts.length === 0 ? null : parts.join('\n\n');
}

/**
 * Stores auto-detected candidates as pending memories.
 *
 * Only called when the gate allowed memory, so a Temporary Chat or a
 * memory-disabled thread writes nothing. Existing pending or approved memories
 * that say the same thing are skipped instead of duplicated.
 */
export function recordCandidates(input: {
  userId: string;
  conversationId?: string;
  text: string;
  now?: Date;
}): UserMemoryRow[] {
  const candidates = extractMemoryCandidates(input.text);
  if (candidates.length === 0) return [];

  const existing = listUserMemories({ userId: input.userId });
  const created: UserMemoryRow[] = [];

  for (const candidate of candidates) {
    const duplicate = existing.some(
      (memory) =>
        memory.category === candidate.category && isDuplicate(memory.content, candidate.content),
    );
    if (duplicate) continue;
    const row = createUserMemory({
      userId: input.userId,
      category: candidate.category,
      content: candidate.content,
      ...(input.conversationId !== undefined
        ? { sourceConversationId: input.conversationId }
        : {}),
      approvalStatus: 'pending',
    });
    existing.push(row);
    created.push(row);
  }

  return created;
}
