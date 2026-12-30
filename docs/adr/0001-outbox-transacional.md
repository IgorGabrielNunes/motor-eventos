# 1. Outbox transacional

**Situação:** aceita

## Contexto

Publicar no RabbitMQ e gravar no banco são duas escritas sem transação comum. Uma queda entre elas perde ou inventa eventos.

## Decisão

Mensagem, entregas e outbox entram na mesma transação do Postgres, e o `202` só sai depois do commit. Um processo separado (`relay`) publica com *publisher confirm* e só então marca `published_at`.

## Consequências

- A API não depende do RabbitMQ para aceitar eventos.
- O relay pode publicar duas vezes; o worker descarta pelo `dispatch_id`.
- A latência inclui o ciclo do relay (100 ms por padrão).
