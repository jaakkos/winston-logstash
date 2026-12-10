//
// protocol: 'udp' against live Logstash (udp input on 9555, json codec).
// UDP gives no delivery guarantee, and the input may start a little after
// the tcp ones, so the test logs until the entry arrives.
//
const crypto = require('crypto');
const winston = require('winston');
const LogstashTransport = require('winston-logstash/winston3');
const {collectClient} = require('./logstash_client');

describe('UDP', () => {
  it('delivers entries sent over UDP', async () => {
    const runId = crypto.randomUUID();
    let logger;
    let timer;
    try {
      const [event] = await collectClient(9999, runId, 1, () => {
        logger = winston.createLogger({
          transports: [new LogstashTransport({
            host: '127.0.0.1',
            port: 9555,
            protocol: 'udp',
          })],
        });
        const send = () => logger.info(`udp ${runId}`, {transport: 'udp'});
        send();
        timer = setInterval(send, 500);
      });

      expect(event).toEqual(expect.objectContaining({
        message: `udp ${runId}`,
        level: 'info',
        transport: 'udp',
      }));
      expect(event.tags).toContain('udp');
      expect(event.tags || []).not.toContain('_jsonparsefailure');
    } finally {
      clearInterval(timer);
      logger?.close();
    }
  });
});
