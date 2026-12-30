import { BlockList, isIP } from 'node:net';

export type EgressConfig = { hosts: string[]; cidrs: string[]; allowLoopback: boolean };

const LOOPBACK: [string, number][] = [['127.0.0.0', 8], ['::1', 128]];
/** Nunca liberados, mesmo que um CIDR amplo os inclua. */
const ALWAYS_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['169.254.0.0', 16], // link-local e metadata de nuvem
  ['100.100.100.200', 32], // metadata Alibaba
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['::', 128],
  ['fe80::', 10],
  ['fd00:ec2::254', 128], // metadata AWS IPv6
  ['ff00::', 8],
];

function blockList(entries: [string, number][]): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of entries) list.addSubnet(net, prefix, isIP(net) === 6 ? 'ipv6' : 'ipv4');
  return list;
}

/** Extrai o IPv4 embutido em ::ffff:a.b.c.d (inclusive na forma hexadecimal), usado para contornar listas de IPv4. */
function unmapIPv4(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const canonical = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1);
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!match) return canonical;
  const n = (parseInt(match[1]!, 16) << 16) | parseInt(match[2]!, 16);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/**
 * Destinos sao internos, entao "bloquear IP privado" nao serve. Exige as duas condicoes:
 * nome liberado E IP resolvido dentro de um CIDR liberado. A segunda e o que barra DNS rebinding.
 */
export class EgressPolicy {
  private readonly allowed: BlockList;
  private readonly blocked: BlockList;
  private readonly hosts: string[];

  constructor(config: EgressConfig) {
    const parsed = config.cidrs.map((cidr): [string, number] => {
      const [net = '', prefix] = cidr.split('/');
      const version = isIP(net);
      const bits = prefix === undefined ? (version === 6 ? 128 : 32) : Number(prefix);
      if (!version || !Number.isInteger(bits) || bits < 0 || bits > (version === 6 ? 128 : 32)) throw new Error(`EGRESS_ALLOWED_CIDRS: CIDR invalido ${cidr}`);
      return [net, bits];
    });
    this.allowed = blockList([...parsed, ...(config.allowLoopback ? LOOPBACK : [])]);
    this.blocked = blockList([...ALWAYS_BLOCKED, ...(config.allowLoopback ? [] : LOOPBACK)]);
    this.hosts = config.hosts.map((h) => h.toLowerCase());
  }

  isIpAllowed(rawIp: string): boolean {
    const ip = unmapIPv4(rawIp);
    const family = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    return isIP(ip) !== 0 && !this.blocked.check(ip, family) && this.allowed.check(ip, family);
  }

  isHostAllowed(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (isIP(host)) return this.isIpAllowed(host);
    return this.hosts.some((h) => h === host || (h.startsWith('*.') && host.endsWith(h.slice(1))));
  }

  /** Checagem de cadastro. A definitiva, sobre o IP resolvido, acontece no momento da conexao. */
  urlProblem(raw: string): string | null {
    if (!URL.canParse(raw)) return 'URL invalida';
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'use http ou https';
    if (url.username || url.password) return 'credencial na URL nao e permitida';
    if (url.hash) return 'fragmento na URL nao e permitido';
    return this.isHostAllowed(url.hostname) ? null : `host ${url.hostname} fora da allowlist`;
  }
}
