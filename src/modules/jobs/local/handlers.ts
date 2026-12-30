import { createHash } from 'node:crypto';

export type LocalContext = { params: Record<string, unknown>; progress: (percent: number) => void };
export type LocalHandler = (context: LocalContext) => Promise<object | void> | object | void;

/**
 * Handlers do modo LOCAL, pelo nome usado no cadastro da definicao. Rodam em worker thread, sem banco nem rede:
 * recebem parametros e devolvem um objeto pequeno. Podem ser repetidos, entao precisam ser deterministicos.
 */
export const LOCAL_HANDLERS: Readonly<Record<string, LocalHandler>> = {
  /** Ocupa CPU por `rodadas` de SHA-256. Serve para dimensionar o job-worker e conferir a instalacao. */
  'diagnostico.cpu': ({ params, progress }) => {
    const rounds = Math.min(Math.max(Number(params['rodadas']) || 1, 1), 1_000_000_000);
    const step = Math.max(1, Math.floor(rounds / 100));
    let digest = Buffer.alloc(32);
    for (let i = 0; i < rounds; i++) {
      digest = createHash('sha256').update(digest).digest();
      if (i % step === 0) progress((i / rounds) * 100);
    }
    return { rodadas: rounds, resultado: digest.toString('hex') };
  },
};
