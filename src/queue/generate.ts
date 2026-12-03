import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { documentCode, generatePdf } from '../pdf/generator';
import { Store } from '../store/types';
import { render } from '../templates/engine';
import { SimulationOptions, delayFor, shouldFail, sleep } from './simulation';
import { Handler } from './worker';

interface GeneratorOptions {
  store: Store;
  outputDir: string;
  issuerName: string;
  simulation: SimulationOptions;
}

// o que o worker executa para cada documento: preenche o modelo, gera o PDF e grava em disco
export function createGenerator({ store, outputDir, issuerName, simulation }: GeneratorOptions): Handler {
  return async (doc, signal) => {
    const template = await store.getTemplate(doc.templateId, doc.templateVersion);
    if (!template) throw new Error(`modelo ${doc.templateId} v${doc.templateVersion} não encontrado`);

    const delay = delayFor(doc, simulation);
    if (delay > 0) await sleep(delay, signal);
    if (shouldFail(doc, simulation)) throw new Error('falha simulada na geração');

    const { text, errors } = render(template.body, template.variables, doc.data);
    if (errors.length > 0) {
      throw new Error(errors.map((error) => `${error.variable}: ${error.message}`).join('; '));
    }

    const pdf = await generatePdf({
      issuer: issuerName,
      title: template.name,
      text,
      number: doc.number,
      generatedAt: new Date(),
    });

    // se o prazo estourou no meio, a tentativa já foi dada como perdida e nada é gravado
    if (signal.aborted) throw new Error('geração cancelada');

    const dir = path.resolve(outputDir, doc.batchId);
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${documentCode(doc.number)}.pdf`);
    await writeFile(filePath, pdf);
    return filePath;
  };
}
