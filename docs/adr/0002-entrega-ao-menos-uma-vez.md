# 2. Entrega *at-least-once*, com deduplicação no destino

**Situação:** aceita

## Contexto

Se a resposta do destino se perde, não há como saber se ele processou. *Exactly-once* entre sistemas distintos não existe.

## Decisão

O motor repete na dúvida, sempre com o mesmo `webhook-id`. O destino deduplica por ele.

## Consequências

- Todo destino precisa de uma tabela de ids recebidos.
- O replay também reusa o id: destino que já processou não repete o efeito.
