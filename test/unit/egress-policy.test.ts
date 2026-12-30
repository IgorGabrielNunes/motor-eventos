import { describe, expect, it } from 'vitest';
import { EgressPolicy } from '../../src/shared/egress/policy.js';

const policy = new EgressPolicy({ hosts: ['erp.intranet.local', '*.apps.local'], cidrs: ['10.0.0.0/8', 'fd12::/16', '0.0.0.0/0'], allowLoopback: false });

describe('EgressPolicy', () => {
  it.each(['127.0.0.1', '169.254.169.254', '0.0.0.0', '::1', '::', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '224.0.0.1', 'fd00:ec2::254', 'nao-e-ip'])(
    'bloqueia %s mesmo com 0.0.0.0/0 liberado',
    (ip) => expect(policy.isIpAllowed(ip)).toBe(false),
  );

  it.each(['10.1.2.3', '::ffff:10.1.2.3', 'fd12::1'])('libera %s', (ip) => expect(policy.isIpAllowed(ip)).toBe(true));

  it('IP fora dos CIDRs e recusado', () => {
    expect(new EgressPolicy({ hosts: [], cidrs: ['10.0.0.0/8'], allowLoopback: false }).isIpAllowed('11.0.0.1')).toBe(false);
  });

  it('valida host exato e curinga', () => {
    expect(policy.isHostAllowed('ERP.intranet.local.')).toBe(true);
    expect(policy.isHostAllowed('a.apps.local')).toBe(true);
    expect(policy.isHostAllowed('apps.local')).toBe(false);
    expect(policy.isHostAllowed('xapps.local')).toBe(false);
    expect(policy.isHostAllowed('evil.com')).toBe(false);
  });

  it.each(['ftp://erp.intranet.local', 'http://u:p@erp.intranet.local', 'http://evil.com', 'http://2130706433/', 'http://0x7f.1/', 'http://[::ffff:127.0.0.1]/', 'nada', 'http://erp.intranet.local/#x'])(
    'recusa a URL %s',
    (url) => expect(policy.urlProblem(url)).not.toBeNull(),
  );

  it('loopback so com a excecao explicita', () => {
    expect(new EgressPolicy({ hosts: ['localhost'], cidrs: [], allowLoopback: true }).isIpAllowed('127.0.0.1')).toBe(true);
  });
});
