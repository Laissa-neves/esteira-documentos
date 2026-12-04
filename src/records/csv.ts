import { RecordData } from '../templates/engine';

// lê um CSV com cabeçalho; aceita ; ou , como separador e campos entre aspas
export function parseCsv(text: string): RecordData[] {
  const content = text.replace(/^﻿/, '');
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  const separator = firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';

  const rows = splitRows(content, separator).filter((row) => row.some((cell) => cell.trim() !== ''));
  if (rows.length === 0) throw new Error('CSV vazio');

  const header = rows[0].map((cell) => cell.trim());
  if (header.some((name) => name === '')) throw new Error('o cabeçalho do CSV tem coluna sem nome');
  const repeated = header.find((name, index) => header.indexOf(name) !== index);
  if (repeated) throw new Error(`o cabeçalho do CSV repete a coluna ${repeated}`);

  return rows.slice(1).map((row, index) => {
    if (row.length > header.length) {
      throw new Error(`linha ${index + 2} do CSV tem mais colunas que o cabeçalho`);
    }
    const record: RecordData = {};
    header.forEach((name, column) => {
      record[name] = (row[column] ?? '').trim();
    });
    return record;
  });
}

function splitRows(content: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    if (quoted) {
      if (char === '"' && content[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === '') {
      quoted = true;
    } else if (char === separator) {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && content[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (quoted) throw new Error('CSV com aspas sem fechar');
  row.push(cell);
  rows.push(row);
  return rows;
}
