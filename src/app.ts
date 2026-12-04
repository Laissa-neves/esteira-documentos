import express, { NextFunction, Request, Response } from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { documentCode, generatePdf } from './pdf/generator';
import { parseCsv } from './records/csv';
import { Document, DocumentStatus, Store, TemplateInput } from './store/types';
import {
  RecordData,
  VARIABLE_TYPES,
  VariableDef,
  findNullChars,
  render,
  unsupportedChar,
  validateRecord,
  validateTemplate,
} from './templates/engine';

interface AppOptions {
  store: Store;
  issuerName: string;
  maxAttempts: number;
  batchDeadlineMs: number;
  maxBatchSize: number;
  // chamado quando entra trabalho novo na fila
  onEnqueue?: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: DocumentStatus[] = ['na_fila', 'processando', 'concluido', 'falhou'];
const MAX_ERRORS = 50;
const MAX_INT = 2_147_483_647;

const idOf = (req: Request) => String(req.params.id);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTemplate(body: unknown): { input?: TemplateInput; errors: string[] } {
  if (!isObject(body)) return { errors: ['corpo da requisição inválido'] };
  const errors: string[] = [];

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) errors.push('name é obrigatório');
  if (name.length > 120) errors.push('name aceita até 120 caracteres');
  const invalidChar = unsupportedChar(name);
  if (invalidChar) errors.push(`name tem caractere que a fonte do PDF não aceita: ${invalidChar}`);

  const text = typeof body.body === 'string' ? body.body : '';
  if (!text.trim()) errors.push('body é obrigatório');

  const variables: VariableDef[] = [];
  if (!Array.isArray(body.variables)) {
    errors.push('variables deve ser uma lista');
  } else {
    for (const item of body.variables) {
      if (!isObject(item) || typeof item.name !== 'string' || !VARIABLE_TYPES.includes(item.type as never)) {
        errors.push(`cada variável precisa de name e type (${VARIABLE_TYPES.join(', ')})`);
        break;
      }
      variables.push({ name: item.name.trim(), type: item.type as VariableDef['type'], required: item.required !== false });
    }
  }

  if (body.sample !== undefined && !isObject(body.sample)) errors.push('sample deve ser um objeto');
  else if (findNullChars(body.sample).length > 0) errors.push('sample tem caractere nulo (U+0000)');
  if (errors.length > 0) return { errors };

  const templateErrors = validateTemplate(text, variables);
  if (templateErrors.length > 0) return { errors: templateErrors };
  return { input: { name, body: text, variables, sample: (body.sample as RecordData) ?? {} }, errors: [] };
}

// versão é um inteiro positivo que cabe no integer do PostgreSQL; fora disso não existe
function parseVersion(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return null;
  const version = Number(value);
  return version >= 1 && version <= MAX_INT ? version : null;
}

// o caminho do arquivo no servidor não sai na resposta
function publicDocument(doc: Document) {
  const { filePath, ...rest } = doc;
  return {
    ...rest,
    code: documentCode(doc.number),
    pdfUrl: doc.status === 'concluido' && filePath ? `/documents/${doc.id}/pdf` : null,
  };
}

export function createApp(options: AppOptions) {
  const { store } = options;
  const app = express();

  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ type: 'text/csv', limit: '2mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // identificação de demonstração: quem chama diz quem é no cabeçalho X-Usuario
  function requireUser(req: Request, res: Response, next: NextFunction) {
    const user = (req.get('X-Usuario') ?? '').trim();
    if (!user || user.length > 120) {
      res.status(400).json({ error: 'informe o cabeçalho X-Usuario' });
      return;
    }
    res.locals.user = user;
    next();
  }

  app.param(['id'], (_req, res, next, id: string) => {
    if (!UUID.test(id)) {
      res.status(404).json({ error: 'não encontrado' });
      return;
    }
    next();
  });

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  app.get('/templates', async (_req, res) => {
    res.json(await store.listTemplates());
  });

  app.post('/templates', requireUser, async (req, res) => {
    const { input, errors } = parseTemplate(req.body);
    if (!input) return res.status(400).json({ error: 'modelo inválido', details: errors });
    res.status(201).json(await store.createTemplate(input, res.locals.user));
  });

  app.get('/templates/:id', async (req, res) => {
    const version = req.query.version === undefined ? undefined : parseVersion(req.query.version);
    if (version === null) return res.status(404).json({ error: 'modelo não encontrado' });
    const template = await store.getTemplate(idOf(req), version);
    if (!template || (version === undefined && template.deletedAt)) {
      return res.status(404).json({ error: 'modelo não encontrado' });
    }
    res.json(template);
  });

  app.get('/templates/:id/versions', async (req, res) => {
    const versions = await store.listTemplateVersions(idOf(req));
    if (versions.length === 0) return res.status(404).json({ error: 'modelo não encontrado' });
    res.json(versions);
  });

  // editar não altera a versão anterior: grava uma nova
  app.put('/templates/:id', requireUser, async (req, res) => {
    const { input, errors } = parseTemplate(req.body);
    if (!input) return res.status(400).json({ error: 'modelo inválido', details: errors });
    const template = await store.updateTemplate(idOf(req), input, res.locals.user);
    if (!template) return res.status(404).json({ error: 'modelo não encontrado' });
    res.json(template);
  });

  app.delete('/templates/:id', requireUser, async (req, res) => {
    const deleted = await store.deleteTemplate(idOf(req), res.locals.user);
    if (!deleted) return res.status(404).json({ error: 'modelo não encontrado' });
    res.status(204).end();
  });

  // sem data no corpo, usa os dados de exemplo do modelo; ?format=pdf devolve o PDF
  app.post('/templates/:id/preview', async (req, res) => {
    const template = await store.getTemplate(idOf(req));
    if (!template || template.deletedAt) return res.status(404).json({ error: 'modelo não encontrado' });

    const data = isObject(req.body?.data) ? req.body.data : template.sample;
    const { text, errors } = render(template.body, template.variables, data);
    if (req.query.format !== 'pdf') {
      return res.json({ templateId: template.id, version: template.version, text, errors });
    }
    const pdf = await generatePdf({
      issuer: options.issuerName,
      title: template.name,
      text,
      number: null,
      generatedAt: new Date(),
    });
    res.type('application/pdf').send(pdf);
  });

  app.get('/batches', async (_req, res) => {
    res.json(await store.listBatches(20));
  });

  // registros em JSON ({ templateId, records }), CSV em texto ({ templateId, csv })
  // ou o arquivo CSV no corpo, com Content-Type text/csv e ?templateId=
  app.post('/batches', requireUser, async (req, res) => {
    const fromFile = typeof req.body === 'string';
    const templateId = fromFile ? req.query.templateId : req.body?.templateId;
    if (typeof templateId !== 'string' || !UUID.test(templateId)) {
      return res.status(400).json({ error: 'templateId é obrigatório' });
    }
    const template = await store.getTemplate(templateId);
    if (!template || template.deletedAt) return res.status(404).json({ error: 'modelo não encontrado' });

    let records: unknown;
    const csv = fromFile ? req.body : req.body?.csv;
    if (typeof csv === 'string') {
      try {
        records = parseCsv(csv);
      } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
      }
    } else {
      records = req.body?.records;
    }

    if (!Array.isArray(records) || records.length === 0 || !records.every(isObject)) {
      return res.status(400).json({ error: 'envie ao menos um registro em records ou csv' });
    }
    if (records.length > options.maxBatchSize) {
      return res.status(400).json({ error: `o lote aceita até ${options.maxBatchSize} registros` });
    }

    // o lote só entra na fila se todos os registros estiverem certos
    const details = records.flatMap((record, index) =>
      validateRecord(template.variables, record).map((error) => ({ record: index + 1, ...error })),
    );
    if (details.length > 0) {
      return res.status(422).json({
        error: `${details.length} problema(s) nos registros`,
        details: details.slice(0, MAX_ERRORS),
      });
    }

    const batch = await store.createBatch(
      {
        template,
        records,
        maxAttempts: options.maxAttempts,
        deadlineAt: new Date(Date.now() + options.batchDeadlineMs),
      },
      res.locals.user,
    );
    options.onEnqueue?.();
    res.status(201).json(batch);
  });

  app.get('/batches/:id', async (req, res) => {
    const batch = await store.getBatch(idOf(req));
    if (!batch) return res.status(404).json({ error: 'lote não encontrado' });
    res.json(batch);
  });

  app.get('/batches/:id/documents', async (req, res) => {
    const status = req.query.status;
    if (status !== undefined && !STATUSES.includes(status as DocumentStatus)) {
      return res.status(400).json({ error: `status aceita ${STATUSES.join(', ')}` });
    }
    if (!(await store.getBatch(idOf(req)))) return res.status(404).json({ error: 'lote não encontrado' });
    const documents = await store.listDocuments(idOf(req), status as DocumentStatus | undefined);
    res.json(documents.map(publicDocument));
  });

  app.post('/batches/:id/retry-failed', requireUser, async (req, res) => {
    if (!(await store.getBatch(idOf(req)))) return res.status(404).json({ error: 'lote não encontrado' });
    const now = new Date();
    const deadlineAt = new Date(now.getTime() + options.batchDeadlineMs);
    const requeued = await store.retryFailed(idOf(req), res.locals.user, now, deadlineAt);
    if (requeued > 0) options.onEnqueue?.();
    res.json({ requeued, batch: await store.getBatch(idOf(req)) });
  });

  app.get('/documents/:id', async (req, res) => {
    const doc = await store.getDocument(idOf(req));
    if (!doc) return res.status(404).json({ error: 'documento não encontrado' });
    res.json(publicDocument(doc));
  });

  app.get('/documents/:id/pdf', async (req, res) => {
    const doc = await store.getDocument(idOf(req));
    if (!doc) return res.status(404).json({ error: 'documento não encontrado' });
    if (doc.status !== 'concluido' || !doc.filePath || !existsSync(doc.filePath)) {
      return res.status(409).json({ error: 'o PDF deste documento ainda não foi gerado' });
    }
    res.type('application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${documentCode(doc.number)}.pdf"`);
    res.sendFile(path.resolve(doc.filePath));
  });

  app.post('/documents/:id/retry', requireUser, async (req, res) => {
    const existing = await store.getDocument(idOf(req));
    if (!existing) return res.status(404).json({ error: 'documento não encontrado' });
    const now = new Date();
    const deadlineAt = new Date(now.getTime() + options.batchDeadlineMs);
    const doc = await store.retryDocument(idOf(req), res.locals.user, now, deadlineAt);
    if (!doc) return res.status(409).json({ error: 'só é possível reenviar documento com status falhou' });
    options.onEnqueue?.();
    res.json(publicDocument(doc));
  });

  app.get('/audit', async (req, res) => {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    // no PostgreSQL esses filtros são uuid: id mal formado daria erro no banco
    for (const key of ['batchId', 'templateId']) {
      const value = req.query[key];
      if (value !== undefined && value !== '' && (typeof value !== 'string' || !UUID.test(value))) {
        return res.status(400).json({ error: `${key} deve ser um UUID` });
      }
    }
    for (const key of ['user', 'action']) {
      const value = req.query[key];
      if (value !== undefined && (typeof value !== 'string' || value.includes('\u0000'))) {
        return res.status(400).json({ error: `${key} inválido` });
      }
    }
    const limit = Number(req.query.limit);
    res.json(
      await store.listAudit({
        batchId: text(req.query.batchId),
        templateId: text(req.query.templateId),
        user: text(req.query.user),
        action: text(req.query.action),
        limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100,
      }),
    );
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'não encontrado' });
  });

  // corpo que não é JSON válido e demais erros respondem em JSON, sem expor detalhes
  app.use((error: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    // erro 4xx do Express (JSON mal formado, corpo grande demais, charset desconhecido) volta com o mesmo status
    const status = error.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message = status === 415 ? 'tipo de conteúdo ou charset não aceito' : 'corpo da requisição inválido';
      return res.status(status).json({ error: message });
    }
    console.error(error);
    res.status(500).json({ error: 'erro interno' });
  });

  return app;
}
