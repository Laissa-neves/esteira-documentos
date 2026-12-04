import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { MemoryStore } from '../src/store/memory';
import { letter, records } from './helpers';

const as = (user: string) => ({ 'X-Usuario': user });

// hora de cada ação, da primeira para a última
const TIMES = [
  '2026-12-01T09:00:00.000Z',
  '2026-12-01T09:15:00.000Z',
  '2026-12-01T10:30:00.000Z',
  '2026-12-01T11:45:00.000Z',
  '2026-12-01T13:05:00.000Z',
];

afterEach(() => {
  vi.useRealTimers();
});

async function scenario() {
  // só o Date é trocado, para o relógio de cada ação ser conhecido sem parar os timers do supertest
  vi.useFakeTimers({ toFake: ['Date'] });
  const at = (index: number) => vi.setSystemTime(new Date(TIMES[index]));
  const store = new MemoryStore();
  const app = createApp({ store, issuerName: 'Empresa Exemplo', maxAttempts: 1, batchDeadlineMs: 60_000, maxBatchSize: 10 });

  at(0);
  const template = (await request(app).post('/templates').set(as('ana@exemplo.com')).send(letter)).body;
  at(1);
  await request(app).put(`/templates/${template.id}`).set(as('ana@exemplo.com')).send(letter);
  at(2);
  const batch = (
    await request(app).post('/batches').set(as('bruno@exemplo.com')).send({ templateId: template.id, records: records(2) })
  ).body;

  // os dois documentos falham na geração
  for (const doc of await store.claimNext(2, new Date())) {
    await store.markFailed(doc.id, 'gerador fora do ar', new Date());
  }
  const [first] = await store.listDocuments(batch.id);
  at(3);
  await request(app).post(`/documents/${first.id}/retry`).set(as('carla@exemplo.com'));
  at(4);
  await request(app).post(`/batches/${batch.id}/retry-failed`).set(as('bruno@exemplo.com'));

  return { app, template, batch, first };
}

describe('trilha de auditoria', () => {
  it('guarda quem fez, quando, com qual modelo e versão', async () => {
    const { app, template, batch, first } = await scenario();
    const { body } = await request(app).get('/audit');

    // da mais recente para a mais antiga
    expect(body.map((entry: { action: string }) => entry.action)).toEqual([
      'falhas_reenviadas',
      'documento_reenviado',
      'lote_criado',
      'modelo_editado',
      'modelo_criado',
    ]);
    expect(body[2]).toMatchObject({
      action: 'lote_criado',
      user: 'bruno@exemplo.com',
      templateId: template.id,
      templateVersion: 2,
      batchId: batch.id,
      detail: '2 documento(s)',
    });
    expect(body[1]).toMatchObject({
      user: 'carla@exemplo.com',
      batchId: batch.id,
      documentId: first.id,
      templateVersion: 2,
      detail: 'gerador fora do ar',
    });
    expect(body[0]).toMatchObject({ user: 'bruno@exemplo.com', detail: '1 documento(s)' });
    // cada registro leva a hora em que a ação aconteceu
    expect(body.map((entry: { at: string }) => entry.at)).toEqual([...TIMES].reverse());
  });

  it('filtra por lote, usuário e ação', async () => {
    const { app, batch } = await scenario();
    const actions = async (query: string) =>
      (await request(app).get(`/audit?${query}`)).body.map((entry: { action: string }) => entry.action);

    expect(await actions(`batchId=${batch.id}`)).toEqual(['falhas_reenviadas', 'documento_reenviado', 'lote_criado']);
    expect(await actions('user=ana@exemplo.com')).toEqual(['modelo_editado', 'modelo_criado']);
    expect(await actions('action=lote_criado')).toEqual(['lote_criado']);
    expect(await actions('limit=2')).toHaveLength(2);
  });

  it('recusa filtro de lote ou modelo que não é UUID', async () => {
    const { app, batch } = await scenario();
    const badBatch = await request(app).get('/audit?batchId=abc');
    expect(badBatch.status).toBe(400);
    expect(badBatch.body).toEqual({ error: 'batchId deve ser um UUID' });
    expect((await request(app).get('/audit?templateId=123')).status).toBe(400);
    expect((await request(app).get(`/audit?batchId=${batch.id}&batchId=${batch.id}`)).status).toBe(400);
    expect((await request(app).get('/audit?batchId=')).status).toBe(200);
  });

  it('não registra o que foi recusado', async () => {
    const store = new MemoryStore();
    const app = createApp({ store, issuerName: 'Empresa Exemplo', maxAttempts: 1, batchDeadlineMs: 60_000, maxBatchSize: 10 });

    await request(app).post('/templates').send(letter);
    await request(app).post('/templates').set(as('ana@exemplo.com')).send({ ...letter, body: '{{outra}}' });

    expect((await request(app).get('/audit')).body).toEqual([]);
  });
});
