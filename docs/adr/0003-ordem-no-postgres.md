# 3. A ordem é garantida pelo Postgres, não pela fila

**Situação:** aceita

## Contexto

O retry com atraso do RabbitMQ separa a mensagem que falhou das seguintes, que passam na frente, mesmo com um único consumidor e prefetch 1.

## Decisão

Cada par destino + chave é um *stream* com numeração própria. Só a primeira entrega pendente vai ao broker; ao concluir, a próxima é promovida na mesma transação.

## Consequências

- Retry nunca fura a fila, e as outras chaves seguem em paralelo.
- Vazão por chave limitada a uma entrega por vez.
- Trava-se sempre o stream antes da entrega, em ordem de id, para não haver deadlock.
