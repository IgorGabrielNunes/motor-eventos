# motor-eventos

Motor de eventos com entrega ordenada e jobs em segundo plano. Requisitos em `docs/ESPECIFICACAO.md`; decisões em `docs/adr/`.

## Comandos

- `npm run lint`, `npm run typecheck`, `npm run test:unit`: rápidos, sem Docker
- `npm run test:integration`: compila e sobe Postgres, RabbitMQ e Redis reais
- Um arquivo só: `npm run build && npx vitest run --project integration test/integration/jobs.test.ts`
- `npm run build:web`: painel (projeto separado em `web/`)
- `node scripts/setup.mjs && docker compose up -d --build --wait`: ambiente completo
- `node scripts/carga.mjs`: medição de carga

## Estrutura

- `src/entrypoints`: um arquivo por processo (`api`, `relay`, `worker`, `job-worker`)
- `src/modules/<modulo>/domain`: regra pura; o lint proíbe importar Nest, Prisma, broker ou `infra`
- `src/modules/<modulo>/infra`: SQL, broker, HTTP
- `src/shared`: infraestrutura comum; não importa de `modules`, exceto a composição em `core.module.ts`

## Convenções

- Serviços são classes comuns, montadas com `useFactory`. Não há `emitDecoratorMetadata`: todo parâmetro injetado precisa de `@Inject(Token)`.
- Caminhos críticos usam SQL explícito. **Toda transição de estado é um UPDATE condicional ao estado anterior.**
- Trave na ordem stream → entrega e, em jobs, sempre a linha do job primeiro.
- Ação administrativa grava auditoria na mesma transação.
- Nunca registre payload, secret, token ou `Authorization` em log, trace ou métrica. Ids e chaves de ordem nunca viram label.
- Teste usa serviço real. Não simule Postgres nem RabbitMQ.

## Armadilhas

- **Não instale `prisma@latest` nem `@apollo/server@latest`.** Prisma, client e adapter ficam na 7.10.1; `@nestjs/apollo@14` exige Apollo 5. Nunca use `--force` nem `--legacy-peer-deps`.
- RabbitMQ 4.3+: `reject` com requeue conta para o `delivery-limit` e atrasa; `nack` **não** conta e reentrega para sempre. Em `rabbitmq-client`: `REQUEUE` = reject, `NACK` = nack.
- O broker **confirma** mensagem não roteável. O relay precisa tratar `basic.return`.
- Só `x-queue-type` vai como argumento da fila; o resto é policy, porque argumento é imutável.
- Nunca segure mensagem sem ack durante trabalho longo (`consumer_timeout`).
- `DISCARD` só roda ao cancelar ou depois da retenção: o job `FAILED` precisa da área temporária para o `retry-failed`.
- `prisma generate` precisa rodar antes de lint e typecheck (os scripts já fazem).
- Jaeger 2.22+ não funciona com o datasource do Grafana 13.4.
- Policies e usuários do RabbitMQ saem de `infra/rabbitmq/definitions.mjs`, usado também pelos testes.
