import {describe, expect, test, afterEach} from '@jest/globals';
import net from 'net';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';

// Real sockets against local servers: these tests cover the events and
// stats exposed on both transports (Winston 2.x and 3.x).

const openSockets = new Set<net.Socket>();

function createServer(): net.Server {
  return net.createServer((socket) => {
    openSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => openSockets.delete(socket));
  });
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function once(emitter: any, event: string): Promise<any> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

const transports: Array<[string, (options: any) => any]> = [
  ['Winston 2.x', (options) => new Logstash(options)],
  ['Winston 3.x', (options) => new LogstashTransport(options)],
];

describe.each(transports)('%s transport events and stats', (_name, create) => {
  let server: net.Server | undefined;
  let transport: any;

  afterEach(async () => {
    transport?.close();
    transport = undefined;
    openSockets.forEach((socket) => socket.destroy());
    if (server) {
      await new Promise((resolve) => server!.close(resolve));
      server = undefined;
    }
  });

  test('emits connected and reports a connected, empty queue', async () => {
    server = createServer();
    const port = await listen(server);

    transport = create({host: '127.0.0.1', port});
    expect(transport.getStats()).toEqual({connected: false, queueLength: 0, retries: 1, dropped: 0, silent: false});

    // Read the stats synchronously inside the listener, as users would.
    const statsOnConnected = await new Promise((resolve) => {
      transport.once('connected', () => resolve(transport.getStats()));
    });

    expect(statsOnConnected).toEqual({connected: true, queueLength: 0, retries: 0, dropped: 0, silent: false});
  });

  test('reports queued entries before the connection is up', () => {
    // Port 9 (discard) on a documentation address: never connects in time.
    transport = create({host: '192.0.2.1', port: 9, max_connect_retries: 0});
    transport.on('error', () => {});
    transport.log(...logArgs(transport, 'queued'));

    expect(transport.getStats().queueLength).toBe(1);
    expect(transport.getStats().connected).toBe(false);
  });

  test('emits retrying on each retry and goes silent after the OFFLINE error', async () => {
    const port = await closedPort();
    // max_connect_retries counts connection attempts: 3 attempts, 2 retries.
    transport = create({host: '127.0.0.1', port, max_connect_retries: 3, timeout_connect_retries: 10});
    const retrying: number[] = [];
    transport.on('retrying', () => retrying.push(transport.getStats().retries));

    const error = await once(transport, 'error');

    expect(error.message).toBe('Max retries reached, transport in silent mode, OFFLINE');
    expect(retrying).toEqual([1, 2]);
    expect(transport.getStats()).toEqual({connected: false, queueLength: 0, retries: 3, dropped: 0, silent: true});
  });

  test('does not forward internal flushing or closing events', async () => {
    server = createServer();
    const port = await listen(server);
    transport = create({host: '127.0.0.1', port});
    const seen: string[] = [];
    ['flushing', 'closing', 'closed'].forEach((event) => transport.on(event, () => seen.push(event)));

    await once(transport, 'connected');
    transport.log(...logArgs(transport, 'hello'));
    transport.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(seen).toEqual([]);
  });

  test('getStats returns a copy', () => {
    transport = create({host: '192.0.2.1', port: 9, max_connect_retries: 0});
    transport.on('error', () => {});
    const stats = transport.getStats();
    stats.queueLength = 99;
    stats.silent = true;

    expect(transport.getStats().queueLength).toBe(0);
    expect(transport.getStats().silent).toBe(false);
  });

  test('close() from a retrying listener stops reconnecting', async () => {
    let connections = 0;
    server = net.createServer((socket) => {
      connections++;
      socket.on('error', () => {});
      socket.destroy();
    });
    const port = await listen(server);
    transport = create({host: '127.0.0.1', port, max_connect_retries: -1, timeout_connect_retries: 5});
    transport.once('retrying', () => transport.close());

    await once(transport, 'retrying');
    const afterClose = connections;
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(connections).toBe(afterClose);
  });

  test('emits forwarded events after the Manager finished its state change', async () => {
    const port = await closedPort();
    transport = create({host: '127.0.0.1', port, max_connect_retries: 3, timeout_connect_retries: 5});

    const retryScheduled = await new Promise((resolve) => {
      transport.once('retrying', () => resolve(transport['manager']['retryTimeout'] !== undefined));
    });

    expect(retryScheduled).toBe(true);
  });

  test('does not lose a retrying event raised during construction', async () => {
    // An out-of-range port makes socket.connect throw synchronously inside
    // the constructor, which triggers the first retry immediately.
    transport = create({host: '127.0.0.1', port: 70000, max_connect_retries: 3, timeout_connect_retries: 5});
    let retrying = 0;
    transport.on('retrying', () => retrying++);

    await once(transport, 'error');

    expect(retrying).toBe(2);
  });

  test('reports silent when created with silent: true', () => {
    transport = create({host: '192.0.2.1', port: 9, max_connect_retries: 0, silent: true});
    transport.on('error', () => {});

    expect(transport.getStats().silent).toBe(true);
  });

  test('subscribes to the manager once, even across retries', async () => {
    const port = await closedPort();
    transport = create({host: '127.0.0.1', port, max_connect_retries: 3, timeout_connect_retries: 5});
    const counts = () => ['connected', 'retrying', 'error']
      .map((event) => transport['manager'].listenerCount(event));

    expect(counts()).toEqual([1, 1, 1]);
    await once(transport, 'error');
    expect(counts()).toEqual([1, 1, 1]);
  });
});

// Winston 2.x log(level, msg, meta, callback); Winston 3.x log(info, callback)
function logArgs(transport: any, message: string): any[] {
  return transport instanceof Logstash ?
    ['info', message, {}, () => {}] :
    [{level: 'info', message}, () => {}];
}
