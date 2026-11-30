/**
 * Deterministic code generation and debugging helpers (Section 13.2).
 *
 * These run without a model so the Code Interpreter's "Generate code" and
 * "Debug code" actions work on every deployment, including the offline mock
 * provider. The output is a starting point with a testable shape, not a promise
 * that the code is complete: the explanation says exactly what was generated.
 */

export interface SandboxPackage {
  name: string;
  version: string;
  description: string;
}

export const SANDBOX_PACKAGES: readonly SandboxPackage[] = [
  { name: 'numpy', version: '>=1.26', description: 'Numerical arrays and linear algebra' },
  { name: 'pandas', version: '>=2.2', description: 'Tabular data frames' },
  { name: 'matplotlib', version: '>=3.8', description: 'Plotting to PNG/SVG' },
  { name: 'scipy', version: '>=1.12', description: 'Scientific computing' },
  { name: 'scikit-learn', version: '>=1.4', description: 'Classical machine learning' },
  { name: 'statsmodels', version: '>=0.14', description: 'Statistical models and tests' },
  { name: 'openpyxl', version: '>=3.1', description: 'XLSX reading and writing' },
  { name: 'Pillow', version: '>=10.0', description: 'Image manipulation' },
];

export function allowedPackages(): readonly SandboxPackage[] {
  return SANDBOX_PACKAGES;
}

export function packageAllowed(name: string): boolean {
  const normalised = name.trim().toLowerCase();
  return SANDBOX_PACKAGES.some((entry) => entry.name.toLowerCase() === normalised);
}

export interface GeneratedCode {
  language: 'python' | 'javascript';
  filename: string;
  code: string;
  explanation: string;
  notes: string[];
}

function snakeCase(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned === '' ? 'task' : cleaned.slice(0, 48);
}

function pascalCase(raw: string): string {
  return snakeCase(raw)
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/** Builds a runnable scaffold from a plain-language task. */
export function generateCode(input: {
  task: string;
  language?: 'python' | 'javascript';
  sampleData?: string;
}): GeneratedCode {
  const task = input.task.trim().slice(0, 500);
  const language = input.language === 'javascript' ? 'javascript' : 'python';
  const name = snakeCase(task.split(/\s+/).slice(0, 4).join('_'));
  const notes: string[] = [
    'Review the marked TODO before running against real data.',
    'The scanner is limited to the allowlisted packages in GET /api/sandbox/packages.',
  ];

  if (language === 'javascript') {
    const code = `/**
 * ${task.replace(/\*\//g, '* /')}
 * Generated scaffold — fill in the transformation for this task.
 */
function ${name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())}(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');

  // TODO: implement the transformation described above.
  const result = rows.map((row) => ({ ...row }));

  return {
    rows: result,
    count: result.length,
  };
}

const sample = ${input.sampleData !== undefined && input.sampleData.trim() !== '' ? input.sampleData.trim() : '[{ "id": 1, "value": 10 }, { "id": 2, "value": 20 }]'};
console.log(JSON.stringify(${name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())}(sample), null, 2));

export { ${name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())} };
`;
    return {
      language,
      filename: `${name}.mjs`,
      code,
      explanation: `Generated a JavaScript scaffold named ${name} with input validation and a demo call.`,
      notes,
    };
  }

  const code = `"""${task.replace(/"""/g, '\"\"\"')}

Generated scaffold: replace the TODO with the real transformation, then run it
in the sandbox. Standard library only, so it executes without installing
anything.
"""

from __future__ import annotations

from typing import Any, Iterable


def ${name}(rows: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Apply the requested transformation to a sequence of row mappings."""
    if rows is None:
        raise ValueError("rows must not be None")

    result = [dict(row) for row in rows]

    # TODO: implement the transformation for this task.
    return {"rows": result, "count": len(result)}


def main() -> None:
    sample = ${input.sampleData !== undefined && input.sampleData.trim() !== '' ? `[
        ${input.sampleData
          .trim()
          .split(/\r?\n/)
          .slice(0, 20)
          .map((line) => JSON.stringify(line))
          .join(',\n        ')}
    ]` : `[
        {"id": 1, "value": 10},
        {"id": 2, "value": 20},
    ]`}
    print(${name}(sample))


if __name__ == "__main__":
    main()
`;
  return {
    language,
    filename: `${name}.py`,
    code,
    explanation: `Generated a Python scaffold named ${name} with type hints, input validation and a main guard.`,
    notes,
  };
}

export interface DebugFinding {
  severity: 'error' | 'warning' | 'info';
  line: number | null;
  message: string;
  suggestion: string;
}

export interface DebugResult {
  findings: DebugFinding[];
  fixedCode: string;
  summary: string;
}

const PATCHES: Array<{
  pattern: RegExp;
  severity: DebugFinding['severity'];
  message: string;
  suggestion: string;
  replace: (code: string) => string;
}> = [
  {
    pattern: /==\s*None\b/,
    severity: 'warning',
    message: 'Comparison to None with `==` instead of `is`.',
    suggestion: 'Use `is None` / `is not None`.',
    replace: (code) => code.replace(/==\s*None\b/g, 'is None'),
  },
  {
    pattern: /!=\s*None\b/,
    severity: 'warning',
    message: 'Comparison to None with `!=` instead of `is not`.',
    suggestion: 'Use `is not None`.',
    replace: (code) => code.replace(/!=\s*None\b/g, 'is not None'),
  },
  {
    pattern: /print\s+["']/,
    severity: 'error',
    message: 'Python 2 print statement.',
    suggestion: 'Use `print("...")`.',
    replace: (code) => code.replace(/print\s+(["'][^\n]*["'])/g, 'print($1)'),
  },
  {
    pattern: /\bexcept\s*:/,
    severity: 'warning',
    message: 'Bare `except:` swallows every error, including KeyboardInterrupt.',
    suggestion: 'Catch a specific exception, e.g. `except ValueError:`.',
    replace: (code) => code.replace(/\bexcept\s*:/g, 'except Exception:'),
  },
  {
    pattern: /while\s+True\s*:/,
    severity: 'info',
    message: 'Unbounded `while True:` loop.',
    suggestion: 'Add a bound or a break condition so the sandbox timeout is not the only exit.',
    replace: (code) => code,
  },
  {
    pattern: /open\s*\([^)]*\)\s*\.read\s*\(\s*\)/,
    severity: 'info',
    message: 'File handle left open.',
    suggestion: 'Use a `with open(...) as handle:` block.',
    replace: (code) => code,
  },
];

function unbalanced(code: string): DebugFinding[] {
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const stack: Array<{ character: string; line: number }> = [];
  const findings: DebugFinding[] = [];
  const lines = code.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const character of line) {
      if ('([{'.includes(character)) stack.push({ character, line: index + 1 });
      else if (character in pairs) {
        const top = stack.pop();
        if (top === undefined || top.character !== pairs[character]) {
          findings.push({
            severity: 'error',
            line: index + 1,
            message: `Unmatched closing "${character}".`,
            suggestion: 'Check the brackets on this line and the ones before it.',
          });
        }
      }
    }
  });
  for (const leftover of stack) {
    findings.push({
      severity: 'error',
      line: leftover.line,
      message: `Unclosed "${leftover.character}".`,
      suggestion: 'Close the bracket, or remove it if it was a typo.',
    });
  }
  return findings;
}

/** Analyses code and applies only mechanical, safe fixes. */
export function debugCode(input: { code: string; error?: string; language?: string }): DebugResult {
  const code = input.code.slice(0, 20_000);
  const findings: DebugFinding[] = [];
  let fixed = code;

  if (/\t/.test(code) && /^ {2,}/m.test(code)) {
    findings.push({
      severity: 'warning',
      line: null,
      message: 'Mixed tabs and spaces.',
      suggestion: 'Use four spaces consistently; Python 3 rejects mixed indentation.',
    });
  }

  for (const patch of PATCHES) {
    if (!patch.pattern.test(fixed)) continue;
    const line = fixed.split(/\r?\n/).findIndex((entry) => patch.pattern.test(entry)) + 1;
    findings.push({
      severity: patch.severity,
      line: line > 0 ? line : null,
      message: patch.message,
      suggestion: patch.suggestion,
    });
    fixed = patch.replace(fixed);
  }

  findings.push(...unbalanced(fixed));

  const error = (input.error ?? '').trim();
  if (error !== '') {
    if (/ModuleNotFoundError|ImportError/.test(error)) {
      findings.push({
        severity: 'error',
        line: null,
        message: 'A module is not available in the sandbox.',
        suggestion: `Only these packages are pre-installed: ${SANDBOX_PACKAGES.map((entry) => entry.name).join(', ')}.`,
      });
    } else if (/SyntaxError/.test(error)) {
      findings.push({
        severity: 'error',
        line: null,
        message: 'The interpreter rejected the syntax.',
        suggestion: 'Fix the first reported line; later syntax errors are often consequences.',
      });
    } else if (/Timeout|timed out/i.test(error)) {
      findings.push({
        severity: 'warning',
        line: null,
        message: 'Execution exceeded the sandbox timeout.',
        suggestion: 'Reduce the input size or add an early exit; the limit is enforced, not removable.',
      });
    }
  }

  const errors = findings.filter((finding) => finding.severity === 'error').length;
  const warnings = findings.filter((finding) => finding.severity === 'warning').length;
  const summary =
    findings.length === 0
      ? 'No mechanical issues found. The next step is to check the logic against a small example.'
      : `${errors} error(s), ${warnings} warning(s). Mechanical fixes were applied to the returned code.`;

  return { findings, fixedCode: fixed, summary };
}
