import type { NextFunction, Request, Response } from 'express';

/**
 * Path-traversal guard.
 *
 * `express.static` and Node's URL parser already normalise most traversal
 * attempts, but that behaviour is implicit: the same request answered from a
 * different runtime (Vercel's edge, a proxy, the serverless handler) can end up
 * resolving a different file. An OWASP ZAP scan of the deployed app flagged the
 * static surface as path-traversable, so the decision is made explicitly here,
 * before any router or `sendFile` sees the request.
 *
 * A request is rejected when its *path* contains, at any decoding depth:
 *
 *   - a NUL byte (`%00`), which truncates paths in native calls
 *   - a backslash (`%5c`), which is a separator on Windows
 *   - a `..` segment (`..`, `%2e%2e`, `.%2e`, `%252e%252e`, `..%2f`)
 *   - malformed percent-encoding, which cannot be validated
 *
 * Only the pathname is inspected. A query string legitimately carries `..`
 * (a search term, a URL being previewed) and must not be refused for it.
 */

/** How many times a path may be decoded before it is treated as suspicious. */
const MAX_DECODE_PASSES = 3;

/**
 * Returns the reason a request target is unsafe, or null when it is fine.
 *
 * Exported so tests can assert the decision directly, without a socket.
 */
export function inspectRequestTarget(rawUrl: string): string | null {
  const target = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  const queryAt = target.indexOf('?');
  let pathname = queryAt === -1 ? target : target.slice(0, queryAt);

  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    if (pathname.includes('\0')) return 'null byte in path';
    if (pathname.includes('\\')) return 'backslash in path';
    if (pathname.split('/').some((segment) => segment === '..')) return 'parent-directory segment';

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return 'malformed percent-encoding';
    }

    // Nothing left to decode: the path is in its canonical form and clean.
    if (decoded === pathname) return null;
    pathname = decoded;
  }

  // Still encoded after the allowed passes; refuse rather than guess.
  return 'excessively encoded path';
}

/** Express middleware: 400 for a traversal attempt, otherwise continue. */
export function rejectPathTraversal(req: Request, res: Response, next: NextFunction): void {
  const reason = inspectRequestTarget(req.url);
  if (reason === null) {
    next();
    return;
  }

  res.status(400).json({
    error: {
      status: 400,
      code: 'invalid_request_target',
      message: 'The request path is not valid.',
      detail: reason,
    },
  });
}
