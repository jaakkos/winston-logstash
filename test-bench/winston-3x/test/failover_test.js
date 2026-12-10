//
// Multiple hosts with failover (hosts): the first entry is unreachable, so
// the transport moves to the next one, which is the test-bench Logstash.
//
const crypto = require('crypto');
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {collectClient} = require('./logstash_client');

// Nothing listens here in the test-bench (Logstash uses 9777, 9888, 9999).
const CLOSED_PORT = 9776;

describe('Failover between hosts', () => {
  it('skips an unreachable host and delivers to the next', async () => {
    const runId = crypto.randomUUID();
    const total = 20;
    let logger;
    let connectedTo;
    try {
      const events = await collectClient(9999, runId, total, () => {
        const transport = new LogstashTransport({
          hosts: [
            {host: 'localhost', port: CLOSED_PORT},
            {host: 'localhost', port: 9777},
          ],
          max_connect_retries: -1,
          timeout_connect_retries: 50,
        });
        logger = winston.createLogger({transports: [transport]});
        transport.once('connected', (endpoint) => connectedTo = endpoint);
        for (let i = 0; i < total; i++) {
          logger.info(`failover ${runId} ${i}`);
        }
      });
      expect(new Set(events.map((event) => event.message)).size).toBe(total);
      expect(connectedTo).toEqual({host: 'localhost', port: 9777});
    } finally {
      logger?.close();
    }
  });
});
