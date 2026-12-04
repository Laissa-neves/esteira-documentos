export const VARIABLE_TYPES = ['texto', 'data', 'moeda', 'cpf'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

export interface VariableDef {
  name: string;
  type: VariableType;
  required: boolean;
}

export type RecordData = Record<string, unknown>;

export interface FieldError {
  variable: string;
  message: string;
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const VARIABLE_NAME = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

// a fonte padrão do PDF (Helvetica) só codifica o WinAnsi: Latin-1 e mais estes sinais,
// como €, aspas curvas, travessões e reticências. Fora disso o caractere sai trocado no PDF
const WIN_ANSI_EXTRA = new Set([
  0x0152, 0x0153, 0x0160, 0x0161, 0x0178, 0x017d, 0x017e, 0x0192, 0x02c6, 0x02dc, 0x2010, 0x2011, 0x2013, 0x2014,
  0x2018, 0x2019, 0x201a, 0x201c, 0x201d, 0x201e, 0x2020, 0x2021, 0x2022, 0x2026, 0x202f, 0x2030, 0x2039, 0x203a,
  0x20ac, 0x2122,
]);

function isPdfChar(code: number): boolean {
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(code);
}

// primeiro caractere que o PDF não consegue escrever, descrito para a mensagem de erro
export function unsupportedChar(text: string): string | null {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (isPdfChar(code)) continue;
    const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    return code < 0x20 || (code >= 0x7f && code < 0xa0) ? hex : `"${char}" (${hex})`;
  }
  return null;
}

// nomes usados no corpo, sem repetição e na ordem em que aparecem
export function extractVariables(body: string): string[] {
  const names = new Set<string>();
  for (const match of body.matchAll(PLACEHOLDER)) names.add(match[1].trim());
  return [...names];
}

export function validateTemplate(body: string, variables: VariableDef[]): string[] {
  const errors: string[] = [];
  const declared = new Set<string>();

  for (const variable of variables) {
    if (!VARIABLE_NAME.test(variable.name)) {
      errors.push(`nome de variável inválido: "${variable.name}"`);
    } else if (declared.has(variable.name)) {
      errors.push(`variável declarada mais de uma vez: ${variable.name}`);
    }
    if (!VARIABLE_TYPES.includes(variable.type)) {
      errors.push(`tipo inválido em ${variable.name}: use ${VARIABLE_TYPES.join(', ')}`);
    }
    declared.add(variable.name);
  }

  const used = extractVariables(body);
  for (const name of used) {
    if (!VARIABLE_NAME.test(name)) errors.push(`variável mal escrita no corpo: "{{${name}}}"`);
    else if (!declared.has(name)) errors.push(`variável usada no corpo e não declarada: ${name}`);
  }
  for (const name of declared) {
    if (!used.includes(name)) errors.push(`variável declarada e não usada no corpo: ${name}`);
  }

  const invalid = unsupportedChar(body.replace(/\r?\n/g, ''));
  if (invalid) errors.push(`o corpo tem caractere que a fonte do PDF não aceita: ${invalid}`);

  // sobra de chaves depois de tirar as variáveis indica {{ sem fechar
  if (/\{\{|\}\}/.test(body.replace(PLACEHOLDER, ''))) {
    errors.push('o corpo tem "{{" ou "}}" sem par');
  }
  return errors;
}

// aceita o registro plano ({"cliente.nome": ...}) ou aninhado ({"cliente": {"nome": ...}})
export function lookup(data: RecordData, name: string): unknown {
  // só campos do próprio registro: "toString" ou "constructor" não vêm do protótipo
  if (Object.hasOwn(data, name)) return data[name];
  let current: unknown = data;
  for (const part of name.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined;
    current = (current as RecordData)[part];
  }
  return current;
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || String(value).trim() === '';
}

export function formatDate(value: unknown): string {
  const text = String(value).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(text);
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  const [year, month, day] = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : br
      ? [Number(br[3]), Number(br[2]), Number(br[1])]
      : [0, 0, 0];

  const date = new Date(Date.UTC(year, month - 1, day));
  const exists = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  if (!year || !exists) throw new Error('data inválida, use AAAA-MM-DD ou DD/MM/AAAA');

  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

// formato brasileiro: ponto separa milhar e vírgula separa centavos ("1.234", "1.234,56", "89,9");
// sem vírgula, ponto com até 2 casas é decimal ("274.5"). O resto é ambíguo ou americano e é recusado
const BR_THOUSANDS = /^[1-9]\d{0,2}(\.\d{3})+$/;
const BR_DECIMAL = /^(\d+|[1-9]\d{0,2}(\.\d{3})+),\d{1,2}$/;
const DOT_DECIMAL = /^\d+(\.\d{1,2})?$/;

function parseCurrencyText(value: string): number {
  const text = value.replace(/R\$/i, '').trim();
  const negative = text.startsWith('-');
  const digits = negative ? text.slice(1).trim() : text;
  let normalized: string;
  if (BR_THOUSANDS.test(digits)) normalized = digits.replace(/\./g, '');
  else if (BR_DECIMAL.test(digits)) normalized = digits.replace(/\./g, '').replace(',', '.');
  else if (DOT_DECIMAL.test(digits)) normalized = digits;
  else return Number.NaN;
  return Number(negative ? `-${normalized}` : normalized);
}

const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

export function formatCurrency(value: unknown): string {
  let amount: number;
  if (typeof value === 'number') {
    amount = value;
  } else {
    amount = parseCurrencyText(String(value));
  }
  if (!Number.isFinite(amount)) throw new Error('valor inválido, use 1234.56, 1234,56 ou 1.234,56');
  // o Intl separa o símbolo com espaço não separável
  return currency.format(amount).replace(/ /g, ' ');
}

export function formatCpf(value: unknown): string {
  // só 11 dígitos puros ou 000.000.000-00; texto com 11 dígitos no meio não passa
  const text = String(value).trim();
  if (!/^\d{11}$/.test(text) && !/^\d{3}\.\d{3}\.\d{3}-\d{2}$/.test(text)) {
    throw new Error('CPF inválido, use 11 dígitos ou 000.000.000-00');
  }
  const digits = text.replace(/\D/g, '');
  return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
}

function formatValue(type: VariableType, value: unknown): string {
  if (type === 'data') return formatDate(value);
  if (type === 'moeda') return formatCurrency(value);
  if (type === 'cpf') return formatCpf(value);
  if (typeof value === 'object') throw new Error('esperava um texto');
  return formatText(String(value));
}

// valor de texto não muda a estrutura do corpo: quebra de linha vira espaço e "# " no começo
// leva espaço não separável, para não virar título quando a variável abre a linha
export function formatText(value: string): string {
  const text = value
    .replace(/\s*[\r\n\u0085\u2028\u2029]+\s*/g, ' ')
    .trim()
    .replace(/^# /, '#\u00a0');
  const invalid = unsupportedChar(text);
  if (invalid) throw new Error(`caractere que a fonte do PDF não aceita: ${invalid}`);
  return text;
}

export interface RenderResult {
  text: string;
  errors: FieldError[];
}

// troca as variáveis pelos valores formatados; erros voltam na lista, sem lançar exceção
export function render(body: string, variables: VariableDef[], data: RecordData): RenderResult {
  const errors: FieldError[] = [];
  const values = new Map<string, string>();

  for (const variable of variables) {
    const raw = lookup(data, variable.name);
    if (isEmpty(raw)) {
      if (variable.required) errors.push({ variable: variable.name, message: 'variável obrigatória faltando' });
      values.set(variable.name, '');
      continue;
    }
    try {
      values.set(variable.name, formatValue(variable.type, raw));
    } catch (error) {
      errors.push({ variable: variable.name, message: (error as Error).message });
      values.set(variable.name, '');
    }
  }

  const text = body.replace(PLACEHOLDER, (_match, name: string) => values.get(name.trim()) ?? '');
  return { text, errors };
}

// caminhos (chave ou valor) com \u0000, que o PostgreSQL não grava em jsonb nem em text
export function findNullChars(value: unknown, path = '', found: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) found.push(path);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const child = path ? `${path}.${key}` : key;
      if (key.includes('\u0000')) found.push(child);
      else findNullChars(item, child, found);
    }
  }
  return found;
}

export function validateRecord(variables: VariableDef[], data: RecordData): FieldError[] {
  // o registro é gravado inteiro, então o caractere nulo é recusado até em campo que o modelo não usa
  const nulls = findNullChars(data);
  const errors = nulls.map((variable) => ({ variable, message: 'caractere nulo (U+0000) não é aceito' }));
  return [...errors, ...render('', variables, data).errors.filter((error) => !nulls.includes(error.variable))];
}
