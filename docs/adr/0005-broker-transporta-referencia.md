# 5. O broker transporta só a referência

**Situação:** aceita

## Contexto

Conteúdo no broker duplica dado sensível, e a cópia escapa da retenção.

## Decisão

A mensagem leva apenas ids e `traceparent`. O worker lê o conteúdo do Postgres.

## Consequências

- Perder o RabbitMQ não perde dados: `reconcile` reenvia.
- Uma leitura a mais no banco por tentativa.
