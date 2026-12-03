//
// Metadata that JSON.stringify can't handle on its own (BigInt, nested
// Error instances) must reach Logstash instead of crashing the application.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const net = require('net');
const crypto = require('crypto');

const assertClient = (port, expectedId) => {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error('Timeout waiting for message with id: ' + expectedId));
    }, 10000);

    client.connect(port, 'localhost');

    client.on('data', function(data) {
      const message = JSON.parse(data);
      // Only resolve if this is the message we're looking for
      if (message.message && message.message.includes(expectedId)) {
        clearTimeout(timeout);
        resolve(message);
        client.destroy();
      }
    });

    client.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
      client.destroy();
    });
  });
};

const buildLogger = () => winston.createLogger({
  transports: [
    new LogstashTransport({
      max_connect_retries: -1,
      port: 9777,
      host: 'localhost',
    }),
  ],
});

describe('Ensure metadata is serialized safely', () => {
  it('sends BigInt metadata as a string', (done) => {
    const uniqueId = crypto.randomUUID();
    const expectMessage = 'bigint: ' + uniqueId;
    const valueForAssertion = assertClient(9999, uniqueId);
    const logger = buildLogger();

    expect(() => logger.log('info', expectMessage, {count: 10n})).not.toThrow();

    valueForAssertion.then((value) => {
      expect(value.message).toEqual(expectMessage);
      expect(value.count).toEqual('10');
      logger.close();
      done();
    }).catch(done);
  });

  it('sends nested Error metadata with message and stack', (done) => {
    const uniqueId = crypto.randomUUID();
    const expectMessage = 'nested error: ' + uniqueId;
    const valueForAssertion = assertClient(9999, uniqueId);
    const logger = buildLogger();

    logger.log('info', expectMessage, {err: new Error('boom')});

    valueForAssertion.then((value) => {
      expect(value.message).toEqual(expectMessage);
      expect(value.err.name).toEqual('Error');
      expect(value.err.message).toEqual('boom');
      expect(value.err.stack).toContain('boom');
      logger.close();
      done();
    }).catch(done);
  });
});
