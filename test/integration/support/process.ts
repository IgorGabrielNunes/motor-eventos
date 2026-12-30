import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Entrypoint } from '../../../src/config/env.js';
import type { TestVars } from './env.js';

/** Processo real a partir do build, para testar sinais e morte subita. */
export function startProcess(entrypoint: Entrypoint, vars: TestVars) {
  const child = spawn(process.execPath, [`dist/entrypoints/${entrypoint}.js`], { env: { PATH: process.env['PATH'], ...vars, LOG_LEVEL: 'warn' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const exited = once(child, 'exit') as Promise<[code: number | null, signal: string | null]>;
  const signal = async (name: NodeJS.Signals) => {
    child.kill(name);
    const [code] = await exited;
    return code;
  };
  return { output: () => output, kill: () => signal('SIGKILL'), terminate: () => signal('SIGTERM'), running: () => child.exitCode === null && child.signalCode === null };
}
