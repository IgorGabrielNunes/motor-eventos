# Jobs: rotinas longas do ERP em segundo plano

O usuário dispara, recebe a resposta na hora e acompanha o progresso. O motor controla lotes, repetição, pausa, janela e concorrência; **a regra de negócio continua no ERP**.

## Qual modo usar

| Modo | Quando | O que o ERP expõe |
|---|---|---|
| `CHUNKED` (preferido) | O trabalho divide em faixas | `plan`, `execute`, `finalize`, `discard` |
| `ASYNC` | Rotina legada que não dá para dividir | `start`, e chama o motor para informar andamento |
| `LOCAL` | Cálculo puro em TypeScript, sem banco externo | Nada: o handler vive no `job-worker` |

Prefira `CHUNKED` mesmo que dê mais trabalho: falha repete só um lote, e a pausa tem efeito no lote seguinte. Em `ASYNC`, uma queda perde a execução inteira.

## Disparar e acompanhar

```http
POST /v1/jobs
Idempotency-Key: recalculo-lista-42-20261230

{ "definition": "listapreco.recalculo", "params": { "lista": "42" }, "concurrencyKey": "listapreco/42" }
```

`GET /v1/jobs/{id}` devolve estado, percentual, lotes e previsão. `POST /v1/jobs/{id}/pause`, `/resume`, `/cancel` e `/retry-failed` controlam. Ao terminar, o motor publica `motor.job.concluido`, `motor.job.falhou` ou `motor.job.cancelado`, que podem ser assinados como qualquer evento.

`concurrencyKey` garante um job ativo por chave. Se já houver um, `QUEUE` espera, `REJECT` responde `409` e `REPLACE` cancela o anterior.

## Contrato `CHUNKED`

Todas as chamadas são `POST` para a URL do destino mais a ação, assinadas como as entregas ([como verificar](INTEGRACAO.md#1-verificar-a-assinatura)). O corpo sempre traz `jobId`, `definition`, `version` e `params`.

| Ação | Recebe também | Responde |
|---|---|---|
| `/plan` | `cursor` (`null` na primeira) | `{ "chunks": [{ "de": 1, "ate": 1000 }], "nextCursor": 40 }` |
| `/execute` | `chunk`, `totalChunks`, `chunkParams` | `2xx` |
| `/finalize` | `totalChunks` | `2xx`; o corpo vira o `result` do job |
| `/discard` | `totalChunks` | `2xx` |

- `plan` devolve **faixas, nunca os dados**: até 5.000 lotes por página e 200 mil por job. `nextCursor: null` encerra.
- `execute`, `finalize` e `discard` **precisam ser idempotentes**: uma resposta perdida faz o motor repetir.
- Mire de **10 a 30 segundos por lote**. Lote curto gasta em chamadas; lote longo demora a pausar e perde mais quando falha. O timeout padrão é 60 s, e o máximo 5 min.
- `429`, `503` e timeout reduzem a concorrência pela metade; ela volta aos poucos.
- `finalize` só é chamado com todos os lotes prontos. Se um falhar de vez, o job fica `FAILED` e **nada é ativado**.

### Exemplo: recálculo de lista de preço

Área temporária por job e lote, mais ativação por versão. Quem consulta vê a lista antiga inteira ou a nova inteira.

```sql
CREATE TABLE preco_temporario (
  job_id  char(36)      NOT NULL,
  lote    integer       NOT NULL,
  item_id integer       NOT NULL,
  preco   decimal(15,4) NOT NULL,
  PRIMARY KEY (job_id, lote, item_id)
);

CREATE TABLE preco_versao (
  lista_id integer       NOT NULL,
  versao   char(36)      NOT NULL,  -- o proprio job_id
  item_id  integer       NOT NULL,
  preco    decimal(15,4) NOT NULL,
  PRIMARY KEY (lista_id, versao, item_id)
);

-- lista_preco ganha a coluna versao_ativa; as consultas passam a filtrar por ela
```

**`execute`**, em uma transação. Apagar antes torna a repetição inofensiva:

```sql
DELETE FROM preco_temporario WHERE job_id = :jobId AND lote = :chunk;
INSERT INTO preco_temporario (job_id, lote, item_id, preco)
SELECT :jobId, :chunk, i.item_id, /* calculo do preco */ FROM item i WHERE i.item_id BETWEEN :de AND :ate;
```

**`finalize`**: copie para `preco_versao` e só então troque o ponteiro, em transação curta:

```sql
UPDATE lista_preco SET versao_ativa = :jobId WHERE lista_id = :lista;
```

Se `versao_ativa` já for o `jobId`, responda `200` sem fazer nada. Com volume grande, a cópia pode passar do timeout. Nesse caso, grave cada lote direto em `preco_versao` com `versao = jobId` e deixe o `finalize` só com o `UPDATE`.

**`discard`**: apague as linhas do `job_id`.

Em GeneXus, cada ação é um procedimento REST. O corpo bruto precisa ser lido antes de virar SDT, para conferir a assinatura. Use navegação por faixa de chave (`where ItemId >= &De` e `where ItemId <= &Ate`), que aproveita o índice, em vez de `Skip`/`Count`.

## Contrato `ASYNC`

1. O motor chama `/start` com `attemptToken`, `chunk` e `callbackPath`. O ERP registra o pedido, inicia a rotina em segundo plano e responde `202` **em seguida**.
2. Enquanto roda, o ERP chama o motor com um cliente que tenha o escopo `jobs:callback`:

| Chamada | Corpo |
|---|---|
| `POST {callbackPath}/heartbeat` | `{ "attemptToken", "progress": 40 }` |
| `POST {callbackPath}/complete` | `{ "attemptToken", "result": {} }` |
| `POST {callbackPath}/fail` | `{ "attemptToken", "error": "motivo" }` |

- **`409` significa pare**: outra execução assumiu ou esta foi dada como perdida. Continuar poderia gravar por cima.
- O heartbeat responde `{ "cancelRequested": true }` quando alguém cancela. Encerre com `/fail`.
- `/start` pode chegar repetido: use o `attemptToken` para não iniciar duas vezes.
- Sem heartbeat no prazo (padrão 5 min), o job **falha e não é repetido**, porque a rotina pode ainda estar rodando. Só ligue `retryOnLost` se duas execuções simultâneas forem inofensivas.
- Repita `/complete` até receber `204` ou `409`.

## Cadastrar uma definição

Pela mutation `registerJobDefinition`, com escopo `catalog:write`. Cada alteração publica uma nova versão; jobs já criados seguem na versão em que nasceram.

| Campo | Padrão | Observação |
|---|---|---|
| `maxConcurrency` | 2 | Lotes simultâneos por job |
| `executorMaxConcurrency` | 2 | Limite somado de **todos** os jobs no mesmo executor. É o que protege o banco do ERP |
| `window` | sem janela | Ex.: `20:00` a `06:00`, `America/Sao_Paulo`. Fora dela, conclui os lotes em andamento e não libera novos |
| `concurrencyPolicy` | `QUEUE` | `QUEUE`, `REJECT` ou `REPLACE` |

Comece com `executorMaxConcurrency: 2` em horário de pouco uso, acompanhe o banco e aumente aos poucos.

Exemplo completo dos dois modos: [`examples/executor-exemplo.mjs`](../examples/executor-exemplo.mjs).
