//
// Graceful shutdown (close_timeout_ms): logger.close() writes the queued
// entries before closing the socket, or gives up at the deadline.
//
const winston = require('winston');
const transports = require('winston-logstash');
const {collectClient} = require('./logstash_client');
const crypto = require('crypto');

// Nothing listens here in the test-bench (Logstash uses 9777, 9888, 9999).
const CLOSED_PORT = 9776;

describe('Graceful shutdown', () => {
  it('delivers every entry logged right before logger.close()', (done) => {
    const runId = crypto.randomUUID();
    const total = 500;
    collectClient(9999, runId, total, () => {
      const transport = new transports.Logstash({
        host: 'localhost',
        port: 9777,
        max_connect_retries: 100,
        close_timeout_ms: 10000,
      });
      const logger = new (winston.Logger)({transports: [transport]});
      transport.once('connected', () => {
        for (let i = 0; i < total; i++) {
          logger.info(`shutdown ${runId} ${i}`);
        }
        logger.close();
      });
    }).then((events) => {
      expect(new Set(events.map((event) => event.message)).size).toBe(total);
      done();
    }).catch(done);
  });

  it('gives up at close_timeout_ms when Logstash is unreachable', (done) => {
    const transport = new transports.Logstash({
      host: 'localhost',
      port: CLOSED_PORT,
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      close_timeout_ms: 500,
    });
    const logger = new (winston.Logger)({transports: [transport]});
    for (let i = 0; i < 5; i++) {
      logger.info(`shutdown lost ${i}`);
    }

    const started = Date.now();
    transport.once('close_timeout', (info) => {
      try {
        expect(info).toEqual({undelivered: 5});
        expect(Date.now() - started).toBeGreaterThanOrEqual(450);
        expect(Date.now() - started).toBeLessThan(500 + 500);
        done();
      } catch (error) {
        done(error);
      }
    });
    logger.close();
  });
});
