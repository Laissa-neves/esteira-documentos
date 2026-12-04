import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delayFor, shouldFail, sleep } from '../src/queue/simulation';
import { Handler, Worker, retryDelay } from '../src/queue/worker';
import { MemoryStore } from '../src/store/memory';
import { Document } from '../src/store/types';
import { createBatch } from './helpers';

const START = new Date('2026-12-01T12:00:00Z');
const options = { concurrency: 2, attemptTimeoutMs: 1000, retryBaseMs: 1000, retryMaxMs: 60_000 };

const ok: Handler = async (doc) => `/tmp/${doc.number}.pdf`;
const broken: Handler = async () => {
  throw new Error('gerador fora do ar');
};
const elapsed = () => Date.now() - START.getTime();

describe('fila de documentos', () => {
  let store: MemoryStore;
  let stop: () => void = () => {};

  // liga o worker olhando a fila a cada 100 ms
  const run = (handler: Handler, custom = {}) => {
    const worker = new Worker(store, handler, { ...options, ...custom });
    stop = worker.start(100);
    return worker;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    store = new MemoryStore();
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('dois consumidores na mesma fila não pegam o mesmo documento', async () => {
    const { batch } = await createBatch(store, 9);
    const seen: number[] = [];
    const handler: Handler = async (doc, signal) => {
      seen.push(doc.number);
      await sleep(150, signal);
      return `/tmp/${doc.number}.pdf`;
    };
    const first = new Worker(store, handler, options);
    const second = new Worker(store, handler, options);

    // os dois olham a fila no mesmo instante, várias vezes
    for (let round = 0; round < 6; round += 1) {
      await Promise.all([first.tick(), second.tick()]);
      await vi.advanceTimersByTimeAsync(200);
    }

    expect([...seen].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido', done: 9 });
    expect((await store.listDocuments(batch.id)).every((doc) => doc.attempts === 1)).toBe(true);
  });

  it('processa na ordem de entrada, sem passar da concorrência', async () => {
    const { batch } = await createBatch(store, 5);
    const started: number[] = [];
    let active = 0;
    let peak = 0;
    run(async (doc, signal) => {
      started.push(doc.number);
      active += 1;
      peak = Math.max(peak, active);
      await sleep(300, signal);
      active -= 1;
      return 'ok.pdf';
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(started).toEqual([1, 2]);
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'processando', processing: 2, queued: 3 });

    await vi.advanceTimersByTimeAsync(300);
    expect(started).toEqual([1, 2, 3, 4]);

    await vi.advanceTimersByTimeAsync(600);
    expect(started).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido', done: 5 });
  });

  it('começa na fila e termina concluído, com o caminho do arquivo', async () => {
    const { batch } = await createBatch(store, 1);
    expect(batch.status).toBe('na_fila');

    run(ok);
    await vi.advanceTimersByTimeAsync(100);

    const [doc] = await store.listDocuments(batch.id);
    expect(doc).toMatchObject({ status: 'concluido', attempts: 1, filePath: '/tmp/1.pdf', error: null });
  });

  it('estoura o prazo da tentativa, avisa o gerador e agenda outra', async () => {
    const { batch } = await createBatch(store, 1);
    let aborted = false;
    let calls = 0;
    run(async (doc, signal) => {
      calls += 1;
      if (calls > 1) return ok(doc, signal);
      signal.addEventListener('abort', () => (aborted = true));
      await sleep(10_000, signal);
      return 'tarde.pdf';
    });

    await vi.advanceTimersByTimeAsync(100 + 1000);
    const [waiting] = await store.listDocuments(batch.id);
    expect(aborted).toBe(true);
    expect(waiting).toMatchObject({ status: 'na_fila', attempts: 1, error: 'prazo de 1000 ms estourado' });
    expect(waiting.nextAttemptAt.getTime() - Date.now()).toBe(1000);

    await vi.advanceTimersByTimeAsync(1000);
    const [done] = await store.listDocuments(batch.id);
    expect(done).toMatchObject({ status: 'concluido', attempts: 2, error: null });
  });

  it('tenta de novo com espera crescente e depois marca como falhou', async () => {
    const { batch } = await createBatch(store, 1, { maxAttempts: 4 });
    const attempts: number[] = [];
    run(async () => {
      attempts.push(elapsed());
      throw new Error('gerador fora do ar');
    });

    await vi.advanceTimersByTimeAsync(60_000);

    // esperas de 1 s, 2 s e 4 s entre as tentativas
    expect(attempts).toEqual([100, 1100, 3100, 7100]);
    const [doc] = await store.listDocuments(batch.id);
    expect(doc).toMatchObject({ status: 'falhou', attempts: 4, error: 'gerador fora do ar' });
    expect(doc.finishedAt).not.toBeNull();
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido_com_falhas', failed: 1 });
  });

  it('respeita o teto da espera', () => {
    expect(retryDelay(1, 1000, 5000)).toBe(1000);
    expect(retryDelay(2, 1000, 5000)).toBe(2000);
    expect(retryDelay(3, 1000, 5000)).toBe(4000);
    expect(retryDelay(4, 1000, 5000)).toBe(5000);
  });

  it('uma falha não segura os outros documentos do lote', async () => {
    const { batch } = await createBatch(store, 3, { maxAttempts: 1 });
    run(async (doc, signal) => (doc.number === 2 ? broken(doc, signal) : ok(doc, signal)));

    await vi.advanceTimersByTimeAsync(200);

    const docs = await store.listDocuments(batch.id);
    expect(docs.map((doc) => doc.status)).toEqual(['concluido', 'falhou', 'concluido']);
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido_com_falhas', done: 2, failed: 1 });
  });

  it('não agenda tentativa para depois da data-limite do lote', async () => {
    const { batch } = await createBatch(store, 1, { maxAttempts: 5, deadlineMs: 2500 });
    const attempts: number[] = [];
    run(async () => {
      attempts.push(elapsed());
      throw new Error('gerador fora do ar');
    });

    await vi.advanceTimersByTimeAsync(60_000);

    // a terceira tentativa cairia em 3,1 s, depois do limite de 2,5 s
    expect(attempts).toEqual([100, 1100]);
    const [doc] = await store.listDocuments(batch.id);
    expect(doc).toMatchObject({ status: 'falhou', attempts: 2 });
    expect(doc.error).toBe('gerador fora do ar (data-limite do lote vencida)');
  });

  it('documento que sai da fila depois da data-limite falha sem ser gerado', async () => {
    const { batch } = await createBatch(store, 1, { deadlineMs: 1000 });
    const handler = vi.fn(ok);

    await vi.advanceTimersByTimeAsync(5000);
    run(handler);
    await vi.advanceTimersByTimeAsync(100);

    expect(handler).not.toHaveBeenCalled();
    const [doc] = await store.listDocuments(batch.id);
    expect(doc).toMatchObject({ status: 'falhou', error: 'data-limite do lote vencida' });
  });

  it('reenvio manual zera as tentativas, renova o prazo e gera o documento', async () => {
    const { batch } = await createBatch(store, 1, { maxAttempts: 2, deadlineMs: 5000 });
    let healthy = false;
    run(async (doc, signal) => (healthy ? ok(doc, signal) : broken(doc, signal)));

    await vi.advanceTimersByTimeAsync(10_000);
    const [failed] = await store.listDocuments(batch.id);
    expect(failed).toMatchObject({ status: 'falhou', attempts: 2 });

    healthy = true;
    const now = new Date();
    const requeued = await store.retryDocument(failed.id, 'bruno@exemplo.com', now, new Date(now.getTime() + 5000));
    expect(requeued).toMatchObject({ status: 'na_fila', attempts: 0, manualRetries: 1 });
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'na_fila' });

    await vi.advanceTimersByTimeAsync(100);
    const [done] = await store.listDocuments(batch.id);
    expect(done).toMatchObject({ status: 'concluido', attempts: 1, manualRetries: 1 });
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido' });
  });

  it('só reenvia documento que falhou', async () => {
    const { batch } = await createBatch(store, 1);
    const [doc] = await store.listDocuments(batch.id);
    const now = new Date();
    expect(await store.retryDocument(doc.id, 'bruno@exemplo.com', now, now)).toBeNull();
    expect(await store.retryFailed(batch.id, 'bruno@exemplo.com', now, now)).toBe(0);
  });

  it('reenvia de uma vez todos os que falharam no lote', async () => {
    const { batch } = await createBatch(store, 4, { maxAttempts: 1 });
    let healthy = false;
    run(async (doc, signal) => (healthy || doc.number % 2 === 0 ? ok(doc, signal) : broken(doc, signal)));

    await vi.advanceTimersByTimeAsync(500);
    expect(await store.getBatch(batch.id)).toMatchObject({ done: 2, failed: 2 });

    healthy = true;
    const now = new Date();
    expect(await store.retryFailed(batch.id, 'bruno@exemplo.com', now, new Date(now.getTime() + 60_000))).toBe(2);

    await vi.advanceTimersByTimeAsync(500);
    expect(await store.getBatch(batch.id)).toMatchObject({ status: 'concluido', done: 4, failed: 0 });
  });

  it('devolve à fila o documento que ficou preso em processando', async () => {
    const { batch } = await createBatch(store, 1);
    // outro worker pegou o documento e caiu antes de terminar
    await store.claimNext(1, new Date());

    run(ok);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await store.listDocuments(batch.id))[0].status).toBe('processando');

    await vi.advanceTimersByTimeAsync(2000);
    expect((await store.listDocuments(batch.id))[0]).toMatchObject({ status: 'concluido', attempts: 2 });
  });
});

describe('simulação de falha e atraso', () => {
  const simulation = { failureRate: 0.25, delayRate: 0.5, delayMs: 8000 };
  const doc = (number: number, extra: Partial<Document> = {}) =>
    ({ number, attempts: 1, manualRetries: 0, ...extra }) as Document;
  const numbers = Array.from({ length: 12 }, (_, i) => i + 1);

  it('falha sempre na mesma parcela dos documentos', () => {
    const failing = numbers.filter((number) => shouldFail(doc(number), simulation));
    expect(failing).toEqual([4, 8, 12]);
    expect(shouldFail(doc(4, { attempts: 3 }), simulation)).toBe(true);
  });

  it('deixa passar depois do reenvio manual', () => {
    expect(shouldFail(doc(4, { manualRetries: 1 }), simulation)).toBe(false);
  });

  it('atrasa só a primeira tentativa', () => {
    const delayed = numbers.filter((number) => delayFor(doc(number), simulation) > 0);
    expect(delayed).toHaveLength(6);
    expect(delayFor(doc(delayed[0], { attempts: 2 }), simulation)).toBe(0);
  });

  it('desligada, não interfere', () => {
    const off = { failureRate: 0, delayRate: 0, delayMs: 8000 };
    expect(numbers.some((number) => shouldFail(doc(number), off) || delayFor(doc(number), off) > 0)).toBe(false);
  });
});
