import {describe, expect, test, afterEach, jest} from '@jest/globals';
import dgram from 'dgram';
import dns from 'dns';
import net from 'net';
import {createConnection, MAX_UDP_PAYLOAD_BYTES, PlainConnection, SecureConnection, UdpConnection} from './connection';
import {Logstash} from './winston-logstash';
import LogstashTransport from './winston-logstash-latest';
import {sslFilePath} from '../test/test_helper';

// Opt-in UDP mode (protocol: 'udp', #228).

/** A UDP server that collects the datagrams it receives. */
async function udpServer(type: 'udp4' | 'udp6' = 'udp4', address = '127.0.0.1') {
  const datagrams: string[] = [];
  const socket = dgram.createSocket(type);
  socket.on('message', (message) => datagrams.push(message.toString()));
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, address, () => resolve());
  });
  return {socket, port: socket.address().port, datagrams};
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

function once(emitter: any, event: string): Promise<any> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('protocol option', () => {
  test.each([undefined, null, false, '', 'tcp', 'TCP', ' tcp '])('protocol %p keeps TCP', (protocol) => {
    expect(createConnection({protocol: protocol as any})).toBeInstanceOf(PlainConnection);
    expect(createConnection({protocol: protocol as any, ssl_enable: true, ca: sslFilePath('ca.cert')}))
      .toBeInstanceOf(SecureConnection);
  });

  test.each(['udp', 'UDP', ' udp\n', 'udp4', 'UDP6'])('protocol %p uses UDP', (protocol) => {
    expect(createConnection({protocol: protocol as any})).toBeInstanceOf(UdpConnection);
  });

  // Before protocol existed the key was ignored: unknown values must not
  // break a working TCP setup, only warn.
  test.each(['http', 'upd', 1, true])('protocol %p warns and keeps TCP', (protocol) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(createConnection({protocol: protocol as any})).toBeInstanceOf(PlainConnection);
      // The transports are built without throwing (and closed again before
      // they try to connect).
      [new Logstash({protocol: protocol as any}), new LogstashTransport({protocol: protocol as any})]
        .forEach((transport: any) => {
          transport.on('error', () => {});
          transport.close();
        });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unknown protocol .*using tcp/));
    } finally {
      warn.mockRestore();
    }
  });

  test('known protocols do not warn', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      [undefined, null, false, '', 'tcp', 'udp', 'UDP'].forEach((protocol) => createConnection({protocol: protocol as any}));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('rejects udp with ssl_enable', () => {
    const message = /cannot be used with ssl_enable/;
    expect(() => new Logstash({protocol: 'udp', ssl_enable: true})).toThrow(message);
    expect(() => new LogstashTransport({protocol: 'udp', ssl_enable: true})).toThrow(message);
  });
});

describe('UdpConnection', () => {
  const sockets: dgram.Socket[] = [];
  afterEach(() => {
    // A failed test must not leave dns/dgram mocked for the next ones.
    jest.restoreAllMocks();
    sockets.splice(0).forEach((socket) => socket.close());
  });

  test('connects, sends datagrams and closes', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    const connection = new UdpConnection({host: '127.0.0.1', port: server.port});
    expect(connection.readyToSend()).toBe(false);
    expect(connection.send('early\n', () => {})).toBe(false);

    const connected = once(connection, 'connection:connected');
    connection.connect();
    await connected;
    expect(connection.readyToSend()).toBe(true);
    const written = await new Promise((resolve) => connection.send('{"a":1}\n', resolve));
    await waitFor(() => server.datagrams.length === 1);

    expect(written).toBeUndefined();
    expect(server.datagrams).toEqual(['{"a":1}\n']);
    const closed = jest.fn();
    connection.on('connection:closed', closed);
    connection.close();
    connection.close();
    expect(closed).toHaveBeenCalledTimes(2);
    expect(connection.readyToSend()).toBe(false);
  });

  test('uses an IPv6 socket for an IPv6 address', async () => {
    let server;
    try {
      server = await udpServer('udp6', '::1');
    } catch {
      return; // no IPv6 on this machine
    }
    sockets.push(server.socket);
    const connection = new UdpConnection({host: '::1', port: server.port});
    const connected = once(connection, 'connection:connected');
    connection.connect();
    await connected;
    connection.send('v6\n', () => {});
    await waitFor(() => server.datagrams.length === 1);
    connection.close();
    expect(server.datagrams).toEqual(['v6\n']);
  });

  test('drops an entry too large for one datagram instead of sending it', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    const connection = new UdpConnection({host: '127.0.0.1', port: server.port});
    const connected = once(connection, 'connection:connected');
    connection.connect();
    await connected;
    const dropped = jest.fn();
    connection.on('connection:dropped', dropped);

    // The OS may cap datagrams lower (macOS: 9216 bytes), so record what is
    // handed to the socket instead of what arrives.
    const socket = (connection as any).udpSocket as dgram.Socket;
    const sent: string[] = [];
    jest.spyOn(socket, 'send').mockImplementation(((message: string, callback: () => void) => {
      sent.push(message);
      process.nextTick(callback);
    }) as any);

    const tooLarge = 'x'.repeat(MAX_UDP_PAYLOAD_BYTES) + '\n';
    const written = await new Promise((resolve) => connection.send(tooLarge, resolve));
    // Exactly at the limit (newline included) still goes out.
    const atLimit = 'y'.repeat(MAX_UDP_PAYLOAD_BYTES - 1) + '\n';
    await new Promise((resolve) => connection.send(atLimit, resolve));
    connection.close();

    expect(written).toBeUndefined();
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped).toHaveBeenCalledWith({reason: 'message_too_large', bytes: MAX_UDP_PAYLOAD_BYTES + 1});
    expect(sent).toEqual([atLimit]);
  });

  test('a host name that does not resolve is an error, not a connection', async () => {
    const connection = new UdpConnection({host: 'winston-logstash-test.invalid', port: 9});
    const connectedSpy = jest.fn();
    connection.on('connection:connected', connectedSpy);
    const error = once(connection, 'connection:error');
    connection.connect();
    expect((await error).code).toMatch(/ENOTFOUND|EAI_AGAIN/);
    expect(connectedSpy).not.toHaveBeenCalled();
    expect(connection.readyToSend()).toBe(false);
    expect(connection.send('x\n', () => {})).toBe(false);
    connection.close();
  });

  async function connectedTo(port: number) {
    const connection = new UdpConnection({host: '127.0.0.1', port});
    const connected = once(connection, 'connection:connected');
    connection.connect();
    await connected;
    return connection;
  }

  test('EMSGSIZE from the OS drops the entry instead of retrying it forever', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    const connection = await connectedTo(server.port);
    const socket = (connection as any).udpSocket as dgram.Socket;
    jest.spyOn(socket, 'send').mockImplementation(((_message: string, callback: (error: Error) => void) => {
      callback(Object.assign(new Error('send EMSGSIZE'), {code: 'EMSGSIZE'}));
    }) as any);
    const dropped = jest.fn();
    const errored = jest.fn();
    connection.on('connection:dropped', dropped);
    connection.on('connection:error', errored);

    const result = await new Promise((resolve) => connection.send('z'.repeat(10000) + '\n', resolve));
    connection.close();

    expect(result).toBeUndefined();
    expect(dropped).toHaveBeenCalledWith({reason: 'message_too_large', bytes: 10001});
    expect(errored).not.toHaveBeenCalled();
  });

  test('another send error keeps the entry and reports a connection error', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    const connection = await connectedTo(server.port);
    const socket = (connection as any).udpSocket as dgram.Socket;
    const failure = Object.assign(new Error('send ENETUNREACH'), {code: 'ENETUNREACH'});
    jest.spyOn(socket, 'send').mockImplementation(((_message: string, callback: (error: Error) => void) => {
      callback(failure);
    }) as any);
    const errored = once(connection, 'connection:error');

    const result = await new Promise((resolve) => connection.send('a\n', resolve));

    expect(result).toBe(failure);
    expect(await errored).toBe(failure);
    expect(connection.readyToSend()).toBe(false);
    connection.close();
  });

  /** Records the sockets UdpConnection creates. */
  function trackSockets() {
    const created: Array<{type: string; socket: dgram.Socket}> = [];
    const original = dgram.createSocket;
    jest.spyOn(dgram, 'createSocket').mockImplementation(((type: any) => {
      const socket = original(type);
      created.push({type, socket});
      return socket;
    }) as any);
    return created;
  }

  function closed(socket: dgram.Socket, timeoutMs = 2000) {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  test('close() right after connect() really closes the socket (process can exit)', async () => {
    const created = trackSockets();
    try {
      const connection = new UdpConnection({host: '127.0.0.1', port: 9});
      connection.connect();
      expect(created).toHaveLength(1);
      const done = closed(created[0].socket);
      connection.close();
      expect(await done).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('close() while the host name is resolving opens no socket', async () => {
    const created = trackSockets();
    const connectedSpy = jest.fn();
    try {
      const connection = new UdpConnection({host: 'localhost', port: 9});
      connection.on('connection:connected', connectedSpy);
      connection.connect();
      connection.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(created).toHaveLength(0);
      expect(connectedSpy).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  /** Answers dns.lookup for one made-up name; everything else is real. */
  function resolveName(name: string, address: string, family: 4 | 6) {
    // dgram also calls dns.lookup itself (with a family argument) for the
    // address it connects to, so pass other names through.
    const lookup = dns.lookup;
    jest.spyOn(dns, 'lookup').mockImplementation(((host: string, ...args: any[]) => {
      if (host === name) {
        process.nextTick(args[args.length - 1], null, address, family);
        return;
      }
      return (lookup as any)(host, ...args);
    }) as any);
  }

  test('a host name is resolved first, and an IPv4 answer gets a udp4 socket', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    const created = trackSockets();
    resolveName('logstash.ipv4.test', '127.0.0.1', 4);
    const connection = new UdpConnection({host: 'logstash.ipv4.test', port: server.port});
    const connected = once(connection, 'connection:connected');
    connection.connect();
    await connected;
    connection.send('named v4\n', () => {});
    await waitFor(() => server.datagrams.length === 1);
    connection.close();
    expect(created.map((entry) => entry.type)).toEqual(['udp4']);
    expect(server.datagrams).toEqual(['named v4\n']);
  });

  test('a host name is resolved first, and an IPv6 answer gets a udp6 socket', async () => {
    let server;
    try {
      server = await udpServer('udp6', '::1');
    } catch {
      return; // no IPv6 on this machine
    }
    sockets.push(server.socket);
    const created = trackSockets();
    resolveName('logstash.ipv6-only.test', '::1', 6);
    try {
      const connection = new UdpConnection({host: 'logstash.ipv6-only.test', port: server.port});
      const connected = once(connection, 'connection:connected');
      connection.connect();
      await connected;
      connection.send('named v6\n', () => {});
      await waitFor(() => server.datagrams.length === 1);
      connection.close();
      expect(created.map((entry) => entry.type)).toEqual(['udp6']);
      expect(server.datagrams).toEqual(['named v6\n']);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('an invalid port is reported as a connection error', async () => {
    const connection = new UdpConnection({host: '127.0.0.1', port: 70000});
    const error = once(connection, 'connection:error');
    connection.connect();
    expect((await error).message).toMatch(/port/i);
    connection.close();
  });
});

const transports: Array<[string, (options: any) => any, (transport: any, message: string, meta?: object) => void]> = [
  ['Winston 2.x', (options) => new Logstash(options), (t, message, meta = {}) => t.log('info', message, meta, () => {})],
  ['Winston 3.x', (options) => new LogstashTransport(options), (t, message, meta = {}) => t.log({level: 'info', message, ...meta}, () => {})],
];

describe.each(transports)('%s transport with protocol udp', (_name, create, log) => {
  const sockets: dgram.Socket[] = [];
  let transport: any;

  afterEach(() => {
    jest.restoreAllMocks();
    transport?.close();
    transport = undefined;
    sockets.splice(0).forEach((socket) => socket.close());
  });

  test('sends each entry as one JSON datagram, in order', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    transport = create({host: '127.0.0.1', port: server.port, protocol: 'udp'});
    // Queued before the socket is ready, then sent in order.
    for (let i = 0; i < 50; i++) {
      log(transport, `udp ${i}`, {i});
    }
    const connectedStats = await new Promise((resolve) => transport.once('connected', () => resolve(transport.getStats())));
    await waitFor(() => server.datagrams.length === 50);

    expect(connectedStats).toEqual(expect.objectContaining({connected: true}));
    expect(server.datagrams.every((datagram) => datagram.endsWith('\n'))).toBe(true);
    expect(server.datagrams.map((datagram) => JSON.parse(datagram).message))
      .toEqual(Array.from({length: 50}, (_, i) => `udp ${i}`));
  });

  test('reports an entry too large for UDP with a dropped event and keeps going', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    transport = create({host: '127.0.0.1', port: server.port, protocol: 'udp'});
    await once(transport, 'connected');
    const dropped: unknown[] = [];
    transport.on('dropped', (info: unknown) => dropped.push(info));

    log(transport, 'too large', {payload: 'x'.repeat(MAX_UDP_PAYLOAD_BYTES)});
    log(transport, 'after');
    await waitFor(() => server.datagrams.length === 1 && dropped.length === 1);

    expect(JSON.parse(server.datagrams[0]).message).toBe('after');
    expect(dropped).toEqual([{count: 1, reason: 'message_too_large', bytes: expect.any(Number)}]);
    expect(transport.getStats()).toEqual(expect.objectContaining({dropped: 1, queueLength: 0}));
  });

  test('does not leave TCP behind: nothing connects over TCP', async () => {
    const server = await udpServer();
    sockets.push(server.socket);
    let tcpConnections = 0;
    const tcp = net.createServer(() => tcpConnections++);
    await new Promise<void>((resolve) => tcp.listen(server.port, '127.0.0.1', () => resolve()));
    try {
      transport = create({host: '127.0.0.1', port: server.port, protocol: 'udp'});
      await once(transport, 'connected');
      log(transport, 'only udp');
      await waitFor(() => server.datagrams.length === 1);
      expect(tcpConnections).toBe(0);
    } finally {
      await new Promise((resolve) => tcp.close(resolve));
    }
  });

  test('close() straight after logging closes the UDP socket', async () => {
    const created: dgram.Socket[] = [];
    const original = dgram.createSocket;
    jest.spyOn(dgram, 'createSocket').mockImplementation(((type: any) => {
      const socket = original(type);
      created.push(socket);
      return socket;
    }) as any);
    try {
      const closing = create({host: '127.0.0.1', port: 9, protocol: 'udp'});
      log(closing, 'last words');
      expect(created).toHaveLength(1);
      const done = new Promise((resolve) => created[0].once('close', () => resolve(true)));
      closing.close();
      expect(await Promise.race([done, new Promise((resolve) => setTimeout(() => resolve(false), 2000))])).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('a host name that does not resolve retries and goes OFFLINE instead of crashing', async () => {
    transport = create({
      host: 'winston-logstash-test.invalid',
      port: 9,
      protocol: 'udp',
      max_connect_retries: 1,
      timeout_connect_retries: 10,
    });
    const errors: Error[] = [];
    transport.on('error', (error: Error) => errors.push(error));
    const connected = jest.fn();
    transport.on('connected', connected);
    log(transport, 'never sent');
    await waitFor(() => errors.some((error) => /OFFLINE|max connect retries/i.test(error.message)), 10000);
    expect(connected).not.toHaveBeenCalled();
  }, 15000);
});
