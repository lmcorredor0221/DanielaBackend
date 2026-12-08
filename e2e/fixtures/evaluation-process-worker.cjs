'use strict';

async function readCommand() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input);
}

async function main() {
  const command = await readCommand();
  if (!command || !['consume', 'replay'].includes(command.mode) || !command.tenantId) {
    throw new Error('Invalid isolated evaluation process command.');
  }
  const [{ getDbPool, closeDbPool }, { executeJob }, { OutboxWorker }] = await Promise.all([
    import('../../apps/api/dist/db/pool.js'),
    import('../../apps/api/dist/jobs/handlers.js'),
    import('../../apps/api/dist/jobs/outbox-worker.js')
  ]);
  const pool = getDbPool();
  let result;
  try {
    if (command.mode === 'consume') {
      const deliveries = [];
      const boss = {
        async send(queue, data) {
          const jobResult = await executeJob(queue, data);
          deliveries.push({ queue, eventId: data.eventId, result: jobResult });
          return `isolated-${data.eventId}`;
        }
      };
      const worker = new OutboxWorker(pool, boss, {
        tenantId: command.tenantId,
        eventTypes: ['evaluate_evidence'],
        batchSize: 10,
        maxRetries: 3
      });
      const processedCount = await worker.processBatch();
      result = { processedCount, deliveries };
    } else {
      if (!command.eventData?.eventId || command.eventData.tenantId !== command.tenantId
          || !command.eventData.sessionId) throw new Error('Invalid evaluation event payload.');
      result = { eventId: command.eventData.eventId, job: await executeJob('evaluate_evidence', command.eventData) };
    }
  } finally {
    await closeDbPool();
  }
  process.stdout.write(JSON.stringify({ processId: process.pid, mode: command.mode, ...result }) + '\n');
}

main().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
