# Operação

As mutations são da GraphQL (`POST /graphql`). Toda ação administrativa fica em `audit_log`.

## Entrega morta e fila parada

Uma entrega vira `DEAD` por falha permanente (`4xx`) ou depois de esgotar as tentativas. Com `onDead: BLOCK` (padrão), ela para **só a fila daquela chave**.

1. Encontre a causa em `lastError` e no histórico, pelo painel ou pela GraphQL.
2. Corrija a causa no destino.
3. Escolha a ação:

| Ação | Quando |
|---|---|
| `replayDelivery(id)` | A causa foi corrigida. Reenvia e libera a fila em ordem |
| `skipDelivery(id, reason)` | O evento não deve mais ser aplicado. Registra a lacuna e segue |
| `cancelDelivery(id)` | Desistir de uma entrega que ainda não saiu |
| `replayDeliveries(filter, dryRun: true)` | Muitas de uma vez. Confira a contagem antes de repetir sem `dryRun` |

`fora-de-ordem` significa que eventos posteriores da chave já foram entregues. Só use `allowOutOfOrder: true` se o destino souber descartar dado antigo, por exemplo comparando `x-motor-sequence`.

Depois de `RETENTION_PAYLOAD_DAYS` (30), o conteúdo é removido e o replay deixa de ser possível. Exceção: entrega que bloqueia uma fila mantém o conteúdo.

## Destino fora do ar

Não faça nada. Depois de 10 falhas seguidas, o circuito abre, as mensagens esperam na fila sem gastar tentativas e a entrega volta sozinha. Para manutenção programada, use `pauseDestination` e `resumeDestination`.

## Job com falha

`GET /v1/jobs/{id}` mostra o erro. Corrija e chame `retry-failed`: só os lotes pendentes rodam. Job `ASYNC` que perdeu o heartbeat: **confirme no ERP que a rotina parou** antes de repetir.

## Alertas

Definidos em [`alerts.yml`](../infra/observability/prometheus/alerts.yml). Não há Alertmanager no compose: em produção, configure para onde eles vão.

| Alerta | Primeira verificação |
|---|---|
| `ProcessoFora` | `docker compose ps` e os logs do processo |
| `OutboxAtrasado` | O relay está no ar? O RabbitMQ aceita publicação (disco e memória)? |
| `StreamBloqueado`, `EntregasMortas` | Seção "Entrega morta" acima |
| `CircuitoAberto` | O destino responde? |
| `JobFalhou`, `JobSemHeartbeat` | Seção "Job com falha" |
| `DlqNaoConsumida` | Logs do `worker` ou do `job-worker`. A DLQ é só passagem: o estado fica no Postgres |
| `MetricasDeEstadoFalhando` | Conexão da API com o Postgres. Os demais alertas podem estar cegos |

## Rotação de chaves

| O quê | Como |
|---|---|
| Secret de cliente | `rotateClientSecret`. O antigo vale por mais 24 h (`SECRET_ROTATION_OVERLAP_HOURS`) |
| Secret de assinatura do destino | `updateDestination(id, input: { rotateSecret: true })`. Durante 24 h saem as duas assinaturas |
| Chave de assinatura do JWT | 1. Acrescente a nova **em segundo** em `JWT_PRIVATE_JWKS` e reinicie a API. 2. Após o cache do JWKS (5 min), passe a nova para primeiro. 3. Depois de 15 min, remova a antiga |
| `ENCRYPTION_KEYS` | Acrescente a nova **em primeiro**: ela cifra, e todas decifram. Só remova a antiga depois de rotacionar o secret de cada destino, pois não há recifragem automática |
| `SECRET_PEPPER` | Não tem sobreposição: trocar invalida o secret de todos os clientes |

Secret exposto: rotacione com `SECRET_ROTATION_OVERLAP_HOURS=0`, ou use `disableClient`, que tem efeito em até 30 s mesmo com token válido.

## Backup e recuperação

- **PostgreSQL é a única fonte da verdade.** Use backup contínuo (PITR) e teste a restauração.
- **Guarde `ENCRYPTION_KEYS`, `SECRET_PEPPER` e `JWT_PRIVATE_JWKS` fora do banco.** Sem a primeira, os secrets dos destinos são irrecuperáveis.
- **RabbitMQ e Redis não precisam de backup.** O Redis é descartável. Se o RabbitMQ perder os dados, suba-o vazio, espere o relay recriar as filas e reenvie o que ficou preso:

```bash
docker compose exec api node dist/cli/reconcile.js --older-than-minutes 15 --dry-run
```

```bash
docker compose exec api node dist/cli/reconcile.js --older-than-minutes 15
```

Reenviar algo que ainda está na fila não duplica: o despacho antigo é descartado. Só a contagem de tentativas do broker recomeça.

Restaurar o Postgres para um ponto anterior tem dois efeitos:

- **Eventos aceitos depois desse ponto somem**, mesmo já confirmados com `202`. Os produtores precisam reenviá-los com a mesma `Idempotency-Key`. Os que o destino já tinha recebido chegam com outro `webhook-id`, então a deduplicação não os pega: combine com cada destino uma conferência pelo `id` do evento.
- Entregas concluídas depois dele voltam a ficar pendentes e saem de novo, com o mesmo `webhook-id`.

Esvazie as filas do RabbitMQ antes de religar os processos e rode o `reconcile`.

## Produção

- `NODE_ENV=production` exige TLS no Postgres, no Redis e no RabbitMQ, e desliga a introspecção da GraphQL.
- Coloque a API atrás de um proxy com TLS e informe a faixa dele em `TRUST_PROXY`. Sem isso, o limite de pedidos de token por IP vale para o proxy inteiro.
- Segredos por arquivo: toda variável aceita a forma `NOME_FILE=/run/secrets/x`.
- `EGRESS_ALLOWED_HOSTS` e `EGRESS_ALLOWED_CIDRS` precisam liberar cada destino. Libere o mínimo.
- Não exponha a porta 9464. Ela não tem autenticação.
- O RabbitMQ do compose tem um nó. Em produção, use três, para as quorum queues tolerarem a perda de um.
- Não rode o serviço `seed`: ele se recusa a executar em produção, porque cria credenciais de exemplo.
- Primeiro administrador:

```bash
docker compose exec api node dist/cli/create-client.js --name operacao --scopes admin
```

### Painel

Crie um cliente só para ele. Com `events:read` e `jobs:read`, ele vê apenas o que esse mesmo cliente publicou; para ver tudo, precisa de `admin`, que também permite alterar. Trate essa credencial como senha de administrador e restrinja a rota `/painel/` à rede interna.
