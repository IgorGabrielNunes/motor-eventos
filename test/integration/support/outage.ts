import { execFile } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { GenericContainer, Wait } from 'testcontainers';
import { buildDefinitions } from '../../../infra/rabbitmq/definitions.mjs';
import { management } from './broker.js';
import { PASSWORDS } from './passwords.js';

const docker = (...args: string[]) => promisify(execFile)('docker', args);

/** Porta fixa: com porta sorteada, o Docker troca o numero quando o container volta. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const control = (id: string) => ({ stop: () => docker('stop', id), start: () => docker('start', id) });

/** Broker so deste teste, para poder ser parado de verdade. */
export async function ownRabbit() {
  const [port, managementPort] = [await freePort(), await freePort()];
  const container = await new GenericContainer('rabbitmq:4.4.2-management-alpine')
    .withHostname('rabbitmq-queda') // o diretorio de dados depende do hostname
    .withEnvironment({ RABBITMQ_DEFAULT_USER: 'admin', RABBITMQ_DEFAULT_PASS: 'admin' })
    .withExposedPorts({ container: 5672, host: port }, { container: 15672, host: managementPort })
    .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
    .start();
  const rabbit = { host: container.getHost(), port, managementUrl: `http://${container.getHost()}:${managementPort}` };
  await management('POST', '/definitions', { users: buildDefinitions({ passwords: PASSWORDS }).users }, rabbit);
  return { rabbit, ...control(container.getId()), remove: () => container.stop() };
}

export async function ownRedis() {
  const port = await freePort();
  const container = await new GenericContainer('redis:8.12.2-alpine').withExposedPorts({ container: 6379, host: port }).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)).start();
  return { url: `redis://${container.getHost()}:${port}`, ...control(container.getId()), remove: () => container.stop() };
}
