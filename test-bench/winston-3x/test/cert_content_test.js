//
// TLS key, certificate and CA can be given as PEM content instead of file
// paths (e.g. from environment variables).
//
const fs = require('fs');
const winston = require('winston');
const LogstashTransport =
  require('winston-logstash/lib/winston-logstash-latest');
const {assertClient} = require('./logstash_client');
const crypto = require('crypto');

const sslDir = __dirname + '/../../../test/support/ssl/';
const pem = (name) => fs.readFileSync(sslDir + name, 'utf8');

const sendAndAssert = (transportOptions, label, done) => {
  const uniqueId = crypto.randomUUID();
  const expectMessage = label + ': ' + uniqueId;
  const valueForAssertion = assertClient(9999, uniqueId);
  const logger = winston.createLogger({
    transports: [
      new LogstashTransport({
        host: 'localhost',
        port: 9888,
        ssl_enable: true,
        max_connect_retries: -1,
        ...transportOptions,
      }),
    ],
  });

  logger.log('info', expectMessage);

  valueForAssertion.then((value) => {
    expect(value.message).toEqual(expectMessage);
    logger.close();
    done();
  }).catch(done);
};

describe('TLS certificates as PEM content against live Logstash', () => {
  it('connects with key, certificate and CA given as strings', (done) => {
    sendAndAssert({
      ca_content: pem('ca.cert'),
      ssl_key_content: pem('client.key'),
      ssl_cert_content: pem('client.cert'),
    }, 'pem strings', done);
  });

  it('connects with the CA given as an array of Buffers', (done) => {
    sendAndAssert({
      ca_content: [Buffer.from(pem('ca.cert'))],
    }, 'pem buffers', done);
  });
});
