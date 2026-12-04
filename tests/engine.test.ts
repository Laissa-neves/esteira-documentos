import { describe, expect, it } from 'vitest';
import {
  VariableDef,
  extractVariables,
  formatCpf,
  formatCurrency,
  formatDate,
  render,
  validateRecord,
  validateTemplate,
} from '../src/templates/engine';
import { seedTemplates } from '../src/templates/seed';
import { letter } from './helpers';

describe('substituição de variáveis', () => {
  it('troca as variáveis pelos valores formatados', () => {
    const { text, errors } = render(letter.body, letter.variables, {
      'cliente.nome': 'Marina Duarte',
      valor: 1234.5,
      vencimento: '2026-12-10',
      observacao: 'Segundo aviso.',
    });

    expect(errors).toEqual([]);
    expect(text).toBe('Olá, Marina Duarte. Sua parcela de R$ 1.234,50 vence em 10/12/2026. Segundo aviso.');
  });

  it('aceita registro aninhado e espaços dentro das chaves', () => {
    const variables: VariableDef[] = [{ name: 'cliente.nome', type: 'texto', required: true }];
    const { text } = render('{{ cliente.nome }} / {{cliente.nome}}', variables, { cliente: { nome: 'Caio' } });
    expect(text).toBe('Caio / Caio');
  });

  it('valor com chaves ou com $& entra como texto, sem nova substituição', () => {
    const variables: VariableDef[] = [
      { name: 'a', type: 'texto', required: true },
      { name: 'b', type: 'texto', required: true },
    ];
    const { text, errors } = render('{{a}} | {{b}}', variables, { a: '{{b}} $& $1 $$', b: 'segundo' });
    expect(errors).toEqual([]);
    expect(text).toBe('{{b}} $& $1 $$ | segundo');
  });

  it('não lê variável do protótipo do registro', () => {
    const variables: VariableDef[] = [
      { name: 'toString', type: 'texto', required: false },
      { name: 'cliente.constructor', type: 'texto', required: true },
    ];
    const { text, errors } = render('[{{toString}}] [{{cliente.constructor}}]', variables, { cliente: {} });
    expect(text).toBe('[] []');
    expect(errors).toEqual([{ variable: 'cliente.constructor', message: 'variável obrigatória faltando' }]);
  });

  it('quebra de linha em valor de texto não cria título nem parágrafo', () => {
    const variables: VariableDef[] = [{ name: 'obs', type: 'texto', required: true }];
    const body = 'Observação:\n{{obs}}';
    const lines = (value: string) => render(body, variables, { obs: value }).text.split('\n');

    expect(lines('x\n# TITULO')).toEqual(['Observação:', 'x # TITULO']);
    expect(lines('linha 1\r\n\r\nlinha 2')).toEqual(['Observação:', 'linha 1 linha 2']);
    expect(lines('# TITULO').some((line) => line.startsWith('# '))).toBe(false);
  });

  it('recusa caractere que a fonte do PDF não codifica, apontando campo e caractere', () => {
    const variables: VariableDef[] = [{ name: 'cliente.nome', type: 'texto', required: true }];
    const check = (value: string) => validateRecord(variables, { 'cliente.nome': value });

    expect(check('Łukasz Dvořák')).toEqual([
      { variable: 'cliente.nome', message: 'caractere que a fonte do PDF não aceita: "Ł" (U+0141)' },
    ]);
    expect(check('Pago → ok')[0].message).toContain('"→" (U+2192)');
    expect(check('Obrigado 😀')[0].message).toContain('(U+1F600)');
    expect(check('山田')[0].message).toContain('(U+5C71)');
    expect(check('aba\tcom tab')[0].message).toContain('U+0009');
  });

  it('aceita acentos do português, €, aspas curvas e travessão', () => {
    const variables: VariableDef[] = [{ name: 'obs', type: 'texto', required: true }];
    const value = 'Ação, coração, pão, à vista, über; € 10 “ok” ‘sim’ – fim… ºª ç Ç';
    expect(validateRecord(variables, { obs: value })).toEqual([]);
    expect(validateRecord(variables, { obs: 'travessão \u2014 longo' })).toEqual([]);
  });

  it('deixa em branco a variável opcional sem valor', () => {
    const { text, errors } = render(letter.body, letter.variables, letter.sample);
    expect(errors).toEqual([]);
    expect(text.endsWith('vence em 10/12/2026. ')).toBe(true);
  });

  it('aponta a variável obrigatória que faltou', () => {
    const errors = validateRecord(letter.variables, { 'cliente.nome': '  ', valor: 10 });
    expect(errors).toEqual([
      { variable: 'cliente.nome', message: 'variável obrigatória faltando' },
      { variable: 'vencimento', message: 'variável obrigatória faltando' },
    ]);
  });

  it('aponta valor em formato inválido', () => {
    const errors = validateRecord(letter.variables, {
      'cliente.nome': 'Caio',
      valor: 'dez reais',
      vencimento: '31/02/2026',
    });
    expect(errors.map((error) => error.variable)).toEqual(['valor', 'vencimento']);
  });
});

describe('formatação em pt-BR', () => {
  it('formata datas vindas em ISO ou no formato brasileiro', () => {
    expect(formatDate('2026-03-05')).toBe('05/03/2026');
    expect(formatDate('2026-03-05T12:00:00Z')).toBe('05/03/2026');
    expect(formatDate('05/03/2026')).toBe('05/03/2026');
  });

  it('recusa data que não existe', () => {
    expect(() => formatDate('2026-02-30')).toThrow('data inválida');
    expect(() => formatDate('amanhã')).toThrow('data inválida');
  });

  it('formata moeda a partir de número ou texto', () => {
    expect(formatCurrency(1234.5)).toBe('R$ 1.234,50');
    expect(formatCurrency('1.234,56')).toBe('R$ 1.234,56');
    expect(formatCurrency('1234.56')).toBe('R$ 1.234,56');
    expect(formatCurrency('R$ 89,9')).toBe('R$ 89,90');
    expect(formatCurrency(0)).toBe('R$ 0,00');
  });

  it('recusa valor que não é número', () => {
    expect(() => formatCurrency('12,34,56')).toThrow('valor inválido');
    expect(() => formatCurrency('abc')).toThrow('valor inválido');
  });

  it('lê ponto seguido de 3 dígitos como milhar', () => {
    expect(formatCurrency('1.234')).toBe('R$ 1.234,00');
    expect(formatCurrency('1.000')).toBe('R$ 1.000,00');
    expect(formatCurrency('R$ 2.500')).toBe('R$ 2.500,00');
    expect(formatCurrency('1.234.567')).toBe('R$ 1.234.567,00');
    expect(formatCurrency('274.5')).toBe('R$ 274,50');
    expect(formatCurrency('-1.234,50')).toBe('-R$ 1.234,50');
  });

  it('recusa valor no padrão americano ou ambíguo', () => {
    for (const value of ['1,234.56', '1,234', '1234.567', '0.500', '1.23.456', '12.34,56', '1.234,567']) {
      expect(() => formatCurrency(value), value).toThrow('valor inválido');
    }
  });

  it('formata CPF com ou sem pontuação', () => {
    expect(formatCpf('11122233344')).toBe('111.222.333-44');
    expect(formatCpf('111.222.333-44')).toBe('111.222.333-44');
    expect(() => formatCpf('1234')).toThrow('CPF inválido');
  });

  it('recusa CPF fora dos dois formatos aceitos', () => {
    for (const value of ['tel 11 98765-4321', '111 222 333 44', '111.222.333.44', '111222333-44', '1112223334455']) {
      expect(() => formatCpf(value), value).toThrow('CPF inválido');
    }
  });
});

describe('validação de modelo', () => {
  it('lista as variáveis usadas no corpo, sem repetir', () => {
    expect(extractVariables('{{a}} {{ b.c }} {{a}}')).toEqual(['a', 'b.c']);
  });

  it('aceita modelo com todas as variáveis declaradas', () => {
    expect(validateTemplate(letter.body, letter.variables)).toEqual([]);
  });

  it('recusa variável usada no corpo e não declarada', () => {
    const errors = validateTemplate('Olá, {{cliente.nome}} e {{cliente.apelido}}', [
      { name: 'cliente.nome', type: 'texto', required: true },
    ]);
    expect(errors).toEqual(['variável usada no corpo e não declarada: cliente.apelido']);
  });

  it('recusa variável declarada que o corpo não usa', () => {
    const errors = validateTemplate('Olá', [{ name: 'nome', type: 'texto', required: true }]);
    expect(errors).toEqual(['variável declarada e não usada no corpo: nome']);
  });

  it('recusa corpo com caractere que a fonte do PDF não codifica', () => {
    const nome: VariableDef = { name: 'nome', type: 'texto', required: true };
    expect(validateTemplate('# Título\nOlá, {{nome}} → até logo', [nome])).toEqual([
      'o corpo tem caractere que a fonte do PDF não aceita: "→" (U+2192)',
    ]);
  });

  it('recusa nome mal escrito, declaração repetida e chaves sem par', () => {
    const nome: VariableDef = { name: 'nome', type: 'texto', required: true };
    expect(validateTemplate('{{nome completo}}', [])[0]).toContain('mal escrita');
    expect(validateTemplate('{{nome}}', [nome, nome])[0]).toContain('mais de uma vez');
    expect(validateTemplate('{{nome}} e {{sobrenome', [nome])[0]).toContain('sem par');
  });

  it('os modelos de exemplo são válidos e os dados de exemplo preenchem tudo', () => {
    for (const template of seedTemplates) {
      expect(validateTemplate(template.body, template.variables)).toEqual([]);
      const { text, errors } = render(template.body, template.variables, template.sample);
      expect(errors).toEqual([]);
      expect(text).not.toContain('{{');
    }
  });
});
