import { sleep } from '../../../src/shared/async.js';

/** Espera a condicao ficar verdadeira; falha com o ultimo valor observado. */
export async function eventually<T>(read: () => Promise<T> | T, until: (value: T) => boolean, timeoutMs = 20_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (until(value)) return value;
    if (Date.now() > deadline) throw new Error(`condicao nao atingida em ${timeoutMs} ms; ultimo valor: ${JSON.stringify(value)}`);
    await sleep(intervalMs);
  }
}
