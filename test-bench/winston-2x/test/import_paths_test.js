//
// Import paths (#227): the package root stays the Winston 2.x transport
// after the Winston 3.x alias (winston-logstash/winston3) was added.
//
const winston = require('winston');
const transports = require('winston-logstash');

describe('Import paths', () => {
  it('the package root is still the Winston 2.x transport', () => {
    expect(Object.keys(transports)).toEqual(['Logstash']);
    const transport = new transports.Logstash({
      host: '192.0.2.1',
      port: 9,
      max_connect_retries: 0,
    });
    transport.on('error', () => {});
    expect(transport.name).toBe('logstash');
    // Winston 2.x signature: log(level, msg, meta, callback)
    expect(transport.log.length).toBe(4);
    expect(() => new (winston.Logger)({transports: [transport]})).not.toThrow();
    transport.close();
  });
});
