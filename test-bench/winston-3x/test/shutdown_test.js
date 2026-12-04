//
// Graceful shutdown (close_timeout_ms): logger.end() delivers the queued
// entries before the transport finishes, or gives up at the deadline.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {collectClient} = require('./logstash_client');
const crypto = require('crypto');

// Nothing listens here in the test-bench (Logstash uses 9777, 9888, 9999).
const CLOSED_PORT = 9776;

describe('Graceful shutdown', () => {
  it('delivers every entry logged right before logger.end()', (done) => {
    const runId = crypto.randomUUID();
    const total = 500;
    let finished = false;
    let logger;
    collectClient(9999, runId, total, () => {
      const transport = new LogstashTransport({
        host: 'localhost',
        port: 9777,
        max_connect_retries: -1,
        max_queue_size: 10000,
        close_timeout_ms: 10000,
      });
      logger = winston.createLogger({transports: [transport]});
      transport.once('finish', () => {
        finished = true;
      });
      transport.once('connected', () => {
        for (let i = 0; i < total; i++) {
          logger.info(`shutdown ${runId} ${i}`);
        }
        logger.end();
      });
    }).then((events) => {
      expect(new Set(events.map((event) => event.message)).size).toBe(total);
      expect(finished).toBe(true);
      done();
    }).catch((error) => {
      logger?.close();
      done(error);
    });
  });

  it('finishes within close_timeout_ms when Logstash is unreachable', (done) => {
    const transport = new LogstashTransport({
      host: 'localhost',
      port: CLOSED_PORT,
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      max_queue_size: 100,
      close_timeout_ms: 500,
    });
    const logger = winston.createLogger({transports: [transport]});
    const timeouts = [];
    transport.on('close_timeout', (info) => timeouts.push(info));
    for (let i = 0; i < 5; i++) {
      logger.info(`shutdown lost ${i}`);
    }

    const started = Date.now();
    transport.once('finish', () => {
      try {
        expect(Date.now() - started).toBeLessThan(500 + 500);
        // 'close_timeout' arrives before 'finish'.
        expect(timeouts).toEqual([{undelivered: 5}]);
        done();
      } catch (error) {
        done(error);
      }
    });
    logger.end();
  });
});
