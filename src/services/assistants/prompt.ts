/**
 * Assistant prompt construction (Sections 9.1 and 9.4).
 *
 * A conversation with `assistant_id` set carries that assistant's instructions,
 * response style, enabled tools and knowledge-base file names into every turn.
 * The block is injected through the system prompt, so the stored transcript
 * stays exactly what the user typed.
 *
 * Visibility is re-checked on every turn: a private assistant that stopped
 * being readable stops shaping the conversation immediately.
 */

import {
  enabledToolKeys,
  getAssistantForUser,
  knowledgeBaseFiles,
  ownedKnowledgeBaseIds,
  parseJsonArray,
  parseJsonObject,
  type AssistantRow,
} from '../../db/repositories/assistants.ts';
import { TOOL_REGISTRY, toolAvailability } from '../tools/registry.ts';

export const MAX_ASSISTANT_PROMPT_CHARS = 5000;

export interface AssistantContext {
  assistant: AssistantRow;
  prompt: string;
  allowedTools: string[];
  greeting: string | null;
  starters: string[];
  knowledgeBaseIds: string[];
  knowledgeFiles: string[];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Builds the assistant block, or null when the caller cannot read it. */
export function resolveAssistantContext(
  assistantId: string,
  userId: string,
): AssistantContext | null {
  const assistant = getAssistantForUser(assistantId, userId);
  if (assistant === undefined) return null;

  const behaviour = parseJsonObject(assistant.behavior_config);
  const requestedBases = Array.isArray(behaviour['knowledgeBaseIds'])
    ? (behaviour['knowledgeBaseIds'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
    : [];
  const knowledgeBaseIds = ownedKnowledgeBaseIds(userId, requestedBases);
  const files = knowledgeBaseFiles(knowledgeBaseIds).map((file) => file.original_filename);

  const enabled = enabledToolKeys(assistant.id);
  const allowedTools =
    enabled === undefined
      ? TOOL_REGISTRY.filter((tool) => toolAvailability(tool).available).map((tool) => tool.key)
      : enabled.filter((key) => {
          const definition = TOOL_REGISTRY.find((tool) => tool.key === key);
          return definition !== undefined && toolAvailability(definition).available;
        });

  const lines: string[] = [`## Assistant: ${assistant.name}`];
  if (text(assistant.description) !== '') lines.push(text(assistant.description));

  const instructions = text(assistant.system_instruction);
  if (instructions !== '') lines.push('', 'Instructions:', instructions.slice(0, 4000));

  const style = text(assistant.response_style);
  if (style !== '' && style !== 'balanced') lines.push('', `Response style: ${style}.`);

  const behaviourPrompt = text(behaviour['customBehavior'] ?? behaviour['behavior']);
  if (behaviourPrompt !== '') lines.push('', `Behaviour: ${behaviourPrompt.slice(0, 1500)}`);

  if (allowedTools.length > 0) {
    lines.push('', `You may use only these tools: ${allowedTools.join(', ')}.`);
  } else {
    lines.push('', 'You have no tools enabled for this conversation; answer from your own knowledge.');
  }

  if (files.length > 0) {
    lines.push('', `Knowledge base files available: ${files.slice(0, 20).join(', ')}.`);
  }

  const prompt = lines.join('\n').trim().slice(0, MAX_ASSISTANT_PROMPT_CHARS);
  const starters = parseJsonArray(assistant.conversation_starters).filter(
    (entry): entry is string => typeof entry === 'string',
  );

  return {
    assistant,
    prompt,
    allowedTools,
    greeting: text(assistant.greeting_message) === '' ? null : text(assistant.greeting_message),
    starters,
    knowledgeBaseIds,
    knowledgeFiles: files,
  };
}
