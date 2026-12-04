import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { ROOT_DIR, STATIC_FILES, STATIC_MOUNTS, config } from './config.ts';
import { errorHandler, notFoundHandler } from './middleware/errors.ts';
import { identifyOwner } from './middleware/owner.ts';
import { rejectPathTraversal } from './middleware/path-guard.ts';
import { trafficMiddleware } from './middleware/traffic.ts';
import { activityRouter } from './routes/activity.ts';
import { adminRouter } from './routes/admin.ts';
import { agentsRouter } from './routes/agents.ts';
import { assistantsRouter } from './routes/assistants.ts';
import { authRouter } from './routes/auth.ts';
import { billingRouter } from './routes/billing.ts';
import { byokRouter } from './routes/byok.ts';
import { changelogRouter } from './routes/changelog.ts';
import { cmsPublicRouter } from './routes/cms.ts';
import { developerRouter } from './routes/developer.ts';
import { featuresRouter } from './routes/features.ts';
import { publicApiRouter } from './routes/public-api.ts';
import { requireFeatureFlag } from './services/feature-flags.ts';
import { canvasRouter } from './routes/canvas.ts';
import { chatsRouter } from './routes/chats.ts';
import { chatRouter } from './routes/chat.ts';
import { collectionsRouter } from './routes/collections.ts';
import { conversationsRouter } from './routes/conversations.ts';
import { dataAnalysisRouter } from './routes/data-analysis.ts';
import { feedbackRouter } from './routes/feedback.ts';
import { healthRouter } from './routes/health.ts';
import { imageRouter } from './routes/image.ts';
import { imagesRouter } from './routes/images.ts';
import { integrationsRouter } from './routes/integrations.ts';
import { knowledgeRouter } from './routes/knowledge.ts';
import { memoriesRouter } from './routes/memories.ts';
import { globalSearchRouter } from './routes/global-search.ts';
import { modelsRouter } from './routes/models.ts';
import { notificationsRouter } from './routes/notifications.ts';
import { privacyRouter } from './routes/privacy.ts';
import { projectsRouter } from './routes/projects.ts';
import { researchRouter } from './routes/research.ts';
import { searchRouter } from './routes/search.ts';
import { settingsRouter } from './routes/settings.ts';
import { sandboxRouter } from './routes/sandbox.ts';
import { sharesRouter } from './routes/shares.ts';
import { storageRouter } from './routes/storage.ts';
import { tasksRouter } from './routes/tasks.ts';
import { toolsRouter } from './routes/tools.ts';
import { usageRouter } from './routes/usage.ts';
import { voiceRouter } from './routes/voice.ts';
import { workspacesRouter } from './routes/workspaces.ts';

/**
 * Headers a browser may send on a cross-origin request.
 *
 * The three X-Provider-* headers carry the caller's bring-your-own-key, so a
 * whitelisted origin is useless without them being allowed here.
 */
const ALLOWED_REQUEST_HEADERS = [
  'Content-Type',
  'X-Provider-Key',
  'X-Provider-Base-Url',
  'X-Provider-Model',
].join(', ');

function cors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_REQUEST_HEADERS);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    // The preflight is only answered with CORS headers for allowlisted origins
    // above, so an unknown origin gets a bare 204 that grants it nothing.
    res.sendStatus(204);
    return;
  }
  next();
}

/**
 * Mounts the frontend from an explicit allowlist.
 *
 * The previous implementation served ROOT_DIR, which put data/chatbot.db —
 * every user's password hash, session token hash and stored message — plus
 * src/, test/ and node_modules/ on the open web. Only the handful of paths the
 * browser actually requests are mounted now, so anything added to the repo
 * root later is private unless it is listed in config.STATIC_MOUNTS /
 * config.STATIC_FILES.
 */
/** Sends the app shell for a client-side route. */
function serveShell(_req: Request, res: Response): void {
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
}

function serveStatic(app: express.Express): void {
  for (const mount of STATIC_MOUNTS) {
    app.use(`/${mount}`, express.static(path.join(ROOT_DIR, mount), { index: false }));
  }

  // STATIC_FILES includes the public legal pages (privacy.html and
  // terms.html). They are registered here, outside every /api guard, so they
  // answer 200 without a session — the OAuth branding review and the sign-in
  // footer both fetch them before a user has an account.
  for (const file of STATIC_FILES) {
    app.get(`/${file}`, (_req: Request, res: Response) => {
      res.sendFile(path.join(ROOT_DIR, file), (err?: Error) => {
        if (err && !res.headersSent) res.status(404).end();
      });
    });
  }

  // The app shell. SPA-style extension resolution is intentionally NOT enabled:
  // a request for "/src/app" must 404, not silently return index.html.
  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(ROOT_DIR, 'index.html'));
  });
  app.get('/index.html', (_req: Request, res: Response) => {
    res.sendFile(path.join(ROOT_DIR, 'index.html'));
  });

  // Client-side routes. These must resolve to the shell on a hard load, not
  // 404 — the whole point of /c/:id and /share/:shareId is that they can be
  // pasted into another browser. vercel.json declares the same rewrites for the
  // deployed build, so both environments behave identically.
  app.get('/c/:id', serveShell);
  app.get('/share/:shareId', serveShell);

  // Anything left is a miss, including every path inside the allowlist that
  // does not exist. Answering here keeps Express from falling through to the
  // error handler with a stack trace.
  app.use(notFoundHandler);
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Refuse traversal attempts before anything resolves a path.
  app.use(rejectPathTraversal);

  // Measured HTTP traffic for the admin Network usage panel. It only counts
  // bytes this process actually read and wrote; it never claims host-wide
  // interface counters.
  app.use(trafficMiddleware);

  // Security headers. Vercel sets these via vercel.json, but this server is
  // also run directly, and without them it is trivially framable, sniffable
  // and script-injectable. The CSP mirrors the Vercel one: every script,
  // stylesheet and font is served from this origin (see vendor/), so no CDN
  // host is needed. Browser-side network access is limited to the Supabase
  // project used by cloud sync and the translation endpoint.
  app.use((req: Request, res: Response, next: NextFunction) => {
    // The auth page compiles JSX in the browser with Babel Standalone, which
    // injects the transformed source as a new inline <script>. That is an
    // inline source, so this path needs 'unsafe-inline' and 'unsafe-eval'; the
    // main app, whose scripts are all external files, keeps the stricter
    // policy below. Everything else is the same on both paths.
    const isAuthPage = req.path.indexOf('/components/auth/') === 0;
    // Babel Standalone compiles the JSX in the browser and injects the result
    // as an inline <script>, so 'unsafe-inline' and 'unsafe-eval' are required
    // here. Firebase's Google provider additionally injects
    // apis.google.com/js/api.js and Google's Sign-In helpers at popup time;
    // without those hosts in script-src the popup fails with
    // `auth/internal-error` and nothing is logged but a CSP violation.
    const scriptSrc = isAuthPage
      ? "'self' 'unsafe-eval' 'unsafe-inline' https://apis.google.com " +
        "https://www.gstatic.com https://accounts.google.com"
      : "'self'";
    // Firebase Auth is called from the browser only on the sign-in page: the
    // popup resolves through <project>.firebaseapp.com and the ID token comes
    // back from identitytoolkit. The main app proxies every AI call through
    // this server, so its connect-src stays limited to Supabase and the
    // translation endpoint it really uses.
    const connectSrc = isAuthPage
      ? "'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com " +
        "https://www.googleapis.com https://apis.google.com " +
        "https://firestore.googleapis.com https://*.firebaseio.com https://*.firebaseapp.com"
      : "'self' https://ydumwqgwoqwfhnyaskfe.supabase.co " +
        "wss://ydumwqgwoqwfhnyaskfe.supabase.co https://api.mymemory.translated.net";
    const frameSrc = isAuthPage
      ? "frame-src https://accounts.google.com https://*.firebaseapp.com https://*.google.com; "
      : '';
    // A Google account avatar comes from googleusercontent.com; the popup and
    // its button assets are served from gstatic.com.
    const imgSrc = isAuthPage
      ? "'self' data: blob: https://*.googleusercontent.com https://lh3.googleusercontent.com"
      : "'self' data: blob:";

    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; " +
        `script-src ${scriptSrc}; ` +
        // Explicit element policy: the Google Sign-In script is a classic
        // <script src>, and a browser that enforces script-src-elem falls back
        // to script-src only when this directive is absent. Being explicit
        // keeps both policies in step.
        (isAuthPage ? `script-src-elem ${scriptSrc}; ` : '') +
        "style-src 'self'; " +
        // KaTeX writes inline style attributes when it renders a formula.
        // style-src-attr covers only those attributes, not <style> or <link>.
        "style-src-attr 'unsafe-inline'; " +
        "font-src 'self' data:; " +
        `img-src ${imgSrc}; ` +
        `connect-src ${connectSrc}; ` +
        `worker-src 'self' blob:; ` +
        frameSrc +
        "manifest-src 'self'; " +
        "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Only directives browsers still implement: Chrome logs a DevTools warning
    // for interest-cohort, attribution-reporting, browsing-topics and the other
    // retired ad-targeting directives, and a warning in the console of every
    // page load is noise an operator has to learn to ignore. Camera is off
    // outright — voice mode records audio and never opens a video stream.
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
    if (req.secure || String(req.headers['x-forwarded-proto'] ?? '').includes('https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    }
    next();
  });

  // Off unless TRUST_PROXY says otherwise — see config.parseTrustProxy for why
  // enabling it blindly would let anyone spoof X-Forwarded-For.
  app.set('trust proxy', config.trustProxy);

  app.use(cors);
  // Knowledge uploads carry the file itself as base64, which is ~4/3 of the
  // byte count, so this prefix gets a larger ceiling than chat. The route still
  // enforces its own decoded-byte limit and validates every upload.
  app.use('/api/knowledge', express.json({ limit: '12mb' }));
  // Image requests carry base64 pixels (a source, a mask, up to four results),
  // so this prefix gets the same larger ceiling and must be registered before
  // the shared 6 MB parser or the shared one would reject the body first.
  app.use('/api/images', express.json({ limit: '12mb' }));
  // Audio arrives as base64 (~4/3 of the decoded bytes), and a one-minute
  // recording is already megabytes, so voice gets its own larger ceiling. The
  // routes still enforce the decoded-byte limit from VOICE_MAX_UPLOAD_BYTES.
  app.use('/api/voice', express.json({ limit: '20mb' }));
  // A spreadsheet arrives base64 for the data studio; XLSX of a few MB is
  // normal, and base64 inflates it by a third.
  app.use('/api/data-analysis', express.json({ limit: '16mb' }));
  app.use('/api/sandbox', express.json({ limit: '1mb' }));

  // A chat turn may carry base64 images, so the body ceiling has to match the
  // attachment budget in providers/attachments.ts (~3 MB of base64 plus text).
  // parseAttachments still validates every image; this only stops the parser
  // from rejecting a legitimate oversized-but-valid body before it gets there.
  app.use(express.json({ limit: '6mb' }));

  app.use('/api/health', healthRouter);
  // The retention policy is public: it is linked from the privacy page before
  // anyone signs in.
  app.use('/api/privacy', privacyRouter);

  // Everything below is scoped to a caller.
  app.use('/api', identifyOwner);
  app.use('/api/auth', authRouter);
  app.use('/api/canvas', canvasRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/chat', chatRouter);
  app.use('/api/image', requireFeatureFlag('ENABLE_IMAGE_GENERATION'));
  app.use('/api/image', imageRouter);
  app.use('/api/images', imagesRouter);
  app.use('/api/byok', byokRouter);
  app.use('/api/memories', requireFeatureFlag('ENABLE_MEMORY'));
  app.use('/api/memories', memoriesRouter);
  app.use('/api/models', modelsRouter);
  app.use('/api/chats', chatsRouter);
  app.use('/api/shares', sharesRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/knowledge', knowledgeRouter);
  // The global palette owns the more specific prefix and must be mounted first,
  // or `/api/search` would answer `/api/search/global` with a 404.
  app.use('/api/search', requireFeatureFlag('ENABLE_WEB_SEARCH'));
  app.use('/api/search/global', globalSearchRouter);
  app.use('/api/search', searchRouter);
  app.use('/api/research', researchRouter);
  app.use('/api/storage', storageRouter);
  app.use('/api/voice', requireFeatureFlag('ENABLE_VOICE_MODE'));
  app.use('/api/voice', voiceRouter);
  app.use('/api/tasks', requireFeatureFlag('ENABLE_SCHEDULED_TASKS'));
  app.use('/api/tasks', tasksRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/activity', activityRouter);
  app.use('/api/projects', requireFeatureFlag('ENABLE_PROJECTS'));
  app.use('/api/projects', projectsRouter);
  app.use('/api/workspaces', workspacesRouter);
  app.use('/api/collections', collectionsRouter);
  app.use('/api/assistants', requireFeatureFlag('ENABLE_CUSTOM_ASSISTANTS'));
  app.use('/api/assistants', assistantsRouter);
  app.use('/api/agents', agentsRouter);
  app.use('/api/tools', toolsRouter);
  app.use('/api/sandbox', requireFeatureFlag('ENABLE_CODE_INTERPRETER'));
  app.use('/api/sandbox', sandboxRouter);
  app.use('/api/data-analysis', requireFeatureFlag('ENABLE_CODE_INTERPRETER'));
  app.use('/api/data-analysis', dataAnalysisRouter);
  app.use('/api/integrations', integrationsRouter);
  app.use('/api/billing', billingRouter);
  app.use('/api/usage', usageRouter);
  app.use('/api/feedback', feedbackRouter);
  app.use('/api/changelog', changelogRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/developer', developerRouter);
  app.use('/api/v1', publicApiRouter);
  app.use('/api/cms/public', cmsPublicRouter);
  app.use('/api/features', featuresRouter);

  app.use('/api', notFoundHandler);

  serveStatic(app);

  app.use(errorHandler);

  return app;
}