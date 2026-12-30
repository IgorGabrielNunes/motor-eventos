# 9. Painel web somente leitura, servido pela API

**Situação:** aceita

## Contexto

A especificação deixava interface web fora do escopo. Ela foi pedida depois, para acompanhar eventos e tarefas.

## Decisão

Aplicação Vue 3 estática, servida em `/painel/` com CSP estrita, que consome a GraphQL existente. O login usa a credencial de um cliente, mantida só em memória.

## Consequências

- Nenhuma dependência nova no servidor e nenhum estado de sessão.
- Não há usuários individuais: a auditoria identifica o cliente, não a pessoa. Para uso amplo, integre o SSO pelo suporte a emissores externos.
