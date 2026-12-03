//
// Metadata that JSON.stringify can't handle on its own (BigInt, nested
// Error instances) must reach Logstash instead of crashing the application.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {assertClient} = require('./logstash_client');
const crypto = require('crypto');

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
