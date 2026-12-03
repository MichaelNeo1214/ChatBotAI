import { config } from './config.ts';

// The durable mirror has to restore the file BEFORE anything imports the
// database layer: several repositories prepare statements at module scope,
// and preparing a statement opens the database. Hence the dynamic imports
// below — a static `import { createApp }` would run first and create an empty
// file that the restore then (correctly) refuses to overwrite.
const { ensureDurableRestored } = await import('./db/durable.ts');
await ensureDurableRestored(config.databasePath);

const { createApp } = await import('./app.ts');
const { closeDb } = await import('./db/index.ts');
const { provider } = await import('./providers/index.ts');
const { purgeExpiredSessions, purgeExpiredUserSessions } = await import('./db/users.ts');
const { getTaskScheduler } = await import('./services/tasks/scheduler.ts');

const purged = purgeExpiredSessions();
const purgedUserSessions = purgeExpiredUserSessions();

const scheduler = getTaskScheduler();

const server = createApp().listen(config.port, () => {
  console.log(`ChatBotAI backend listening on http://localhost:${config.port}`);
  console.log(`  env      ${config.env}`);
  console.log(`  provider ${provider.name}`);
  console.log(`  database ${config.databasePath}`);
  if (purged > 0) console.log(`  purged   ${purged} expired session(s)`);
  if (purgedUserSessions > 0)
    console.log(`  purged   ${purgedUserSessions} expired user_session(s)`);
  // Scheduled tasks run on the server, never in an open tab. A disabled
  // deployment (ENABLE_SCHEDULED_TASKS=false) starts no timer at all.
  scheduler.start();
});

function shutdown(signal: string): void {
  console.log(`\n${signal} received, shutting down.`);
  scheduler.stop();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
