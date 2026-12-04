import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { createGenerator } from '../src/queue/generate';
import { Worker } from '../src/queue/worker';
import { MemoryStore } from '../src/store/memory';
import { letter, records, tempDir, waitFor } from './helpers';

const USER = { 'X-Usuario': 'ana@exemplo.com' };
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

// monta o serviço em memória; com worker: true, a fila roda de verdade e grava em pasta temporária
function build({ worker = false, failureRate = 0 } = {}) {
  const store = new MemoryStore();
  let onEnqueue: (() => void) | undefined;
  if (worker) {
    const generator = createGenerator({
      store,
      outputDir: tempDir(),
      issuerName: 'Empresa Exemplo Serviços Ltda.',
      simulation: { failureRate, delayRate: 0, delayMs: 0 },
    });
    const queue = new Worker(store, generator, {
      concurrency: 2,
      attemptTimeoutMs: 2000,
      retryBaseMs: 10,
      retryMaxMs: 50,
    });
    onEnqueue = () => {
      queue.tick();
    };
    stops.push(queue.start(20));
  }
  const app = createApp({
    store,
    issuerName: 'Empresa Exemplo Serviços Ltda.',
    maxAttempts: 2,
    batchDeadlineMs: 60_000,
    maxBatchSize: 10,
    onEnqueue,
  });
  return { app, store };
}

async function createTemplate(app: ReturnType<typeof build>['app']) {
  const response = await request(app).post('/templates').set(USER).send(letter);
  return response.body as { id: string; version: number };
}

describe('modelos', () => {
  it('cria, lista e consulta um modelo', async () => {
    const { app } = build();
    const created = await request(app).post('/templates').set(USER).send(letter);

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Aviso de vencimento', version: 1, createdBy: 'ana@exemplo.com' });

    const list = await request(app).get('/templates');
    expect(list.body).toHaveLength(1);
    const found = await request(app).get(`/templates/${created.body.id}`);
    expect(found.body.body).toBe(letter.body);
  });

  it('recusa modelo com variável não declarada', async () => {
    const { app } = build();
    const response = await request(app)
      .post('/templates')
      .set(USER)
      .send({ ...letter, body: `${letter.body} {{cliente.cpf}}` });

    expect(response.status).toBe(400);
    expect(response.body.details).toEqual(['variável usada no corpo e não declarada: cliente.cpf']);
  });

  it('recusa modelo sem nome, sem corpo ou com tipo desconhecido', async () => {
    const { app } = build();
    const empty = await request(app).post('/templates').set(USER).send({ variables: [] });
    expect(empty.status).toBe(400);
    expect(empty.body.details).toEqual(['name é obrigatório', 'body é obrigatório']);

    const badType = await request(app)
      .post('/templates')
      .set(USER)
      .send({ name: 'Recibo', body: '{{valor}}', variables: [{ name: 'valor', type: 'numero' }] });
    expect(badType.status).toBe(400);
  });

  it('recusa nome de modelo com caractere que a fonte do PDF não codifica', async () => {
    const { app } = build();
    const response = await request(app).post('/templates').set(USER).send({ ...letter, name: 'Aviso → cliente' });
    expect(response.status).toBe(400);
    expect(response.body.details).toEqual(['name tem caractere que a fonte do PDF não aceita: "→" (U+2192)']);
  });

  it('editar cria uma versão nova e mantém a anterior', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const edited = await request(app)
      .put(`/templates/${id}`)
      .set({ 'X-Usuario': 'bruno@exemplo.com' })
      .send({ ...letter, name: 'Aviso de vencimento (novo texto)' });

    expect(edited.body).toMatchObject({ id, version: 2, createdBy: 'bruno@exemplo.com' });

    const versions = await request(app).get(`/templates/${id}/versions`);
    expect(versions.body.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    const first = await request(app).get(`/templates/${id}?version=1`);
    expect(first.body.name).toBe('Aviso de vencimento');
    expect((await request(app).get(`/templates/${id}`)).body.version).toBe(2);
  });

  it('exclui o modelo da lista sem apagar as versões', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);

    expect((await request(app).delete(`/templates/${id}`).set(USER)).status).toBe(204);
    expect((await request(app).get('/templates')).body).toEqual([]);
    expect((await request(app).get(`/templates/${id}`)).status).toBe(404);
    expect((await request(app).get(`/templates/${id}?version=1`)).status).toBe(200);
    expect((await request(app).delete(`/templates/${id}`).set(USER)).status).toBe(404);
  });

  it('pré-visualiza com os dados de exemplo ou com os dados enviados', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);

    const sample = await request(app).post(`/templates/${id}/preview`);
    expect(sample.body.text).toContain('Olá, Marina Duarte. Sua parcela de R$ 119,90 vence em 10/12/2026.');
    expect(sample.body.errors).toEqual([]);

    const custom = await request(app)
      .post(`/templates/${id}/preview`)
      .send({ data: { cliente: { nome: 'Caio Figueira' }, valor: 'x' } });
    expect(custom.body.text).toContain('Olá, Caio Figueira.');
    expect(custom.body.errors.map((e: { variable: string }) => e.variable)).toEqual(['valor', 'vencimento']);
  });

  it('pré-visualiza em PDF', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const response = await request(app).post(`/templates/${id}/preview?format=pdf`).buffer(true).parse(binary);

    expect(response.headers['content-type']).toContain('application/pdf');
    expect(response.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('exige o cabeçalho X-Usuario para alterar', async () => {
    const { app } = build();
    const response = await request(app).post('/templates').send(letter);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'informe o cabeçalho X-Usuario' });
  });

  it('responde 404 em JSON para id desconhecido ou mal formado', async () => {
    const { app } = build();
    expect((await request(app).get(`/templates/${UNKNOWN_ID}`)).status).toBe(404);
    const malformed = await request(app).get('/templates/abc');
    expect(malformed.status).toBe(404);
    expect(malformed.body).toEqual({ error: 'não encontrado' });
  });
});

// lê a resposta binária inteira em um Buffer
function binary(res: NodeJS.ReadableStream, done: (error: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
}

describe('lotes', () => {
  it('cria um lote com um documento por registro, na versão atual do modelo', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    await request(app).put(`/templates/${id}`).set(USER).send(letter);

    const response = await request(app).post('/batches').set(USER).send({ templateId: id, records: records(3) });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      templateId: id,
      templateVersion: 2,
      createdBy: 'ana@exemplo.com',
      status: 'na_fila',
      total: 3,
      queued: 3,
    });

    const documents = await request(app).get(`/batches/${response.body.id}/documents`);
    expect(documents.body).toHaveLength(3);
    expect(documents.body[0]).toMatchObject({ code: 'DOC-000001', status: 'na_fila', templateVersion: 2, pdfUrl: null });
    expect(documents.body[0]).not.toHaveProperty('filePath');
  });

  it('aceita CSV em texto e arquivo CSV no corpo', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const csv = 'cliente.nome;valor;vencimento\nMarina Duarte;"1.234,50";10/12/2026\nRafael Antunes;89,90;2026-12-11\n';

    const inline = await request(app).post('/batches').set(USER).send({ templateId: id, csv });
    expect(inline.body).toMatchObject({ total: 2 });

    const file = await request(app)
      .post(`/batches?templateId=${id}`)
      .set(USER)
      .set('Content-Type', 'text/csv')
      .send(csv);
    expect(file.status).toBe(201);
    expect(file.body).toMatchObject({ total: 2 });
  });

  it('recusa o lote inteiro quando um registro tem problema', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const response = await request(app)
      .post('/batches')
      .set(USER)
      .send({ templateId: id, records: [...records(1), { 'cliente.nome': 'Caio Figueira', valor: 'abc' }] });

    expect(response.status).toBe(422);
    expect(response.body.details).toEqual([
      { record: 2, variable: 'valor', message: 'valor inválido, use 1234.56, 1234,56 ou 1.234,56' },
      { record: 2, variable: 'vencimento', message: 'variável obrigatória faltando' },
    ]);
    expect((await request(app).get('/batches')).body).toEqual([]);
  });

  it('valida modelo, registros e tamanho do lote', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const post = (body: object) => request(app).post('/batches').set(USER).send(body);

    expect((await post({ records: records(1) })).status).toBe(400);
    expect((await post({ templateId: UNKNOWN_ID, records: records(1) })).status).toBe(404);
    expect((await post({ templateId: id, records: [] })).status).toBe(400);
    expect((await post({ templateId: id, csv: 'a;b\n"1' })).status).toBe(400);
    expect((await post({ templateId: id, records: records(11) })).body.error).toBe('o lote aceita até 10 registros');
    expect((await request(app).post('/batches').send({ templateId: id, records: records(1) })).status).toBe(400);
  });

  it('gera os PDFs e deixa baixar', async () => {
    const { app } = build({ worker: true });
    const { id } = await createTemplate(app);
    const batch = await request(app).post('/batches').set(USER).send({ templateId: id, records: records(3) });

    await waitFor(async () => (await request(app).get(`/batches/${batch.body.id}`)).body.status === 'concluido');

    const documents = await request(app).get(`/batches/${batch.body.id}/documents?status=concluido`);
    expect(documents.body).toHaveLength(3);
    const pdf = await request(app).get(documents.body[0].pdfUrl).buffer(true).parse(binary);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.headers['content-disposition']).toContain('DOC-000001.pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('não entrega PDF de documento que ainda não foi gerado', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const batch = await request(app).post('/batches').set(USER).send({ templateId: id, records: records(1) });
    const documents = await request(app).get(`/batches/${batch.body.id}/documents`);

    const response = await request(app).get(`/documents/${documents.body[0].id}/pdf`);
    expect(response.status).toBe(409);
    const retry = await request(app).post(`/documents/${documents.body[0].id}/retry`).set(USER);
    expect(retry.status).toBe(409);
  });

  it('termina com falhas e conclui depois do reenvio', async () => {
    const { app } = build({ worker: true, failureRate: 0.5 });
    const { id } = await createTemplate(app);
    const batch = await request(app).post('/batches').set(USER).send({ templateId: id, records: records(4) });
    const url = `/batches/${batch.body.id}`;

    await waitFor(async () => (await request(app).get(url)).body.status === 'concluido_com_falhas');
    expect((await request(app).get(url)).body).toMatchObject({ done: 2, failed: 2 });

    const failed = await request(app).get(`${url}/documents?status=falhou`);
    expect(failed.body[0]).toMatchObject({ attempts: 2, error: 'falha simulada na geração' });

    // um documento sozinho, depois o restante do lote
    const one = await request(app).post(`/documents/${failed.body[0].id}/retry`).set({ 'X-Usuario': 'bruno@exemplo.com' });
    expect(one.body).toMatchObject({ status: 'na_fila', attempts: 0, manualRetries: 1 });
    const rest = await request(app).post(`${url}/retry-failed`).set({ 'X-Usuario': 'carla@exemplo.com' });
    expect(rest.body.requeued).toBe(1);

    await waitFor(async () => (await request(app).get(url)).body.status === 'concluido');
    expect((await request(app).get(url)).body).toMatchObject({ done: 4, failed: 0 });
  });

  it('reenviar falhas de um lote sem falhas não muda nada', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const batch = await request(app).post('/batches').set(USER).send({ templateId: id, records: records(1) });

    const response = await request(app).post(`/batches/${batch.body.id}/retry-failed`).set(USER);
    expect(response.body.requeued).toBe(0);
    expect((await request(app).post(`/batches/${UNKNOWN_ID}/retry-failed`).set(USER)).status).toBe(404);
  });

  it('responde em JSON quando o corpo não é JSON válido', async () => {
    const { app } = build();
    const response = await request(app).post('/batches').set(USER).set('Content-Type', 'application/json').send('{quebrado');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'corpo da requisição inválido' });
  });

  it('charset desconhecido responde 415, não erro interno', async () => {
    const { app } = build();
    const { id } = await createTemplate(app);
    const csv = await request(app)
      .post(`/batches?templateId=${id}`)
      .set(USER)
      .set('Content-Type', 'text/csv; charset=xyz')
      .send('cliente.nome;valor;vencimento\nCaio;10;2026-12-10');
    expect(csv.status).toBe(415);
    expect(csv.body).toEqual({ error: 'tipo de conteúdo ou charset não aceito' });

    const json = await request(app).post('/batches').set(USER).set('Content-Type', 'application/json; charset=xyz').send('{}');
    expect(json.status).toBe(415);
  });
});
