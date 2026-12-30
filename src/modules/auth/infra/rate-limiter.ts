import type { Redis } from 'ioredis';

/** Token bucket atomico. Usa o relogio do Redis: os processos podem ter relogios diferentes. */
const BUCKET = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local capacity = tonumber(ARGV[1])
local cost = tonumber(ARGV[2])
local rate = capacity / 60000
local state = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(state[1]) or capacity
tokens = math.min(capacity, tokens + (now - (tonumber(state[2]) or now)) * rate)
local wait = 0
if tokens >= cost then tokens = tokens - cost else wait = math.ceil((cost - tokens) / rate) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
redis.call('PEXPIRE', KEYS[1], 120000)
return wait`;

/** Com o Redis fora, cada processo limita por conta propria: impreciso entre replicas, mas a ingestao continua. */
export class RateLimiter {
  private readonly local = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly redis: Redis) {}

  /** Devolve 0 se permitido ou quantos ms esperar. */
  async take(key: string, perMinute: number, cost = 1): Promise<number> {
    try {
      return Number(await this.redis.eval(BUCKET, 1, `rl:${key}`, perMinute, Math.min(cost, perMinute)));
    } catch {
      return this.takeLocal(key, perMinute, Math.min(cost, perMinute));
    }
  }

  private takeLocal(key: string, capacity: number, cost: number): number {
    const now = Date.now();
    const rate = capacity / 60_000;
    const state = this.local.get(key) ?? { tokens: capacity, at: now };
    const tokens = Math.min(capacity, state.tokens + (now - state.at) * rate);
    const allowed = tokens >= cost;
    if (this.local.size > 10_000) this.local.clear();
    this.local.set(key, { tokens: allowed ? tokens - cost : tokens, at: now });
    return allowed ? 0 : Math.ceil((cost - tokens) / rate);
  }
}
