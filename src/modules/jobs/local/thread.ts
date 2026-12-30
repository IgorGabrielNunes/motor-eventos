import { parentPort, workerData } from 'node:worker_threads';
import { LOCAL_HANDLERS } from './handlers.js';

const { handler, params } = workerData as { handler: string; params: Record<string, unknown> };
const run = LOCAL_HANDLERS[handler];
if (!run) throw new Error(`handler LOCAL ${handler} nao registrado nesta versao`);
const result = await run({ params, progress: (percent) => parentPort!.postMessage({ progress: Math.min(100, Math.max(0, percent)) }) });
parentPort!.postMessage({ result: result ?? null });
