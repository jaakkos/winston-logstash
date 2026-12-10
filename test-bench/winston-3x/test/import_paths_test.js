//
// The shorter Winston 3.x import path (#227): winston-logstash/winston3 is
// the same transport as the historical deep import, and delivers to Logstash.
//
const crypto = require('crypto');
const winston = require('winston');
const {collectClient} = require('./logstash_client');
const LogstashTransport = require('winston-logstash/winston3');

describe('Import paths', () => {
  it('winston-logstash/winston3 is the deep-import transport', () => {
    expect(LogstashTransport)
      .toBe(require('winston-logstash/lib/winston-logstash-latest'));
    expect(require('winston-logstash/winston3.js')).toBe(LogstashTransport);
  });

  it('delivers to Logstash through winston-logstash/winston3', async () => {
    const uniqueId = crypto.randomUUID();
    const logger = winston.createLogger({
      transports: [new LogstashTransport({
        host: 'localhost',
        port: 9777,
        max_connect_retries: -1,
      })],
    });
    try {
      // Log only once the output client is connected.
      const [message] = await collectClient(9999, uniqueId, 1, () => {
        logger.info(`winston3 import ${uniqueId}`);
      });
      expect(message.message).toBe(`winston3 import ${uniqueId}`);
    } finally {
      logger.close();
    }
  });
});
