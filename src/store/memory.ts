import { randomUUID } from 'node:crypto';
import {
  AuditEntry,
  AuditFilter,
  Batch,
  BatchSummary,
  Document,
  DocumentStatus,
  NewBatch,
  Store,
  Template,
  TemplateInput,
  batchStatus,
} from './types';

export class MemoryStore implements Store {
  // todas as versões de cada modelo, da mais antiga para a mais nova
  private templates = new Map<string, Template[]>();
  private batches = new Map<string, Batch>();
  private documents: Document[] = [];
  private audit: AuditEntry[] = [];

  private log(entry: Partial<AuditEntry> & Pick<AuditEntry, 'action' | 'user'>) {
    this.audit.push({
      id: randomUUID(),
      at: new Date(),
      templateId: null,
      templateVersion: null,
      batchId: null,
      documentId: null,
      detail: null,
      ...entry,
    });
  }

  private latest(id: string): Template | null {
    return this.templates.get(id)?.at(-1) ?? null;
  }

  async listTemplates() {
    return [...this.templates.values()]
      .map((versions) => versions.at(-1)!)
      .filter((template) => !template.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  async hasTemplates() {
    return this.templates.size > 0;
  }

  async getTemplate(id: string, version?: number) {
    if (version === undefined) return this.latest(id);
    return this.templates.get(id)?.find((template) => template.version === version) ?? null;
  }

  async listTemplateVersions(id: string) {
    return [...(this.templates.get(id) ?? [])].reverse();
  }

  async createTemplate(input: TemplateInput, user: string) {
    const template: Template = {
      ...input,
      id: randomUUID(),
      version: 1,
      createdAt: new Date(),
      createdBy: user,
      deletedAt: null,
    };
    this.templates.set(template.id, [template]);
    this.log({ action: 'modelo_criado', user, templateId: template.id, templateVersion: 1, detail: template.name });
    return template;
  }

  async updateTemplate(id: string, input: TemplateInput, user: string) {
    const current = this.latest(id);
    if (!current || current.deletedAt) return null;
    const template: Template = {
      ...input,
      id,
      version: current.version + 1,
      createdAt: new Date(),
      createdBy: user,
      deletedAt: null,
    };
    this.templates.get(id)!.push(template);
    this.log({ action: 'modelo_editado', user, templateId: id, templateVersion: template.version, detail: template.name });
    return template;
  }

  async deleteTemplate(id: string, user: string) {
    const current = this.latest(id);
    if (!current || current.deletedAt) return false;
    // as versões ficam guardadas: lotes antigos ainda apontam para elas
    const deletedAt = new Date();
    for (const version of this.templates.get(id)!) version.deletedAt = deletedAt;
    this.log({ action: 'modelo_excluido', user, templateId: id, templateVersion: current.version, detail: current.name });
    return true;
  }

  async createBatch({ template, records, maxAttempts, deadlineAt }: NewBatch, user: string) {
    const now = new Date();
    const batch: Batch = {
      id: randomUUID(),
      templateId: template.id,
      templateVersion: template.version,
      templateName: template.name,
      createdBy: user,
      createdAt: now,
      deadlineAt,
    };
    this.batches.set(batch.id, batch);
    for (const data of records) {
      this.documents.push({
        id: randomUUID(),
        number: this.documents.length + 1,
        batchId: batch.id,
        templateId: template.id,
        templateVersion: template.version,
        data,
        status: 'na_fila',
        attempts: 0,
        maxAttempts,
        manualRetries: 0,
        nextAttemptAt: now,
        startedAt: null,
        finishedAt: null,
        error: null,
        filePath: null,
        createdAt: now,
      });
    }
    this.log({
      action: 'lote_criado',
      user,
      templateId: template.id,
      templateVersion: template.version,
      batchId: batch.id,
      detail: `${records.length} documento(s)`,
    });
    return this.summary(batch);
  }

  private summary(batch: Batch): BatchSummary {
    const docs = this.documents.filter((doc) => doc.batchId === batch.id);
    const count = (status: DocumentStatus) => docs.filter((doc) => doc.status === status).length;
    const counts = {
      queued: count('na_fila'),
      processing: count('processando'),
      done: count('concluido'),
      failed: count('falhou'),
    };
    return { ...batch, total: docs.length, ...counts, status: batchStatus(counts) };
  }

  async listBatches(limit: number) {
    return [...this.batches.values()]
      .reverse()
      .slice(0, limit)
      .map((batch) => this.summary(batch));
  }

  async getBatch(id: string) {
    const batch = this.batches.get(id);
    return batch ? this.summary(batch) : null;
  }

  async listDocuments(batchId: string, status?: DocumentStatus) {
    return this.documents
      .filter((doc) => doc.batchId === batchId && (!status || doc.status === status))
      .map((doc) => ({ ...doc }));
  }

  async getDocument(id: string) {
    const doc = this.documents.find((item) => item.id === id);
    return doc ? { ...doc } : null;
  }

  private find(id: string): Document {
    const doc = this.documents.find((item) => item.id === id);
    if (!doc) throw new Error(`documento ${id} não existe`);
    return doc;
  }

  async claimNext(limit: number, now: Date) {
    const ready = this.documents
      .filter((doc) => doc.status === 'na_fila' && doc.nextAttemptAt <= now)
      .slice(0, limit);
    for (const doc of ready) {
      doc.status = 'processando';
      doc.attempts += 1;
      doc.startedAt = now;
    }
    return ready.map((doc) => ({ ...doc, deadlineAt: this.batches.get(doc.batchId)!.deadlineAt }));
  }

  // o resultado só vale para documento ainda em processamento: se ele voltou para a fila
  // por demora (requeueStale), a tentativa atrasada não sobrescreve o que veio depois
  private finish(id: string, changes: Partial<Document>) {
    const doc = this.find(id);
    if (doc.status === 'processando') Object.assign(doc, changes);
  }

  async markDone(id: string, filePath: string, now: Date) {
    this.finish(id, { status: 'concluido', filePath, error: null, finishedAt: now });
  }

  async scheduleRetry(id: string, error: string, nextAttemptAt: Date) {
    this.finish(id, { status: 'na_fila', error, nextAttemptAt });
  }

  async markFailed(id: string, error: string, now: Date) {
    this.finish(id, { status: 'falhou', error, finishedAt: now });
  }

  async requeueStale(startedBefore: Date) {
    const stale = this.documents.filter(
      (doc) => doc.status === 'processando' && doc.startedAt !== null && doc.startedAt < startedBefore,
    );
    for (const doc of stale) doc.status = 'na_fila';
    return stale.length;
  }

  private requeue(doc: Document, now: Date, deadlineAt: Date) {
    Object.assign(doc, {
      status: 'na_fila',
      attempts: 0,
      manualRetries: doc.manualRetries + 1,
      nextAttemptAt: now,
      finishedAt: null,
    });
    this.batches.get(doc.batchId)!.deadlineAt = deadlineAt;
  }

  async retryDocument(id: string, user: string, now: Date, deadlineAt: Date) {
    const doc = this.documents.find((item) => item.id === id);
    if (!doc || doc.status !== 'falhou') return null;
    this.requeue(doc, now, deadlineAt);
    this.log({
      action: 'documento_reenviado',
      user,
      templateId: doc.templateId,
      templateVersion: doc.templateVersion,
      batchId: doc.batchId,
      documentId: doc.id,
      detail: doc.error,
    });
    return { ...doc };
  }

  async retryFailed(batchId: string, user: string, now: Date, deadlineAt: Date) {
    const batch = this.batches.get(batchId);
    const failed = this.documents.filter((doc) => doc.batchId === batchId && doc.status === 'falhou');
    if (!batch || failed.length === 0) return 0;
    for (const doc of failed) this.requeue(doc, now, deadlineAt);
    this.log({
      action: 'falhas_reenviadas',
      user,
      templateId: batch.templateId,
      templateVersion: batch.templateVersion,
      batchId,
      detail: `${failed.length} documento(s)`,
    });
    return failed.length;
  }

  async listAudit(filter: AuditFilter) {
    return this.audit
      .filter(
        (entry) =>
          (!filter.batchId || entry.batchId === filter.batchId) &&
          (!filter.templateId || entry.templateId === filter.templateId) &&
          (!filter.user || entry.user === filter.user) &&
          (!filter.action || entry.action === filter.action),
      )
      .reverse()
      .slice(0, filter.limit ?? 100);
  }
}
