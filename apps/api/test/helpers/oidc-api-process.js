process.env.NODE_ENV = 'test';
const { app } = await import('../../dist/server.js');
const { closeDbPool } = await import('../../dist/db/pool.js');

const server = app.listen(0, '127.0.0.1', () => {
  process.send?.({ type: 'ready', port: server.address().port });
});

process.on('message', async message => {
  if (message?.type !== 'shutdown') return;
  server.close(async () => {
    await closeDbPool();
    process.exit(0);
  });
});
