//
// Bounded queue (max_queue_size): entries are acknowledged when queued, so an
// unreachable Logstash no longer stalls the logger's other transports, and
// memory stays bounded.
//
const winston = require('winston');
const Transport = require('winston-transport');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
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

class Counter extends Transport {
  constructor() {
    super();
    this.count = 0;
  }
  log(info, callback) {
    this.count++;
    callback();
  }
}

describe('Bounded queue', () => {
  it('keeps other transports flowing and drops the oldest while Logstash is down', (done) => {
    const counter = new Counter();
    const transport = new LogstashTransport({
      host: 'localhost',
      port: CLOSED_PORT,
      max_connect_retries: -1,
      timeout_connect_retries: 50,
      max_queue_size: 50,
    });
    const logger = winston.createLogger({transports: [transport, counter]});
    const dropped = [];
    transport.on('dropped', (event) => dropped.push(event));

    for (let i = 0; i < 200; i++) {
      logger.info(`queue down ${i}`);
    }

    const droppedTotal = () => dropped.reduce((sum, event) => sum + event.count, 0);
    waitFor(() => counter.count === 200 && droppedTotal() === 150).then(() => {
      expect(counter.count).toBe(200);
      const stats = transport.getStats();
      expect(stats.queueLength).toBe(50);
      expect(stats.dropped).toBe(150);
      expect(droppedTotal()).toBe(150);
      expect(dropped.every((event) => event.reason === 'queue_full')).toBe(true);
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
      logger = winston.createLogger({
        transports: [new LogstashTransport({
          host: 'localhost',
          port: 9777,
          max_connect_retries: -1,
          max_queue_size: 1000,
        })],
      });
      for (let i = 0; i < total; i++) {
        logger.info(`queue live ${runId} ${i}`);
      }
    }).then((events) => {
      const ids = new Set(events.map((event) => event.message));
      expect(ids.size).toBe(total);
      expect(ids.has(`queue live ${runId} 0`)).toBe(true);
      expect(ids.has(`queue live ${runId} ${total - 1}`)).toBe(true);
      logger.close();
      done();
    }).catch((error) => {
      logger?.close();
      done(error);
    });
  });
});
