import { existsSync, readFileSync } from 'node:fs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { documentCode, generatePdf } from '../src/pdf/generator';
import { createGenerator } from '../src/queue/generate';
import { MemoryStore } from '../src/store/memory';
import { createBatch, tempDir } from './helpers';

// extrai o texto de cada página do PDF
async function readPages(pdf: Buffer): Promise<string[]> {
  const doc = await getDocument({ data: new Uint8Array(pdf) }).promise;
  const pages: string[] = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const content = await (await doc.getPage(number)).getTextContent();
    pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
  }
  return pages;
}

const input = {
  issuer: 'Empresa Exemplo Serviços Ltda.',
  title: 'Declaração de quitação',
  text: '# Declaração\n\nDeclaramos que Marina Duarte quitou o contrato CT-2026-0148.',
  number: 42,
  generatedAt: new Date('2026-12-03T15:30:00Z'),
};

describe('geração de PDF', () => {
  it('gera um arquivo PDF válido', async () => {
    const pdf = await generatePdf(input);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.subarray(-6).toString()).toContain('%%EOF');
  });

  it('traz cabeçalho, corpo e rodapé com número e data', async () => {
    const [page, ...others] = await readPages(await generatePdf(input));

    expect(others).toHaveLength(0);
    expect(page).toContain('Empresa Exemplo Serviços Ltda.');
    expect(page).toContain('Declaramos que Marina Duarte quitou o contrato CT-2026-0148.');
    expect(page).toContain('Documento DOC-000042');
    expect(page).toContain('Gerado em 03/12/2026 12:30');
    expect(page).toContain('Página 1 de 1');
  });

  it('escreve acentos, € e aspas curvas sem trocar caractere', async () => {
    const text = 'Ação de Conceição: “quitação” de € 1.500,00 – à vista.';
    const [page] = await readPages(await generatePdf({ ...input, text }));
    expect(page).toContain(text);
  });

  it('quebra o corpo em páginas e repete cabeçalho e rodapé', async () => {
    const paragraph = 'Cláusula de teste com texto suficiente para ocupar mais de uma linha da página. ';
    const text = Array.from({ length: 60 }, (_, i) => `${i + 1}. ${paragraph.repeat(3)}`).join('\n\n');
    const pages = await readPages(await generatePdf({ ...input, text }));

    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page, index) => {
      expect(page).toContain('Empresa Exemplo Serviços Ltda.');
      expect(page).toContain('Documento DOC-000042');
      expect(page).toContain(`Página ${index + 1} de ${pages.length}`);
    });
    expect(pages.at(-1)).toContain('60. Cláusula de teste');
  });

  it('marca a prévia no rodapé', async () => {
    const [page] = await readPages(await generatePdf({ ...input, number: null }));
    expect(page).toContain('Prévia, sem validade');
    expect(page).not.toContain('DOC-');
  });

  it('formata o número do documento', () => {
    expect(documentCode(7)).toBe('DOC-000007');
  });
});

describe('gerador usado pelo worker', () => {
  const simulation = { failureRate: 0, delayRate: 0, delayMs: 0 };

  it('preenche o modelo, grava o PDF e devolve o caminho', async () => {
    const store = new MemoryStore();
    await createBatch(store, 1);
    const generate = createGenerator({ store, outputDir: tempDir(), issuerName: input.issuer, simulation });

    const [doc] = await store.claimNext(1, new Date());
    const filePath = await generate(doc, new AbortController().signal);

    expect(filePath.endsWith('DOC-000001.pdf')).toBe(true);
    const [page] = await readPages(readFileSync(filePath));
    expect(page).toContain('Olá, Marina Duarte. Sua parcela de R$ 100,00 vence em 10/12/2026.');
    expect(page).toContain('Aviso de vencimento');
  });

  it('usa a versão do modelo guardada no documento', async () => {
    const store = new MemoryStore();
    const { template } = await createBatch(store, 1);
    await store.updateTemplate(template.id, { ...template, body: 'Texto novo para {{cliente.nome}}, {{valor}}, {{vencimento}}, {{observacao}}' }, 'ana@exemplo.com');
    const generate = createGenerator({ store, outputDir: tempDir(), issuerName: input.issuer, simulation });

    const [doc] = await store.claimNext(1, new Date());
    const [page] = await readPages(readFileSync(await generate(doc, new AbortController().signal)));

    expect(page).toContain('Olá, Marina Duarte.');
    expect(page).not.toContain('Texto novo');
  });

  it('não grava nada quando o prazo já estourou', async () => {
    const store = new MemoryStore();
    await createBatch(store, 1);
    const outputDir = tempDir();
    const generate = createGenerator({ store, outputDir, issuerName: input.issuer, simulation });
    const controller = new AbortController();
    controller.abort();

    const [doc] = await store.claimNext(1, new Date());
    await expect(generate(doc, controller.signal)).rejects.toThrow('geração cancelada');
    expect(existsSync(`${outputDir}/${doc.batchId}`)).toBe(false);
  });

  it('falha quando a simulação escolhe o documento', async () => {
    const store = new MemoryStore();
    await createBatch(store, 1);
    const generate = createGenerator({
      store,
      outputDir: tempDir(),
      issuerName: input.issuer,
      simulation: { failureRate: 1, delayRate: 0, delayMs: 0 },
    });

    const [doc] = await store.claimNext(1, new Date());
    await expect(generate(doc, new AbortController().signal)).rejects.toThrow('falha simulada');
  });
});
