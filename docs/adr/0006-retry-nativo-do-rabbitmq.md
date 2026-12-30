# 6. Retry nativo das quorum queues

**Situação:** aceita

## Contexto

Filas de TTL encadeadas e o plugin de atraso têm problemas de ordem, de replicação e de manutenção.

## Decisão

Usa-se o atraso nativo do RabbitMQ 4.3+, por policy, com espera linear de 30 s a 10 min e DLX *at-least-once*.

## Consequências

- Exige RabbitMQ 4.3 ou superior.
- Desde a 4.3, `reject` com requeue conta para o limite e `nack` não: há um teste de contrato contra o broker real para cada caso.
- Mudar tempos é trocar a policy, sem recriar filas.
