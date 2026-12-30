import type { Redis } from 'ioredis';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type CircuitOptions = { failureThreshold: number; cooldownMs: number; maxCooldownMs: number };

/**
 * KEYS[1] hash {failures, opens, openUntil}. Uma falha com o circuito ja aberto uma vez (sonda) reabre
 * dobrando a espera; com ele fechado, abre ao atingir o limite de falhas consecutivas.
 * Falhas que chegam com o circuito ainda ABERTO sao de requisicoes que ja estavam em voo: ignoradas.
 */
const ON_FAILURE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local s = redis.call('HMGET', KEYS[1], 'failures', 'opens', 'openUntil')
local failures, opens, openUntil = tonumber(s[1]) or 0, tonumber(s[2]) or 0, tonumber(s[3]) or 0
if openUntil > now then return 2 end
failures = failures + 1
local opened = 0
if opens > 0 or failures >= tonumber(ARGV[1]) then
  openUntil = now + math.min(tonumber(ARGV[2]) * 2 ^ opens, tonumber(ARGV[3]))
  opens = opens + 1
  failures = 0
  opened = 1
end
redis.call('HSET', KEYS[1], 'failures', failures, 'opens', opens, 'openUntil', openUntil)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) * 10)
return opened`;

const STATE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local s = redis.call('HMGET', KEYS[1], 'opens', 'openUntil')
if (tonumber(s[1]) or 0) == 0 then return 'CLOSED' end
if (tonumber(s[2]) or 0) > now then return 'OPEN' end
return 'HALF_OPEN'`;

/** Renova a sonda se ja e deste processo; senao tenta assumir. */
const PROBE = `
local owner = redis.call('GET', KEYS[1])
if owner == false or owner == ARGV[1] then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end
return 0`;

type Local = { failures: number; opens: number; openUntil: number };

/**
 * Circuito compartilhado entre replicas pelo Redis. Se ele cair, cada processo mantem o proprio estado:
 * a protecao fica mais fraca, mas as entregas continuam.
 */
export class CircuitBreaker {
  private readonly local = new Map<string, Local>();

  constructor(
    private readonly redis: Redis,
    private readonly ownerId: string,
    private readonly options: CircuitOptions,
  ) {}

  /** `opened`: esta falha abriu o circuito. `open`: ele ja estava aberto por outra requisicao ou replica. */
  async onFailure(key: string): Promise<'counting' | 'opened' | 'open'> {
    const { failureThreshold, cooldownMs, maxCooldownMs } = this.options;
    try {
      const code = Number(await this.redis.eval(ON_FAILURE, 1, `cb:${key}`, failureThreshold, cooldownMs, maxCooldownMs));
      return code === 1 ? 'opened' : code === 2 ? 'open' : 'counting';
    } catch {
      const s = this.local.get(key) ?? { failures: 0, opens: 0, openUntil: 0 };
      if (s.openUntil > Date.now()) return 'open';
      s.failures += 1;
      const opened = s.opens > 0 || s.failures >= failureThreshold;
      if (opened) {
        s.openUntil = Date.now() + Math.min(cooldownMs * 2 ** s.opens, maxCooldownMs);
        s.opens += 1;
        s.failures = 0;
      }
      this.local.set(key, s);
      return opened ? 'opened' : 'counting';
    }
  }

  async onSuccess(key: string): Promise<void> {
    this.local.delete(key);
    await this.redis.del(`cb:${key}`).catch(() => undefined);
  }

  async state(key: string): Promise<CircuitState> {
    try {
      return (await this.redis.eval(STATE, 1, `cb:${key}`)) as CircuitState;
    } catch {
      const s = this.local.get(key);
      if (!s || s.opens === 0) return 'CLOSED';
      return s.openUntil > Date.now() ? 'OPEN' : 'HALF_OPEN';
    }
  }

  /** So uma replica sonda o destino por vez. */
  async acquireProbe(key: string, ttlMs: number): Promise<boolean> {
    try {
      return Number(await this.redis.eval(PROBE, 1, `cb-probe:${key}`, this.ownerId, ttlMs)) === 1;
    } catch {
      return true;
    }
  }
}
