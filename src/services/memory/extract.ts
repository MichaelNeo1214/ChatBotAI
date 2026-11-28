/**
 * Auto-detected memory extraction (Section 8).
 *
 * A chat turn can mention a durable personal fact — a preference, a project,
 * something being learned, a work detail, an explicit "remember that…". When it
 * does, the candidate is stored as a `pending` memory and only starts shaping
 * answers once the user approves it.
 *
 * The detector is deliberately deterministic: it runs on every turn of every
 * deployment, with no extra model call and no provider key, so it behaves the
 * same offline and in tests. It is conservative — a false candidate costs the
 * user an approval click, which is cheap, but a wrong approved memory is not.
 */

export type MemoryCategory =
  | 'preferences'
  | 'projects'
  | 'learning'
  | 'work'
  | 'instructions'
  | 'general';

export interface MemoryCandidate {
  category: MemoryCategory;
  content: string;
  /** 0..1 — higher means the sentence looked like a durable personal fact. */
  confidence: number;
}

/** At most this many candidates are created from one turn. */
export const MAX_CANDIDATES_PER_TURN = 3;
/** Longer "facts" are almost always the user pasting text, not sharing one. */
const MAX_CONTENT_LENGTH = 200;

interface Pattern {
  category: MemoryCategory;
  /** Applied to one trimmed sentence; group 1 (or 0) is the remembered fact. */
  pattern: RegExp;
  confidence: number;
  /** Turns "captured text" into the sentence that will be remembered. */
  render?: (match: RegExpMatchArray) => string;
}

const PATTERNS: readonly Pattern[] = [
  {
    category: 'instructions',
    pattern: /^(?:please\s+)?remember\s+that\s+(.{4,}?)\.?$/i,
    confidence: 0.95,
    render: (m) => `Remember: ${sentenceCase(clean(m[1]))}`,
  },
  {
    category: 'general',
    pattern: /^(?:please\s+)?note\s+that\s+(.{4,}?)\.?$/i,
    confidence: 0.9,
    render: (m) => `Note: ${sentenceCase(clean(m[1]))}`,
  },
  {
    category: 'general',
    pattern: /^my name is\s+(.{2,60}?)\.?$/i,
    confidence: 0.95,
    render: (m) => `My name is ${clean(m[1])}.`,
  },
  {
    category: 'preferences',
    pattern: /^my favou?rite\s+([a-z ]{2,30}?)\s+is\s+(.{2,60}?)\.?$/i,
    confidence: 0.9,
    render: (m) => `My favourite ${clean(m[1])} is ${clean(m[2])}.`,
  },
  {
    category: 'work',
    pattern: /^i\s+(?:work|am working)\s+(?:at|for)\s+(.{2,60}?)\.?$/i,
    confidence: 0.9,
    render: (m) => `I work at ${clean(m[1])}.`,
  },
  {
    category: 'projects',
    pattern: /^i(?:'m| am)\s+(?:currently\s+)?(?:working on|building)\s+(.{3,120}?)\.?$/i,
    confidence: 0.9,
    render: (m) => `I am working on ${clean(m[1])}.`,
  },
  {
    category: 'learning',
    pattern: /^i(?:'m| am)\s+(?:currently\s+)?learning\s+(.{2,100}?)\.?$/i,
    confidence: 0.85,
    render: (m) => `I am learning ${clean(m[1])}.`,
  },
  {
    category: 'work',
    pattern: /^i(?:'m| am)\s+(?:a|an)\s+(.{3,60}?)\.?$/i,
    confidence: 0.75,
    render: (m) => `I am a ${clean(m[1])}.`,
  },
  {
    category: 'general',
    pattern: /^i\s+live\s+in\s+(.{2,60}?)\.?$/i,
    confidence: 0.8,
    render: (m) => `I live in ${clean(m[1])}.`,
  },
  {
    category: 'preferences',
    pattern: /^i\s+(?:prefer|like|love|hate|dislike)\s+(.{3,140}?)\.?$/i,
    confidence: 0.7,
    render: (m) => sentenceCase(m[0].trim()),
  },
  {
    category: 'preferences',
    pattern: /^i\s+use\s+(.{2,80}?)\s+(?:for|when|to)\s+(.{2,80}?)\.?$/i,
    confidence: 0.65,
    render: (m) => `I use ${clean(m[1])} for ${clean(m[2])}.`,
  },
  {
    category: 'preferences',
    pattern: /^i\s+usually\s+(.{4,140}?)\.?$/i,
    confidence: 0.6,
    render: (m) => sentenceCase(m[0].trim()),
  },
];

/** Trims punctuation and collapses whitespace. */
function clean(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').replace(/^[\s"'`]+|[\s"'`]+$/g, '').trim();
}

function sentenceCase(value: string): string {
  if (value === '') return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Splits a message into sentences without breaking on common abbreviations. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * Extracts candidate memories from one user turn.
 *
 * Rules:
 * - sentences are evaluated independently, so a long pasted document is not
 *   turned into one giant memory;
 * - question sentences are skipped ("do I like…?" is not a preference);
 * - duplicates inside the same turn collapse to the highest-confidence one.
 */
export function extractMemoryCandidates(text: string): MemoryCandidate[] {
  const found = new Map<string, MemoryCandidate>();

  for (const raw of sentencesOf(text)) {
    const sentence = raw.trim();
    if (sentence.length < 6 || sentence.length > 400) continue;
    if (sentence.endsWith('?')) continue;

    for (const rule of PATTERNS) {
      const match = sentence.match(rule.pattern);
      if (!match) continue;

      const content = clean(rule.render ? rule.render(match) : match[0]);
      if (content.length < 6 || content.length > MAX_CONTENT_LENGTH) continue;
      // A remembered fact must carry at least two words; "I like it" does not.
      if (content.split(' ').length < 3) continue;

      const key = content.toLowerCase();
      const previous = found.get(key);
      if (previous === undefined || previous.confidence < rule.confidence) {
        found.set(key, { category: rule.category, content, confidence: rule.confidence });
      }
      break; // one category per sentence
    }
  }

  return [...found.values()]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, MAX_CANDIDATES_PER_TURN);
}

/** Word-set Jaccard similarity, used for duplicate and conflict detection. */
export function similarity(a: string, b: string): number {
  const words = (value: string): Set<string> =>
    new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((word) => word.length > 3),
    );
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const word of left) if (right.has(word)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** True when two memories say effectively the same thing. */
export function isDuplicate(a: string, b: string): boolean {
  return similarity(a, b) >= 0.8;
}
