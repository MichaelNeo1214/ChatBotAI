/**
 * Isolated code interpreter (Section 13.2).
 *
 *   POST /api/sandbox/runs                     execute Python in the sandbox
 *   POST /api/sandbox/execute                  alias used by the tool palette
 *   GET  /api/sandbox/runs                     recent runs
 *   GET  /api/sandbox/runs/:id                 one run with artifact metadata
 *   GET  /api/sandbox/runs/:id/artifacts.zip   every artifact as one archive
 *   GET  /api/sandbox/runs/:id/artifacts/:artifactId  one artifact
 *
 * The runner owns the isolation: this route only validates input, stores the
 * result, and serves what the run produced. Network access is only enabled when
 * the deployment itself opts in with SANDBOX_ALLOW_NETWORK=1; a request cannot
 * grant it to itself.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  addSandboxArtifact,
  completeSandboxRun,
  createSandboxRun,
  getSandboxArtifact,
  getSandboxRun,
  listSandboxArtifacts,
  listSandboxRuns,
} from '../db/repositories/sandbox.ts';
import { buildZipArchive } from '../services/files/zip-write.ts';
import {
  allowedPackages,
  debugCode,
  generateCode,
  packageAllowed,
} from '../services/sandbox/code-assist.ts';
import {
  SANDBOX_MAX_CODE_LENGTH,
  SANDBOX_MAX_TIMEOUT_MS,
  runPythonInSandbox,
} from '../services/sandbox/python-runner.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const sandboxRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 30,
  code: 'rate_limited',
  message: 'Too many sandbox runs. Please wait a moment.',
});

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function publicRun(run: ReturnType<typeof createSandboxRun>, withOutput: boolean) {
  return {
    id: run.id,
    language: run.language,
    status: run.status,
    ...(withOutput ? { code: run.code } : {}),
    exit_code: run.exit_code ?? null,
    duration_ms: run.duration_ms,
    error: run.error ?? null,
    created_at: run.created_at,
    ...(withOutput ? { stdout: run.stdout, stderr: run.stderr } : {}),
  };
}

async function execute(body: Record<string, unknown>, userId: string) {
  const code = typeof body['code'] === 'string' ? body['code'] : '';
  if (code.trim() === '') throw badRequest('"code" is required');
  if (code.length > SANDBOX_MAX_CODE_LENGTH) {
    throw badRequest(`"code" must be at most ${SANDBOX_MAX_CODE_LENGTH} characters`);
  }

  const timeoutValue = body['timeoutMs'];
  if (timeoutValue !== undefined && (typeof timeoutValue !== 'number' || !Number.isFinite(timeoutValue))) {
    throw badRequest('"timeoutMs" must be a number when provided');
  }
  const timeoutMs =
    typeof timeoutValue === 'number'
      ? Math.min(Math.max(timeoutValue, 100), SANDBOX_MAX_TIMEOUT_MS)
      : undefined;

  const memoryValue = body['memoryLimitMb'];
  if (memoryValue !== undefined && (typeof memoryValue !== 'number' || !Number.isFinite(memoryValue))) {
    throw badRequest('"memoryLimitMb" must be a number when provided');
  }

  // Network is a deployment decision, never a caller decision.
  const allowNetwork = process.env['SANDBOX_ALLOW_NETWORK'] === '1';

  const run = createSandboxRun({ userId, code });
  const result = await runPythonInSandbox(code, {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(typeof memoryValue === 'number' ? { memoryLimitMb: memoryValue } : {}),
    allowNetwork,
  });

  completeSandboxRun(run.id, {
    status: result.status === 'unavailable' ? 'unavailable' : result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(result.error !== undefined ? { error: result.error } : {}),
  });

  for (const artifact of result.artifacts) {
    addSandboxArtifact({
      runId: run.id,
      filename: artifact.filename,
      mimeType: artifact.mimeType,
      contentBase64: artifact.data.toString('base64'),
    });
  }

  const stored = getSandboxRun(run.id, userId)!;
  return {
    run: publicRun(stored, true),
    artifacts: listSandboxArtifacts(run.id),
    ok: result.ok,
  };
}

/** GET /api/sandbox/packages — the allowlisted interpreter packages. */
sandboxRouter.get('/packages', LIMITER, (_req, res) => {
  res.json({ packages: allowedPackages(), note: 'Only these packages are pre-installed in the sandbox.' });
});

/** POST /api/sandbox/packages/verify — checks a requested dependency list. */
sandboxRouter.post('/packages/verify', LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    const requested = bodyOf(req)['packages'];
    if (!Array.isArray(requested)) throw badRequest('"packages" must be an array of names');
    const names = requested.filter((entry): entry is string => typeof entry === 'string').slice(0, 50);
    const allowed = names.filter((name) => packageAllowed(name));
    const rejected = names.filter((name) => !packageAllowed(name));
    res.json({
      allowed: allowed.map((name) => allowedPackages().find((entry) => entry.name.toLowerCase() === name.toLowerCase())),
      rejected,
      installable: rejected.length === 0,
      command: allowed.length === 0 ? null : `pip install ${allowed.join(' ')}`,
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/sandbox/generate-code — scaffold a runnable snippet from a task. */
sandboxRouter.post('/generate-code', LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    const body = bodyOf(req);
    const task = typeof body['task'] === 'string' ? body['task'].trim() : '';
    if (task === '') throw badRequest('"task" is required');
    const language = body['language'] === 'javascript' ? 'javascript' : 'python';
    const generated = generateCode({
      task,
      language,
      ...(typeof body['sampleData'] === 'string' ? { sampleData: body['sampleData'] } : {}),
    });
    res.status(201).json({ generation: generated });
  } catch (error) {
    next(error);
  }
});

/** POST /api/sandbox/debug-code — findings plus mechanically fixed code. */
sandboxRouter.post('/debug-code', LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    const body = bodyOf(req);
    const code = typeof body['code'] === 'string' ? body['code'] : '';
    if (code.trim() === '') throw badRequest('"code" is required');
    if (code.length > SANDBOX_MAX_CODE_LENGTH) {
      throw badRequest(`"code" must be at most ${SANDBOX_MAX_CODE_LENGTH} characters`);
    }
    res.json({
      debug: debugCode({
        code,
        ...(typeof body['error'] === 'string' ? { error: body['error'] } : {}),
        ...(typeof body['language'] === 'string' ? { language: body['language'] } : {}),
      }),
    });
  } catch (error) {
    next(error);
  }
});

sandboxRouter.post('/runs', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const outcome = await execute(bodyOf(req), userId);
    res.status(outcome.ok ? 201 : 200).json(outcome);
  } catch (error) {
    next(error);
  }
});

sandboxRouter.post('/execute', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const outcome = await execute(bodyOf(req), userId);
    res.status(outcome.ok ? 201 : 200).json(outcome);
  } catch (error) {
    next(error);
  }
});

sandboxRouter.get('/runs', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const runs = listSandboxRuns(userId, 20).map((run) => publicRun(run, false));
    res.json({ runs, total: runs.length });
  } catch (error) {
    next(error);
  }
});

sandboxRouter.get('/runs/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const run = getSandboxRun(req.params['id'] as string, userId);
    if (!run) throw notFound('Sandbox run not found');
    res.json({ run: publicRun(run, true), artifacts: listSandboxArtifacts(run.id) });
  } catch (error) {
    next(error);
  }
});

sandboxRouter.get('/runs/:id/artifacts.zip', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const run = getSandboxRun(req.params['id'] as string, userId);
    if (!run) throw notFound('Sandbox run not found');

    const artifacts = listSandboxArtifacts(run.id);
    if (artifacts.length === 0) throw notFound('This run produced no artifacts');

    const entries = artifacts.map((artifact) => {
      const stored = getSandboxArtifact(artifact.id, userId)!;
      return { name: artifact.filename, data: Buffer.from(stored.content_base64, 'base64') };
    });
    const archive = buildZipArchive(entries);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="sandbox-${run.id}.zip"`);
    res.send(archive);
  } catch (error) {
    next(error);
  }
});

sandboxRouter.get('/runs/:id/artifacts/:artifactId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const run = getSandboxRun(req.params['id'] as string, userId);
    if (!run) throw notFound('Sandbox run not found');
    const artifact = getSandboxArtifact(req.params['artifactId'] as string, userId);
    if (!artifact || artifact.run_id !== run.id) throw notFound('Artifact not found');

    res.setHeader('Content-Type', artifact.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename.replace(/"/g, '')}"`);
    res.send(Buffer.from(artifact.content_base64, 'base64'));
  } catch (error) {
    next(error);
  }
});
