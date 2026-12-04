import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/records/csv';

describe('leitura de CSV', () => {
  it('lê o cabeçalho como nomes de variáveis, com ponto e vírgula', () => {
    const records = parseCsv('cliente.nome;valor\nMarina Duarte;"1.234,50"\nRafael Antunes;89,90\n');
    expect(records).toEqual([
      { 'cliente.nome': 'Marina Duarte', valor: '1.234,50' },
      { 'cliente.nome': 'Rafael Antunes', valor: '89,90' },
    ]);
  });

  it('lê separado por vírgula, com aspas, quebra de linha no campo e BOM', () => {
    const records = parseCsv('﻿nome,observacao\r\n"Sampaio, Beatriz","disse ""ok""\nna segunda linha"\r\n');
    expect(records).toEqual([{ nome: 'Sampaio, Beatriz', observacao: 'disse "ok"\nna segunda linha' }]);
  });

  it('ignora linha em branco e completa coluna que faltou', () => {
    expect(parseCsv('a;b\n\n1\n')).toEqual([{ a: '1', b: '' }]);
  });

  it('recusa arquivo vazio, coluna sobrando e aspas abertas', () => {
    expect(() => parseCsv('  \n')).toThrow('CSV vazio');
    expect(() => parseCsv('a;b\n1;2;3')).toThrow('linha 2');
    expect(() => parseCsv('a;b\n"1;2')).toThrow('aspas');
  });

  it('recusa coluna repetida no cabeçalho', () => {
    expect(() => parseCsv('valor;nome;valor\n1;Caio;2')).toThrow('o cabeçalho do CSV repete a coluna valor');
    expect(() => parseCsv('nome; nome \nCaio;Caio')).toThrow('repete a coluna nome');
  });
});
