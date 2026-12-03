import { Document } from '../store/types';

export interface SimulationOptions {
  failureRate: number;
  delayRate: number;
  delayMs: number;
}

// escolhe uma parcela fixa dos números (com 0.25, um a cada quatro), sem sorteio
function picked(number: number, rate: number, shift = 0): boolean {
  return Math.floor(number * rate + shift) > Math.floor((number - 1) * rate + shift);
}

// falha: em todas as tentativas automáticas, até alguém reenviar o documento
export function shouldFail(doc: Document, options: SimulationOptions): boolean {
  return doc.manualRetries === 0 && picked(doc.number, options.failureRate);
}

// atraso: só na primeira tentativa, para a seguinte passar
export function delayFor(doc: Document, options: SimulationOptions): number {
  return doc.attempts === 1 && picked(doc.number, options.delayRate, 0.5) ? options.delayMs : 0;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('geração cancelada'));
    });
  });
}
