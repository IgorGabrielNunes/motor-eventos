# 8. Jobs em lotes curtos, com estado no Postgres

**Situação:** aceita

## Contexto

Mensagem sem *ack* por mais de 30 min é devolvida pelo broker, e uma rotina de 3 h seria reiniciada no meio.

## Decisão

O estado do job vive no Postgres, e a fila leva apenas unidades curtas, liberadas aos poucos até o limite de concorrência. Rotina indivisível usa `ASYNC`, com *ack* imediato e heartbeat.

## Consequências

- Pausa e cancelamento têm efeito no próximo lote.
- O ERP precisa expor `plan`, `execute`, `finalize` e `discard` idempotentes.
- `ASYNC` sem heartbeat falha em vez de repetir: a rotina pode ainda estar rodando.
