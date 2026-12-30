# 4. Fan-out na ingestão e uma fila por destino

**Situação:** aceita

## Contexto

Um destino lento não pode atrasar os demais.

## Decisão

As assinaturas são resolvidas na transação de ingestão, com uma entrega por destino, e cada destino tem a sua fila `dlv.<id>`.

## Consequências

- Concorrência, pausa e circuito são por destino.
- Assinatura criada depois não recebe eventos antigos.
- Evento sem assinatura fica `UNROUTED`, visível no painel e nas métricas.
