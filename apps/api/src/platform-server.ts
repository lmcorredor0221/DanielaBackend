import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { loadPlatformConfig } from './config/platform-config.js';
import { assertPlatformDbRole, createPlatformPool } from './db/platform-pool.js';
import { createPlatformApp } from './platform-app.js';

export async function startPlatformServer(env: Record<string, string | undefined> = process.env) {
  const config = loadPlatformConfig(env);
  const pool = createPlatformPool(config);
  try {
    await assertPlatformDbRole(pool, config.controlSchema);
    const app = createPlatformApp(pool, config);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const listener = app.listen(config.port, config.host, () => resolve(listener));
      listener.once('error', reject);
    });
    return { server, pool, config };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const running = await startPlatformServer();
  console.log(`[Daniela Platform] API activa en http://${running.config.host}:${running.config.port}`);
  const shutdown = async () => {
    await new Promise((resolve) => running.server.close(resolve));
    await running.pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
