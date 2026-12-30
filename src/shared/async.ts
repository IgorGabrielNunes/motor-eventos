import { setTimeout as delay } from 'node:timers/promises';

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => delay(ms, undefined, { signal, ref: true }).catch(() => undefined);

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Laco periodico com parada graciosa. `tick` devolve true quando ha mais trabalho pendente
 * (repete sem esperar). Erro nao derruba o processo: aplica espera crescente e segue.
 */
export class Loop {
  private readonly abort = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly intervalMs: number,
    private readonly tick: (signal: AbortSignal) => Promise<boolean | void>,
    private readonly onError: (err: unknown) => void,
  ) {}

  start(): void {
    this.running ??= this.run();
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.abort.signal.aborted) {
      try {
        const more = await this.tick(this.abort.signal);
        failures = 0;
        if (more === true) continue;
        await sleep(this.intervalMs, this.abort.signal);
      } catch (err) {
        this.onError(err);
        await sleep(Math.min(this.intervalMs * 2 ** ++failures, Math.max(this.intervalMs, 5_000)), this.abort.signal);
      }
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.running;
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
