//
// The `servername` option is used for SNI and certificate verification
// instead of `host`. The test server certificate is valid for `localhost`
// and 127.0.0.1 only.
//
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {assertClient} = require('./logstash_client');
const crypto = require('crypto');

const tlsOptions = (overrides = {}) => ({
  host: '127.0.0.1',
  port: 9888,
  ssl_enable: true,
  ca: __dirname + '/../../../test/support/ssl/ca.cert',
  ssl_key: __dirname + '/../../../test/support/ssl/client.key',
  ssl_cert: __dirname + '/../../../test/support/ssl/client.cert',
  ...overrides,
});

describe('servername option against live TLS', () => {
  it('verifies the certificate against servername and delivers logs', (done) => {
    const uniqueId = crypto.randomUUID();
    const expectMessage = 'servername: ' + uniqueId;
    const valueForAssertion = assertClient(9999, uniqueId);
    const logger = winston.createLogger({
      transports: [
        new LogstashTransport(tlsOptions({
          servername: 'localhost',
          max_connect_retries: -1,
        })),
      ],
    });

    logger.log('info', expectMessage);

    valueForAssertion.then((value) => {
      expect(value.message).toEqual(expectMessage);
      logger.close();
      done();
    }).catch(done);
  });

  it('rejects the certificate when servername does not match it', (done) => {
    const logger = winston.createLogger({
      transports: [
        new LogstashTransport(tlsOptions({
          servername: 'wrong.example.com',
          retry_transient_errors_only: true,
          max_connect_retries: 10,
        })),
      ],
    });

    logger.on('error', (error) => {
      expect(error.message)
        .toMatch('Non-retryable connection error, transport in silent mode, OFFLINE');
      expect(error.cause.code).toEqual('ERR_TLS_CERT_ALTNAME_INVALID');
      logger.close();
      done();
    });

    logger.log('info', 'servername mismatch');
  });
});
