import { Pool, PoolClient } from 'pg';
import {
  AuditAction,
  AuditEntry,
  AuditFilter,
  BatchSummary,
  ClaimedDocument,
  Document,
  DocumentStatus,
  NewBatch,
  Store,
  Template,
  TemplateInput,
  batchStatus,
} from './types';

const TEMPLATE_COLUMNS = `
  t.id, v.version, v.name, v.body, v.variables, v.sample,
  v.created_at AS "createdAt", v.created_by AS "createdBy", t.deleted_at AS "deletedAt"`;

const DOCUMENT_COLUMNS = `
  d.id, d.number::int AS number, d.batch_id AS "batchId", d.template_id AS "templateId",
  d.template_version AS "templateVersion", d.data, d.status, d.attempts,
  d.max_attempts AS "maxAttempts", d.manual_retries AS "manualRetries",
  d.next_attempt_at AS "nextAttemptAt", d.started_at AS "startedAt",
  d.finished_at AS "finishedAt", d.error, d.file_path AS "filePath", d.created_at AS "createdAt"`;

const BATCH_SUMMARY = `
  SELECT b.id, b.template_id AS "templateId", b.template_version AS "templateVersion",
         b.template_name AS "templateName", b.created_by AS "createdBy",
         b.created_at AS "createdAt", b.deadline_at AS "deadlineAt",
         count(d.id)::int AS total,
         count(d.id) FILTER (WHERE d.status = 'na_fila')::int AS queued,
         count(d.id) FILTER (WHERE d.status = 'processando')::int AS processing,
         count(d.id) FILTER (WHERE d.status = 'concluido')::int AS done,
         count(d.id) FILTER (WHERE d.status = 'falhou')::int AS failed
    FROM batches b
    LEFT JOIN documents d ON d.batch_id = b.id`;

type Queryable = Pick<PoolClient, 'query'>;

interface AuditInput {
  action: AuditAction;
  user: string;
  templateId?: string;
  templateVersion?: number;
  batchId?: string;
  documentId?: string;
  detail?: string | null;
}

function logAudit(db: Queryable, entry: AuditInput) {
  return db.query(
    `INSERT INTO audit_log (action, user_name, template_id, template_version, batch_id, document_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      entry.action,
      entry.user,
      entry.templateId ?? null,
      entry.templateVersion ?? null,
      entry.batchId ?? null,
      entry.documentId ?? null,
      entry.detail ?? null,
    ],
  );
}

type BatchRow = Omit<BatchSummary, 'status'>;
const withStatus = (row: BatchRow): BatchSummary => ({ ...row, status: batchStatus(row) });

export class PgStore implements Store {
  private pool: Pool;

  // recebe a URL do banco ou um pool já pronto (os testes usam um banco em memória)
  constructor(connection: string | Pool) {
    this.pool = typeof connection === 'string' ? new Pool({ connectionString: connection }) : connection;
    // conexão ociosa que cai não pode derrubar o processo
    this.pool.on('error', (error) => console.error('conexão com o banco perdida:', error.message));
  }

  close() {
    return this.pool.end();
  }

  // a alteração e o registro de auditoria entram juntos ou não entram
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listTemplates() {
    const { rows } = await this.pool.query<Template>(
      `SELECT ${TEMPLATE_COLUMNS}
         FROM templates t
         JOIN template_versions v ON v.template_id = t.id
        WHERE t.deleted_at IS NULL
          AND v.version = (SELECT max(version) FROM template_versions WHERE template_id = t.id)
        ORDER BY v.name`,
    );
    return rows;
  }

  // a exclusão só marca deleted_at, então a linha continua na tabela
  async hasTemplates() {
    const { rows } = await this.pool.query<{ found: boolean }>('SELECT EXISTS (SELECT 1 FROM templates) AS found');
    return rows[0].found;
  }

  async getTemplate(id: string, version?: number) {
    // fora da faixa do integer, o cast no banco daria erro
    if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 2_147_483_647)) return null;
    const { rows } = await this.pool.query<Template>(
      `SELECT ${TEMPLATE_COLUMNS}
         FROM templates t
         JOIN template_versions v ON v.template_id = t.id
        WHERE t.id = $1 AND ($2::int IS NULL OR v.version = $2)
        ORDER BY v.version DESC
        LIMIT 1`,
      [id, version ?? null],
    );
    return rows[0] ?? null;
  }

  async listTemplateVersions(id: string) {
    const { rows } = await this.pool.query<Template>(
      `SELECT ${TEMPLATE_COLUMNS}
         FROM templates t
         JOIN template_versions v ON v.template_id = t.id
        WHERE t.id = $1
        ORDER BY v.version DESC`,
      [id],
    );
    return rows;
  }

  private insertVersion(db: Queryable, id: string, version: number, input: TemplateInput, user: string) {
    return db.query(
      `INSERT INTO template_versions (template_id, version, name, body, variables, sample, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
      [id, version, input.name, input.body, JSON.stringify(input.variables), JSON.stringify(input.sample), user],
    );
  }

  async createTemplate(input: TemplateInput, user: string) {
    const id = await this.transaction(async (client) => {
      const { rows } = await client.query('INSERT INTO templates DEFAULT VALUES RETURNING id');
      const templateId: string = rows[0].id;
      await this.insertVersion(client, templateId, 1, input, user);
      await logAudit(client, {
        action: 'modelo_criado',
        user,
        templateId,
        templateVersion: 1,
        detail: input.name,
      });
      return templateId;
    });
    return (await this.getTemplate(id)) as Template;
  }

  async updateTemplate(id: string, input: TemplateInput, user: string) {
    const updated = await this.transaction(async (client) => {
      // a trava no modelo impede duas edições de gravarem a mesma versão
      const { rows } = await client.query(
        `SELECT (SELECT max(version) FROM template_versions WHERE template_id = t.id) AS current
           FROM templates t
          WHERE t.id = $1 AND t.deleted_at IS NULL
            FOR UPDATE`,
        [id],
      );
      if (rows.length === 0) return false;
      const version: number = rows[0].current + 1;
      await this.insertVersion(client, id, version, input, user);
      await logAudit(client, {
        action: 'modelo_editado',
        user,
        templateId: id,
        templateVersion: version,
        detail: input.name,
      });
      return true;
    });
    return updated ? this.getTemplate(id) : null;
  }

  async deleteTemplate(id: string, user: string) {
    return this.transaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE templates t SET deleted_at = now()
          WHERE t.id = $1 AND t.deleted_at IS NULL
        RETURNING (SELECT max(version) FROM template_versions WHERE template_id = t.id) AS version,
                  (SELECT name FROM template_versions WHERE template_id = t.id ORDER BY version DESC LIMIT 1) AS name`,
        [id],
      );
      if (rows.length === 0) return false;
      await logAudit(client, {
        action: 'modelo_excluido',
        user,
        templateId: id,
        templateVersion: rows[0].version,
        detail: rows[0].name,
      });
      return true;
    });
  }

  async createBatch({ template, records, maxAttempts, deadlineAt }: NewBatch, user: string) {
    // a fila compara next_attempt_at com o relógio da aplicação, então ele nasce desse mesmo relógio
    const now = new Date();
    const id = await this.transaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO batches (template_id, template_version, template_name, created_by, created_at, deadline_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [template.id, template.version, template.name, user, now, deadlineAt],
      );
      const batchId: string = rows[0].id;
      await client.query(
        `INSERT INTO documents (batch_id, template_id, template_version, data, max_attempts, next_attempt_at, created_at)
         SELECT $1, $2, $3, record, $4, $6::timestamptz, $6::timestamptz
           FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS item (record, position)
          ORDER BY position`,
        [batchId, template.id, template.version, maxAttempts, JSON.stringify(records), now],
      );
      await logAudit(client, {
        action: 'lote_criado',
        user,
        templateId: template.id,
        templateVersion: template.version,
        batchId,
        detail: `${records.length} documento(s)`,
      });
      return batchId;
    });
    return (await this.getBatch(id)) as BatchSummary;
  }

  async listBatches(limit: number) {
    const { rows } = await this.pool.query<BatchRow>(
      `${BATCH_SUMMARY} GROUP BY b.id ORDER BY b.created_at DESC LIMIT $1`,
      [limit],
    );
    return rows.map(withStatus);
  }

  async getBatch(id: string) {
    const { rows } = await this.pool.query<BatchRow>(`${BATCH_SUMMARY} WHERE b.id = $1 GROUP BY b.id`, [id]);
    return rows[0] ? withStatus(rows[0]) : null;
  }

  async listDocuments(batchId: string, status?: DocumentStatus) {
    const { rows } = await this.pool.query<Document>(
      `SELECT ${DOCUMENT_COLUMNS} FROM documents d
        WHERE d.batch_id = $1 AND ($2::text IS NULL OR d.status = $2)
        ORDER BY d.number`,
      [batchId, status ?? null],
    );
    return rows;
  }

  async getDocument(id: string) {
    const { rows } = await this.pool.query<Document>(
      `SELECT ${DOCUMENT_COLUMNS} FROM documents d WHERE d.id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  // SKIP LOCKED: dois workers nunca pegam o mesmo documento, e um não espera o outro
  async claimNext(limit: number, now: Date) {
    const { rows } = await this.pool.query<ClaimedDocument>(
      `UPDATE documents d
          SET status = 'processando', attempts = d.attempts + 1, started_at = $2
         FROM batches b
        WHERE b.id = d.batch_id
          AND d.id IN (
            SELECT id FROM documents
             WHERE status = 'na_fila' AND next_attempt_at <= $2
             ORDER BY number
             LIMIT $1
               FOR UPDATE SKIP LOCKED)
      RETURNING ${DOCUMENT_COLUMNS}, b.deadline_at AS "deadlineAt"`,
      [limit, now],
    );
    return rows.sort((a, b) => a.number - b.number);
  }

  // só documento em processamento: tentativa atrasada que já voltou para a fila não sobrescreve nada
  async markDone(id: string, filePath: string, now: Date) {
    await this.pool.query(
      `UPDATE documents SET status = 'concluido', file_path = $2, error = NULL, finished_at = $3
        WHERE id = $1 AND status = 'processando'`,
      [id, filePath, now],
    );
  }

  async scheduleRetry(id: string, error: string, nextAttemptAt: Date) {
    await this.pool.query(
      `UPDATE documents SET status = 'na_fila', error = $2, next_attempt_at = $3
        WHERE id = $1 AND status = 'processando'`,
      [id, error, nextAttemptAt],
    );
  }

  async markFailed(id: string, error: string, now: Date) {
    await this.pool.query(
      `UPDATE documents SET status = 'falhou', error = $2, finished_at = $3
        WHERE id = $1 AND status = 'processando'`,
      [id, error, now],
    );
  }

  async requeueStale(startedBefore: Date) {
    const { rowCount } = await this.pool.query(
      `UPDATE documents SET status = 'na_fila' WHERE status = 'processando' AND started_at < $1`,
      [startedBefore],
    );
    return rowCount ?? 0;
  }

  private async requeue(client: PoolClient, where: string, id: string, now: Date, deadlineAt: Date) {
    const { rows } = await client.query<Document>(
      `UPDATE documents d
          SET status = 'na_fila', attempts = 0, manual_retries = d.manual_retries + 1,
              next_attempt_at = $2, finished_at = NULL
        WHERE d.status = 'falhou' AND ${where} = $1
      RETURNING ${DOCUMENT_COLUMNS}`,
      [id, now],
    );
    if (rows.length > 0) {
      await client.query('UPDATE batches SET deadline_at = $2 WHERE id = $1', [rows[0].batchId, deadlineAt]);
    }
    return rows;
  }

  async retryDocument(id: string, user: string, now: Date, deadlineAt: Date) {
    return this.transaction(async (client) => {
      const [doc] = await this.requeue(client, 'd.id', id, now, deadlineAt);
      if (!doc) return null;
      await logAudit(client, {
        action: 'documento_reenviado',
        user,
        templateId: doc.templateId,
        templateVersion: doc.templateVersion,
        batchId: doc.batchId,
        documentId: doc.id,
        detail: doc.error,
      });
      return doc;
    });
  }

  async retryFailed(batchId: string, user: string, now: Date, deadlineAt: Date) {
    return this.transaction(async (client) => {
      const docs = await this.requeue(client, 'd.batch_id', batchId, now, deadlineAt);
      if (docs.length === 0) return 0;
      await logAudit(client, {
        action: 'falhas_reenviadas',
        user,
        templateId: docs[0].templateId,
        templateVersion: docs[0].templateVersion,
        batchId,
        detail: `${docs.length} documento(s)`,
      });
      return docs.length;
    });
  }

  async listAudit(filter: AuditFilter) {
    const { rows } = await this.pool.query<AuditEntry>(
      `SELECT id, action, user_name AS "user", at, template_id AS "templateId",
              template_version AS "templateVersion", batch_id AS "batchId",
              document_id AS "documentId", detail
         FROM audit_log
        WHERE ($1::uuid IS NULL OR batch_id = $1)
          AND ($2::uuid IS NULL OR template_id = $2)
          AND ($3::text IS NULL OR user_name = $3)
          AND ($4::text IS NULL OR action = $4)
        ORDER BY at DESC, id
        LIMIT $5`,
      [filter.batchId ?? null, filter.templateId ?? null, filter.user ?? null, filter.action ?? null, filter.limit ?? 100],
    );
    return rows;
  }
}
