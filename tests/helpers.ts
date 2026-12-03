import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/store/memory';
import { BatchSummary, Template } from '../src/store/types';
import { RecordData } from '../src/templates/engine';

export const tempDir = () => mkdtempSync(path.join(tmpdir(), 'esteira-'));

export const letter = {
  name: 'Aviso de vencimento',
  body: 'Olá, {{cliente.nome}}. Sua parcela de {{valor}} vence em {{vencimento}}. {{observacao}}',
  variables: [
    { name: 'cliente.nome', type: 'texto' as const, required: true },
    { name: 'valor', type: 'moeda' as const, required: true },
    { name: 'vencimento', type: 'data' as const, required: true },
    { name: 'observacao', type: 'texto' as const, required: false },
  ],
  sample: { 'cliente.nome': 'Marina Duarte', valor: 119.9, vencimento: '2026-12-10' },
};

export const people = ['Marina Duarte', 'Rafael Antunes', 'Beatriz Sampaio', 'Caio Figueira', 'Helena Prado'];

export const records = (total: number): RecordData[] =>
  Array.from({ length: total }, (_, i) => ({
    'cliente.nome': people[i % people.length],
    valor: 100 + i,
    vencimento: '2026-12-10',
  }));

interface BatchOptions {
  maxAttempts?: number;
  deadlineMs?: number;
}

export async function createBatch(
  store: MemoryStore,
  total: number,
  { maxAttempts = 3, deadlineMs = 600_000 }: BatchOptions = {},
): Promise<{ template: Template; batch: BatchSummary }> {
  const template = await store.createTemplate(letter, 'ana@exemplo.com');
  const batch = await store.createBatch(
    { template, records: records(total), maxAttempts, deadlineAt: new Date(Date.now() + deadlineMs) },
    'ana@exemplo.com',
  );
  return { template, batch };
}

// espera, em tempo real, uma condição ficar verdadeira
export async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000) {
  const limit = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > limit) throw new Error('a condição não foi atingida a tempo');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
