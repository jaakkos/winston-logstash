//
// Recovery after OFFLINE (recovery_interval_ms): the transport goes OFFLINE
// while Logstash is unreachable, then reconnects and delivers again once it
// is back. "Unreachable" is a local proxy that only starts forwarding to
// Logstash (9777) after the transport went OFFLINE.
//
const net = require('net');
const crypto = require('crypto');
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {assertClient} = require('./logstash_client');

// A free local port with nothing listening on it yet.
const freePort = () => new Promise((resolve) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => {
    const {port} = server.address();
    server.close(() => resolve(port));
  });
});

// Forward every connection on `port` to Logstash's tcp input.
const startProxy = (port) => new Promise((resolve, reject) => {
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(9777, 'localhost');
    [client, upstream].forEach((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    client.pipe(upstream).pipe(client);
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve({
    close: () => new Promise((done) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(done);
    }),
  }));
});

describe('Recovery after OFFLINE', () => {
  it('reconnects and delivers once Logstash is reachable again', async () => {
    const runId = crypto.randomUUID();
    const port = await freePort();
    const transport = new LogstashTransport({
      host: '127.0.0.1',
      port,
      max_connect_retries: 1,
      recovery_interval_ms: 200,
    });
    const logger = winston.createLogger({transports: [transport]});
    const errors = [];
    logger.on('error', (error) => errors.push(error));
    let proxy;
    try {
      await new Promise((resolve) => transport.once('error', resolve));
      expect(errors[0].message).toMatch(/OFFLINE/);
      expect(transport.getStats().silent).toBe(true);

      proxy = await startProxy(port);
      await new Promise((resolve) => transport.once('connected', resolve));
      expect(transport.getStats().silent).toBe(false);

      const received = assertClient(9999, runId);
      // Give the output client a moment to connect before logging.
      await new Promise((resolve) => setTimeout(resolve, 200));
      logger.info(`recovered ${runId}`);
      const message = await received;

      expect(message.message).toBe(`recovered ${runId}`);
      expect(errors).toHaveLength(1);
    } finally {
      logger.close();
      await proxy?.close();
    }
  });
});
