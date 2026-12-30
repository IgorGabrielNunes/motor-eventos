import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { headerValue } from '../../src/modules/delivery/infra/http-delivery-adapter.js';
import { maskedSnippet, outcomeOfStatus } from '../../src/shared/egress/outcome.js';
import { signWebhook } from '../../src/shared/webhook-signature.js';

describe('classificacao HTTP', () => {
  it.each([[200, 'SUCCESS'], [204, 'SUCCESS'], [301, 'PERMANENT'], [307, 'PERMANENT'], [400, 'PERMANENT'], [401, 'PERMANENT'], [404, 'PERMANENT'], [422, 'PERMANENT'], [408, 'TEMPORARY'], [425, 'TEMPORARY'], [429, 'TEMPORARY'], [500, 'TEMPORARY'], [503, 'TEMPORARY']] as const)(
    '%i e %s',
    (status, outcome) => expect(outcomeOfStatus(status)).toBe(outcome),
  );
});

describe('trecho da resposta', () => {
  it('mascara credenciais e documentos', () => {
    const text = maskedSnippet('{"senha":"abc123","access_token": "tok-9","nome":"Ana","cpf":"123.456.789-09"} Bearer xyz.123 eyJhbGciOi.eyJzdWIi.c2ln cnpj 12.345.678/0001-95 api_key=K1');
    for (const secret of ['abc123', 'tok-9', '123.456.789-09', 'xyz.123', 'eyJhbGciOi', '0001-95', 'K1']) expect(text).not.toContain(secret);
    expect(text).toContain('Ana');
  });

  it('limita a 2 KB sem quebrar UTF-8', () => {
    const text = maskedSnippet('ç'.repeat(5000));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    expect(text).not.toContain('\uFFFD');
  });
});

describe('Standard Webhooks', () => {
  it('assina id.timestamp.corpo com cada secret ativo', () => {
    const [a, b] = ['primeiro-secret-de-teste', 'segundo-secret-de-teste'].map((s) => `whsec_${Buffer.from(s).toString('base64')}`);
    const headers = signWebhook([a!, b!], 'msg_1', '{"x":1}', new Date(1_700_000_000_000));
    const expected = createHmac('sha256', 'primeiro-secret-de-teste').update('msg_1.1700000000.{"x":1}').digest('base64');
    expect(headers['webhook-signature']!.split(' ')).toHaveLength(2);
    expect(headers['webhook-signature']!.split(' ')[0]).toBe(`v1,${expected}`);
  });
});

it('header com acento vai em percent-encoding reversivel', () => {
  expect(headerValue('titulo/12345')).toBe('titulo/12345');
  expect(headerValue('ação 100%\r\nx: y')).toMatch(/^[\x20-\x7e]+$/);
  expect(decodeURIComponent(headerValue('ação 100%\r\n'))).toBe('ação 100%\r\n');
});
