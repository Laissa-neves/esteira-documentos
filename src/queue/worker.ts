import { ClaimedDocument, Store } from '../store/types';

// gera o documento e devolve o caminho do arquivo; o sinal avisa quando o prazo estoura
export type Handler = (doc: ClaimedDocument, signal: AbortSignal) => Promise<string>;

export interface WorkerOptions {
  concurrency: number;
  attemptTimeoutMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export const DEADLINE_ERROR = 'data-limite do lote vencida';

// espera antes da próxima tentativa: dobra a cada falha, até o teto
export function retryDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs);
}

export class Worker {
  private active = 0;
  private claiming = false;

  constructor(
    private store: Store,
    private handler: Handler,
    private options: WorkerOptions,
  ) {}

  // retira da fila o que couber na concorrência e processa sem esperar o fim
  async tick(): Promise<number> {
    if (this.claiming) return 0;
    this.claiming = true;
    try {
      const free = this.options.concurrency - this.active;
      if (free <= 0) return 0;

      const now = Date.now();
      await this.store.requeueStale(new Date(now - this.options.attemptTimeoutMs * 3));
      const docs = await this.store.claimNext(free, new Date(now));
      this.active += docs.length;
      for (const doc of docs) {
        this.process(doc)
          .catch((error) => console.error(`falha ao processar ${doc.id}:`, error))
          .finally(() => {
            this.active -= 1;
            // vaga livre: puxa o próximo sem esperar o intervalo
            this.tick().catch((error) => console.error('falha na fila:', error));
          });
      }
      return docs.length;
    } finally {
      this.claiming = false;
    }
  }

  private async process(doc: ClaimedDocument) {
    const deadline = doc.deadlineAt.getTime();
    if (Date.now() > deadline) {
      return this.store.markFailed(doc.id, DEADLINE_ERROR, new Date());
    }
    if (doc.attempts > doc.maxAttempts) {
      return this.store.markFailed(doc.id, doc.error ?? 'tentativas esgotadas', new Date());
    }

    try {
      const filePath = await this.attempt(doc);
      await this.store.markDone(doc.id, filePath, new Date());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const nextAttemptAt = Date.now() + retryDelay(doc.attempts, this.options.retryBaseMs, this.options.retryMaxMs);

      if (doc.attempts >= doc.maxAttempts) {
        await this.store.markFailed(doc.id, reason, new Date());
      } else if (nextAttemptAt > deadline) {
        await this.store.markFailed(doc.id, `${reason} (${DEADLINE_ERROR})`, new Date());
      } else {
        await this.store.scheduleRetry(doc.id, reason, new Date(nextAttemptAt));
      }
    }
  }

  private attempt(doc: ClaimedDocument): Promise<string> {
    const controller = new AbortController();
    const { attemptTimeoutMs } = this.options;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`prazo de ${attemptTimeoutMs} ms estourado`));
      }, attemptTimeoutMs);
      this.handler(doc, controller.signal)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  start(intervalMs: number) {
    const timer = setInterval(() => {
      this.tick().catch((error) => console.error('falha na fila:', error));
    }, intervalMs);
    return () => clearInterval(timer);
  }
}
