import {Connection, PlainConnection, SecureConnection, ConnectionActions, ConnectionEvents} from './connection';
import net from 'net';
import tls from 'tls';
import {EventEmitter} from 'events';
import {readFileSync} from 'fs';
import {sslFilePath} from '../test/test_helper';

jest.mock('net');
jest.mock('tls');

const MockedNet = net as jest.Mocked<typeof net>;
const MockedTls = tls as jest.Mocked<typeof tls>;

let socket: net.Socket & {emit: jest.Mock, readyState: string};
let options: {host: string, port: number};

beforeEach(() => {
  MockedNet.Socket.mockClear();
  MockedTls.connect.mockClear();

  options = {host: 'localhost', port: 12345};

  socket = new EventEmitter() as net.Socket & {emit: jest.Mock, readyState: string};
  socket.write = jest.fn().mockReturnValue(true);
  socket.removeAllListeners = jest.fn();
  socket.end = jest.fn();
  socket.destroy = jest.fn();
  socket.connect = jest.fn().mockImplementation(() => {
    socket.emit('connect');
  });
  socket.readyState = 'open';
});

describe('Connection', () => {
  const options = {host: 'localhost', port: 12345};

  describe('PlainConnection', () => {
    let connection: PlainConnection;

    beforeEach(() => {
      connection = new PlainConnection(options);
    });

    test('initializes with provided options', () => {
      expect(connection['host']).toBe(options.host);
      expect(connection['port']).toBe(options.port);
    });

    test('can send a message', () => {
      connection['socket'] = socket;
      const message = 'test message';
      const callback = jest.fn();

      const result = connection.send(message, callback);

      expect(result).toBe(true);
      expect(socket.write).toHaveBeenCalledWith(message, 'utf8', callback);
    });

    test('can close connection', () => {
      connection['socket'] = socket;
      connection.close();

      expect(socket.removeAllListeners).toHaveBeenCalled();
      expect(socket.end).toHaveBeenCalled();
      expect(socket.destroy).toHaveBeenCalled();
      expect(connection['socket']).toBeUndefined();
      expect(connection['action']).toBe(ConnectionActions.Closing);
    });

    test('can connect to server', () => {
      MockedNet.Socket.mockReturnValue(socket as any);
      connection.connect();
      expect(MockedNet.Socket).toHaveBeenCalledTimes(1);
      expect(connection['action']).toBe(ConnectionActions.Connecting);
    });

    test('checks if connection is ready to send', () => {
      connection['socket'] = socket;
      expect(connection.readyToSend()).toBe(true);
    });

    test('emits timeout event when socket times out', (done) => {
      MockedNet.Socket.mockReturnValue(socket as any);
      connection.connect();

      connection.on(ConnectionEvents.Timeout, (readyState) => {
        expect(connection['action']).toBe(ConnectionActions.HandlingError);
        done();
      });

      socket.emit('timeout');
    });

    // Timeout listener is registered, but setTimeout is opt-in via socket_timeout_ms.
    test('connect does not call socket.setTimeout by default', () => {
      socket.setTimeout = jest.fn();
      MockedNet.Socket.mockReturnValue(socket as any);

      connection.connect();

      expect(socket.setTimeout).not.toHaveBeenCalled();
    });

    test('connect calls socket.setTimeout when socket_timeout_ms is set', () => {
      socket.setTimeout = jest.fn();
      MockedNet.Socket.mockReturnValue(socket as any);
      const timed = new PlainConnection({...options, socket_timeout_ms: 5000});

      timed.connect();

      expect(socket.setTimeout).toHaveBeenCalledWith(5000);
    });

    test('emits drain event when socket drains', (done) => {
      MockedNet.Socket.mockReturnValue(socket as any);
      connection.connect();

      connection.on(ConnectionEvents.Drain, () => {
        done();
      });

      socket.emit('drain');
    });

    test('emits Closed event when closing intentionally', (done) => {
      MockedNet.Socket.mockReturnValue(socket as any);
      connection.connect();

      connection.on(ConnectionEvents.Closed, () => {
        done();
      });

      connection.close();
    });

    test('emits ClosedByServer event when server closes connection', (done) => {
      MockedNet.Socket.mockReturnValue(socket as any);
      connection.connect();

      connection.on(ConnectionEvents.ClosedByServer, () => {
        done();
      });

      socket.emit('close', new Error('Connection closed by server'));
    });
  });

  describe('SecureConnection', () => {
    let connection: SecureConnection;
    const sslOptions = {
      ...options,
      ssl_key: sslFilePath('client.key'),
      ssl_cert: sslFilePath('client.cert'),
      ca: sslFilePath('ca.cert'),
    };

    beforeEach(() => {
      connection = new SecureConnection(sslOptions);
    });

    test('initializes with provided options and SSL options', () => {
      expect(connection['host']).toBe(sslOptions.host);
      expect(connection['port']).toBe(sslOptions.port);
      expect(connection['secureContextOptions'].key).toBeDefined();
      expect(connection['secureContextOptions'].cert).toBeDefined();
      expect(connection['secureContextOptions'].ca).toBeDefined();
    });

    test('can connect to secure server', () => {
      MockedTls.connect.mockReturnValue(socket as any);
      connection.connect();
      expect(MockedTls.connect).toHaveBeenCalledTimes(1);
      expect(connection['action']).toBe(ConnectionActions.Connecting);
    });

    test('checks if secure connection is ready to send', () => {
      connection['socket'] = socket;
      expect(connection.readyToSend()).toBe(true);
    });

    test('emits error when TLS connect throws', (done) => {
      const testError = new Error('TLS connection failed');
      MockedTls.connect.mockImplementation(() => {
        throw testError;
      });

      connection.on(ConnectionEvents.Error, (error) => {
        expect(error).toBe(testError);
        done();
      });

      connection.connect();
    });

    test('defaults rejectUnauthorized to true when not specified', () => {
      const optionsWithoutReject = {
        ...options,
        ssl_key: sslFilePath('client.key'),
        ssl_cert: sslFilePath('client.cert'),
        ca: sslFilePath('ca.cert'),
        // rejectUnauthorized not specified
      };
      const conn = new SecureConnection(optionsWithoutReject);
      expect(conn['secureContextOptions'].rejectUnauthorized).toBe(true);
    });

    test('respects explicit rejectUnauthorized: false', () => {
      const optionsWithRejectFalse = {
        ...options,
        ssl_key: sslFilePath('client.key'),
        ssl_cert: sslFilePath('client.cert'),
        ca: sslFilePath('ca.cert'),
        rejectUnauthorized: false,
      };
      const conn = new SecureConnection(optionsWithRejectFalse);
      expect(conn['secureContextOptions'].rejectUnauthorized).toBe(false);
    });

    test('warns when SSL enabled without CA and rejectUnauthorized is true', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const optionsWithoutCA = {
        ...options,
        ssl_key: sslFilePath('client.key'),
        ssl_cert: sslFilePath('client.cert'),
        // no ca provided
      };
      new SecureConnection(optionsWithoutCA);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('SSL verification is enabled but no CA certificate provided'),
      );

      warnSpy.mockRestore();
    });

    test('does not warn when CA is provided', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      new SecureConnection(sslOptions); // has ca

      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });

    test('does not warn when rejectUnauthorized is false', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const optionsWithRejectFalse = {
        ...options,
        rejectUnauthorized: false,
      };
      new SecureConnection(optionsWithRejectFalse);

      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });

    test('passes ssl_passphrase into secure context options', () => {
      const optionsWithPassphrase = {
        ...sslOptions,
        ssl_passphrase: 'secret-passphrase',
      };
      const conn = new SecureConnection(optionsWithPassphrase);
      expect(conn['secureContextOptions'].passphrase).toBe('secret-passphrase');
    });

    test('does not set servername by default', () => {
      MockedTls.connect.mockReturnValue(socket as any);
      connection.connect();
      expect(connection['secureContextOptions']).not.toHaveProperty('servername');
      expect(MockedTls.connect).toHaveBeenCalledWith(
        sslOptions.port,
        sslOptions.host,
        expect.not.objectContaining({servername: expect.anything()}));
    });

    test('passes servername to tls.connect when set', () => {
      const conn = new SecureConnection({...sslOptions, servername: 'logstash.example.com'});
      MockedTls.connect.mockReturnValue(socket as any);
      conn.connect();
      expect(MockedTls.connect).toHaveBeenCalledWith(
        sslOptions.port,
        sslOptions.host,
        expect.objectContaining({servername: 'logstash.example.com'}));
    });

    describe('inline PEM content', () => {
      const keyPem = readFileSync(sslFilePath('client.key'), 'utf8');
      const certPem = readFileSync(sslFilePath('client.cert'), 'utf8');
      const caPem = readFileSync(sslFilePath('ca.cert'), 'utf8');

      test('uses *_content strings instead of file paths', () => {
        const conn = new SecureConnection({
          ...options,
          ssl_key_content: keyPem,
          ssl_cert_content: certPem,
          ca_content: caPem,
        });
        const context = conn['secureContextOptions'];
        expect(context.key).toBe(keyPem);
        expect(context.cert).toBe(certPem);
        expect(context.ca).toBe(caPem);
      });

      test('accepts Buffers and an array of CAs', () => {
        const keyBuffer = Buffer.from(keyPem);
        const conn = new SecureConnection({
          ...options,
          ssl_key_content: keyBuffer,
          ssl_cert_content: Buffer.from(certPem),
          ca_content: [caPem, Buffer.from(caPem)],
        });
        const context = conn['secureContextOptions'];
        expect(context.key).toBe(keyBuffer);
        expect(context.ca).toEqual([caPem, Buffer.from(caPem)]);
      });

      test('content takes precedence over file paths', () => {
        const conn = new SecureConnection({
          ...sslOptions,
          ca: '/does/not/exist/ca.cert',
          ca_content: caPem,
          ssl_key_content: keyPem,
        });
        const context = conn['secureContextOptions'];
        expect(context.ca).toBe(caPem);
        expect(context.key).toBe(keyPem);
        // Path options without content keep reading the file
        expect(context.cert).toEqual(readFileSync(sslFilePath('client.cert')));
      });

      test('path options keep returning file Buffers when no content is set', () => {
        const context = connection['secureContextOptions'];
        expect(context.key).toEqual(readFileSync(sslFilePath('client.key')));
        expect(context.cert).toEqual(readFileSync(sslFilePath('client.cert')));
        expect(context.ca).toEqual(readFileSync(sslFilePath('ca.cert')));
      });

      test('does not warn about a missing CA when ca_content is set', () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        new SecureConnection({...options, ca_content: caPem});
        expect(warnSpy).not.toHaveBeenCalled();
        warnSpy.mockRestore();
      });
    });
  });
});
