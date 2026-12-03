# Esteira de Documentos

Serviço que gera documentos em PDF em lote a partir de modelos com variáveis: contrato de prestação de serviço, carta de cobrança, declaração de quitação. Os documentos passam por uma fila com prazo, novas tentativas e reenvio, e cada lote guarda quem gerou, quando e com qual versão do modelo.

É uma versão de estudo, com dados fictícios, de um tipo de recurso que já construí em produção.

## O que faz

- **Modelos com variáveis**: o corpo usa `{{cliente.nome}}` e cada variável é declarada com tipo (`texto`, `data`, `moeda`, `cpf`) e obrigatoriedade.
- **Versões**: editar um modelo grava uma versão nova. O documento guarda a versão com que foi gerado.
- **Validação**: recusa modelo com variável usada e não declarada, e lote com variável obrigatória faltando ou valor em formato inválido. Datas e valores saem em pt-BR (`10/12/2026`, `R$ 1.234,50`).
- **Geração em lote**: recebe os registros em JSON ou CSV e cria um documento por registro. O PDF sai com cabeçalho, corpo com quebra de página e rodapé com número do documento, data e página.
- **Fila com prazo**: um worker gera os PDFs com concorrência limitada. Cada tentativa tem tempo máximo e o lote tem data-limite.
- **Novas tentativas e reenvio**: falha ou estouro de prazo leva a outra tentativa, com espera que dobra a cada vez. Esgotadas as tentativas, o documento fica como `falhou` e pode ser reenviado, um por vez ou todos os que falharam no lote.
- **Registro de quem fez**: criação e edição de modelo, lote e reenvio ficam em uma trilha com usuário, data e hora, modelo e versão.
- **Tela simples**: escolher o modelo, enviar os registros, acompanhar o lote, baixar os PDFs e reenviar as falhas.
- **Simulação de falhas**: uma opção faz uma parcela fixa dos documentos falhar ou atrasar, para ver a fila reagindo.

## Stack

Node.js, TypeScript, Express, PDFKit, PostgreSQL, Docker Compose, Vitest e GitHub Actions.

## Como rodar

Sem banco (tudo em memória):

```bash
cp .env.example .env
npm install
npm run dev
```

Com PostgreSQL, pelo Docker Compose:

```bash
cp .env.example .env
docker compose up --build
```

A tela abre em `http://localhost:3000`. Na primeira subida o serviço grava três modelos de exemplo. Os PDFs ficam na pasta `storage/`.

### Vendo falha e reenvio

No `.env`:

```
SIMULATE_FAILURE_RATE=0.25
SIMULATE_DELAY_RATE=0.25
ATTEMPT_TIMEOUT_MS=1500
RETRY_BASE_MS=500
```

Com isso, um a cada quatro documentos falha em todas as tentativas automáticas e só passa depois do reenvio manual. Outro um a cada quatro demora na primeira tentativa, estoura o prazo e passa na segunda. A escolha é feita pelo número do documento, sem sorteio, então o resultado se repete.

Na tela, escolha "Carta de cobrança", envie o arquivo `exemplos/carta-cobranca.csv` e clique em "Gerar lote". O lote termina como "concluído com falhas" e o botão "Reenviar os que falharam" conclui o restante.

### Testando pelo terminal

Pegue o id de um modelo:

```bash
curl http://localhost:3000/templates
```

Crie um lote com o CSV de exemplo:

```bash
curl -X POST 'http://localhost:3000/batches?templateId=ID_DO_MODELO' \
  -H 'Content-Type: text/csv' \
  -H 'X-Usuario: demo@exemplo.com' \
  --data-binary @exemplos/carta-cobranca.csv
```

Ou com os registros em JSON:

```bash
curl -X POST http://localhost:3000/batches \
  -H 'Content-Type: application/json' \
  -H 'X-Usuario: demo@exemplo.com' \
  -d '{"templateId":"ID_DO_MODELO","records":[{"cliente.nome":"Marina Duarte","cliente.cpf":"111.222.333-44","contrato.numero":"CT-2026-0148","parcela.valor":389.9,"parcela.vencimento":"2026-11-10","prazo.pagamento":"2026-12-15"}]}'
```

A resposta traz o lote e a contagem por situação:

```json
{
  "id": "...",
  "templateName": "Carta de cobrança",
  "templateVersion": 1,
  "createdBy": "demo@exemplo.com",
  "status": "na_fila",
  "total": 8,
  "queued": 8,
  "processing": 0,
  "done": 0,
  "failed": 0
}
```

Acompanhe e baixe:

```bash
curl http://localhost:3000/batches/ID_DO_LOTE
curl http://localhost:3000/batches/ID_DO_LOTE/documents
curl -o documento.pdf http://localhost:3000/documents/ID_DO_DOCUMENTO/pdf
```

### Postman

A coleção em `postman/esteira-documentos.postman_collection.json` tem as requisições na ordem de uso. Os ids do modelo, do lote e do documento são guardados e usados nas chamadas seguintes.

## API

| Método | Rota | O que faz |
|---|---|---|
| `GET` | `/templates` | Lista os modelos, na versão mais recente |
| `POST` | `/templates` | Cria um modelo |
| `GET` | `/templates/:id` | Mostra o modelo. Com `?version=`, uma versão específica |
| `GET` | `/templates/:id/versions` | Lista as versões |
| `PUT` | `/templates/:id` | Edita o modelo, gravando uma versão nova |
| `DELETE` | `/templates/:id` | Tira o modelo da lista. As versões ficam guardadas |
| `POST` | `/templates/:id/preview` | Preenche o modelo com os dados de exemplo ou com `data`. Com `?format=pdf`, devolve o PDF |
| `POST` | `/batches` | Cria um lote a partir de `records` (JSON), `csv` (texto) ou de um arquivo CSV no corpo |
| `GET` | `/batches` | Lista os lotes mais recentes |
| `GET` | `/batches/:id` | Situação do lote e contagem de documentos |
| `GET` | `/batches/:id/documents` | Documentos do lote. Aceita `?status=` |
| `POST` | `/batches/:id/retry-failed` | Reenvia todos os documentos que falharam no lote |
| `GET` | `/documents/:id` | Mostra um documento |
| `GET` | `/documents/:id/pdf` | Baixa o PDF |
| `POST` | `/documents/:id/retry` | Reenvia um documento que falhou |
| `GET` | `/audit` | Trilha de auditoria. Filtros: `batchId`, `templateId`, `user`, `action`, `limit` |
| `GET` | `/health` | Situação do serviço |

As rotas que alteram algo exigem o cabeçalho `X-Usuario`.

Um modelo é enviado assim:

```json
{
  "name": "Recibo de pagamento",
  "body": "# Recibo\n\nRecebemos de {{cliente.nome}}, CPF {{cliente.cpf}}, o valor de {{valor}} em {{data}}.",
  "variables": [
    { "name": "cliente.nome", "type": "texto", "required": true },
    { "name": "cliente.cpf", "type": "cpf", "required": true },
    { "name": "valor", "type": "moeda", "required": true },
    { "name": "data", "type": "data", "required": true }
  ],
  "sample": { "cliente.nome": "Helena Prado", "cliente.cpf": "555.666.777-88", "valor": 250, "data": "2026-12-03" }
}
```

No corpo, uma linha que começa com `# ` vira título. O registro pode vir plano (`"cliente.nome": "..."`) ou aninhado (`"cliente": { "nome": "..." }`). No CSV, a primeira linha traz os nomes das variáveis e o separador pode ser `;` ou `,`.

## Como a fila funciona

```
lote criado
    │
    ▼
 na_fila ──► processando ──► concluido
    ▲             │
    │        falha ou prazo estourado
    │             │
    └─ espera ────┤ ainda há tentativa e cabe na data-limite
                  │
                  ▼
               falhou ──► reenvio manual ──► na_fila
```

1. O worker retira da fila os documentos mais antigos que já podem ser tentados, até o limite de `WORKER_CONCURRENCY` em andamento.
2. Cada tentativa tem `ATTEMPT_TIMEOUT_MS`. Se passar disso, a tentativa é dada como perdida e o arquivo não é gravado.
3. Depois de uma falha, a próxima tentativa espera `RETRY_BASE_MS`, depois o dobro, e assim por diante, até `RETRY_MAX_MS`.
4. Com `MAX_ATTEMPTS` esgotado, ou se a próxima tentativa cairia depois da data-limite do lote (`BATCH_DEADLINE_MS`), o documento fica como `falhou`, com o motivo.
5. O reenvio manual zera as tentativas e renova a data-limite do lote.

O lote fica `na_fila` até o primeiro documento sair da fila, `processando` enquanto houver pendente, e termina `concluido` ou `concluido_com_falhas`.

## Como está organizado

```
src/
  app.ts                 rotas HTTP
  server.ts              sobe o HTTP e o worker
  config.ts              variáveis de ambiente
  templates/engine.ts    variáveis, validação e formatação em pt-BR
  templates/seed.ts      modelos de exemplo
  records/csv.ts         leitura do CSV de registros
  pdf/generator.ts       PDF com cabeçalho, corpo e rodapé
  queue/worker.ts        concorrência, prazo, tentativas e espera
  queue/generate.ts      o que roda para cada documento
  queue/simulation.ts    falha e atraso simulados
  store/                 persistência em memória e em PostgreSQL
db/init.sql              tabelas
public/index.html        tela
exemplos/                CSV de exemplo
tests/                   testes
```

Modelos, lotes, fila e auditoria ficam atrás da interface `Store`, com uma implementação em memória e outra em PostgreSQL. O worker só conhece a interface e recebe de fora a função que gera o documento, o que deixa testar prazo e tentativas com relógio falso, sem banco e sem gerar PDF.

## Decisões e limites

- **Sem login.** O usuário vem do cabeçalho `X-Usuario`, que qualquer um pode preencher. Serve para demonstrar a trilha de auditoria. Em produção, o usuário viria da sessão ou do token, e as rotas teriam controle de acesso.
- **A fila fica na própria tabela de documentos.** No PostgreSQL, o worker retira os itens com `FOR UPDATE SKIP LOCKED`, então mais de um processo pode consumir a mesma fila sem pegar o mesmo documento. Para volume alto, uma fila externa faria mais sentido.
- **O lote só entra se todos os registros estiverem certos.** Um registro com problema recusa o lote inteiro e a resposta aponta registro, variável e motivo. Preferi isso a criar documentos que já nascem com falha.
- **O prazo não interrompe a geração.** Quando o tempo da tentativa estoura, o worker segue para a próxima e descarta o resultado atrasado. O PDFKit não tem como cancelar no meio.
- **Documento preso volta para a fila.** Se o processo cair com um documento em `processando`, ele retorna para `na_fila` depois de três vezes o prazo da tentativa.
- **Auditoria junto com a ação.** No PostgreSQL, a alteração e o registro na trilha são gravados na mesma transação.
- **CPF sem dígito verificador.** A validação confere só se há 11 dígitos, porque os CPFs de exemplo são inventados e não passariam na conta.
- **Texto simples.** O corpo aceita parágrafos e títulos. Negrito no meio do texto, tabelas, imagens e assinatura digital ficaram de fora.
- **PDFs em disco.** Os arquivos ficam em uma pasta local. Em produção iriam para um armazenamento de objetos.
- **PostgreSQL sem teste automatizado.** Os testes usam a implementação em memória. A de PostgreSQL foi conferida à mão, rodando o serviço contra um banco local.
- **Modelos pela API.** A tela gera lotes e mostra a prévia, mas não tem editor de modelo.
- **A simulação é só para demonstração.** Ela existe para mostrar a fila reagindo e deve ficar desligada fora disso.

## Testes

```bash
npm test
```

Os testes rodam sem banco. Cobrem o motor de variáveis (substituição, variável faltando, formatação), a validação de modelo, a leitura de CSV, a fila com o relógio falso do Vitest (ordem, concorrência, prazo, espera crescente, falha definitiva, data-limite e reenvio), as rotas, a trilha de auditoria e o PDF gerado, que é aberto para conferir o texto de cada página.
