# Integração

## Garantias

- **Aceito não se perde.** O `202` só sai depois do commit no PostgreSQL.
- **Entrega *at-least-once*.** O destino pode receber o mesmo evento mais de uma vez e precisa deduplicar.
- **Ordem por chave, na sequência de aceite.** Duas requisições simultâneas da mesma chave não têm ordem definida entre si. Espere o `202` antes de enviar o próximo evento da chave, ou use o lote.

## Produtor

### 1. Token

`POST /oauth/token` com `grant_type=client_credentials`. O token vale 10 minutos: guarde em cache e renove um pouco antes de vencer. Não peça um por evento, pois há limite de 30 pedidos por minuto.

### 2. Publicar

`POST /v1/events`, com `Authorization: Bearer` e `Idempotency-Key`.

| Campo | Regra |
|---|---|
| `Idempotency-Key` | Até 255 caracteres ASCII sem espaço. Gere **uma vez por fato de negócio** e grave junto com ele |
| `type` + `dataversion` | Tipo cadastrado; `data` é validado contra o JSON Schema dessa versão |
| `source` | Precisa estar liberado para o cliente |
| `partitionkey` | Chave de ordem. Na falta, usa `subject` |
| `data` | Evento inteiro limitado a 256 KB. Valor monetário como texto: `"150.00"` |

| Resposta | O que fazer |
|---|---|
| `202` | Aceito. Com `Idempotency-Replayed: true`, já tinha sido aceito antes |
| `413` | Evento acima de 256 KB. Envie uma referência em vez do conteúdo |
| `400`, `422` | Conteúdo inválido. Corrija; repetir igual não adianta |
| `401` | Token vencido. Renove e repita |
| `403` | Tipo ou origem não liberados para o cliente |
| `409` | A mesma chave já foi usada com outro conteúdo. É erro no produtor |
| `429` | Espere o tempo de `Retry-After` |
| `5xx`, timeout, queda | **Repita com a mesma `Idempotency-Key`**: não duplica |

Erros seguem a RFC 9457 (`application/problem+json`), com o motivo em `detail`.

### 3. Lote

`POST /v1/events/batch` recebe um array de até 100 itens `{ "idempotencyKey", "event" }`, processados na ordem, com até 8 MB no total. A resposta é `207`, com `statusCode` por item: **confira cada um**, porque o `207` sozinho não significa aceite. Se um falhar, os seguintes **da mesma chave** voltam com `424`, para não abrir lacuna: corrija o primeiro e reenvie a partir dele.

### Exemplo em GeneXus

`&Evento` é um SDT com os campos do envelope. Grave o evento em uma tabela de saída na mesma transação do fato e envie por um processo separado: assim, uma queda entre o commit e o envio não perde o evento.

```
// &IdempotencyKey vem gravada na tabela de saida, nunca gerada aqui
&HttpClient.Host = &MotorHost
&HttpClient.Secure = 1
&HttpClient.Timeout = 15
&HttpClient.AddHeader("Authorization", "Bearer " + &AccessToken.Trim())
&HttpClient.AddHeader("Idempotency-Key", &IdempotencyKey.Trim())
&HttpClient.AddHeader("Content-Type", "application/cloudevents+json")
&HttpClient.AddString(&Evento.ToJson())
&HttpClient.Execute("POST", "/v1/events")

do case
    case &HttpClient.StatusCode = 202
        // marcar como enviado
    case &HttpClient.StatusCode = 401
        // renovar o token e repetir
    case &HttpClient.StatusCode = 429 or &HttpClient.StatusCode >= 500 or &HttpClient.StatusCode = 0
        // manter pendente: a proxima execucao repete com a mesma chave
    otherwise
        // erro de contrato: gravar &HttpClient.ToString() e avisar
endcase
```

Cuidados:

- Envie **uma chave de ordem por vez**, esperando o `202`. Dois processos enviando a mesma chave em paralelo quebram a ordem na origem.
- `dataversion` e os valores monetários são texto no JSON: declare como Character no SDT.
- Nomes de atributos CloudEvents são minúsculos (`partitionkey`, `specversion`). Confira o JSON gerado pelo SDT.

O exemplo não foi executado em GeneXus. Valide em homologação antes de copiar para produção.

## Destino

O motor envia `POST` com o evento em `application/cloudevents+json`.

| Header | Conteúdo |
|---|---|
| `webhook-id` | Id da entrega. **Igual em todas as repetições**: é a chave de deduplicação |
| `webhook-timestamp` | Momento do envio, em segundos Unix |
| `webhook-signature` | Uma ou mais assinaturas `v1,<base64>`, separadas por espaço |
| `x-motor-ordering-key`, `x-motor-sequence` | Chave de ordem e posição na fila deste destino |
| `x-motor-attempt`, `x-motor-message-id` | Número da tentativa e id da mensagem |

### 1. Verificar a assinatura

Segue o [Standard Webhooks](https://www.standardwebhooks.com), que tem bibliotecas prontas em várias linguagens.

1. Tire o prefixo `whsec_` do secret e decodifique o restante de base64.
2. Calcule `HMAC-SHA-256(secret, webhook-id + "." + webhook-timestamp + "." + corpo)` sobre o **corpo bruto**. Interpretar e gerar o JSON de novo muda os bytes.
3. Compare em tempo constante com cada assinatura do header. Basta uma conferir: durante a rotação chegam duas.
4. Recuse se o timestamp estiver a mais de 5 minutos do relógio local.

Para conferir a sua implementação, use este caso:

| Entrada | Valor |
|---|---|
| secret | `whsec_Y2hhdmUtZGUtdGVzdGUtc29tZW50ZS1leGVtcGxvLTAx` |
| `webhook-id` | `01a2c892-185e-7691-873b-cf13d3b66529` |
| `webhook-timestamp` | `1798660800` |
| corpo | `{"id":"1","data":{"valor":"150.00"}}` |
| **assinatura** | `v1,hZ7X7Lfgn6PWYO4ncllV2TkPyPb81Vucgarc5TzKjcU=` |

Implementação de referência: [`examples/assinatura.mjs`](../examples/assinatura.mjs).

### 2. Deduplicar

Grave o `webhook-id` em uma tabela com chave única, **na mesma transação do efeito**. Se já existir, responda `200` sem repetir o efeito.

```sql
CREATE TABLE evento_recebido (
  webhook_id  char(36)  NOT NULL PRIMARY KEY,
  recebido_em timestamp NOT NULL
);
```

Consultar antes de inserir não basta: duas repetições simultâneas passariam as duas. Quem decide é a chave única.

### 3. Responder

| Resposta | Efeito no motor |
|---|---|
| `2xx` | Entregue |
| `408`, `425`, `429`, `5xx`, timeout, erro de rede | Nova tentativa com espera crescente, de 30 s até 10 min |
| Demais `4xx` e qualquer `3xx` | Falha permanente: vai direto para `DEAD` |

- Responda dentro do timeout (padrão 15 s). Se o trabalho for longo, grave e processe depois.
- Use `4xx` só para o que nunca vai funcionar. Indisponibilidade temporária é `503`.
- Com ordem por chave, um evento em nova tentativa **segura os seguintes da mesma chave**. As outras chaves continuam.
