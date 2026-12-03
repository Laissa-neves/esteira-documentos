import 'dotenv/config';

function int(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function rate(name: string): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 0;
}

export const config = {
  port: int('PORT', 3000),
  outputDir: process.env.OUTPUT_DIR || 'storage',
  issuerName: process.env.ISSUER_NAME || 'Empresa Exemplo Serviços Ltda.',
  concurrency: int('WORKER_CONCURRENCY', 3),
  workerIntervalMs: int('WORKER_INTERVAL_MS', 500),
  attemptTimeoutMs: int('ATTEMPT_TIMEOUT_MS', 5000),
  maxAttempts: int('MAX_ATTEMPTS', 3),
  retryBaseMs: int('RETRY_BASE_MS', 2000),
  retryMaxMs: int('RETRY_MAX_MS', 30000),
  batchDeadlineMs: int('BATCH_DEADLINE_MS', 600000),
  maxBatchSize: int('MAX_BATCH_SIZE', 500),
  simulateFailureRate: rate('SIMULATE_FAILURE_RATE'),
  simulateDelayRate: rate('SIMULATE_DELAY_RATE'),
  simulateDelayMs: int('SIMULATE_DELAY_MS', 8000),
  databaseUrl: process.env.DATABASE_URL ?? '',
};
