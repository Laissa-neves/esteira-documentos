import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { MemoryStore } from '../src/store/memory';
import { PgStore } from '../src/store/pg';
import { Store } from '../src/store/types';
import { seedIfNew, seedTemplates } from '../src/templates/seed';
import { letter, records } from './helpers';

const schema = readFileSync(path.join(__dirname, '..', 'db', 'init.sql'), 'utf8');

// PostgreSQL em memória (PGlite) no lugar do pool do pg; uma conexão só, com o schema de db/init.sql
async function pgStore(): Promise<PgStore> {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  await db.exec(schema);
  const client = {
    query: (text: string, params?: unknown[]) => db.query(text, params),
    release: () => {},
  };
  const pool = { query: client.query, connect: async () => client, on: () => pool, end: () => db.close() };
  return new PgStore(pool as unknown as Pool);
}

const stores: Array<[string, () => Promise<Store>]> = [
  ['memória', async () => new MemoryStore()],
  ['PostgreSQL', pgStore],
];

const USER = 'ana@exemplo.com';

async function batchOf(store: Store, total: number, now = new Date()) {
  const template = await store.createTemplate(letter, USER);
  const batch = await store.createBatch(
    { template, records: records(total), maxAttempts: 3, deadlineAt: new Date(now.getTime() + 60_000) },
    USER,
  );
  return { template, batch };
}

afterEach(() => {
  vi.useRealTimers();
});

describe.each(stores)('armazenamento em %s', (_name, create) => {
  it('documento entra na fila com o relógio da aplicação', async () => {
    const store = await create();
    // relógio da aplicação atrasado em relação ao do banco
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2020-01-01T12:00:00Z'));
    const { batch } = await batchOf(store, 1);

    const [doc] = await store.listDocuments(batch.id);
    expect(doc.nextAttemptAt.toISOString()).toBe('2020-01-01T12:00:00.000Z');
    expect(await store.claimNext(1, new Date('2020-01-01T12:00:01Z'))).toHaveLength(1);
  });

  it('grava os modelos de exemplo só em banco novo', async () => {
    const store = await create();
    expect(await seedIfNew(store)).toBe(true);
    const seeded = await store.listTemplates();
    expect(seeded).toHaveLength(seedTemplates.length);

    // excluir todos não faz o exemplo voltar na próxima subida
    for (const template of seeded) await store.deleteTemplate(template.id, USER);
    expect(await seedIfNew(store)).toBe(false);
    expect(await store.listTemplates()).toEqual([]);
  });

  it('grava modelo, versões e lote', async () => {
    const store = await create();
    const { template, batch } = await batchOf(store, 3);
    await store.updateTemplate(template.id, { ...letter, name: 'Aviso novo' }, USER);

    expect((await store.listTemplateVersions(template.id)).map((t) => t.version)).toEqual([2, 1]);
    expect((await store.getTemplate(template.id, 1))?.name).toBe('Aviso de vencimento');
    expect(await store.getBatch(batch.id)).toMatchObject({ total: 3, queued: 3, status: 'na_fila' });
  });

  it('retira da fila, conclui e registra na auditoria', async () => {
    const store = await create();
    const { batch } = await batchOf(store, 2);
    const claimed = await store.claimNext(5, new Date(Date.now() + 1000));
    expect(claimed.map((doc) => doc.attempts)).toEqual([1, 1]);

    await store.markDone(claimed[0].id, '/tmp/a.pdf', new Date());
    await store.markFailed(claimed[1].id, 'erro', new Date());
    expect(await store.getBatch(batch.id)).toMatchObject({ done: 1, failed: 1, status: 'concluido_com_falhas' });
    expect((await store.listAudit({ batchId: batch.id })).map((entry) => entry.action)).toEqual(['lote_criado']);
  });

  it('tentativa que voltou para a fila por demora não grava resultado', async () => {
    const store = await create();
    const { batch } = await batchOf(store, 3);
    const [slow, failing, retrying] = await store.claimNext(3, new Date(Date.now() + 1000));

    // o worker demorou: os três voltam para a fila antes de ele terminar
    expect(await store.requeueStale(new Date(Date.now() + 60_000))).toBe(3);
    await store.markDone(slow.id, '/tmp/atrasado.pdf', new Date());
    await store.markFailed(failing.id, 'erro atrasado', new Date());
    await store.scheduleRetry(retrying.id, 'erro atrasado', new Date(Date.now() + 3_600_000));

    const docs = await store.listDocuments(batch.id);
    expect(docs.map((doc) => [doc.status, doc.filePath, doc.error])).toEqual([
      ['na_fila', null, null],
      ['na_fila', null, null],
      ['na_fila', null, null],
    ]);
    // e continuam prontos para outro worker
    expect(await store.claimNext(3, new Date(Date.now() + 1000))).toHaveLength(3);
  });
});

describe.each(stores)('rotas com armazenamento em %s', (_name, create) => {
  const as = { 'X-Usuario': USER };
  const build = async () =>
    createApp({ store: await create(), issuerName: 'Empresa Exemplo', maxAttempts: 1, batchDeadlineMs: 60_000, maxBatchSize: 10 });

  it('versão fora da faixa do integer responde 404', async () => {
    const app = await build();
    const { id } = (await request(app).post('/templates').set(as).send(letter)).body;
    for (const version of ['99999999999', '2147483648', '0', '-1', '1.5', 'abc']) {
      expect((await request(app).get(`/templates/${id}?version=${version}`)).status, version).toBe(404);
    }
    expect((await request(app).get(`/templates/${id}?version=1`)).status).toBe(200);
  });

  it('recusa caractere nulo no registro, nos dados de exemplo e no filtro da auditoria', async () => {
    const app = await build();
    const { id } = (await request(app).post('/templates').set(as).send(letter)).body;
    const record = { ...records(1)[0], extra: { nota: 'a\u0000b' } };

    const batch = await request(app).post('/batches').set(as).send({ templateId: id, records: [record] });
    expect(batch.status).toBe(422);
    expect(batch.body.details).toEqual([
      { record: 1, variable: 'extra.nota', message: 'caractere nulo (U+0000) não é aceito' },
    ]);

    const named = await request(app)
      .post('/batches')
      .set(as)
      .send({ templateId: id, records: [{ ...records(1)[0], 'cliente.nome': 'Caio\u0000' }] });
    expect(named.body.details).toEqual([
      { record: 1, variable: 'cliente.nome', message: 'caractere nulo (U+0000) não é aceito' },
    ]);

    const sample = await request(app).post('/templates').set(as).send({ ...letter, sample: { x: '\u0000' } });
    expect(sample.status).toBe(400);
    expect((await request(app).get('/audit?user=a%00b')).status).toBe(400);
  });

  it('filtro da auditoria com id que não é UUID responde 400', async () => {
    const app = await build();
    expect((await request(app).get('/audit?batchId=abc')).status).toBe(400);
    expect((await request(app).get('/audit?templateId=abc')).status).toBe(400);
  });
});
