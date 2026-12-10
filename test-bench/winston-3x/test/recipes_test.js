//
// The recipes in docs/recipes.md, against live Logstash. Port 9666 is a tcp
// input with the json_lines codec (the recommended pipeline).
//
const crypto = require('crypto');
const winston = require('winston');
const {ecsFormat} = require('@elastic/ecs-winston-format');
const LogstashTransport = require('winston-logstash/winston3');
const {collectClient} = require('./logstash_client');

const JSON_LINES_PORT = 9666;

// Log through `logger` once the output client is connected, and return the
// one event that arrives for this run.
const receive = async (runId, createLogger, log) => {
  let logger;
  try {
    const [event] = await collectClient(9999, runId, 1, () => {
      logger = createLogger();
      log(logger);
    });
    return event;
  } finally {
    logger?.close();
  }
};

describe('Recipes', () => {
  it('json_lines codec: logged fields arrive as event fields', async () => {
    const runId = crypto.randomUUID();
    const event = await receive(runId, () => winston.createLogger({
      transports: [new LogstashTransport({host: 'localhost', port: JSON_LINES_PORT})],
    }), (logger) => logger.info(`json_lines ${runId}`, {orderId: 42, nested: {a: 1}}));

    expect(event).toEqual(expect.objectContaining({
      message: `json_lines ${runId}`,
      level: 'info',
      orderId: 42,
      nested: {a: 1},
    }));
    expect(event.tags).toContain('json_lines');
    expect(event.tags).not.toContain('_jsonparsefailure');
  });

  it('defaultMeta adds app and service fields to every entry', async () => {
    const runId = crypto.randomUUID();
    const event = await receive(runId, () => winston.createLogger({
      defaultMeta: {service: 'checkout', environment: 'test'},
      transports: [new LogstashTransport({host: 'localhost', port: JSON_LINES_PORT})],
    }), (logger) => logger.child({module: 'payments'})
      .info(`defaultMeta ${runId}`, {orderId: 42}));

    expect(event).toEqual(expect.objectContaining({
      message: `defaultMeta ${runId}`,
      service: 'checkout',
      environment: 'test',
      module: 'payments',
      orderId: 42,
    }));
  });

  it('defaultMeta also works with the default pipeline (json filter)', async () => {
    const runId = crypto.randomUUID();
    const event = await receive(runId, () => winston.createLogger({
      defaultMeta: {service: 'checkout'},
      transports: [new LogstashTransport({host: 'localhost', port: 9777})],
    }), (logger) => logger.info(`defaultMeta filter ${runId}`));

    expect(event).toEqual(expect.objectContaining({
      message: `defaultMeta filter ${runId}`,
      service: 'checkout',
    }));
  });

  it('ECS format: ECS fields arrive in Logstash', async () => {
    const runId = crypto.randomUUID();
    const before = Date.now();
    const event = await receive(runId, () => winston.createLogger({
      format: ecsFormat({serviceName: 'checkout'}),
      transports: [new LogstashTransport({host: 'localhost', port: JSON_LINES_PORT})],
    }), (logger) => logger.error(`ecs ${runId}`, {err: new Error('card declined')}));

    expect(event.message).toBe(`ecs ${runId}`);
    expect(event['log.level']).toBe('error');
    expect(event['ecs.version']).toEqual(expect.any(String));
    // A valid timestamp from the time of logging.
    const timestamp = Date.parse(event['@timestamp']);
    expect(timestamp).toBeGreaterThanOrEqual(before - 1000);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
    // Logstash may store dotted names flat or nested.
    const serviceName = event['service.name'] ?? event.service?.name;
    expect(serviceName).toBe('checkout');
    expect(event.error).toEqual(expect.objectContaining({
      type: 'Error',
      message: 'card declined',
      stack_trace: expect.stringContaining('card declined'),
    }));
  });
});
