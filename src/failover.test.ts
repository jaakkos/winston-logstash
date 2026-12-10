import {describe, expect, test, afterEach, jest} from '@jest/globals';
import net from 'net';
import tls from 'tls';
import {EventEmitter} from 'events';
import {Manager} from './manager';
import {ConnectionEvents, IConnection, parseHosts, PlainConnection, SecureConnection} from './connection';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';
import {sslFilePath} from '../test/test_helper';

// Multiple Logstash hosts with failover (#226).

const openSockets = new Set<net.Socket>();

/** A server that collects the lines it receives. */
function createServer(lines: string[] = []): net.Server {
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

async function waitFor(condition: () => boolean, timeoutMs = 3000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('hosts option', () => {
  test.each([
    ['a:1', /hosts must be a non-empty array/],
    [{host: 'a'}, /hosts must be a non-empty array/],
    [[null], /hosts\[0\]\.host must be a non-empty string/],
    [['logstash'], /hosts\[0\]\.host must be a non-empty string/],
    [[{port: 1}], /hosts\[0\]\.host must be a non-empty string/],
    [[{host: 'a'}, {host: ''}], /hosts\[1\]\.host must be a non-empty string/],
    [[{host: 'a', port: -1}], /hosts\[0\]\.port must be an integer from 1 to 65535, got -1$/],
    [[{host: 'a', port: 0}], /hosts\[0\]\.port must be an integer from 1 to 65535, got 0$/],
    [[{host: 'a', port: 65536}], /hosts\[0\]\.port must be an integer/],
    [[{host: 'a', port: '50x'}], /hosts\[0\]\.port must be an integer from 1 to 65535, got "50x"$/],
    [[{host: 'a', port: 1.5}], /hosts\[0\]\.port must be an integer/],
  ])('rejects hosts %p', (hosts, message) => {
    expect(() => new PlainConnection({hosts: hosts as any})).toThrow(message);
    expect(() => new Logstash({hosts: hosts as any})).toThrow(message);
    expect(() => new LogstashTransport({hosts: hosts as any})).toThrow(message);
  });

  test('blames the top-level port when an entry inherits an invalid one', () => {
    expect(() => new PlainConnection({port: 'logstash' as any, hosts: [{host: 'a'}]}))
      .toThrow('hosts[0].port must be an integer from 1 to 65535, got "logstash" (from the top-level port option)');
  });

  test('numeric string ports are accepted, as without hosts', () => {
    expect(parseHosts({port: ' 5000 ' as any, hosts: [{host: 'a'}, {host: 'b', port: '6000' as any}]}))
      .toEqual([{host: 'a', port: 5000}, {host: 'b', port: 6000}]);
  });

  test('warns when host is set together with hosts', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      new PlainConnection({host: 'primary', hosts: [{host: 'backup'}]});
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/host is ignored when hosts is set/));
      warn.mockClear();
      new PlainConnection({hosts: [{host: 'backup'}]});
      new PlainConnection({host: 'primary'});
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test.each([undefined, null, '', false, []])('hosts %p keeps host and port', (hosts) => {
    const connection = new PlainConnection({host: 'logstash', port: 5000, hosts: hosts as any});

    expect(connection.endpoint()).toEqual({host: 'logstash', port: 5000});
    expect(connection.usesHosts()).toBe(false);
    expect(connection.nextEndpoint()).toBe(false);
    expect(connection.endpoint()).toEqual({host: 'logstash', port: 5000});
  });

  test('entries without a port use the top-level port, then its default', () => {
    expect(parseHosts({port: 5000, hosts: [{host: 'a'}, {host: 'b', port: 6000}]}))
      .toEqual([{host: 'a', port: 5000}, {host: 'b', port: 6000}]);
    expect(parseHosts({hosts: [{host: 'a'}]})).toEqual([{host: 'a', port: 28777}]);
  });

  test('starts at the first entry, ignores host, and rotates with wrap-around', () => {
    jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
    const connection = new PlainConnection({
      host: 'ignored',
      hosts: [{host: 'a', port: 1}, {host: 'b', port: 2}, {host: 'c', port: 3}],
    });

    expect(connection.usesHosts()).toBe(true);
    const seen = [connection.endpoint()];
    for (let i = 0; i < 3; i++) {
      expect(connection.nextEndpoint()).toBe(true);
      seen.push(connection.endpoint());
    }
    expect(seen).toEqual([
      {host: 'a', port: 1},
      {host: 'b', port: 2},
      {host: 'c', port: 3},
      {host: 'a', port: 1},
    ]);
  });

  test('a single entry never rotates', () => {
    const connection = new PlainConnection({hosts: [{host: 'a', port: 1}]});

    expect(connection.nextEndpoint()).toBe(false);
    expect(connection.endpoint()).toEqual({host: 'a', port: 1});
  });

  test('the TLS connection connects to the current entry', () => {
    const fakeSocket = new EventEmitter() as any;
    fakeSocket.setTimeout = jest.fn();
    const spy = jest.spyOn(tls, 'connect').mockReturnValue(fakeSocket);
    try {
      const connection = new SecureConnection({
        hosts: [{host: 'a.example', port: 1}, {host: 'b.example', port: 2}],
        ca: sslFilePath('ca.cert'),
      });
      connection.connect();
      connection.nextEndpoint();
      connection.connect();

      expect(spy.mock.calls.map((call) => [call[0], call[1]])).toEqual([[1, 'a.example'], [2, 'b.example']]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Manager with hosts', () => {
  type MockConnection = IConnection & {current: number};

  function createMockConnection(withHosts: boolean): MockConnection {
    const connection = new EventEmitter() as MockConnection;
    connection.current = 0;
    connection.connect = jest.fn();
    connection.close = jest.fn(() => connection.emit(ConnectionEvents.Closed));
    connection.send = jest.fn(() => true) as any;
    connection.readyToSend = jest.fn(() => false) as any;
    if (withHosts) {
      connection.usesHosts = () => true;
      connection.endpoint = () => ({host: `host${connection.current}`, port: 1});
      connection.nextEndpoint = jest.fn(() => {
        connection.current = (connection.current + 1) % 2;
        return true;
      });
    }
    return connection;
  }

  afterEach(() => {
    jest.useRealTimers();
  });

  test('moves to the next endpoint before every retry, never on the first attempt', () => {
    jest.useFakeTimers();
    const connection = createMockConnection(true);
    const manager = new Manager({max_connect_retries: 4, timeout_connect_retries: 10}, connection);
    const attempts: number[] = [];
    (connection.connect as jest.Mock).mockImplementation(() => attempts.push(connection.current));
    manager.on('error', () => {});

    manager.start();
    for (let i = 0; i < 4; i++) {
      connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
      jest.advanceTimersByTime(10);
    }

    // max_connect_retries counts attempts across all endpoints.
    expect(attempts).toEqual([0, 1, 0, 1]);
    expect(connection.nextEndpoint).toHaveBeenCalledTimes(3);
  });

  test('an idle timeout of a working connection reconnects to the same endpoint', () => {
    jest.useFakeTimers();
    const connection = createMockConnection(true);
    const manager = new Manager({max_connect_retries: -1, timeout_connect_retries: 10}, connection);
    const connected: unknown[] = [];
    manager.on('connected', (endpoint) => connected.push(endpoint));

    manager.start();
    connection.emit(ConnectionEvents.Connected);
    connection.emit(ConnectionEvents.Timeout);
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Connected);
    // A timeout while still connecting does move on.
    connection.emit(ConnectionEvents.ClosedByServer);
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Timeout);
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Connected);

    expect(connected).toEqual([{host: 'host0', port: 1}, {host: 'host0', port: 1}, {host: 'host0', port: 1}]);
    expect(connection.nextEndpoint).toHaveBeenCalledTimes(2);
  });

  test('a non-retryable error moves to the next endpoint, OFFLINE once every endpoint failed so', () => {
    jest.useFakeTimers();
    const connection = createMockConnection(true);
    connection.endpointCount = () => 2;
    const manager = new Manager({max_connect_retries: -1, timeout_connect_retries: 10, retry_transient_errors_only: true}, connection);
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));
    const certError = () => Object.assign(new Error('certificate has expired'), {code: 'CERT_HAS_EXPIRED'});

    manager.start();
    connection.emit(ConnectionEvents.Error, certError());
    expect(errors).toEqual([]);
    jest.advanceTimersByTime(10);
    // The second endpoint is only down for now: keep going.
    connection.emit(ConnectionEvents.Error, Object.assign(new Error('refused'), {code: 'ECONNREFUSED'}));
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Error, certError());
    jest.advanceTimersByTime(10);
    expect(errors).toEqual([]);
    connection.emit(ConnectionEvents.Error, certError());

    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/Non-retryable connection error/);
    expect(connection.connect).toHaveBeenCalledTimes(4);
  });

  test('reports max retries, not a non-retryable error, when the retry limit stopped it', () => {
    const connection = createMockConnection(true);
    connection.endpointCount = () => 3;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new Manager({max_connect_retries: 1, retry_transient_errors_only: true}, connection);
    warn.mockRestore();
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));

    manager.start();
    connection.emit(ConnectionEvents.Error, Object.assign(new Error('expired'), {code: 'CERT_HAS_EXPIRED'}));

    expect(errors.map((error) => error.message)).toEqual(['Max retries reached, transport in silent mode, OFFLINE']);
    expect((errors[0] as any).cause?.code).toBe('CERT_HAS_EXPIRED');
  });

  test('without hosts a non-retryable error still goes OFFLINE at once', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({max_connect_retries: -1, retry_transient_errors_only: true}, connection);
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));

    manager.start();
    connection.emit(ConnectionEvents.Error, Object.assign(new Error('expired'), {code: 'CERT_HAS_EXPIRED'}));

    expect(errors).toHaveLength(1);
    expect(connection.connect).toHaveBeenCalledTimes(1);
  });

  test('warns when max_connect_retries cannot reach every endpoint', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const hosts = [1, 2, 3, 4, 5].map((port) => ({host: 'a', port}));
      new Manager({}, new PlainConnection({hosts}));
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/hosts has 5 entries but max_connect_retries allows only 4/));
      warn.mockClear();
      new Manager({retryStrategy: {strategy: 'fixedDelay', maxConnectRetries: 0, delayBeforeRetryMs: 1}},
        new PlainConnection({hosts}));
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/retryStrategy\.maxConnectRetries allows only 1 connection attempts/));
      warn.mockClear();
      new Manager({max_connect_retries: -1}, new PlainConnection({hosts}));
      new Manager({max_connect_retries: 5}, new PlainConnection({hosts}));
      new Manager({}, new PlainConnection({}));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('with recovery_interval_ms, each probe after OFFLINE tries the next endpoint', () => {
    jest.useFakeTimers();
    const connection = createMockConnection(true);
    const manager = new Manager({max_connect_retries: 2, timeout_connect_retries: 10, recovery_interval_ms: 100}, connection);
    const attempts: number[] = [];
    (connection.connect as jest.Mock).mockImplementation(() => attempts.push(connection.current));
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));
    const connected: unknown[] = [];
    manager.on('connected', (endpoint) => connected.push(endpoint));

    manager.start();
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    expect(errors).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(100);
      connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    }
    jest.advanceTimersByTime(100);
    connection.emit(ConnectionEvents.Connected);

    expect(attempts).toEqual([0, 1, 0, 1, 0, 1]);
    expect(errors).toHaveLength(1);
    expect(connected).toEqual([{host: 'host1', port: 1}]);
    manager.close();
  });

  test('a lost connection fails over to the next endpoint', () => {
    jest.useFakeTimers();
    const connection = createMockConnection(true);
    const manager = new Manager({max_connect_retries: -1, timeout_connect_retries: 10}, connection);
    const connected: unknown[] = [];
    manager.on('connected', (endpoint) => connected.push(endpoint));

    manager.start();
    connection.emit(ConnectionEvents.Connected);
    connection.emit(ConnectionEvents.ClosedByServer);
    jest.advanceTimersByTime(10);
    connection.emit(ConnectionEvents.Connected);

    expect(connected).toEqual([{host: 'host0', port: 1}, {host: 'host1', port: 1}]);
  });

  test('without hosts, connected has no argument (unchanged)', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({}, connection);
    const connected = jest.fn();
    manager.on('connected', connected);

    manager.start();
    connection.emit(ConnectionEvents.Connected);

    expect(connected).toHaveBeenCalledWith();
  });

  test('close() does not move to another endpoint', () => {
    const connection = createMockConnection(true);
    const manager = new Manager({}, connection);
    manager.start();
    connection.emit(ConnectionEvents.Connected);

    manager.close();

    expect(connection.nextEndpoint).not.toHaveBeenCalled();
  });
});

const transports: Array<[string, (options: any) => any, (transport: any, message: string) => void]> = [
  ['Winston 2.x', (options) => new Logstash(options), (t, message) => t.log('info', message, {}, () => {})],
  ['Winston 3.x', (options) => new LogstashTransport(options), (t, message) => t.log({level: 'info', message}, () => {})],
];

describe.each(transports)('%s transport with hosts', (_name, create, log) => {
  const servers: net.Server[] = [];
  let transport: any;

  afterEach(async () => {
    transport?.close();
    transport = undefined;
    openSockets.forEach((socket) => socket.destroy());
    await Promise.all(servers.splice(0).filter((server) => server.listening)
      .map((server) => new Promise((resolve) => server.close(resolve))));
  });

  test('skips an unreachable first host and delivers to the next', async () => {
    const down = await closedPort();
    const lines: string[] = [];
    const server = createServer(lines);
    servers.push(server);
    const up = await listen(server);

    transport = create({
      hosts: [{host: '127.0.0.1', port: down}, {host: '127.0.0.1', port: up}],
      max_connect_retries: 4,
      timeout_connect_retries: 10,
    });
    const errors: Error[] = [];
    transport.on('error', (error: Error) => errors.push(error));
    log(transport, 'queued before connecting');

    const endpoint = await once(transport, 'connected');
    log(transport, 'after failover');
    await waitFor(() => lines.length === 2);

    expect(endpoint).toEqual({host: '127.0.0.1', port: up});
    expect(lines.map((line) => JSON.parse(line).message)).toEqual(['queued before connecting', 'after failover']);
    expect(errors).toEqual([]);
  });

  test('fails over when the connected host goes away, and back again', async () => {
    const linesA: string[] = [];
    const linesB: string[] = [];
    const serverA = createServer(linesA);
    const serverB = createServer(linesB);
    servers.push(serverA, serverB);
    const portA = await listen(serverA);
    const portB = await listen(serverB);

    transport = create({
      hosts: [{host: '127.0.0.1', port: portA}, {host: '127.0.0.1', port: portB}],
      max_connect_retries: 4,
      timeout_connect_retries: 10,
    });
    transport.on('error', () => {});
    expect(await once(transport, 'connected')).toEqual({host: '127.0.0.1', port: portA});
    log(transport, 'to A');
    await waitFor(() => linesA.length === 1);

    // A goes away: the transport moves to B.
    const toB = once(transport, 'connected');
    await new Promise((resolve) => {
      serverA.close(resolve);
      openSockets.forEach((socket) => socket.destroy());
    });
    expect(await toB).toEqual({host: '127.0.0.1', port: portB});
    log(transport, 'to B');
    await waitFor(() => linesB.length === 1);

    expect(linesA.map((line) => JSON.parse(line).message)).toEqual(['to A']);
    expect(linesB.map((line) => JSON.parse(line).message)).toEqual(['to B']);
    expect(transport.getStats().connected).toBe(true);
  });

  test('goes OFFLINE once every host failed max_connect_retries attempts in total', async () => {
    const ports = [await closedPort(), await closedPort()];
    const attempts: string[] = [];
    const connect = PlainConnection.prototype.connect;
    const spy = jest.spyOn(PlainConnection.prototype, 'connect').mockImplementation(function(this: any) {
      attempts.push(`${this.host}:${this.port}`);
      return connect.call(this);
    });
    try {
      transport = create({
        hosts: ports.map((port) => ({host: '127.0.0.1', port})),
        max_connect_retries: 4,
        timeout_connect_retries: 10,
      });
      const error = await once(transport, 'error');

      expect(error.message).toMatch(/OFFLINE/);
      expect(attempts).toEqual([0, 1, 0, 1].map((i) => `127.0.0.1:${ports[i]}`));
      expect(transport.getStats().silent).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
