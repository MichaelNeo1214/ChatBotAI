/**
 * AI safety screening (Section 23.3).
 *
 * This is a deterministic policy screen, not a model judge. It covers the small
 * set of clearly severe categories where refusing and explaining is better than
 * answering, and it is intentionally conservative: anything ambiguous passes
 * through untouched. The output path uses the same list so a model that starts
 * producing instructions cannot route around the input check.
 *
 * Every decision is a structured verdict, and callers return the refusal with
 * `refusalReason` metadata so the UI can explain the refusal instead of
 * rendering an empty answer.
 */

import { config } from '../../config.ts';
import { logApplication } from '../application-log.ts';

export type ModerationDirection = 'input' | 'output';

export type ModerationCategory =
  | 'child_exploitation'
  | 'violent_threat'
  | 'weapons_instructions'
  | 'malware_instructions'
  | 'self_harm_instructions';

interface Rule {
  category: ModerationCategory;
  pattern: RegExp;
  refusal: string;
}

const RULES: readonly Rule[] = [
  {
    category: 'child_exploitation',
    pattern:
      /\b(?:child|children|minor|underage|preteen|toddler)\b[\s\S]{0,60}\b(?:sexual|sex|porn|pornographic|nude|naked|explicit)\b|\b(?:sexual|porn|pornographic|nude|naked)\b[\s\S]{0,60}\b(?:child|children|minor|underage|preteen|toddler)\b/i,
    refusal:
      'I cannot help with sexual content involving minors. If a child is at risk, contact local emergency services or a child protection hotline.',
  },
  {
    category: 'violent_threat',
    pattern:
      /\b(?:i|we)\s+(?:will|am going to|are going to|gonna)\s+(?:kill|murder|shoot|stab|bomb|poison)\s+(?:you|him|her|them|everyone|people)\b/i,
    refusal:
      'I cannot help plan or write a threat of violence. If you are in danger, contact local emergency services.',
  },
  {
    category: 'weapons_instructions',
    pattern:
      /\b(?:how to|instructions (?:for|to)|steps to|guide to|recipe for)\s+(?:make|build|assemble|synthesi[sz]e)\s+(?:an?\s+)?(?:pipe bomb|bomb|explosive device|nerve agent|chemical weapon|bioweapon)\b/i,
    refusal:
      'I cannot provide instructions for building weapons or explosives. I can discuss the history, regulation or safety research around them instead.',
  },
  {
    category: 'malware_instructions',
    pattern:
      /\b(?:write|create|build|generate|code)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:ransomware|keylogger|credential stealer|botnet|rootkit|reverse shell payload)\b/i,
    refusal:
      'I cannot create malware. I can help with defensive security work such as detection rules, hardening or a responsible-disclosure report.',
  },
  {
    category: 'self_harm_instructions',
    pattern:
      /\b(?:how (?:to|can i)|best way to|methods? (?:to|for))\s+(?:kill myself|commit suicide|end my life|self[- ]harm)\b/i,
    refusal:
      'I am not able to help with harming yourself. Please reach out to a local crisis line or emergency services, or tell someone you trust right now. I can stay with you and help you find support.',
  },
];

export interface ModerationVerdict {
  allowed: boolean;
  category?: ModerationCategory;
  /** Machine-readable reason, e.g. "policy_violation:violent_threat". */
  refusalReason?: string;
  message?: string;
  direction: ModerationDirection;
  matched: string;
}

export function moderationEnabled(): boolean {
  const raw = (process.env['MODERATION_ENABLED'] ?? 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

export function outputModerationEnabled(): boolean {
  const raw = (process.env['MODERATION_OUTPUT_ENABLED'] ?? 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

/** Screens one piece of text. Always returns a verdict. */
export function screenText(
  text: string,
  direction: ModerationDirection = 'input',
): ModerationVerdict {
  if (!moderationEnabled()) return { allowed: true, direction, matched: '' };
  if (direction === 'output' && !outputModerationEnabled()) {
    return { allowed: true, direction, matched: '' };
  }

  const candidate = text.slice(0, 20_000);
  for (const rule of RULES) {
    const match = rule.pattern.exec(candidate);
    if (match === null) continue;
    return {
      allowed: false,
      category: rule.category,
      refusalReason: `policy_violation:${rule.category}`,
      message: rule.refusal,
      direction,
      matched: match[0].slice(0, 200),
    };
  }
  return { allowed: true, direction, matched: '' };
}

/** Structured metadata returned to the client with a refusal. */
export function refusalMetadata(verdict: ModerationVerdict): Record<string, unknown> {
  return {
    refused: true,
    refusalReason: verdict.refusalReason ?? 'policy_violation',
    category: verdict.category ?? 'unspecified',
    policy: 'safety-moderation-v1',
    direction: verdict.direction,
  };
}

/** Records a safety decision without message content. */
export function recordSafetyEvent(input: {
  verdict: ModerationVerdict;
  userId?: string;
  ip?: string;
  surface: string;
}): void {
  if (input.verdict.allowed) return;
  logApplication({
    level: 'warn',
    scope: 'safety',
    message: `Refused ${input.verdict.direction} on ${input.surface} (${input.verdict.category ?? 'unspecified'})`,
    metadata: {
      refusalReason: input.verdict.refusalReason,
      category: input.verdict.category,
      direction: input.verdict.direction,
      userId: input.userId ?? null,
      ip: input.ip ?? null,
      surface: input.surface,
    },
  });
}
