/**
 * The backend Tool Registry (Sections 14.1 and 14.2).
 *
 * One definition per tool the composer's `+` menu can offer. A tool is only
 * advertised when three things agree:
 *
 *   1. the deployment's feature flag is on;
 *   2. the active model has the capability the tool needs (tools / vision);
 *   3. the tool is implemented either here (`mode: 'server'`) or by a dedicated
 *      route the browser calls (`mode: 'client'`), so no entry is decorative.
 *
 * `requiresApproval` marks external or high-impact work. The agent engine
 * pauses before such a step and waits for `POST /api/agents/:runId/approve`.
 */

import { config } from '../../config.ts';

export const TOOL_KEYS = [
  'web_search',
  'deep_research',
  'image_generation',
  'image_understanding',
  'file_analysis',
  'data_analysis',
  'code_interpreter',
  'voice',
  'canvas',
  'url_reader',
  'summarizer',
  'translator',
  'calculator',
  'mermaid',
  'diagram',
  'presentation',
  'document',
  'spreadsheet',
] as const;

export type ToolKey = (typeof TOOL_KEYS)[number];

export type ToolCategory = 'search' | 'media' | 'analysis' | 'productivity' | 'utility' | 'code';

export interface ToolDefinition {
  key: ToolKey;
  name: string;
  description: string;
  category: ToolCategory;
  /** `server` runs in executeTool; `client` has its own dedicated route. */
  mode: 'server' | 'client';
  endpoint?: string;
  /** Feature flag that must be on, when the deployment can disable the tool. */
  featureFlag?: 'imageGeneration' | 'webSearch' | 'voiceMode' | 'codeInterpreter';
  /** Model capability the tool needs, when any. */
  requiresCapability?: 'vision' | 'tools';
  /** External or high-impact: the agent engine pauses for a human first. */
  requiresApproval: boolean;
  /** One-line hint shown under the tool name in the palette. */
  hint: string;
}

export const TOOL_REGISTRY: readonly ToolDefinition[] = [
  {
    key: 'web_search',
    name: 'Web Search',
    description: 'Search the public web and cite the sources used.',
    category: 'search',
    mode: 'server',
    featureFlag: 'webSearch',
    requiresApproval: true,
    hint: 'External network request',
  },
  {
    key: 'deep_research',
    name: 'Deep Research',
    description: 'Plan, search, read pages and write a cited report.',
    category: 'search',
    mode: 'client',
    endpoint: '/api/research',
    featureFlag: 'webSearch',
    requiresApproval: true,
    hint: 'External network request',
  },
  {
    key: 'image_generation',
    name: 'Image Generation',
    description: 'Create an image from a prompt.',
    category: 'media',
    mode: 'client',
    endpoint: '/api/images/generate',
    featureFlag: 'imageGeneration',
    requiresApproval: false,
    hint: 'Uses the image model',
  },
  {
    key: 'image_understanding',
    name: 'Image Understanding',
    description: 'Analyse an attached image and cite regions.',
    category: 'media',
    mode: 'client',
    endpoint: '/api/chat',
    requiresCapability: 'vision',
    requiresApproval: false,
    hint: 'Needs a vision model',
  },
  {
    key: 'file_analysis',
    name: 'File Analysis',
    description: 'Read an uploaded or pasted document and report its structure.',
    category: 'analysis',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'data_analysis',
    name: 'Data Analysis',
    description: 'Profile, clean, aggregate and chart CSV or XLSX data.',
    category: 'analysis',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'code_interpreter',
    name: 'Code Interpreter',
    description: 'Run Python inside an isolated sandbox with time and resource limits.',
    category: 'code',
    mode: 'server',
    featureFlag: 'codeInterpreter',
    requiresApproval: true,
    hint: 'Isolated process, approval required',
  },
  {
    key: 'voice',
    name: 'Voice',
    description: 'Transcribe speech and read replies aloud.',
    category: 'media',
    mode: 'client',
    endpoint: '/api/voice/transcribe',
    featureFlag: 'voiceMode',
    requiresApproval: false,
    hint: 'Uses the voice model or browser speech',
  },
  {
    key: 'canvas',
    name: 'Canvas',
    description: 'Open a long answer in the document editor.',
    category: 'productivity',
    mode: 'client',
    endpoint: '/api/canvas',
    requiresApproval: false,
    hint: 'Document editor',
  },
  {
    key: 'url_reader',
    name: 'URL Reader',
    description: 'Fetch one public page and extract its readable text.',
    category: 'search',
    mode: 'server',
    featureFlag: 'webSearch',
    requiresApproval: true,
    hint: 'External network request',
  },
  {
    key: 'summarizer',
    name: 'Summarizer',
    description: 'Condense a passage into its most informative sentences.',
    category: 'utility',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'translator',
    name: 'Translator',
    description: 'Translate a passage between languages.',
    category: 'utility',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'calculator',
    name: 'Calculator',
    description: 'Evaluate arithmetic safely, without eval.',
    category: 'utility',
    mode: 'server',
    requiresApproval: false,
    hint: 'Deterministic, no model',
  },
  {
    key: 'mermaid',
    name: 'Mermaid Generator',
    description: 'Turn a process into a Mermaid diagram definition.',
    category: 'productivity',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'diagram',
    name: 'Diagram Generator',
    description: 'Build a flowchart with nodes and edges.',
    category: 'productivity',
    mode: 'server',
    requiresApproval: false,
    hint: 'Runs locally',
  },
  {
    key: 'presentation',
    name: 'Presentation Generator',
    description: 'Build a slide deck and export it as PPTX.',
    category: 'productivity',
    mode: 'server',
    requiresApproval: false,
    hint: 'Exports PPTX',
  },
  {
    key: 'document',
    name: 'Document Generator',
    description: 'Build a document and export it as DOCX, PDF or Markdown.',
    category: 'productivity',
    mode: 'server',
    requiresApproval: false,
    hint: 'Exports DOCX / PDF / MD',
  },
  {
    key: 'spreadsheet',
    name: 'Spreadsheet Generator',
    description: 'Build a spreadsheet and export it as XLSX or CSV.',
    category: 'productivity',
    mode: 'server',
    requiresApproval: false,
    hint: 'Exports XLSX / CSV',
  },
];

const BY_KEY = new Map<string, ToolDefinition>(TOOL_REGISTRY.map((tool) => [tool.key, tool]));

export function getToolDefinition(key: string): ToolDefinition | undefined {
  return BY_KEY.get(key);
}

export function isToolKey(key: string): key is ToolKey {
  return BY_KEY.has(key);
}

export interface AvailabilityInput {
  /** Capabilities of the active model, e.g. ['tools', 'vision', 'streaming']. */
  capabilities?: readonly string[];
}

export interface ToolAvailability {
  available: boolean;
  reason?: 'feature_disabled' | 'model_unsupported';
}

/** Whether this tool can be offered to a caller right now. */
export function toolAvailability(
  tool: ToolDefinition,
  input: AvailabilityInput = {},
): ToolAvailability {
  if (tool.featureFlag !== undefined && config.featureFlags[tool.featureFlag] === false) {
    return { available: false, reason: 'feature_disabled' };
  }
  if (
    tool.requiresCapability !== undefined &&
    input.capabilities !== undefined &&
    !input.capabilities.includes(tool.requiresCapability)
  ) {
    return { available: false, reason: 'model_unsupported' };
  }
  return { available: true };
}

export interface PublicTool extends ToolDefinition {
  available: boolean;
  reason?: ToolAvailability['reason'];
}

/** The palette payload: every tool with its availability, in registry order. */
export function publicToolList(input: AvailabilityInput = {}): PublicTool[] {
  return TOOL_REGISTRY.map((tool) => {
    const availability = toolAvailability(tool, input);
    return {
      ...tool,
      available: availability.available,
      ...(availability.reason !== undefined ? { reason: availability.reason } : {}),
    };
  });
}

/** Narrows a caller-supplied list to tools that exist and are available. */
export function filterAllowedTools(
  keys: readonly string[],
  input: AvailabilityInput = {},
): { allowed: ToolKey[]; refused: Array<{ key: string; reason: string }> } {
  const allowed: ToolKey[] = [];
  const refused: Array<{ key: string; reason: string }> = [];

  for (const key of keys) {
    const tool = getToolDefinition(key);
    if (tool === undefined) {
      refused.push({ key, reason: 'unknown_tool' });
      continue;
    }
    const availability = toolAvailability(tool, input);
    if (!availability.available) {
      refused.push({ key, reason: availability.reason ?? 'unavailable' });
      continue;
    }
    if (!allowed.includes(tool.key)) allowed.push(tool.key);
  }
  return { allowed, refused };
}
