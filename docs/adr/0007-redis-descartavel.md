# 7. Redis é descartável

**Situação:** aceita

## Contexto

Circuito e limite de requisições precisam de estado rápido e compartilhado, mas não podem virar ponto único de falha.

## Decisão

Nada no Redis é fonte da verdade. Sem ele, circuito e limite passam a valer por processo.

## Consequências

- Ingestão e entrega continuam com o Redis parado (testado).
- Durante a queda, o limite efetivo é multiplicado pelo número de réplicas.
