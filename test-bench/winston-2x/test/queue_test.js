//
// Bounded queue (max_queue_size): entries are acknowledged when queued and
// memory stays bounded while Logstash is unreachable.
//
const winston = require('winston');
const transports = require('winston-logstash');
const {collectClient} = require('./logstash_client');
const crypto = require('crypto');

// Nothing listens here in the test-bench (Logstash uses 9777, 9888, 9999).
const CLOSED_PORT = 9776;

// Poll instead of a fixed sleep, so slow CI runners don't fail the tests.
const waitFor = (condition, timeoutMs = 10000) => new Promise((resolve, reject) => {
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    if (condition()) {
      resolve();
    } else if (Date.now() > deadline) {
      reject(new Error('Timed out waiting for condition'));
    } else {
      setTimeout(check, 20);
    }
  };
  check();
});

describe('Bounded queue', () => {
  it('acknowledges right away and drops the oldest while Logstash is down', (done) => {
    const transport = new transports.Logstash({
      host: 'localhost',
      port: CLOSED_PORT,
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      max_queue_size: 50,
    });
    const logger = new (winston.Logger)({transports: [transport]});
    const dropped = [];
    transport.on('dropped', (event) => dropped.push(event));
    let acknowledged = 0;

    for (let i = 0; i < 200; i++) {
      logger.info(`queue down ${i}`, () => acknowledged++);
    }

    const droppedTotal = () => dropped.reduce((sum, event) => sum + event.count, 0);
    waitFor(() => acknowledged === 200 && droppedTotal() === 150).then(() => {
      expect(acknowledged).toBe(200);
      const stats = transport.getStats();
      expect(stats.queueLength).toBe(50);
      expect(stats.dropped).toBe(150);
      expect(droppedTotal()).toBe(150);
      logger.close();
      done();
    }).catch((error) => {
      logger.close();
      done(error);
    });
  });

  it('delivers every entry to a live Logstash', (done) => {
    const runId = crypto.randomUUID();
    const total = 500;
    let logger;
    collectClient(9999, runId, total, () => {
      logger = new (winston.Logger)({
        transports: [new transports.Logstash({
          host: 'localhost',
          port: 9777,
          max_connect_retries: 100,
          max_queue_size: 1000,
        })],
      });
      for (let i = 0; i < total; i++) {
        logger.info(`queue live ${runId} ${i}`);
      }
    }).then((events) => {
      expect(new Set(events.map((event) => event.message)).size).toBe(total);
      logger.close();
      done();
    }).catch((error) => {
      logger?.close();
      done(error);
    });
  });
});
