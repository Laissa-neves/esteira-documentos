import { RecordData, VariableDef } from '../templates/engine';

export type DocumentStatus = 'na_fila' | 'processando' | 'concluido' | 'falhou';
export type BatchStatus = 'na_fila' | 'processando' | 'concluido' | 'concluido_com_falhas';
export type AuditAction =
  | 'modelo_criado'
  | 'modelo_editado'
  | 'modelo_excluido'
  | 'lote_criado'
  | 'documento_reenviado'
  | 'falhas_reenviadas';

export interface TemplateInput {
  name: string;
  body: string;
  variables: VariableDef[];
  sample: RecordData;
}

// um modelo em uma versão específica
export interface Template extends TemplateInput {
  id: string;
  version: number;
  createdAt: Date;
  createdBy: string;
  deletedAt: Date | null;
}

export interface Batch {
  id: string;
  templateId: string;
  templateVersion: number;
  templateName: string;
  createdBy: string;
  createdAt: Date;
  deadlineAt: Date;
}

export interface BatchSummary extends Batch {
  status: BatchStatus;
  total: number;
  queued: number;
  processing: number;
  done: number;
  failed: number;
}

export interface Document {
  id: string;
  // número sequencial, impresso no rodapé do PDF
  number: number;
  batchId: string;
  templateId: string;
  templateVersion: number;
  data: RecordData;
  status: DocumentStatus;
  attempts: number;
  maxAttempts: number;
  manualRetries: number;
  nextAttemptAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
  filePath: string | null;
  createdAt: Date;
}

// documento retirado da fila, com a data-limite do lote dele
export interface ClaimedDocument extends Document {
  deadlineAt: Date;
}

export interface AuditEntry {
  id: string;
  action: AuditAction;
  user: string;
  at: Date;
  templateId: string | null;
  templateVersion: number | null;
  batchId: string | null;
  documentId: string | null;
  detail: string | null;
}

export interface AuditFilter {
  batchId?: string;
  templateId?: string;
  user?: string;
  action?: string;
  limit?: number;
}

export interface NewBatch {
  template: Template;
  records: RecordData[];
  maxAttempts: number;
  deadlineAt: Date;
}

export interface Store {
  listTemplates(): Promise<Template[]>;
  // se algum modelo já foi criado, contando os excluídos
  hasTemplates(): Promise<boolean>;
  // sem versão, devolve a mais recente
  getTemplate(id: string, version?: number): Promise<Template | null>;
  listTemplateVersions(id: string): Promise<Template[]>;
  createTemplate(input: TemplateInput, user: string): Promise<Template>;
  updateTemplate(id: string, input: TemplateInput, user: string): Promise<Template | null>;
  deleteTemplate(id: string, user: string): Promise<boolean>;

  createBatch(batch: NewBatch, user: string): Promise<BatchSummary>;
  listBatches(limit: number): Promise<BatchSummary[]>;
  getBatch(id: string): Promise<BatchSummary | null>;
  listDocuments(batchId: string, status?: DocumentStatus): Promise<Document[]>;
  getDocument(id: string): Promise<Document | null>;

  // fila: pega os próximos documentos prontos para tentar e já marca como processando
  claimNext(limit: number, now: Date): Promise<ClaimedDocument[]>;
  markDone(id: string, filePath: string, now: Date): Promise<void>;
  scheduleRetry(id: string, error: string, nextAttemptAt: Date): Promise<void>;
  markFailed(id: string, error: string, now: Date): Promise<void>;
  // devolve à fila o que ficou preso em processando (worker que caiu no meio)
  requeueStale(startedBefore: Date): Promise<number>;

  // reenvio manual: zera as tentativas e renova a data-limite do lote
  retryDocument(id: string, user: string, now: Date, deadlineAt: Date): Promise<Document | null>;
  retryFailed(batchId: string, user: string, now: Date, deadlineAt: Date): Promise<number>;

  listAudit(filter: AuditFilter): Promise<AuditEntry[]>;
}

export function batchStatus(counts: { queued: number; processing: number; done: number; failed: number }): BatchStatus {
  if (counts.queued + counts.processing === 0) return counts.failed > 0 ? 'concluido_com_falhas' : 'concluido';
  if (counts.processing + counts.done + counts.failed === 0) return 'na_fila';
  return 'processando';
}
