import { afterEach, describe, expect, it } from 'vitest';
import { createRegistry } from '../../src/modules/observability/metrics.js';
import { OpsServer } from '../../src/modules/observability/ops-server.js';

describe('porta operacional', () => {
  let server: OpsServer;
  afterEach(() => server.close());

  it('live independe das dependencias; ready reflete a falha', async () => {
    server = new OpsServer(0, createRegistry('teste'), [{ name: 'banco', check: () => Promise.reject(new Error('fora')) }]);
    const url = `http://127.0.0.1:${await server.listen()}`;
    expect((await fetch(`${url}/health/live`)).status).toBe(200);
    const ready = await fetch(`${url}/health/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({ ok: false, checks: { banco: 'fora' } });
    expect(await (await fetch(`${url}/metrics`)).text()).toContain('process_cpu_seconds_total');
  });
});
