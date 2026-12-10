import {describe, expect, test, afterEach} from '@jest/globals';
import net from 'net';
import path from 'path';
import {spawn} from 'child_process';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';

// Recovery after OFFLINE with recovery_interval_ms (#224), with real sockets
// on both transports (Winston 2.x and 3.x).

const openSockets = new Set<net.Socket>();

/** A server that collects the lines it receives. */
function createServer(lines: string[]): net.Server {
  return net.createServer((socket) => {
    openSockets.add(socket);
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data.toString();
      const parts = buffer.split('\n');
      buffer = parts.pop()!;
      lines.push(...parts);
    });
    socket.on('error', () => {});
    socket.on('close', () => openSockets.delete(socket));
  });
}

function listen(server: net.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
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

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await wait(10);
  }
}

// Winston 2.x log(level, msg, meta, callback); Winston 3.x log(info, callback)
function log(transport: any, message: string) {
  if (transport instanceof Logstash) {
    transport.log('info', message, {}, () => {});
  } else {
    transport.log({level: 'info', message}, () => {});
  }
}

const transports: Array<[string, (options: any) => any]> = [
  ['Winston 2.x', (options) => new Logstash(options)],
  ['Winston 3.x', (options) => new LogstashTransport(options)],
];

const INTERVAL_MS = 100;

describe.each(transports)('%s transport recovery after OFFLINE', (_name, create) => {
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

  test('reconnects when Logstash comes back and leaves silent mode', async () => {
    const port = await closedPort();
    transport = create({
      host: '127.0.0.1',
      port,
      max_connect_retries: 2,
      timeout_connect_retries: 10,
      recovery_interval_ms: INTERVAL_MS,
    });
    const errors: Error[] = [];
    transport.on('error', (error: Error) => errors.push(error));
    let retrying = 0;
    transport.on('retrying', () => retrying++);
    // Queued before the outage is detected: sent after recovery.
    log(transport, 'before offline');

    await waitFor(() => errors.length === 1);
    expect(errors[0].message).toMatch(/OFFLINE/);
    expect(transport.getStats().silent).toBe(true);
    // Dropped while silent, as without the option.
    log(transport, 'while silent');
    const retryingAtOffline = retrying;

    const lines: string[] = [];
    server = createServer(lines);
    await listen(server, port);
    const started = Date.now();
    const silentOnConnected = await new Promise((resolve) => {
      transport.once('connected', () => resolve(transport.getStats().silent));
    });

    expect(Date.now() - started).toBeLessThan(10 * INTERVAL_MS);
    expect(silentOnConnected).toBe(false);
    log(transport, 'after recovery');
    await waitFor(() => lines.length === 2);
    expect(lines.map((line) => JSON.parse(line).message)).toEqual(['before offline', 'after recovery']);
    // Failed probes emitted neither 'retrying' nor another 'error'.
    expect(retrying).toBe(retryingAtOffline);
    expect(errors).toHaveLength(1);
    expect(transport.getStats()).toEqual(expect.objectContaining({connected: true, retries: 0, silent: false}));
  });

  test('never clears a silent: true set by the user', async () => {
    const port = await closedPort();
    transport = create({
      host: '127.0.0.1',
      port,
      max_connect_retries: 1,
      recovery_interval_ms: INTERVAL_MS,
      silent: true,
    });
    transport.on('error', () => {});
    await once(transport, 'error');

    const lines: string[] = [];
    server = createServer(lines);
    await listen(server, port);
    await once(transport, 'connected');
    log(transport, 'user silenced');
    await wait(100);

    expect(transport.silent).toBe(true);
    expect(transport.getStats().silent).toBe(true);
    expect(lines).toEqual([]);
  });

  test('without the option the transport stays OFFLINE when Logstash comes back', async () => {
    const port = await closedPort();
    transport = create({host: '127.0.0.1', port, max_connect_retries: 1});
    transport.on('error', () => {});
    await once(transport, 'error');

    let connections = 0;
    server = net.createServer((socket) => {
      connections++;
      openSockets.add(socket);
      socket.on('error', () => {});
    });
    await listen(server, port);
    await wait(500);

    expect(connections).toBe(0);
    expect(transport.getStats().silent).toBe(true);
  });

  test('goes back to silent mode when the recovered connection fails at once', async () => {
    const port = await closedPort();
    transport = create({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: INTERVAL_MS});
    const errors: Error[] = [];
    transport.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length === 1);

    // Like a TCP proxy in front of a dead Logstash: accept, then close.
    let connections = 0;
    server = net.createServer((socket) => {
      connections++;
      socket.on('error', () => {});
      socket.destroy();
    });
    await listen(server, port);
    await waitFor(() => connections >= 3);
    await wait(20);

    expect(errors).toHaveLength(1);
    expect(transport.getStats().silent).toBe(true);
  });

  test('close() stops probing', async () => {
    const port = await closedPort();
    transport = create({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: 20});
    transport.on('error', () => {});
    await once(transport, 'error');
    transport.close();

    let connections = 0;
    server = net.createServer((socket) => {
      connections++;
      openSockets.add(socket);
      socket.on('error', () => {});
    });
    await listen(server, port);
    await wait(200);

    expect(connections).toBe(0);
  });
});

describe('Winston 3.x logger recovery', () => {
  const winston3 = require('winston3');

  test('the logger gets the OFFLINE error once per outage and logs again after recovery', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port,
      max_connect_retries: 1,
      timeout_connect_retries: 10,
      recovery_interval_ms: INTERVAL_MS,
    });
    const logger = winston3.createLogger({transports: [transport]});
    const errors: Error[] = [];
    logger.on('error', (error: Error) => errors.push(error));
    const lines: string[] = [];
    let server: net.Server | undefined;
    try {
      // First outage.
      await waitFor(() => errors.length === 1);
      server = createServer(lines);
      await listen(server, port);
      await once(transport, 'connected');
      logger.info('recovered once');
      await waitFor(() => lines.length === 1);
      // Recovery is confirmed once the connection stayed up for an interval.
      await wait(INTERVAL_MS + 50);

      // Second outage: Logstash goes away again.
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        openSockets.forEach((socket) => socket.destroy());
      });
      await waitFor(() => errors.length === 2);
      expect(transport.getStats().silent).toBe(true);
      await wait(3 * INTERVAL_MS);
      expect(errors).toHaveLength(2);

      server = createServer(lines);
      await listen(server, port);
      await once(transport, 'connected');
      logger.info('recovered twice');
      await waitFor(() => lines.length === 2);

      expect(lines.map((line) => JSON.parse(line).message)).toEqual(['recovered once', 'recovered twice']);
      expect(errors.map((error) => error.message)).toEqual([
        'Max retries reached, transport in silent mode, OFFLINE',
        'Max retries reached, transport in silent mode, OFFLINE',
      ]);
    } finally {
      logger.close();
      openSockets.forEach((socket) => socket.destroy());
      if (server?.listening) {
        await new Promise((resolve) => server!.close(resolve));
      }
    }
  });
});

describe('Winston 3.x logger and the OFFLINE unpipe', () => {
  const winston3 = require('winston3');

  test('logger.close() after recovery closes the reconnected socket', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port,
      max_connect_retries: 1,
      recovery_interval_ms: INTERVAL_MS,
    });
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => {});
    await once(transport, 'error');
    // Still probing after winston unpiped the transport on the error.
    expect(transport['manager']['isClosed']).toBe(false);

    const lines: string[] = [];
    const server = createServer(lines);
    let socketClosed = false;
    server.on('connection', (socket) => socket.on('close', () => socketClosed = true));
    await listen(server, port);
    try {
      await once(transport, 'connected');
      logger.info('before close');
      await waitFor(() => lines.length === 1);

      logger.close();
      await waitFor(() => socketClosed);
      expect(transport['manager']['isClosed']).toBe(true);
    } finally {
      openSockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('the logger level still applies after recovery', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: INTERVAL_MS});
    const logger = winston3.createLogger({level: 'info', transports: [transport]});
    logger.on('error', () => {});
    await once(transport, 'error');

    const lines: string[] = [];
    const server = createServer(lines);
    await listen(server, port);
    try {
      await once(transport, 'connected');
      logger.debug('below the level');
      logger.info('at the level');
      await waitFor(() => lines.length === 1);
      await wait(50);

      expect(lines.map((line) => JSON.parse(line).message)).toEqual(['at the level']);
    } finally {
      logger.close();
      openSockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('logger.close() from an error listener stops probing', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: 20});
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => logger.close());
    await once(transport, 'error');

    expect(transport['manager']['isClosed']).toBe(true);
  });

  test('logger.close() from a transport error listener stops probing', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: 20});
    let logger: any;
    transport.on('error', () => logger.close());
    logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => {});
    await once(transport, 'error');
    await wait(10);

    expect(transport['manager']['isClosed']).toBe(true);
  });

  test('another logger removing a shared transport does not close it', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: 20});
    const loggerA = winston3.createLogger({transports: [transport]});
    loggerA.on('error', () => {});
    const loggerB = winston3.createLogger({transports: [transport]});
    loggerB.on('error', () => {});
    try {
      await once(transport, 'error');
      await wait(10);
      loggerB.remove(transport);

      expect(transport['manager']['isClosed']).toBe(false);
    } finally {
      loggerA.close();
      loggerB.close();
    }
  });

  test('entries logged while OFFLINE are dropped and do not hold up the logger', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1, recovery_interval_ms: INTERVAL_MS});
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => {});
    await once(transport, 'error');
    for (let i = 0; i < 100; i++) {
      logger.info(`during outage ${i}`);
    }
    await wait(10);
    // Nothing is buffered in the transport's stream while it is silent.
    expect(transport.writableLength).toBe(0);

    const lines: string[] = [];
    const server = createServer(lines);
    await listen(server, port);
    try {
      await once(transport, 'connected');
      logger.info('after recovery');
      await waitFor(() => lines.length >= 1);
      await wait(50);

      expect(lines.map((line) => JSON.parse(line).message)).toEqual(['after recovery']);
    } finally {
      logger.close();
      openSockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('transport.close() from an error listener still stops probing', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port,
      max_connect_retries: 1,
      recovery_interval_ms: 20,
    });
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => transport.close());
    await once(transport, 'error');

    expect(transport['manager']['isClosed']).toBe(true);
    logger.close();
  });

  test('without the option the OFFLINE unpipe still closes the transport', async () => {
    const port = await closedPort();
    const transport = new LogstashTransport({host: '127.0.0.1', port, max_connect_retries: 1});
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', () => {});
    await once(transport, 'error');

    expect(transport['manager']['isClosed']).toBe(true);
    logger.close();
  });
});

describe('process exit', () => {
  test('probing does not keep an otherwise finished process alive', async () => {
    const port = await closedPort();
    const transportPath = path.resolve(__dirname, 'winston-logstash-latest.ts');
    // Run the TypeScript source through Babel, as jest does.
    const script = `
      const babel = require('@babel/core');
      require.extensions['.ts'] = (module, file) => module._compile(babel.transformFileSync(file).code, file);
      const LogstashTransport = require(${JSON.stringify(transportPath)});
      const transport = new LogstashTransport({
        host: '127.0.0.1', port: ${port}, max_connect_retries: 1, recovery_interval_ms: 1000,
      });
      transport.on('error', () => console.log('offline'));
    `;
    const started = Date.now();
    const {code, output} = await new Promise<{code: number | null; output: string}>((resolve) => {
      const child = spawn(process.execPath, ['-e', script], {cwd: path.resolve(__dirname, '..')});
      let output = '';
      child.stdout.on('data', (data) => output += data);
      child.stderr.on('data', (data) => output += data);
      const killer = setTimeout(() => child.kill(), 10000);
      child.on('exit', (exitCode) => {
        clearTimeout(killer);
        resolve({code: exitCode, output});
      });
    });

    expect(output).toContain('offline');
    expect(code).toBe(0);
    // Exits without waiting for the first probe (1 s) or any later one.
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);
});
