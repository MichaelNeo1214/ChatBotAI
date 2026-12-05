/**
 * GET /api/health - Vercel Serverless Function.
 *
 * Mirrors the Express route of the same name so the frontend behaves
 * identically in both deployments. The UI reads `demo` to decide whether to
 * show the "this server has no AI key configured" banner: with no key the boot
 * provider is the mock, which streams canned replies, and that must never be
 * mistaken for a working free tier.
 *
 * Only non-sensitive state is returned. No key, base URL or path is echoed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../src/config.ts';
import { DEFAULT_MODEL_LABEL } from '../src/providers/presets.ts';
import { isDemoProvider } from '../src/providers/index.ts';
import { getPublicSupabaseConfig } from '../src/supabase-url.ts';

type Req = IncomingMessage;
type Res = ServerResponse;

export default function handler(req: Req, res: Res): void {
  if ((req.method ?? 'GET').toUpperCase() === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'GET, OPTIONS');
    res.end();
    return;
  }

  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, OPTIONS');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { status: 405, code: 'method_not_allowed', message: 'Use GET for /api/health.' } }));
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(
    JSON.stringify({
      status: 'ok',
      env: config.env,
      provider: isDemoProvider() ? 'mock' : config.provider.name,
      defaultModel: DEFAULT_MODEL_LABEL,
      demo: isDemoProvider(),
      /**
       * Accounts are always available: sign-in is served by the same Express
       * engine as every other route (api/[...path].ts), not by Supabase.
       * Supabase is only used for optional cloud sync.
       */
      auth: true,
      /**
       * Server-side conversation storage. Every /api/conversations route is
       * served by the same Express engine as auth (api/[...path].ts), so the
       * serverless build has it too. Reporting false made signed-in users stay
       * in local-only mode and never import their account chats.
       */
      conversations: true,
      // The browser needs the project URL and the publishable anon key to talk
      // to Supabase directly. The anon key is public by design and Row Level
      // Security is what protects the rows.
      //
      // The service-role key is NEVER returned here. It bypasses RLS, so
      // handing it to a browser would expose every row in the project to
      // anyone who opened devtools. getPublicSupabaseConfig() also rejects a
      // service-role key that was pasted into SUPABASE_ANON_KEY by mistake.
      supabase: getPublicSupabaseConfig(),
      uptimeSeconds: Math.round(process.uptime()),
    }),
  );
}