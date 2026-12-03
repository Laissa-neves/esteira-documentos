import { createApp } from './app';
import { config } from './config';
import { createGenerator } from './queue/generate';
import { Worker } from './queue/worker';
import { MemoryStore } from './store/memory';
import { PgStore } from './store/pg';
import { Store } from './store/types';
import { seedTemplates } from './templates/seed';

async function main() {
  const store: Store = config.databaseUrl ? new PgStore(config.databaseUrl) : new MemoryStore();

  // na primeira subida, grava os modelos de exemplo
  if ((await store.listTemplates()).length === 0) {
    for (const template of seedTemplates) await store.createTemplate(template, 'sistema');
  }

  const simulation = {
    failureRate: config.simulateFailureRate,
    delayRate: config.simulateDelayRate,
    delayMs: config.simulateDelayMs,
  };
  const generator = createGenerator({
    store,
    outputDir: config.outputDir,
    issuerName: config.issuerName,
    simulation,
  });
  const worker = new Worker(store, generator, {
    concurrency: config.concurrency,
    attemptTimeoutMs: config.attemptTimeoutMs,
    retryBaseMs: config.retryBaseMs,
    retryMaxMs: config.retryMaxMs,
  });
  worker.start(config.workerIntervalMs);

  const app = createApp({
    store,
    issuerName: config.issuerName,
    maxAttempts: config.maxAttempts,
    batchDeadlineMs: config.batchDeadlineMs,
    maxBatchSize: config.maxBatchSize,
    onEnqueue: () => {
      worker.tick().catch((error) => console.error('falha na fila:', error));
    },
  });

  app.listen(config.port, () => {
    const storage = config.databaseUrl ? 'PostgreSQL' : 'memória';
    const simulated = simulation.failureRate > 0 || simulation.delayRate > 0 ? ', com simulação de falhas' : '';
    console.log(`esteira de documentos na porta ${config.port} (${storage}${simulated})`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
