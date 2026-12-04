import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/store/memory';
import { PgStore } from '../src/store/pg';
import { Store } from '../src/store/types';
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

describe.each(stores)('armazenamento em %s', (_name, create) => {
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
});
