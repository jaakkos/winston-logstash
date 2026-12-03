
//
// Requiring `winston-logstash` will expose
// `winston.transports.Logstash`
//
const {assertClient} = require('./logstash_client');
const crypto = require('crypto');
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');

describe('Ensure logstash is working', () => {
  it('should append for lines to file with secure logger', (done) => {
    const uniqueId = crypto.randomUUID();
    const expectMessage = 'secure logger: ' + uniqueId;

    const logger = winston.createLogger({
      transports: [
        new LogstashTransport({
          max_connect_retries: -1,
          port: 9888,
          node_name: 'my node name',
          host: 'localhost',
          ssl_enable: true,
          ca: __dirname + '/../../../test/support/ssl/ca.cert',
          ssl_key: __dirname + '/../../../test/support/ssl/client.key',
          ssl_cert: __dirname + '/../../../test/support/ssl/client.cert',
        }),
      ],
    });

    const valueForAssertion = assertClient(9999, uniqueId);
    logger.log('info', expectMessage);

    valueForAssertion.then((value) => {
      expect(value.message).toEqual(expectMessage);
      expect(value.level).toEqual('info');
      logger.close();
      done();
    }).catch(done);
  });

  it('should append for lines to file with unsecure logger', (done) => {
    const uniqueId = crypto.randomUUID();
    const expectMessage = 'unsecure logger: ' + uniqueId;

    const logger = winston.createLogger({
      transports: [
        new LogstashTransport({
          max_connect_retries: -1,
          port: 9777,
          node_name: 'my node name',
          host: 'localhost',
          ssl_enable: false,
          ca: __dirname + '/../../../test/support/ssl/ca.cert',
          ssl_key: __dirname + '/../../../test/support/ssl/client.key',
          ssl_cert: __dirname + '/../../../test/support/ssl/client.cert',
        }),
      ],
    });

    const valueForAssertion = assertClient(9999, uniqueId);
    logger.log('info', expectMessage);

    valueForAssertion.then((value) => {
      expect(value.message).toEqual(expectMessage);
      expect(value.level).toEqual('info');

      logger.close();
      done();
    }).catch(done);
  });
});
