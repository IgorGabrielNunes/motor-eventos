# motor-eventos

Serviço que recebe eventos de sistemas produtores, persiste, enfileira e entrega a sistemas de destino
**na ordem de chegada (FIFO por chave)**, com entrega *at-least-once*, assinatura e rastreabilidade.

> Em construção por etapas. Especificação: [docs/ESPECIFICACAO.md](docs/ESPECIFICACAO.md).

## Subir localmente

Pré-requisitos: Docker com Compose e Node.js 26 (só para gerar os segredos locais).

```bash
node scripts/setup.mjs
```

```bash
docker compose up -d --build
```

| Processo | Papel |
|---|---|
| `api` | Ingestão REST, controle GraphQL, token e JWKS |
| `relay` | Publica o outbox no RabbitMQ |
| `worker` | Consome as filas e entrega aos destinos |
| `job-worker` | Processos longos em segundo plano, isolados da entrega |

Só a porta da API é publicada fora da rede Docker. Métricas e health detalhado ficam na porta interna 9464.

## Desenvolvimento

```bash
npm ci
```

```bash
npm run lint && npm run typecheck && npm run test:unit
```
