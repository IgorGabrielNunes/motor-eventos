# motor-eventos

Recebe eventos de sistemas produtores, persiste, enfileira e entrega aos sistemas de destino **na ordem de aceite, por chave**, com entrega *at-least-once*, assinatura e rastreabilidade. Também executa processos longos do ERP em segundo plano, com progresso, pausa e cancelamento.

![Painel de monitoramento](docs/img/painel.png)

## Subir e publicar o primeiro evento

Pré-requisitos: Docker com Compose e Node.js 26 (só para gerar os segredos locais).

**1. Gere os segredos** (grava `.env` e a configuração do RabbitMQ, ambos fora do Git):

```bash
node scripts/setup.mjs
```

**2. Suba tudo.** As migrations rodam uma vez, e o seed cadastra cliente, tipo de evento, destino e jobs de exemplo:

```bash
docker compose up -d --build --wait
```

**3. Obtenha um token** (vale 10 minutos):

```bash
TOKEN=$(curl -s http://localhost:3000/oauth/token -d "{\"grant_type\":\"client_credentials\",\"client_id\":\"00000000-0000-7000-8000-0000000000a1\",\"client_secret\":\"$(grep ^SEED_CLIENT_SECRET= .env | cut -d= -f2-)\"}" -H 'content-type: application/json' | sed -E 's/.*"access_token":"([^"]+)".*/\1/')
```

**4. Publique.** A resposta é `202` com o `messageId`:

```bash
curl -i http://localhost:3000/v1/events -H "authorization: Bearer $TOKEN" -H 'idempotency-key: titulo-12345-baixa-1' -H 'content-type: application/cloudevents+json' -d '{"specversion":"1.0","id":"baixa-1","type":"financeiro.titulo.baixado","dataversion":"1","source":"erp/financeiro","partitionkey":"titulo/12345","data":{"tituloId":12345,"valor":"150.00"}}'
```

**5. Confira a chegada no destino**, com a assinatura validada:

```bash
docker compose logs --no-log-prefix destino-exemplo
```

**6. Acompanhe no painel**, em <http://localhost:3000/painel/>. Entre com o `client_id` acima e o `SEED_CLIENT_SECRET` do `.env`.

Para ver falhas, inclua `"simular":"500"`, `"timeout"` ou `"400"` em `data`. As duas primeiras são aceitas na terceira tentativa, depois de cerca de 1min30s de espera; a última vira `DEAD` e para a fila daquela chave.

### Executar um job

Recálculo de 100 mil itens em 100 lotes, no executor de exemplo:

```bash
curl -s http://localhost:3000/v1/jobs -H "authorization: Bearer $TOKEN" -H 'idempotency-key: recalculo-1' -H 'content-type: application/json' -d '{"definition":"listapreco.recalculo","params":{"lista":"42","reajuste":5},"concurrencyKey":"listapreco/42"}'
```

A resposta traz a `url` de acompanhamento. O modo `ASYNC` usa `"definition":"estoque.fechamento"`.

## Processos

| Processo | Papel | Escala |
|---|---|---|
| `api` | Ingestão REST, GraphQL de controle, token, JWKS e painel | Horizontal |
| `relay` | Publica o outbox no RabbitMQ | Horizontal (`SKIP LOCKED`) |
| `worker` | Consome as filas e entrega aos destinos | Horizontal |
| `job-worker` | Processos longos, isolados da entrega | Horizontal |

Só a porta da API sai da rede Docker. Métricas e health detalhado ficam na porta interna 9464.

## Documentação

| Documento | Para quem |
|---|---|
| [Integração](docs/INTEGRACAO.md) | Produtor e destino: token, publicação, assinatura, deduplicação, GeneXus |
| [Jobs](docs/JOBS.md) | Como levar uma rotina do ERP para o motor |
| [Operação](docs/OPERACAO.md) | Entrega morta, replay, rotação de chaves, backup, alertas, produção |
| [Decisões](docs/adr) | Por que foi feito assim |
| [Especificação](docs/ESPECIFICACAO.md) | Requisitos e critérios de aceite |

O contrato REST está em `/v1/openapi.json`, e a GraphQL em `/graphql`.

## Observabilidade

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile observability up -d
```

Grafana em <http://localhost:3001> (usuário `admin`, senha `GRAFANA_ADMIN_PASSWORD` do `.env`), Prometheus em <http://localhost:9090> e Jaeger em <http://localhost:16686>.

## Desempenho medido

Medido em 30/12/2026 com `node scripts/carga.mjs`, tudo na mesma máquina virtual: 4 CPUs (Intel Xeon 2,10 GHz), 16 GB, uma réplica de cada processo, e também o k6 e o destino de exemplo. Chaves de ordem: 1.000. Latência é o tempo entre o aceite e a conclusão da entrega.

**200 eventos/s por 20 s**, todos aceitos com `202` e entregues:

| Rodada | Entregas/s | p50 | p95 | p99 | Máximo |
|---|---|---|---|---|---|
| Sem job (antes) | 199 | 142 ms | 252 ms | 297 ms | 328 ms |
| Com job pesado | 199 | 131 ms | 262 ms | 340 ms | 382 ms |
| Sem job (depois) | 198 | 129 ms | 216 ms | 287 ms | 330 ms |

O job recalculava 100 mil itens, com 4 lotes simultâneos durante a rodada inteira. O p95 ficou 10 ms acima da rodada anterior e 46 ms acima da posterior. Somando as medições anteriores no mesmo ambiente, o p95 sem job variou de 216 a 756 ms, ou seja, **a diferença está dentro da variação entre rodadas**.

**Limite nesta máquina:** pedindo 500 eventos/s, a API aceitou de 260 a 283 por segundo e a entrega ficou entre 232 e 247, com p95 perto de 2 s. A CPU estava 97% ocupada, e o PostgreSQL era o maior consumidor. Nenhum evento aceito se perdeu.

O que a medição **não** cobre: rede real entre os processos, destinos lentos, várias réplicas, carga sustentada por horas e o peso do job no banco do ERP, que o executor de exemplo simula com espera. Meça no seu ambiente antes de dimensionar.

Para repetir:

```bash
RATE_LIMIT_PER_MINUTE=1000000 LOTE_MS=2000 docker compose up -d --build --wait
```

```bash
node scripts/carga.mjs 200 20
```

## Desenvolvimento

```bash
npm ci
```

```bash
npm run lint && npm run typecheck && npm run test:unit
```

Os testes de integração sobem PostgreSQL, RabbitMQ e Redis reais com Testcontainers:

```bash
npm run test:integration
```

Painel com recarga automática, usando a API em `localhost:3000`:

```bash
npm --prefix web ci && npm --prefix web run dev
```
