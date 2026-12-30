# Prompt: Motor de Eventos e Mensageria (Parte 1)

> Cole tudo abaixo da linha no Claude Code (ou Cursor), em uma pasta vazia, com Docker rodando.
> Versões conferidas no npm em 30/12/2026.

---

Você é engenheiro de software sênior, especialista em sistemas distribuídos e mensageria. Construa do zero o **motor-eventos**: um serviço que recebe eventos de sistemas produtores, persiste, enfileira e entrega a sistemas de destino **na ordem de chegada (FIFO)**, com garantia, segurança e rastreabilidade. O objetivo é desacoplar sistemas que hoje conversam diretamente (incluindo um ERP GeneXus 17). É para produção.

## 1. Escopo

**Parte 1 (agora):** ingestão, autenticação, roteamento, filas ordenadas, entrega HTTP, **processos em segundo plano (jobs)**, retry, DLQ, reprocessamento, API de controle, observabilidade e testes.

**Fora de escopo, não implemente:** conexão com bancos de outros sistemas (Parte 2), interface web, Kubernetes, transformação de payload, workflows/sagas.

Deixe apenas o ponto de extensão da Parte 2: uma interface `DeliveryAdapter` com uma única implementação, `HttpDeliveryAdapter`.

## 2. Stack (fixe estas versões)

| Camada | Escolha |
|---|---|
| Runtime | Node.js 26 LTS, ESM, TypeScript 6 `strict` |
| Framework | NestJS 12 (`@nestjs/core@12`) + `@nestjs/platform-fastify@12` |
| GraphQL | `@nestjs/graphql@14`, `@nestjs/apollo@14`, `@apollo/server@5`, `@as-integrations/fastify@3`, `graphql@16` |
| Broker | RabbitMQ 4.4, somente quorum queues; cliente `rabbitmq-client@5` |
| Banco do motor | PostgreSQL 18; `prisma@7.10.1`, `@prisma/client@7.10.1`, `@prisma/adapter-pg@7.10.1` |
| Redis | Redis 8; `ioredis@6` |
| Segurança | `jose@6` (JWT/JWKS) e `node:crypto` |
| Validação | `zod@4` (entrada e env), `ajv@8` + `ajv-formats` (contratos de evento) |
| HTTP de saída | `undici@8` |
| Observabilidade | `nestjs-pino@5`, OpenTelemetry, `prom-client@15` |
| Testes | Vitest, Testcontainers, k6 (carga) |

Armadilhas de versão já verificadas:
- **Não instale `prisma@latest`**: traz a linha 8, enquanto `@prisma/client@latest` ainda é 7.10.1. Fixe os três pacotes em 7.10.1.
- **Não instale `@apollo/server@latest` (6)**: `@nestjs/apollo@14` exige `^5` e o npm falha com ERESOLVE.
- Não use `--force` nem `--legacy-peer-deps`. Se houver conflito, descubra a causa.
- Faça commit do lockfile e use `npm ci` no Docker.

## 3. Arquitetura

Um repositório, uma base de código e uma imagem Docker, com **quatro entrypoints** que escalam separadamente:

- `api`: REST de ingestão, GraphQL de controle, token e JWKS
- `relay`: publica o outbox no RabbitMQ
- `worker`: consome as filas e entrega aos destinos
- `job-worker`: executa processos pesados em segundo plano, isolado do `worker` para que um job nunca atrase a entrega de eventos

```
Produtor --REST/GraphQL+JWT--> api
   api --1 transação--> Postgres (message + deliveries + outbox) --> 202 Accepted
   relay --lê outbox, publica com confirm--> RabbitMQ (1 fila por destino)
   worker --consome--> claim da delivery --> POST assinado --> Destino
        falha temporária: retry com atraso | permanente ou esgotada: DLQ
```

Organize por módulo (`auth`, `catalog`, `ingestion`, `outbox`, `delivery`, `jobs`, `observability`), separando domínio de infraestrutura. Regras de negócio não importam Nest, Prisma nem o cliente do broker. Não crie abstração sem um segundo uso previsto aqui.

### Decisões obrigatórias

1. **Transactional outbox.** A API nunca publica direto no RabbitMQ. Mensagem, entregas e outbox entram na mesma transação; o 202 só sai depois do commit.
2. **Entrega at-least-once com idempotência.** Não prometa exactly-once em código nem em documentação.
3. **Fan-out na ingestão.** Resolva as assinaturas dentro da transação e crie uma `delivery` por destino. Sem assinatura, a mensagem fica `UNROUTED`, visível e com métrica.
4. **Uma fila por destino** (`dlv.<destinationId>`), para que um destino lento não bloqueie os demais.
5. **O broker transporta só referência** (`deliveryId`, `messageId`, `traceparent`). O worker lê o payload do Postgres. Isso evita dado sensível no broker.
6. **A ordem é garantida pelo Postgres, não pela fila.** Só a primeira entrega pendente de cada stream vai ao broker (seção 6). Não tente obter ordem apenas com single active consumer e prefetch 1: o retry com atraso separa a mensagem que falhou e a seguinte passa na frente.
7. **Postgres é a fonte da verdade.** Redis é descartável: perdê-lo não pode causar perda nem duplicação de registro.

## 4. Modelo de dados

UUIDv7 como chave; `timestamptz` em tudo.

- `clients`: id, nome, hash do secret atual e do anterior (com expiração), escopos, tipos de evento permitidos, status
- `event_types`: nome (`financeiro.titulo.baixado`), versão, JSON Schema, status. Versão publicada é imutável.
- `destinations`: id, nome, URL, secret de assinatura cifrado, timeout, concorrência, status (`ACTIVE`/`PAUSED`), `ordering_mode`, `on_dead`
- `subscriptions`: event_type + versão → destino, ativa
- `messages`: envelope, payload `jsonb`, client_id, idempotency_key, payload_hash, status. **`UNIQUE (client_id, idempotency_key)`**
- `streams`: destination_id, ordering_key, last_seq, in_flight_delivery_id, blocked_at. `UNIQUE (destination_id, ordering_key)`
- `deliveries`: message_id, destination_id, stream_id, seq, status, attempts, lease_until, last_error. `UNIQUE (message_id, destination_id)` e `UNIQUE (stream_id, seq)`
- `delivery_attempts`: início, duração, status HTTP, erro, trecho da resposta (máx. 2 KB, com dados sensíveis mascarados)
- `outbox`: delivery_id ou job_chunk_id (exatamente um, com CHECK), claimed_until, published_at. Índice parcial em `published_at IS NULL`
- `job_definitions`: nome, versão, modo, destino que executa, limites, janela de execução, política de concorrência
- `jobs`: definição, client_id, idempotency_key, concurrency_key, parâmetros, status, totais, progresso, run_after, erro. `UNIQUE (client_id, idempotency_key)`
- `job_chunks`: job_id, número, parâmetros, status, attempts, attempt_token, lease_until, heartbeat_at, erro. `UNIQUE (job_id, número)`
- `audit_log`: ator, ação, alvo, antes/depois sem segredos. Somente inserção.

Estados da delivery: `WAITING → PENDING → QUEUED → DELIVERING → DELIVERED | RETRYING | DEAD | CANCELLED | SKIPPED`. `WAITING` significa que há uma entrega anterior do mesmo stream ainda não concluída.

**Toda transição é um UPDATE condicional ao estado anterior.** Exemplo: o worker pode concluir antes de o relay gravar `QUEUED`; por isso o relay atualiza somente `WHERE status = 'PENDING'`, senão regride uma entrega já concluída.

Inclua um job de retenção: remova o payload após N dias (padrão 30) e mantenha os metadados.

## 5. Ingestão

`POST /v1/events`, com `Authorization: Bearer` e `Idempotency-Key` obrigatório. Envelope CloudEvents 1.0:

```json
{
  "specversion": "1.0",
  "id": "a3f1c2...",
  "type": "financeiro.titulo.baixado",
  "dataversion": "1",
  "source": "erp/financeiro",
  "subject": "titulo/12345",
  "partitionkey": "titulo/12345",
  "time": "2026-12-30T14:11:00-03:00",
  "data": { "tituloId": 12345, "valor": "150.00" }
}
```

- `source` precisa ser compatível com o cliente autenticado.
- `partitionkey` define a chave de ordem; se ausente, use `subject`. Se nenhum dos dois vier e houver destino `BY_KEY`, responda 422.
- Valide `data` contra o JSON Schema da versão. Compile o schema uma vez e use cache.
- Mesma chave e mesmo payload: devolva a resposta original. Mesma chave e payload diferente: **409**. Resolva a corrida pela constraint do Postgres, não por check-then-insert.
- Limite de 256 KB. Ofereça `POST /v1/events/batch` (até 100 itens, resultado individual por item). Processe na ordem do array, uma transação por item. Se um item falhar, recuse também os seguintes com a mesma chave, para não criar lacuna na sequência.
- Erros no formato RFC 9457 (`application/problem+json`).
- A mutation GraphQL `publishEvent` chama exatamente o mesmo caso de uso.

O REST existe porque o cliente principal é GeneXus: `HttpClient` + SDT consome REST de forma natural. Gere OpenAPI e exemplos com `curl`.

## 6. Filas e ordem de entrega

Um **stream** é uma fila lógica: destino + chave de ordem. Tipos de evento diferentes com a mesma chave ficam no mesmo stream, para que "título criado" sempre chegue antes de "título baixado".

`ordering_mode` do destino:

| Modo | Comportamento |
|---|---|
| `BY_KEY` (padrão) | FIFO por chave. Chaves diferentes são entregues em paralelo. |
| `STRICT` | FIFO único para o destino inteiro (chave fixa `*`), uma entrega por vez. |
| `UNORDERED` | Sem ordem. Somente por escolha explícita. |

**Na ingestão**, na mesma transação: insira a mensagem, faça upsert no stream incrementando `last_seq` (o lock da linha serializa a numeração) e crie a delivery. Se o stream está livre, a delivery nasce `PENDING`, ocupa `in_flight_delivery_id` e gera outbox. Senão, nasce `WAITING`, sem outbox. Não use sequence/serial global: ela não segue a ordem de commit.

**Na conclusão**, na mesma transação: trave o stream, grave o estado final e promova a próxima `WAITING` por `seq` a `PENDING`, com seu outbox. Se não houver próxima, libere o stream.

Trave o stream sempre antes da delivery e, com vários streams, sempre em ordem de id, para evitar deadlock. A conclusão só vale para quem ainda detém o lease (use um token por tentativa).

Enquanto a primeira está em retry, as seguintes do mesmo stream **esperam**. Quando a primeira vira `DEAD`, aplique `on_dead`:
- `BLOCK` (padrão): o stream para até alguém executar replay ou skip. Os demais streams continuam.
- `SKIP`: segue para a próxima e registra a lacuna.

Replay de entrega já ultrapassada por outras do stream exige `allowOutOfOrder: true` explícito.

Envie ao destino os headers `x-motor-ordering-key` e `x-motor-sequence`. Documente o limite: a ordem garantida é a de aceite na API. O produtor deve esperar o 202 antes de enviar o próximo evento da mesma chave, ou usar o batch.

## 7. Relay

- Reserve lotes com `FOR UPDATE SKIP LOCKED` e lease (`claimed_until`) e **confirme a transação antes de publicar**. Não segure lock enquanto espera o broker.
- Publique mensagens persistentes, com publisher confirms e `mandatory: true`.
- **O RabbitMQ confirma mensagem não roteável.** Trate `basic.return`: se retornou, não marque como publicada, gere erro e métrica.
- Marque `published_at` somente após o confirm. Lease expirado volta a ser elegível; publicação duplicada é esperada e absorvida pelo worker.
- Deve funcionar com várias réplicas.

## 8. Topologia e retry no RabbitMQ

- Exchange `motor.deliveries` (direct), DLX `motor.dlx`, fila `motor.dlq`. Tudo durável.
- Filas declaradas somente com `x-queue-type: quorum`. **O restante vai em policy**, porque argumentos de fila são imutáveis.

Policy para `^dlv\.`:

```
dead-letter-exchange: motor.dlx
dead-letter-strategy: at-least-once
overflow:             reject-publish      # exigido pelo at-least-once
max-length:           1000000
delivery-limit:       10
delayed-retry-type:   failed
delayed-retry-min:    30000               # ms
delayed-retry-max:    600000              # ms
```

Use o retry nativo das quorum queues (4.3+). **Não** use o plugin delayed-message-exchange nem filas de TTL encadeadas. O atraso é linear: `min(min * delivery_count, max)`.

**Ponto crítico, semântica alterada no RabbitMQ 4.3:**
- `basic.reject` com requeue incrementa `delivery-count`: conta para o limite e aciona o atraso.
- `basic.nack` com requeue **não** incrementa: a mensagem pode ser reentregue para sempre.

Mapeamento obrigatório no `rabbitmq-client@5`:

| Situação | Retorno do handler |
|---|---|
| Entregue, ou delivery já em estado final | `ConsumerStatus.ACK` |
| Falha temporária | `ConsumerStatus.REQUEUE` (envia `basic.reject`) |
| Falha permanente | `ConsumerStatus.DROP` (vai para a DLX) |
| Circuito aberto ou shutdown, sem tentativa feita | `ConsumerStatus.NACK` (não consome tentativa) |

Escreva um teste de integração que comprove cada linha contra um RabbitMQ real.

Um consumidor da `motor.dlq` grava `DEAD` com o motivo no Postgres e só então dá ack. O payload e o histórico permanecem no banco, de onde sai o reprocessamento.

## 9. Worker e entrega HTTP

1. Faça o claim: UPDATE condicional com lease (maior que o timeout HTTP). Se já está em estado final, ACK. Se outro worker tem lease válido, REQUEUE.
2. Envie `POST` assinado, com timeout por destino (padrão 15 s) e concorrência por destino via prefetch.
3. Registre a tentativa e o novo estado **antes** do ack.

Classificação: 2xx é sucesso. Timeout, erro de rede, 408, 425, 429 e 5xx são temporários. Demais 4xx e qualquer 3xx são permanentes. **Não siga redirects.**

**Circuit breaker por destino**, com estado no Redis: ao abrir, feche o consumidor daquela fila e reabra em half-open com prefetch 1. Assim uma queda longa do destino acumula mensagens na fila em vez de esgotar tentativas e mandar tudo para a DLQ.

**Shutdown gracioso** em SIGTERM: pare de consumir, conclua o que está em andamento dentro do prazo e feche as conexões.

Destinos criados, pausados ou alterados via API devem refletir nos workers sem restart.

## 10. Processos em segundo plano (jobs)

Objetivo: tirar do uso interativo do ERP rotinas longas (ex.: recálculo de lista de preço, hoje de 2 a 3 horas). O usuário dispara, recebe a resposta na hora e acompanha o progresso. O módulo é genérico; nada específico de lista de preço entra no núcleo.

**Regra central: nenhuma mensagem do RabbitMQ fica sem ack durante um processo longo.** O `consumer_timeout` padrão é de 30 minutos. O estado do job vive no Postgres; a fila só carrega unidades curtas de trabalho.

### Modos

| Modo | Uso | Funcionamento |
|---|---|---|
| `CHUNKED` (preferido) | Trabalho divisível | O motor divide em lotes e chama o sistema executor para cada um, com concorrência limitada |
| `ASYNC` | Rotina legada que não dá para dividir | O executor responde 202, roda em segundo plano e informa heartbeat, progresso e conclusão por callback |
| `LOCAL` | Cálculo puro em TypeScript | Handler registrado no `job-worker`, em worker thread. Sem acesso a bancos externos na Parte 1. |

### API

- `POST /v1/jobs` (com `Idempotency-Key`): valida os parâmetros por JSON Schema e devolve 202 com `jobId` e URL de acompanhamento
- `GET /v1/jobs/{id}`: status, percentual, lotes concluídos/total/com falha, início e estimativa de término
- `POST /v1/jobs/{id}/cancel`, `/pause`, `/resume` e `/retry-failed`

### Contrato do executor (`CHUNKED`)

1. `plan`: recebe os parâmetros e devolve a relação de lotes (faixas ou cursores, não os dados), paginada
2. `execute`: processa **um** lote e grava em área temporária com `jobId` e número do lote. Deve ser idempotente.
3. `finalize`: ativa o resultado de uma vez, em transação curta. Deve ser idempotente.
4. `discard`: limpa a área temporária em cancelamento ou falha

As chamadas usam a mesma assinatura, allowlist e proteção contra SSRF das entregas. Timeout do lote configurável (padrão 60 s, máximo 5 min). Documente que o lote deve durar cerca de 10 a 30 s.

### Contrato do `ASYNC`

- `POST /v1/jobs/{id}/chunks/{n}/heartbeat` (com progresso opcional), `/complete` e `/fail`, autenticados por JWT e com o `attempt_token` recebido no disparo. Token antigo é recusado com 409.
- A mensagem recebe ack logo após o 202 do executor.
- Sem heartbeat no prazo (padrão 5 min), marque como `LOST`. **Não reexecute automaticamente**: a rotina pode ainda estar rodando. Só repita se a definição tiver `retryOnLost: true`; senão, falhe o job e alerte.

### Execução

Estados: `PENDING → PLANNING → RUNNING → FINALIZING → COMPLETED | FAILED`, mais `PAUSED`, `CANCELLING` e `CANCELLED`. Transições condicionais, como nas deliveries.

- Filas `job.<definição>`, quorum, com policy própria. Lotes seguem a mesma tabela de ACK/REQUEUE/DROP/NACK da seção 8.
- **Libere lotes aos poucos:** mantenha no broker no máximo `max_concurrency` lotes por job e promova o próximo a cada conclusão. Isso torna pausa e cancelamento imediatos e impede que um job grande monopolize a fila.
- **Proteção do ERP:** `max_concurrency` por job e por executor (padrão 2), redução automática pela metade com 429, 503 ou timeout, e retomada gradual. Respeite o circuit breaker.
- **Janela de execução** opcional (ex.: 20:00 às 06:00, `America/Sao_Paulo`) e `runAfter`. Fora da janela, conclua os lotes em andamento e não libere novos.
- **`concurrency_key`** (ex.: `listapreco/42`): um job ativo por chave. Política `QUEUE` (padrão, FIFO), `REJECT` ou `REPLACE`.
- Falha de lote repete só aquele lote. Esgotadas as tentativas, o job fica `FAILED`, **sem** `finalize`, e `retry-failed` retoma do ponto em que parou.
- `finalize` dispara exatamente uma transição, mesmo com lotes terminando ao mesmo tempo. Garanta por UPDATE condicional na linha do job.
- Ao terminar, publique `motor.job.concluido`, `motor.job.falhou` ou `motor.job.cancelado` pelo fluxo normal de eventos, na mesma transação do estado final e com `partitionkey` igual à `concurrency_key`.

## 11. Segurança

**Autenticação máquina a máquina**
- `POST /oauth/token`, fluxo `client_credentials`. Access token JWT de 10 minutos, sem refresh token.
- Assinatura **ES256** com chave privada fora do repositório. Publique `/.well-known/jwks.json`, com `kid` e suporte a duas chaves ativas para rotação.
- Valide assinatura, `iss`, `aud`, `exp`, `nbf` e tipo, com **allowlist fixa de algoritmo**. Nunca confie no `alg` do token.
- Secret de 256 bits gerado pelo sistema, exibido uma única vez, armazenado como HMAC-SHA-256 com pepper e comparado em tempo constante. Rotação com janela em que os dois secrets valem.
- Bloquear um cliente tem efeito em até 30 s, mesmo com token ainda válido.
- Isole a validação atrás de uma interface configurável por issuer/JWKS, para trocar por Keycloak ou outro IdP depois.

**Autorização**
- Escopos: `events:publish`, `events:read`, `catalog:write`, `deliveries:replay`, `jobs:run`, `jobs:read`, `jobs:callback`, `admin`. Cada cliente só inicia as definições de job autorizadas, e só o executor do job pode chamar os callbacks.
- Além do escopo, valide se o cliente pode publicar aquele tipo de evento. Sem `admin`, ele só lê as próprias mensagens.
- Negar por padrão: guard global, com rotas públicas marcadas explicitamente.

**Assinatura da entrega (motor → destino)**
- Padrão Standard Webhooks: headers `webhook-id`, `webhook-timestamp` e `webhook-signature`, com HMAC-SHA-256 sobre `id.timestamp.corpo`.
- `webhook-id` é o `deliveryId`, estável entre tentativas. É com ele que o destino deduplica.
- Suporte dois secrets ativos por destino para rotação.

**SSRF.** Destinos são internos, então bloquear IP privado não serve. Use allowlist de hosts/CIDRs por configuração, valide o IP **resolvido** no momento da conexão (contra DNS rebinding) e bloqueie sempre loopback, link-local e metadata (`169.254.0.0/16`). A exceção para testes locais deve ser explícita e recusada quando `NODE_ENV=production`.

**GraphQL.** Limite de profundidade, complexidade e aliases, paginação por cursor com máximo de 100, prevenção de CSRF ligada, introspection desligada em produção e erros sem stack trace.

**Dados e infraestrutura**
- Secrets de destino cifrados com AES-256-GCM, com `keyId` para rotação. Chave via env/secret manager.
- Nunca registre payload, token, secret ou header `Authorization` em log. Teste isso.
- Rate limit por cliente no Redis, com script atômico; `/oauth/token` limitado também por IP.
- Se o Redis cair: rate limit em memória local e a ingestão continua.
- RabbitMQ: sem usuário `guest`, um usuário por entrypoint com permissão mínima. TLS configurável em Postgres, Redis e RabbitMQ, obrigatório em produção.
- Container não root, filesystem somente leitura, imagem com versão fixa. Env validada com zod no boot: falhou, não sobe.
- Só a porta da API é publicada fora da rede Docker; no dev, as demais ficam em `127.0.0.1`.

## 12. API GraphQL (controle)

- **Queries:** `message(id)`, `messages(filter, first, after)`, `deliveries(filter, ...)`, `streams(filter, ...)` (com tamanho da fila e bloqueio), `destinations`, `eventTypes`, `destinationHealth`, `job(id)`, `jobs(filter, ...)`, `jobDefinitions`
- **Mutations:** `publishEvent`, `registerEventType`, `createDestination`, `updateDestination`, `pauseDestination`, `resumeDestination`, `createSubscription`, `replayDelivery`, `replayDeliveries(filter)`, `skipDelivery(id, reason)`, `cancelDelivery`, `registerJobDefinition`, `startJob`, `cancelJob`, `pauseJob`, `resumeJob`, `retryFailedChunks`, `createClient`, `rotateClientSecret`, `disableClient`

Use DataLoader contra N+1. Toda mutation administrativa gera `audit_log`. `replayDeliveries` exige filtro, tem limite por chamada e aceita `dryRun`. Replay cria nova linha no outbox e mantém o histórico. `skipDelivery` e `cancelDelivery` também promovem a próxima do stream; não permita cancelar uma entrega em `DELIVERING`.

## 13. Observabilidade

- Log JSON com `traceId`, `messageId` e `deliveryId`.
- Um único trace da requisição de ingestão até a entrega: persista `traceparent` no outbox e propague nos headers AMQP e HTTP. A instrumentação automática é para `amqplib`, então instrumente o `rabbitmq-client` manualmente.
- Métricas: eventos aceitos/rejeitados, **idade do item mais antigo do outbox**, latência ponta a ponta, entregas por resultado, estado do circuito, streams bloqueados, idade da `WAITING` mais antiga, jobs por estado, duração por lote, lotes com falha e sem heartbeat, total `DEAD` e `UNROUTED`. Não use `messageId` como label.
- `/health/live` não verifica dependências. `/health/ready` da API depende só do Postgres: com o RabbitMQ fora, ela **deve continuar aceitando eventos**.
- Compose com perfil opcional `observability` (Prometheus, Grafana com dashboard pronto, Tempo ou Jaeger) e regras de alerta para outbox atrasado, DLQ crescendo, stream bloqueado, job falho ou sem heartbeat e circuito aberto.

## 14. Entregáveis

- `docker-compose.yml` que sobe tudo com um comando, com healthchecks, migrations executadas uma única vez e um `destino-exemplo` que valida a assinatura e simula 200, 500, 400 e timeout.
- `.env.example` sem segredo real e script que gera chaves e secrets locais.
- `executor-exemplo` com `plan`, `execute`, `finalize` e `discard`, simulando uma lista de preço com 100 mil itens, e um processo `ASYNC` com heartbeat.
- Seed com cliente, tipo de evento, destino e assinatura.
- CI com lint, typecheck, testes, build, auditoria de dependências e scan da imagem.
- `README.md` (subir e publicar o primeiro evento em 5 minutos), `docs/INTEGRACAO.md` (obter token, publicar, verificar assinatura, deduplicar), `docs/JOBS.md` (como adaptar uma rotina do ERP em cada modo, com contratos REST e exemplo de tabela temporária com ativação por versão), `docs/OPERACAO.md` (DLQ, replay, rotação de chaves, backup) e ADRs curtos das decisões das seções 3 e 6.
- `CLAUDE.md` com comandos, convenções e as armadilhas deste documento.

## 15. Critérios de aceite

Automatize com Testcontainers, usando as versões reais dos serviços:

1. Caminho feliz: publicar → receber no destino com assinatura válida → `DELIVERED`.
2. 50 requisições simultâneas com a mesma `Idempotency-Key` geram uma única mensagem.
3. **RabbitMQ parado:** a API segue respondendo 202 e, quando ele volta, tudo é entregue.
4. **Relay morto entre o confirm e o UPDATE:** nada se perde; a duplicata não gera segunda entrega de uma delivery já concluída.
5. **Worker morto (SIGKILL) no meio da entrega:** a mensagem é reprocessada.
6. Destino com 500 constante: tentativas espaçadas, depois `DEAD`, e o replay entrega após a correção.
7. Destino com 400: `DEAD` na primeira tentativa.
8. Um destino travado não atrasa a entrega aos demais.
9. Redis parado: ingestão e entrega continuam.
10. Segurança: recusa token expirado, `alg: none`, `aud` errado, chave desconhecida, escopo insuficiente, leitura de mensagem de outro cliente e destino fora da allowlist.
11. **Ordem:** 1.000 eventos em 20 chaves, com 3 workers, 2 relays, falhas 500 aleatórias e um worker morto no meio. Desconsiderando repetições do mesmo `webhook-id`, cada chave chega em sequência exata.
12. **Retry não fura a fila:** se o evento 1 da chave A falha duas vezes, o 2 da chave A só sai depois dele; a chave B não espera.
13. **Bloqueio:** com `BLOCK`, um `DEAD` para só aquele stream; replay ou skip libera a sequência. Com `SKIP`, a próxima segue.
14. **`STRICT`:** nunca há duas entregas simultâneas para o destino.
15. **Corrida:** ingestão e conclusão simultâneas no mesmo stream nunca deixam uma `WAITING` esquecida nem duas em andamento.
16. **Job em lotes:** 200 lotes com falhas aleatórias e um `job-worker` morto no meio concluem com resultado completo, cada lote refletido uma única vez e um único `finalize` efetivo.
17. **Lote com falha definitiva:** o job fica `FAILED`, nada é ativado, e `retry-failed` executa somente os lotes pendentes.
18. **Isolamento:** com um job pesado rodando, a latência de entrega de eventos não degrada de forma relevante; registre a medição.
19. **`ASYNC`:** processo mais longo que o `consumer_timeout` (reduza-o no teste) conclui sem reentrega; perda de heartbeat não reexecuta sozinha.
20. **Controle:** pausa, cancelamento, janela de execução e limite de concorrência são respeitados; dois jobs com a mesma `concurrency_key` não rodam juntos.

Nos testes, reduza os tempos de retry por configuração. Inclua um script k6 e registre no README o resultado **medido**, com o hardware usado. Não invente números.

## 16. Como trabalhar

Execute em etapas, com um commit por etapa. Só avance com lint, typecheck e testes passando:

1. Esqueleto, compose, env, CI e health
2. Banco, catálogo e autenticação
3. Ingestão e idempotência
4. Streams ordenados, outbox, relay e topologia
5. Worker, retry, DLQ e circuit breaker
6. Jobs em segundo plano
7. GraphQL, replay e auditoria
8. Observabilidade
9. Testes de falha, carga e documentação

Regras:
- Antes da etapa 1, apresente um plano curto e as dúvidas que realmente bloqueiam. Depois siga sem pedir confirmação a cada passo.
- Confira a documentação da versão instalada quando não tiver certeza de uma API. Não invente opções de configuração.
- Não deixe TODO, mock em código de produção nem teste desativado. Não enfraqueça um teste para fazê-lo passar.
- Se algo aqui estiver errado ou for incompatível, pare, explique e proponha a correção.
- Ao final, suba o ambiente do zero, execute o fluxo completo e mostre a saída real. Liste o que não foi verificado.
