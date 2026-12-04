import {describe, expect, test, afterEach} from '@jest/globals';
import net from 'net';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';

// Graceful shutdown with close_timeout_ms (#220): real sockets, Winston 2.x
// and 3.x loggers.

const winston3 = require('winston3');
const winston2 = require('winston');

const openSockets = new Set<net.Socket>();
const servers: net.Server[] = [];

type Received = {lines: string[]; port: number};

async function startServer(): Promise<Received> {
  const received: Received = {lines: [], port: 0};
  const server = net.createServer((socket) => {
    openSockets.add(socket);
    let buffered = '';
    socket.on('data', (data) => {
      buffered += data;
      const parts = buffered.split('\n');
      buffered = parts.pop()!;
      received.lines.push(...parts);
    });
    socket.on('error', () => {});
    socket.on('close', () => openSockets.delete(socket));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  received.port = (server.address() as net.AddressInfo).port;
  return received;
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await sleep(10);
  }
}

const messages = (received: Received) => received.lines.map((line) => JSON.parse(line).message);
const expected = (n: number) => Array.from({length: n}, (_v, i) => 'shutdown ' + i);

afterEach(async () => {
  openSockets.forEach((socket) => socket.destroy());
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('Winston 3.x: logger.end() with close_timeout_ms and max_queue_size', () => {
  test.each([10, 16, 17, 20, 1000])('delivers all %i entries before the transport finishes', async (n) => {
    const received = await startServer();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port: received.port,
      close_timeout_ms: 5000,
      max_queue_size: 10000,
    });
    const errors: Error[] = [];
    const logger = winston3.createLogger({transports: [transport]});
    logger.on('error', (error: Error) => errors.push(error));
    transport.on('error', (error: Error) => errors.push(error));
    await new Promise((resolve) => transport.once('connected', resolve));

    let queueAtFinish = -1;
    const finished = new Promise<void>((resolve) => transport.once('finish', () => {
      queueAtFinish = transport.getStats().queueLength;
      resolve();
    }));
    for (let i = 0; i < n; i++) {
      logger.info('shutdown ' + i);
    }
    logger.end();
    await finished;

    // Every entry was written before 'finish'; the last bytes may still be on the wire.
    expect(queueAtFinish).toBe(0);
    await waitFor(() => received.lines.length >= n, 2000);
    expect(messages(received)).toEqual(expected(n));
    expect(errors).toEqual([]);
  });

  test('finishes within the deadline when Logstash is down and reports what was lost', async () => {
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port: await closedPort(),
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      close_timeout_ms: 300,
      max_queue_size: 100,
    });
    const logger = winston3.createLogger({transports: [transport]});
    const timeouts: any[] = [];
    transport.on('close_timeout', (info: any) => timeouts.push(info));
    for (let i = 0; i < 5; i++) {
      logger.info('lost ' + i);
    }

    const started = Date.now();
    let timeoutsAtFinish: any[] = [];
    const finished = new Promise<void>((resolve) => transport.once('finish', () => {
      timeoutsAtFinish = timeouts.slice();
      resolve();
    }));
    logger.end();
    await finished;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(800);
    // 'close_timeout' arrives before 'finish', so a finish handler that exits can rely on it.
    expect(timeoutsAtFinish).toEqual([{undelivered: 5}]);
    expect(transport.getStats().queueLength).toBe(5);
  });

  describe('without max_queue_size', () => {
    test('logger.end() with 40 pending finishes within the deadline and counts every entry', async () => {
      const transport = new LogstashTransport({
        host: '127.0.0.1',
        port: await closedPort(),
        max_connect_retries: -1,
        timeout_connect_retries: 50,
        close_timeout_ms: 300,
      });
      const logger = winston3.createLogger({transports: [transport]});
      const timeouts: any[] = [];
      transport.on('close_timeout', (info: any) => timeouts.push(info));
      for (let i = 0; i < 40; i++) {
        logger.info('lost ' + i);
      }

      const started = Date.now();
      const finished = new Promise((resolve) => transport.once('finish', resolve));
      logger.end();
      await finished;

      expect(Date.now() - started).toBeLessThan(800);
      expect(timeouts).toEqual([{undelivered: 40}]);
      expect(transport.getStats().queueLength).toBe(40);
      // Retrying stopped at the deadline.
      const {retries} = transport.getStats();
      await sleep(200);
      expect(transport.getStats().retries).toBe(retries);
    });

    test('logger.end() delivers 200 of 200 with no error', async () => {
      const received = await startServer();
      const transport = new LogstashTransport({host: '127.0.0.1', port: received.port, close_timeout_ms: 5000});
      const logger = winston3.createLogger({transports: [transport]});
      const errors: Error[] = [];
      logger.on('error', (error: Error) => errors.push(error));
      transport.on('error', (error: Error) => errors.push(error));
      await new Promise((resolve) => transport.once('connected', resolve));
      const finished = new Promise((resolve) => transport.once('finish', resolve));
      for (let i = 0; i < 200; i++) {
        logger.info('shutdown ' + i);
      }
      logger.end();
      await finished;

      await waitFor(() => received.lines.length >= 200, 2000);
      expect(messages(received)).toEqual(expected(200));
      expect(errors).toEqual([]);
    });

    test('close_timeout_ms alone keeps other transports flowing while Logstash is down', async () => {
      const TransportStream = require('winston-transport');
      class Counter extends TransportStream {
        count = 0;
        log(_info: any, callback: () => void) {
          this.count++;
          callback();
        }
      }
      const counter = new Counter();
      const transport = new LogstashTransport({
        host: '127.0.0.1',
        port: await closedPort(),
        max_connect_retries: -1,
        close_timeout_ms: 100,
      });
      const logger = winston3.createLogger({transports: [counter, transport]});
      for (let i = 0; i < 100; i++) {
        logger.info('message ' + i);
      }
      await waitFor(() => counter.count >= 100);
      expect(counter.count).toBe(100);
      transport.close();
    });
  });

  test('logger.close() also drains the queue', async () => {
    const received = await startServer();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port: received.port,
      close_timeout_ms: 5000,
      max_queue_size: 10000,
    });
    const logger = winston3.createLogger({transports: [transport]});
    await new Promise((resolve) => transport.once('connected', resolve));
    for (let i = 0; i < 500; i++) {
      logger.info('shutdown ' + i);
    }
    logger.close();

    await waitFor(() => received.lines.length >= 500);
    expect(messages(received)).toEqual(expected(500));
  });
});

describe('Winston 2.x: logger.close() with close_timeout_ms', () => {
  test('delivers every queued entry before closing the socket', async () => {
    const received = await startServer();
    const transport = new Logstash({host: '127.0.0.1', port: received.port, close_timeout_ms: 5000});
    const logger = new winston2.Logger({transports: [transport]});
    await new Promise((resolve) => transport.once('connected', resolve));
    for (let i = 0; i < 1000; i++) {
      logger.info('shutdown ' + i);
    }
    logger.close();

    await waitFor(() => received.lines.length >= 1000);
    expect(messages(received)).toEqual(expected(1000));
    await waitFor(() => openSockets.size === 0);
  });

  test('gives up at the deadline when Logstash is down', async () => {
    const transport = new Logstash({
      host: '127.0.0.1',
      port: await closedPort(),
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      close_timeout_ms: 300,
    });
    const logger = new winston2.Logger({transports: [transport]});
    const timeouts: any[] = [];
    transport.on('close_timeout', (info: any) => timeouts.push(info));
    for (let i = 0; i < 5; i++) {
      logger.info('lost ' + i);
    }

    logger.close();
    await sleep(200);
    expect(timeouts).toEqual([]);
    await waitFor(() => timeouts.length === 1, 1000);
    expect(timeouts).toEqual([{undelivered: 5}]);
  });
});

describe('default (no close_timeout_ms): close() is unchanged', () => {
  test.each([
    ['Winston 2.x', (options: any) => new Logstash(options)],
    ['Winston 3.x', (options: any) => new LogstashTransport(options)],
  ])('%s closes the socket at once and keeps unsent entries queued', async (_name, create) => {
    const transport = create({host: '127.0.0.1', port: await closedPort(), max_connect_retries: -1});
    const noop = () => {};
    for (let i = 0; i < 3; i++) {
      if (transport instanceof Logstash) {
        transport.log('info', 'kept ' + i, {}, noop);
      } else {
        (transport as any).log({level: 'info', message: 'kept ' + i}, noop);
      }
    }
    transport.close();
    expect(transport.getStats().queueLength).toBe(3);
    expect(transport.listenerCount('close_timeout')).toBe(0);
  });
});
