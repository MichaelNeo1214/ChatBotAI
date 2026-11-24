import { createApp } from './app.ts';
import { config } from './config.ts';
import { closeDb } from './db/index.ts';
import { provider } from './providers/index.ts';
import { purgeExpiredSessions, purgeExpiredUserSessions } from './db/users.ts';

const purged = purgeExpiredSessions();
const purgedUserSessions = purgeExpiredUserSessions();

const server = createApp().listen(config.port, () => {
  console.log(`ChatBotAI backend listening on http://localhost:${config.port}`);
  console.log(`  env      ${config.env}`);
  console.log(`  provider ${provider.name}`);
  console.log(`  database ${config.databasePath}`);
  if (purged > 0) console.log(`  purged   ${purged} expired session(s)`);
  if (purgedUserSessions > 0)
    console.log(`  purged   ${purgedUserSessions} expired user_session(s)`);
});

function shutdown(signal: string): void {
  console.log(`\n${signal} received, shutting down.`);
  server.close(() => {
    closeDb();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
