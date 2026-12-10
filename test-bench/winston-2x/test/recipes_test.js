//
// The json_lines recipe in docs/recipes.md with Winston 2.x, against live
// Logstash. Port 9666 is a tcp input with the json_lines codec.
//
const crypto = require('crypto');
const winston = require('winston');
const transports = require('winston-logstash');
const {collectClient} = require('./logstash_client');

describe('Recipes', () => {
  it('json_lines codec: meta and label arrive as event fields', async () => {
    const runId = crypto.randomUUID();
    let logger;
    try {
      const [event] = await collectClient(9999, runId, 1, () => {
        logger = new (winston.Logger)({
          transports: [new transports.Logstash({
            host: 'localhost',
            port: 9666,
            node_name: 'checkout',
            meta: {environment: 'test'},
          })],
        });
        logger.info(`json_lines ${runId}`, {orderId: 42});
      });

      expect(event).toEqual(expect.objectContaining({
        message: `json_lines ${runId}`,
        level: 'info',
        label: 'checkout',
        orderId: 42,
        environment: 'test',
      }));
      expect(event.tags).toContain('json_lines');
      expect(event.tags).not.toContain('_jsonparsefailure');
    } finally {
      logger?.close();
    }
  });
});
