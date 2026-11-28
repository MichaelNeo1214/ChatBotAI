/**
 * Multi-step AI agent engine (Sections 9.4 and 23.3).
 *
 * The engine is deliberately boring and inspectable:
 *
 *   1. plan      decompose the goal into an ordered list of tool steps
 *   2. gate      intersect the requested tools with the assistant's switches
 *                and the deployment's Tool Registry availability
 *   3. execute   one step at a time, retrying a failed tool once
 *   4. pause     a step marked high-impact waits for a human decision
 *   5. budget    maxSteps caps the plan; the token budget caps what is stored
 *   6. cancel    the run status is re-read from the database before each step
 *
 * Planning is deterministic on purpose. A plan produced by the local planner is
 * reproducible, needs no extra model call, and cannot be talked into an
 * unlisted tool by text inside the goal.
 */

import {
  appendAgentStep,
  createAgentRun,
  getAgentRun,
  getAgentStep,
  isAgentRunCancelled,
  listAgentSteps,
  pendingApprovalSteps,
  updateAgentRun,
  updateAgentStep,
  type AgentRunRow,
  type AgentStepRow,
  type PlannedStep,
} from '../../db/repositories/agents.ts';
import { enabledToolKeys, getAssistantRaw, parseJsonObject } from '../../db/repositories/assistants.ts';
import { executeTool } from '../tools/execute.ts';
import { filterAllowedTools, getToolDefinition, toolAvailability, type ToolKey } from '../tools/registry.ts';

export const MAX_AGENT_STEPS = 12;
export const DEFAULT_AGENT_STEPS = 6;
export const DEFAULT_STEP_TIMEOUT_MS = 8_000;
/** Stored step output is capped so one huge tool result cannot bloat the row. */
export const MAX_STORED_OUTPUT_CHARS = 16_000;

export interface AgentEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface StartAgentInput {
  userId: string;
  goal: string;
  tools?: string[];
  assistantId?: string;
  conversationId?: string;
  maxSteps?: number;
  maxTokens?: number;
  /** Skip every approval gate. Only a caller that already approved may set it. */
  autoApprove?: boolean;
  stepTimeoutMs?: number;
  capabilities?: string[];
}

interface ToolHint {
  keys: ToolKey[];
  reason: string;
}

const KEYWORD_TOOLS: ReadonlyArray<{ pattern: RegExp; tools: ToolKey[]; reason: string }> = [
  { pattern: /\b(calculat|arithmetic|math|hitung|kalkulasi|percent)\b/i, tools: ['calculator'], reason: 'arithmetic requested' },
  { pattern: /\b(summar|ringkas|condense|tl;?dr)\b/i, tools: ['summarizer'], reason: 'summarisation requested' },
  { pattern: /\b(translat|terjemah|language)\b/i, tools: ['translator'], reason: 'translation requested' },
  { pattern: /\b(chart|plot|graph|visuali[sz]|histogram|heatmap|grafik)\b/i, tools: ['data_analysis'], reason: 'charting requested' },
  { pattern: /\b(csv|xlsx|spreadsheet|dataset|table|data)\b/i, tools: ['data_analysis', 'spreadsheet'], reason: 'tabular data requested' },
  { pattern: /\b(python|code|script|program|debug)\b/i, tools: ['code_interpreter'], reason: 'code execution requested' },
  { pattern: /\b(slide|presentation|deck|ppt)\b/i, tools: ['presentation'], reason: 'presentation requested' },
  { pattern: /\b(document|docx|pdf|report|memo|laporan)\b/i, tools: ['document'], reason: 'document requested' },
  { pattern: /\b(mermaid|flowchart|diagram|workflow)\b/i, tools: ['diagram', 'mermaid'], reason: 'diagram requested' },
  { pattern: /\b(search|research|cari|look ?up|source)\b/i, tools: ['web_search'], reason: 'external research requested' },
  { pattern: /\b(url|page|website|link)\b/i, tools: ['url_reader'], reason: 'page reading requested' },
];

/** Picks a plan from the goal text, never from anything the goal tells us to do. */
export function planTools(goal: string, requested: readonly string[]): ToolHint {
  if (requested.length > 0) return { keys: requested as ToolKey[], reason: 'explicitly selected' };

  const matched: ToolKey[] = [];
  const reasons: string[] = [];
  for (const hint of KEYWORD_TOOLS) {
    if (!hint.pattern.test(goal)) continue;
    for (const key of hint.tools) if (!matched.includes(key)) matched.push(key);
    reasons.push(hint.reason);
  }
  if (matched.length === 0) {
    return { keys: ['summarizer'], reason: 'no tool keyword matched; using a local summary' };
  }
  return { keys: matched.slice(0, 4), reason: [...new Set(reasons)].join(', ') };
}

function stepTitle(toolKey: string): string {
  return getToolDefinition(toolKey)?.name ?? toolKey;
}

function stepInput(toolKey: string, goal: string, memory: readonly unknown[]): Record<string, unknown> {
  const previous = memory
    .map((entry) => {
      const record = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
      return typeof record['summary'] === 'string' ? record['summary'] : '';
    })
    .filter((entry) => entry !== '')
    .slice(-3)
    .join('\n');

  switch (toolKey) {
    case 'calculator':
      return { expression: /\d[\d\s+\-*/%^().,]*/.exec(goal)?.[0]?.trim() ?? goal };
    case 'summarizer':
      return { text: previous === '' ? goal : `${goal}\n\n${previous}`, maxSentences: 4 };
    case 'translator':
      return {
        text: goal,
        targetLanguage: /\b(indonesian|indonesia|id)\b/i.test(goal) ? 'id' : 'en',
      };
    case 'mermaid':
    case 'diagram':
      return { title: goal.slice(0, 80), text: goal };
    case 'presentation':
      return { title: goal.slice(0, 80), text: goal };
    case 'document':
      return { title: goal.slice(0, 80), text: goal };
    case 'spreadsheet':
      return { title: goal.slice(0, 80), csv: '' };
    case 'data_analysis':
      return { title: goal.slice(0, 80), csv: '', charts: ['bar'] };
    case 'code_interpreter':
      return { code: `print(${JSON.stringify(goal.slice(0, 500))})` };
    case 'url_reader': {
      const url = /https?:\/\/[^\s)]+/.exec(goal)?.[0];
      return url === undefined ? { url: '' } : { url };
    }
    case 'file_analysis':
      return { text: previous === '' ? goal : previous };
    case 'web_search':
      return { query: goal.slice(0, 300), limit: 5 };
    case 'image_generation':
      return { prompt: goal };
    default:
      return { text: goal };
  }
}

/** Strips binary payloads and caps the size of anything stored as step output. */
export function storableOutput(output: unknown): Record<string, unknown> {
  let clone: unknown;
  try {
    clone = JSON.parse(JSON.stringify(output ?? {}));
  } catch {
    return { stored: false };
  }
  if (typeof clone !== 'object' || clone === null || Array.isArray(clone)) return { value: clone };

  const record = clone as Record<string, unknown>;
  if (Array.isArray(record['artifacts'])) {
    record['artifacts'] = (record['artifacts'] as Array<Record<string, unknown>>).map((artifact) => ({
      filename: artifact['filename'] ?? null,
      mimeType: artifact['mimeType'] ?? null,
      sizeBytes: artifact['sizeBytes'] ?? null,
    }));
  }

  const serialised = JSON.stringify(record);
  if (serialised.length > MAX_STORED_OUTPUT_CHARS) {
    return { truncated: true, characters: serialised.length, preview: serialised.slice(0, MAX_STORED_OUTPUT_CHARS) };
  }
  return record;
}

function memorySummary(toolKey: string, output: Record<string, unknown>): string {
  const candidate =
    output['summary'] ??
    output['translation'] ??
    output['value'] ??
    output['mermaid'] ??
    output['stdout'] ??
    output['title'];
  const text = typeof candidate === 'string' || typeof candidate === 'number' ? String(candidate) : JSON.stringify(output);
  return `${stepTitle(toolKey)}: ${text.replace(/\s+/g, ' ').slice(0, 400)}`;
}

interface ResolvedPlan {
  steps: PlannedStep[];
  refused: Array<{ key: string; reason: string }>;
  planningReason: string;
}

/** Builds the plan, applying assistant switches, registry rules and the budget. */
export function resolvePlan(input: StartAgentInput): ResolvedPlan {
  const hint = planTools(input.goal, input.tools ?? []);
  const refused: Array<{ key: string; reason: string }> = [];

  let candidates = hint.keys;
  if (input.assistantId !== undefined) {
    const assistant = getAssistantRaw(input.assistantId);
    if (assistant !== undefined) {
      const enabled = enabledToolKeys(assistant.id);
      if (enabled !== undefined) {
        const behaviour = parseJsonObject(assistant.behavior_config);
        const approvalList = Array.isArray(behaviour['approvalRequired'])
          ? (behaviour['approvalRequired'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
          : [];
        const kept: ToolKey[] = [];
        for (const key of candidates) {
          if (!enabled.includes(key)) {
            refused.push({ key, reason: 'assistant_tool_disabled' });
            continue;
          }
          kept.push(key);
        }
        // `approvalList` is read per step in the map below.
        void approvalList;
        candidates = kept;
      }
    }
  }

  const availability = filterAllowedTools(candidates, { ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}) });
  refused.push(...availability.refused);

  const maxSteps = Math.min(Math.max(input.maxSteps ?? DEFAULT_AGENT_STEPS, 1), MAX_AGENT_STEPS);
  const tools = availability.allowed.slice(0, Math.max(0, maxSteps - 1));
  if (availability.allowed.length > tools.length) {
    for (const dropped of availability.allowed.slice(tools.length)) {
      refused.push({ key: dropped, reason: 'step_budget_exceeded' });
    }
  }

  const steps: PlannedStep[] = tools.map((key) => {
    const definition = getToolDefinition(key);
    const assistant = input.assistantId !== undefined ? getAssistantRaw(input.assistantId) : undefined;
    const behaviour = assistant !== undefined ? parseJsonObject(assistant.behavior_config) : {};
    const configured = Array.isArray(behaviour['approvalRequired'])
      ? (behaviour['approvalRequired'] as unknown[]).some((entry) => entry === key)
      : false;
    return {
      toolKey: key,
      title: definition?.name ?? key,
      input: stepInput(key, input.goal, []),
      requiresApproval: definition?.requiresApproval === true || configured,
    };
  });

  // A fallback must not become a way around the assistant's own switches.
  const enabledForFallback =
    input.assistantId === undefined
      ? undefined
      : enabledToolKeys(input.assistantId);
  const fallbackAllowed = enabledForFallback === undefined || enabledForFallback.includes('summarizer');

  if (steps.length === 0 && maxSteps > 1 && fallbackAllowed) {
    // Every requested tool was refused: keep a local summary so the run still
    // produces something the user can read instead of an empty failure. A
    // budget of one step is the plan itself, so nothing is appended there.
    steps.push({
      toolKey: 'summarizer',
      title: 'Summarizer',
      input: { text: input.goal, maxSentences: 4 },
      requiresApproval: false,
    });
  }

  return { steps, refused, planningReason: hint.reason };
}

function planPayload(run: AgentRunRow, plan: ResolvedPlan): Array<Record<string, unknown>> {
  return plan.steps.map((step, index) => {
    const definition = getToolDefinition(step.toolKey);
    return {
      position: initialPosition(index),
      toolKey: step.toolKey,
      title: step.title,
      requiresApproval: step.requiresApproval === true,
      available: definition === undefined ? false : toolAvailability(definition).available,
    };
  });
}

/** Runs one tool with one retry; a second failure is reported, not rethrown. */
async function runStep(
  step: AgentStepRow,
  planStep: PlannedStep,
  timeoutMs: number,
): Promise<{ ok: boolean; output: Record<string, unknown>; error?: string; attempts: number }> {
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const execution = await executeTool(planStep.toolKey, planStep.input, { userId: '', timeoutMs });
    if (execution.ok) return { ok: true, output: storableOutput(execution.result), attempts: attempt };
    lastError = execution.error ?? 'The tool failed.';
    // A tool that is simply unavailable will not succeed on a second attempt.
    if (execution.result['status'] === 'unavailable') {
      return { ok: false, output: storableOutput(execution.result), error: lastError, attempts: attempt };
    }
  }
  void step;
  return { ok: false, output: {}, ...(lastError !== undefined ? { error: lastError } : {}), attempts: 2 };
}

/**
 * Executes a run, yielding one event per meaningful transition.
 *
 * The generator ends early when an approval gate is reached; the run stays
 * `awaiting_approval` and `resumeAgentRun` continues it later.
 */
export async function* startAgentRun(input: StartAgentInput): AsyncGenerator<AgentEvent> {
  const maxSteps = Math.min(Math.max(input.maxSteps ?? DEFAULT_AGENT_STEPS, 1), MAX_AGENT_STEPS);
  const run = createAgentRun({
    userId: input.userId,
    goal: input.goal,
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
    ...(input.assistantId !== undefined ? { assistantId: input.assistantId } : {}),
    maxSteps,
  });

  const plan = resolvePlan({ ...input, maxSteps });
  const planRows: Array<Record<string, unknown>> = planPayload(run, plan);

  updateAgentRun(run.id, {
    status: 'running',
    plan: { planningReason: plan.planningReason, refused: plan.refused, steps: planRows },
  });

  const planStep = appendAgentStep({
    runId: run.id,
    position: 1,
    kind: 'plan',
    title: 'Plan',
    input: { goal: input.goal, tools: input.tools ?? [] },
    output: { steps: planRows, refused: plan.refused, planningReason: plan.planningReason },
    status: 'completed',
  });

  yield {
    event: 'plan',
    data: {
      runId: run.id,
      planningReason: plan.planningReason,
      refused: plan.refused,
      maxSteps,
      steps: planRows,
      planStep,
    },
  };

  let position = 1;
  let memory: unknown[] = [];
  let completed = 0;
  let failed = 0;
  const timeoutMs = input.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

  for (const [index, planStepValue] of plan.steps.entries()) {
    position += 1;
    const row = appendAgentStep({
      runId: run.id,
      position: initialPosition(index),
      kind: 'tool',
      toolKey: planStepValue.toolKey,
      title: planStepValue.title,
      input: planStepValue.input,
      status: 'pending',
    });
    updateAgentRun(run.id, { stepCount: position });

    if (isAgentRunCancelled(run.id)) {
      updateAgentStep(row.id, { status: 'skipped', markFinished: true });
      updateAgentRun(run.id, { status: 'cancelled', memory });
      yield { event: 'cancelled', data: { runId: run.id, steps: listAgentSteps(run.id) } };
      return;
    }

    if (planStepValue.requiresApproval === true && input.autoApprove !== true) {
      updateAgentStep(row.id, { status: 'awaiting_approval' });
      updateAgentRun(run.id, { status: 'awaiting_approval', memory });
      yield {
        event: 'approval_required',
        data: {
          runId: run.id,
          step: getAgentStep(row.id),
          reason: 'This tool is external or high-impact. Approve it to continue.',
        },
      };
      return;
    }

    updateAgentStep(row.id, { status: 'running', markStarted: true });
    yield { event: 'step_started', data: { runId: run.id, step: getAgentStep(row.id) } };

    const outcome = await runStep(row, planStepValue, timeoutMs);

    if (outcome.ok) {
      completed += 1;
      const summary = memorySummary(planStepValue.toolKey, outcome.output);
      memory = [...memory, { step: row.position, toolKey: planStepValue.toolKey, summary }];
      updateAgentStep(row.id, {
        status: 'completed',
        output: outcome.output,
        markFinished: true,
        error: null,
      });
      updateAgentRun(run.id, { memory });
      yield { event: 'step_completed', data: { runId: run.id, step: getAgentStep(row.id), attempts: outcome.attempts } };
    } else {
      failed += 1;
      updateAgentStep(row.id, {
        status: 'failed',
        error: outcome.error ?? 'The tool failed.',
        markFinished: true,
      });
      // Recovery: the run continues. A later step can still succeed, and the
      // failed step stays in the log with the reason it failed.
      appendAgentStep({
        runId: run.id,
        position: initialPosition(index) + 100,
        kind: 'error',
        title: `Recovered from ${planStepValue.title}`,
        toolKey: planStepValue.toolKey,
        output: { message: 'Continuing with the remaining steps.', error: outcome.error ?? null },
        status: 'completed',
      });
      yield {
        event: 'error',
        data: { runId: run.id, step: getAgentStep(row.id), message: outcome.error ?? 'The tool failed.' },
      };
    }
  }

  updateAgentRun(run.id, { memory });
  const finalRun = getAgentRun(run.id, input.userId);
  const status = completed === 0 && failed > 0 ? 'failed' : 'completed';
  updateAgentRun(run.id, {
    status,
    ...(status === 'failed' ? { error: 'Every step failed.' } : {}),
  });

  const answer = appendAgentStep({
    runId: run.id,
    position: 900,
    kind: 'answer',
    title: 'Result',
    output: {
      completed,
      failed,
      memory,
      summary:
        completed === 0
          ? 'No step completed successfully.'
          : `${completed} step(s) completed${failed > 0 ? `, ${failed} failed and were skipped` : ''}.`,
    },
    status: 'completed',
  });

  yield {
    event: 'done',
    data: {
      runId: run.id,
      status,
      completed,
      failed,
      memory,
      answer,
      steps: listAgentSteps(run.id),
      run: finalRun,
    },
  };
}

/** Positions start at 2 (1 is the plan) and step by 10 so recovery rows fit. */
function initialPosition(index: number): number {
  return 2 + index * 10;
}

/**
 * Applies a human decision and continues a paused run.
 *
 * `reject` ends the run as cancelled and marks the step rejected; nothing after
 * it executes. `approve` permits that one step, then the remaining plan runs
 * normally, including any later approval gate.
 */
export async function resumeAgentRun(input: {
  runId: string;
  userId: string;
  decision: 'approve' | 'reject';
  stepId?: string;
  feedback?: string;
  autoApprove?: boolean;
  stepTimeoutMs?: number;
}): Promise<
  | { ok: true; run: AgentRunRow; steps: AgentStepRow[]; executed: AgentEvent[] }
  | { ok: false; error: string }
> {
  const run = getAgentRun(input.runId, input.userId);
  if (run === undefined) return { ok: false, error: 'Agent run not found' };
  if (run.status !== 'awaiting_approval' && run.status !== 'running') {
    return { ok: false, error: `This run is ${run.status} and cannot be resumed.` };
  }

  const pending = pendingApprovalSteps(run.id);
  const target = input.stepId !== undefined ? pending.find((step) => step.id === input.stepId) : pending[0];
  if (target === undefined) return { ok: false, error: 'This run has no step waiting for approval.' };

  if (input.decision === 'reject') {
    updateAgentStep(target.id, {
      status: 'rejected',
      error: input.feedback ?? 'Rejected by the user.',
      markFinished: true,
    });
    for (const step of listAgentSteps(run.id)) {
      if (step.status === 'pending') updateAgentStep(step.id, { status: 'skipped', markFinished: true });
    }
    updateAgentRun(run.id, {
      status: 'cancelled',
      error: input.feedback ?? 'Rejected by the user.',
    });
    const rejected = getAgentRun(run.id, input.userId) as AgentRunRow;
    return { ok: true, run: rejected, steps: listAgentSteps(run.id), executed: [] };
  }

  updateAgentStep(target.id, { status: 'pending', error: null });
  updateAgentRun(run.id, { status: 'running' });

  const executed: AgentEvent[] = [];
  const steps = listAgentSteps(run.id);
  const planValue = parseJsonObject(run.plan);
  const plannedSteps = Array.isArray(planValue['steps'])
    ? (planValue['steps'] as Array<Record<string, unknown>>)
    : [];

  const timeoutMs = input.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  let completed = 0;
  let failed = 0;
  let memory: unknown[] = (() => {
    try {
      const parsed = JSON.parse(run.memory) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();

  for (const step of steps) {
    if (step.kind !== 'tool' || step.status !== 'pending') continue;
    if (isAgentRunCancelled(run.id)) break;

    const planned = plannedSteps.find((entry) => entry['toolKey'] === step.tool_key);
    const requiresApproval = planned?.['requiresApproval'] === true;

    if (requiresApproval && input.autoApprove !== true && step.id !== target.id) {
      updateAgentStep(step.id, { status: 'awaiting_approval' });
      updateAgentRun(run.id, { status: 'awaiting_approval', memory });
      executed.push({
        event: 'approval_required',
        data: { runId: run.id, step: getAgentStep(step.id), reason: 'Approve this tool to continue.' },
      });
      const paused = getAgentRun(run.id, input.userId) as AgentRunRow;
      return { ok: true, run: paused, steps: listAgentSteps(run.id), executed };
    }

    const planStep: PlannedStep = {
      toolKey: step.tool_key ?? 'summarizer',
      title: step.title,
      input: (() => {
        try {
          const parsed = JSON.parse(step.input) as unknown;
          return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      })(),
    };

    updateAgentStep(step.id, { status: 'running', markStarted: true });
    executed.push({ event: 'step_started', data: { runId: run.id, step: getAgentStep(step.id) } });

    const outcome = await runStep(step, planStep, timeoutMs);
    if (outcome.ok) {
      completed += 1;
      memory = [
        ...memory,
        { step: step.position, toolKey: planStep.toolKey, summary: memorySummary(planStep.toolKey, outcome.output) },
      ];
      updateAgentStep(step.id, { status: 'completed', output: outcome.output, markFinished: true, error: null });
      executed.push({ event: 'step_completed', data: { runId: run.id, step: getAgentStep(step.id) } });
    } else {
      failed += 1;
      updateAgentStep(step.id, {
        status: 'failed',
        error: outcome.error ?? 'The tool failed.',
        markFinished: true,
      });
      executed.push({ event: 'error', data: { runId: run.id, step: getAgentStep(step.id), message: outcome.error } });
    }
    updateAgentRun(run.id, { memory });
  }

  const status = completed === 0 && failed > 0 ? 'failed' : 'completed';
  updateAgentRun(run.id, { status, memory, ...(status === 'failed' ? { error: 'Every step failed.' } : {}) });
  const finalRun = getAgentRun(run.id, input.userId) as AgentRunRow;
  executed.push({ event: 'done', data: { runId: run.id, status, completed, failed, memory, steps: listAgentSteps(run.id) } });
  return { ok: true, run: finalRun, steps: listAgentSteps(run.id), executed };
}

export function cancelAgentRun(runId: string, userId: string): boolean {
  const run = getAgentRun(runId, userId);
  if (run === undefined) return false;
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') return false;
  updateAgentRun(runId, { status: 'cancelled' });
  return true;
}

export interface AgentRunDetail {
  run: Omit<AgentRunRow, 'plan' | 'memory'> & { plan: unknown; memory: unknown };
  steps: AgentStepRow[];
  logs: Array<{ step: number; kind: string; title: string; status: string; at: string | null }>;
}

export function agentRunDetail(runId: string, userId: string): AgentRunDetail | undefined {
  const run = getAgentRun(runId, userId);
  if (run === undefined) return undefined;
  const steps = listAgentSteps(runId);
  return {
    run: {
      ...run,
      plan: (() => {
        try {
          return JSON.parse(run.plan) as unknown;
        } catch {
          return [];
        }
      })(),
      memory: (() => {
        try {
          return JSON.parse(run.memory) as unknown;
        } catch {
          return [];
        }
      })(),
    },
    steps,
    logs: steps.map((step) => ({
      step: step.position,
      kind: step.kind,
      title: step.title,
      status: step.status,
      at: step.finished_at ?? step.started_at ?? step.created_at,
    })),
  };
}
