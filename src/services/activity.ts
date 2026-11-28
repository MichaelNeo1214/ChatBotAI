/**
 * Activity Center recorder (Section 19.2).
 *
 * Completion hooks call this after their real work succeeded. Recording is a
 * side effect of the feature, never a condition for it: an anonymous caller
 * (no account row) records nothing, and a storage failure is swallowed so it
 * can never turn a successful image, upload or task into an error response.
 */

import {
  createActivityEvent,
  type ActivityEventRow,
  type ActivityStatus,
} from '../db/repositories/activity.ts';

export interface RecordActivityInput {
  userId: string | undefined;
  type: string;
  title: string;
  status?: ActivityStatus;
  entityType?: string;
  entityId?: string;
  conversationId?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

export function recordActivity(input: RecordActivityInput): ActivityEventRow | undefined {
  if (input.userId === undefined || input.userId === '') return undefined;
  try {
    return createActivityEvent({
      userId: input.userId,
      type: input.type,
      title: input.title,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.entityType !== undefined ? { entityType: input.entityType } : {}),
      ...(input.entityId !== undefined ? { entityId: input.entityId } : {}),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.actionUrl !== undefined ? { actionUrl: input.actionUrl } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  } catch {
    return undefined;
  }
}
