//
// Connection events and getStats() on the transport, against live Logstash.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');

// Nothing listens here in the test-bench (Logstash uses 9777, 9888, 9999).
const CLOSED_PORT = 9776;

describe('Connection events and stats', () => {
  it('emits connected and reports it in getStats()', (done) => {
    const transport = new LogstashTransport({
      host: 'localhost',
      port: 9777,
      max_connect_retries: -1,
    });
    const logger = winston.createLogger({transports: [transport]});

    transport.once('connected', () => {
      expect(transport.getStats()).toEqual(expect.objectContaining({
        connected: true,
        retries: 0,
        silent: false,
      }));
      logger.close();
      done();
    });
  });

  it('emits retrying before the OFFLINE error and reports silent', (done) => {
    const transport = new LogstashTransport({
      host: 'localhost',
      port: CLOSED_PORT,
      max_connect_retries: 3,
      timeout_connect_retries: 20,
    });
    const logger = winston.createLogger({transports: [transport]});
    let retrying = 0;
    let errors = 0;
    transport.on('retrying', () => retrying++);

    logger.on('error', (error) => {
      errors++;
      expect(error.message)
        .toMatch('Max retries reached, transport in silent mode, OFFLINE');
      expect(retrying).toBe(2);
      expect(transport.getStats()).toEqual(expect.objectContaining({
        connected: false,
        silent: true,
      }));
      // The OFFLINE error reaches the logger exactly once.
      setTimeout(() => {
        expect(errors).toBe(1);
        logger.close();
        done();
      }, 200);
    });

    logger.log('info', 'events: offline');
  });
});
