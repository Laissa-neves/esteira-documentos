import type { Store } from '../store/types';
import { RecordData, VariableDef } from './engine';

export interface TemplateSeed {
  name: string;
  body: string;
  variables: VariableDef[];
  sample: RecordData;
}

// modelos de exemplo, com pessoas e empresas fictícias
export const seedTemplates: TemplateSeed[] = [
  {
    name: 'Carta de cobrança',
    body: [
      '# Aviso de débito em aberto',
      '',
      'Prezado(a) {{cliente.nome}}, CPF {{cliente.cpf}},',
      '',
      'Consta em nosso sistema uma parcela em aberto do contrato {{contrato.numero}}, no valor de {{parcela.valor}}, vencida em {{parcela.vencimento}}.',
      '',
      'Pedimos que o pagamento seja feito até {{prazo.pagamento}}. Depois dessa data, o valor será atualizado com multa e juros previstos em contrato.',
      '',
      'Se o pagamento já foi feito, desconsidere este aviso.',
      '',
      '{{observacao}}',
      '',
      'Atenciosamente,',
      'Setor de cobrança',
    ].join('\n'),
    variables: [
      { name: 'cliente.nome', type: 'texto', required: true },
      { name: 'cliente.cpf', type: 'cpf', required: true },
      { name: 'contrato.numero', type: 'texto', required: true },
      { name: 'parcela.valor', type: 'moeda', required: true },
      { name: 'parcela.vencimento', type: 'data', required: true },
      { name: 'prazo.pagamento', type: 'data', required: true },
      { name: 'observacao', type: 'texto', required: false },
    ],
    sample: {
      'cliente.nome': 'Marina Duarte',
      'cliente.cpf': '111.222.333-44',
      'contrato.numero': 'CT-2026-0148',
      'parcela.valor': 389.9,
      'parcela.vencimento': '2026-11-10',
      'prazo.pagamento': '2026-12-15',
      observacao: 'Dúvidas: atendimento@exemplo.com.',
    },
  },
  {
    name: 'Declaração de quitação',
    body: [
      '# Declaração de quitação',
      '',
      'Declaramos, para os devidos fins, que {{cliente.nome}}, CPF {{cliente.cpf}}, quitou integralmente o contrato {{contrato.numero}}, no valor total de {{contrato.valor}}.',
      '',
      'O último pagamento foi registrado em {{quitacao.data}}. Não há débito pendente referente a esse contrato.',
      '',
      'Esta declaração é emitida a pedido do(a) interessado(a).',
    ].join('\n'),
    variables: [
      { name: 'cliente.nome', type: 'texto', required: true },
      { name: 'cliente.cpf', type: 'cpf', required: true },
      { name: 'contrato.numero', type: 'texto', required: true },
      { name: 'contrato.valor', type: 'moeda', required: true },
      { name: 'quitacao.data', type: 'data', required: true },
    ],
    sample: {
      'cliente.nome': 'Rafael Antunes',
      'cliente.cpf': '222.333.444-55',
      'contrato.numero': 'CT-2025-0921',
      'contrato.valor': '4.678,80',
      'quitacao.data': '28/11/2026',
    },
  },
  {
    name: 'Contrato de prestação de serviço',
    body: [
      '# Contrato de prestação de serviço',
      '',
      'CONTRATANTE: {{cliente.nome}}, CPF {{cliente.cpf}}, residente em {{cliente.endereco}}.',
      '',
      'CONTRATADA: a empresa identificada no cabeçalho deste documento.',
      '',
      'Cláusula 1. Objeto. A CONTRATADA prestará ao CONTRATANTE o serviço de {{servico.descricao}}.',
      '',
      'Cláusula 2. Preço. O CONTRATANTE pagará {{servico.valor}} por mês, com vencimento no dia {{servico.dia_vencimento}} de cada mês.',
      '',
      'Cláusula 3. Vigência. Este contrato começa em {{contrato.inicio}} e vale por {{contrato.meses}} meses. Ao final do prazo, é renovado por períodos iguais, salvo aviso de qualquer das partes com 30 dias de antecedência.',
      '',
      'Cláusula 4. Atraso. O atraso no pagamento gera multa de 2% e juros de 1% ao mês sobre o valor em aberto.',
      '',
      'Cláusula 5. Rescisão. Qualquer das partes pode encerrar o contrato com aviso por escrito de 30 dias, sem multa, desde que não haja parcela em aberto.',
      '',
      'Cláusula 6. Dados pessoais. Os dados do CONTRATANTE são usados apenas para a execução deste contrato.',
      '',
      'Cláusula 7. Foro. Fica eleito o foro da comarca do CONTRATANTE para resolver questões deste contrato.',
      '',
      'E, por estarem de acordo, as partes assinam este contrato.',
      '',
      '',
      '______________________________',
      '{{cliente.nome}}',
    ].join('\n'),
    variables: [
      { name: 'cliente.nome', type: 'texto', required: true },
      { name: 'cliente.cpf', type: 'cpf', required: true },
      { name: 'cliente.endereco', type: 'texto', required: true },
      { name: 'servico.descricao', type: 'texto', required: true },
      { name: 'servico.valor', type: 'moeda', required: true },
      { name: 'servico.dia_vencimento', type: 'texto', required: true },
      { name: 'contrato.inicio', type: 'data', required: true },
      { name: 'contrato.meses', type: 'texto', required: true },
    ],
    sample: {
      'cliente.nome': 'Beatriz Sampaio',
      'cliente.cpf': '333.444.555-66',
      'cliente.endereco': 'Rua das Acácias, 120, Belo Horizonte, MG',
      'servico.descricao': 'manutenção mensal de equipamentos de informática',
      'servico.valor': 450,
      'servico.dia_vencimento': '10',
      'contrato.inicio': '2027-01-05',
      'contrato.meses': '12',
    },
  },
];

// grava os modelos de exemplo só em banco novo: se algum modelo já existiu, mesmo excluído, não grava
export async function seedIfNew(store: Store): Promise<boolean> {
  if (await store.hasTemplates()) return false;
  for (const template of seedTemplates) await store.createTemplate(template, 'sistema');
  return true;
}
