//
// Metadata that JSON.stringify can't handle on its own (BigInt, nested
// Error instances) must reach Logstash instead of crashing the application.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const net = require('net');
const crypto = require('crypto');

// Logstash's tcp output writes events back to back without a delimiter, and
// one TCP chunk can hold several events or part of one (the nested error's
// stack makes events large), so split the stream into complete JSON objects.
const extractEvents = (state, chunk) => {
  const events = [];
  for (const char of chunk) {
    if (state.depth === 0 && char !== '{') {
      continue;
    }
    state.current += char;
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (char === '\\') {
        state.escaped = true;
      } else if (char === '"') {
        state.inString = false;
      }
    } else if (char === '"') {
      state.inString = true;
    } else if (char === '{') {
      state.depth++;
    } else if (char === '}' && --state.depth === 0) {
      events.push(JSON.parse(state.current));
      state.current = '';
    }
  }
  return events;
};

const assertClient = (port, expectedId) => {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    const state = {current: '', depth: 0, inString: false, escaped: false};
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error('Timeout waiting for message with id: ' + expectedId));
    }, 10000);

    client.connect(port, 'localhost');

    client.on('data', function(data) {
      for (const message of extractEvents(state, data.toString())) {
        // Only resolve if this is the message we're looking for
        if (message.message && message.message.includes(expectedId)) {
          clearTimeout(timeout);
          resolve(message);
          client.destroy();
          return;
        }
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
