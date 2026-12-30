import { createHash, randomBytes } from 'node:crypto';

/** Formato rabbit_password_hashing_sha256: base64(salt[4] + sha256(salt + senha)). */
function passwordHash(password) {
  const salt = randomBytes(4);
  return Buffer.concat([salt, createHash('sha256').update(Buffer.concat([salt, Buffer.from(password, 'utf8')])).digest()]).toString('base64');
}

const workQueuePolicy = ({ dlx, deliveryLimit, retryMinMs, retryMaxMs }) => ({
  'dead-letter-exchange': dlx,
  'dead-letter-strategy': 'at-least-once',
  overflow: 'reject-publish', // exigido pelo at-least-once
  'max-length': 1_000_000,
  'delivery-limit': deliveryLimit,
  'delayed-retry-type': 'failed',
  'delayed-retry-min': retryMinMs,
  'delayed-retry-max': retryMaxMs,
});

/**
 * Usuarios, permissoes e policies do broker. Usado pelo compose (via scripts/setup.mjs) e pelos testes,
 * para que os testes validem exatamente a configuracao que vai para producao.
 *
 * A API nao tem usuario: ela nunca fala com o broker.
 */
export function buildDefinitions({
  vhost = 'motor',
  passwords, // { admin, relay, worker, jobWorker }
  deliveries = {},
  jobs = {},
}) {
  const user = (name, password, tags = []) => ({ name, password_hash: passwordHash(password), hashing_algorithm: 'rabbit_password_hashing_sha256', tags });
  const permission = (name, configure, write, read) => ({ user: name, vhost, configure, write, read });
  const policy = (name, pattern, priority, definition) => ({ vhost, name, pattern, 'apply-to': 'quorum_queues', priority, definition });
  const retry = { deliveryLimit: 10, retryMinMs: 30_000, retryMaxMs: 600_000 };

  return {
    vhosts: [{ name: vhost, default_queue_type: 'quorum' }],
    users: [
      user('motor_admin', passwords.admin, ['administrator']),
      user('motor_relay', passwords.relay),
      user('motor_worker', passwords.worker),
      user('motor_job_worker', passwords.jobWorker),
    ],
    permissions: [
      permission('motor_admin', '.*', '.*', '.*'),
      // Unico que declara topologia e publica. Bind exige write na fila e read na exchange.
      permission('motor_relay', '^(motor|dlv|job)\\.', '^(motor|dlv|job)\\.', '^motor\\.'),
      permission('motor_worker', '^$', '^$', '^(dlv\\..+|motor\\.dlq)$'),
      permission('motor_job_worker', '^$', '^$', '^(job\\..+|motor\\.jobs\\.dlq)$'),
    ],
    policies: [
      policy('motor-deliveries', '^dlv\\.', 10, workQueuePolicy({ dlx: 'motor.dlx', ...retry, ...deliveries })),
      policy('motor-jobs', '^job\\.', 10, workQueuePolicy({ dlx: 'motor.jobs.dlx', ...retry, deliveryLimit: 5, ...jobs })),
      // Quorum queue tem delivery-limit 20 por padrao: sem isto, uma queda do Postgres descartaria dead-letters.
      policy('motor-dlq', '^motor\\.(jobs\\.)?dlq$', 10, { 'delivery-limit': -1 }),
    ],
  };
}
