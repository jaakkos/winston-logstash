import {describe, expect, test, afterEach} from '@jest/globals';
import net from 'net';
import TransportStream from 'winston-transport';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';

// Bounded queue with acknowledge-on-enqueue (#219): transport behaviour with
// real sockets, for Winston 2.x and 3.x.

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll instead of a fixed sleep, so slow CI runners don't fail the tests.
async function waitFor(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await sleep(10);
  }
}

type Created = {transport: any; log: (message: string) => Promise<void> | void; calls: () => number};

const variants: Array<[string, (options: any) => Created]> = [
  ['Winston 2.x', (options) => {
    const transport = new Logstash(options);
    let calls = 0;
    return {
      transport,
      calls: () => calls,
      log: (message) => transport.log('info', message, {}, (error: any, ok: any) => {
        expect(error).toBeNull();
        expect(ok).toBe(true);
        calls++;
      }),
    };
  }],
  ['Winston 3.x', (options) => {
    const transport = new LogstashTransport(options);
    let calls = 0;
    return {
      transport,
      calls: () => calls,
      log: (message) => transport.log({level: 'info', message}, () => calls++),
    };
  }],
];

describe.each(variants)('%s transport with max_queue_size', (_name, create) => {
  let created: Created | undefined;

  afterEach(() => {
    created?.transport.close();
    created = undefined;
  });

  test('default: holds the callback while Logstash is unreachable (unchanged)', async () => {
    created = create({host: '127.0.0.1', port: await closedPort(), max_connect_retries: -1});
    created.log('waiting');
    await tick();

    expect(created.calls()).toBe(0);
    expect(created.transport.getStats().dropped).toBe(0);
  });

  test('acknowledges each entry once, as soon as it is queued', async () => {
    created = create({host: '127.0.0.1', port: await closedPort(), max_connect_retries: -1, max_queue_size: 10});
    for (let i = 0; i < 5; i++) {
      created.log('queued ' + i);
    }
    await tick();

    expect(created.calls()).toBe(5);
    expect(created.transport.getStats().queueLength).toBe(5);
  });

  test('acknowledges dropped entries once and forwards the dropped event', async () => {
    created = create({host: '127.0.0.1', port: await closedPort(), max_connect_retries: -1, max_queue_size: 2});
    const dropped: any[] = [];
    created.transport.on('dropped', (info: any) => dropped.push(info));
    for (let i = 0; i < 5; i++) {
      created.log('entry ' + i);
    }
    await tick();
    await tick();

    expect(created.calls()).toBe(5);
    expect(dropped).toEqual([{count: 3, reason: 'queue_full'}]);
    expect(created.transport.getStats()).toEqual(expect.objectContaining({queueLength: 2, dropped: 3}));
  });

  test('delivers acknowledged entries in order once connected', async () => {
    const lines: string[] = [];
    let buffered = '';
    const server = net.createServer((socket) => {
      socket.on('data', (data) => {
        buffered += data;
        const parts = buffered.split('\n');
        buffered = parts.pop()!;
        lines.push(...parts);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    created = create({host: '127.0.0.1', port, max_queue_size: 1000});
    for (let i = 0; i < 200; i++) {
      created.log('ordered ' + i);
    }
    await waitFor(() => lines.length >= 200);

    expect(lines.map((line) => JSON.parse(line).message))
      .toEqual(Array.from({length: 200}, (_v, i) => 'ordered ' + i));
    created.transport.close();
    created = undefined;
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('Winston 3.x: other transports keep logging while Logstash is down', () => {
  // A minimal winston 3 transport that counts what it receives.
  class Counter extends TransportStream {
    count = 0;
    log(_info: any, callback: () => void) {
      this.count++;
      callback();
    }
  }

  const winston3 = require('winston3');

  async function run(extraOptions: object, expected: number) {
    const counter = new Counter();
    const logstash = new LogstashTransport({
      host: '127.0.0.1',
      port: await closedPort(),
      max_connect_retries: -1,
      ...extraOptions,
    });
    const logger = winston3.createLogger({transports: [counter, logstash]});
    for (let i = 0; i < 100; i++) {
      logger.info('message ' + i);
    }
    await waitFor(() => counter.count >= expected);
    await sleep(50); // nothing more arrives after that
    logstash.close();
    return counter.count;
  }

  test('default: the stall is unchanged (documents current behaviour)', async () => {
    expect(await run({}, 16)).toBe(16);
  });

  test('with max_queue_size the other transport receives every message', async () => {
    expect(await run({max_queue_size: 1000}, 100)).toBe(100);
  });
});
