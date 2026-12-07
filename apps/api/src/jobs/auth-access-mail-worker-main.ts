import 'dotenv/config';
import { startAuthAccessMailWorker } from './auth-access-mail-worker.js';

let runtime: Awaited<ReturnType<typeof startAuthAccessMailWorker>> | null = null;
let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (runtime) await runtime.stop();
  console.log(JSON.stringify({ event: 'auth_mail_worker_shutdown', signal }));
  process.exit(0);
}

process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

const isMain = process.argv[1] && (process.argv[1].endsWith('auth-access-mail-worker-main.js') || process.argv[1].endsWith('auth-access-mail-worker-main.ts'));
if (isMain && process.env.NODE_ENV !== 'test') {
  startAuthAccessMailWorker({ log: event => console.log(JSON.stringify({ event })) })
    .then(value => { runtime = value; })
    .catch(() => {
      console.error(JSON.stringify({ event: 'auth_mail_worker_startup_failed' }));
      process.exit(1);
    });
}
