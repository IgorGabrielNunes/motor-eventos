import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, withLogContext } from '../../src/shared/logger.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, logger: createLogger('teste', 'trace', stream) };
}

describe('logger', () => {
  it('remove payload, token, secret e Authorization mesmo se passados por engano', () => {
    const { lines, logger } = capture();
    const leak = 'VALOR-SENSIVEL';
    logger.info({ payload: leak, data: { a: leak }, req: { headers: { authorization: leak } }, body: leak, client: { secret: leak }, token: leak, x: { y: { access_token: leak } } }, 'evento');
    expect(lines.join('')).not.toContain(leak);
  });

  it('serializa erro sem propriedades extras do driver', () => {
    const { lines, logger } = capture();
    logger.error({ err: Object.assign(new Error('falhou'), { code: 'P2002', meta: { query: 'VALOR-SENSIVEL' } }) }, 'erro');
    expect(lines.join('')).toContain('P2002');
    expect(lines.join('')).not.toContain('VALOR-SENSIVEL');
  });

  it('propaga o contexto de correlacao', () => {
    const { lines, logger } = capture();
    withLogContext({ messageId: 'm1' }, () => withLogContext({ deliveryId: 'd1' }, () => logger.info('x')));
    expect(JSON.parse(lines[0]!)).toMatchObject({ messageId: 'm1', deliveryId: 'd1' });
  });
});
