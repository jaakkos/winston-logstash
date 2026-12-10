## Recipes

Common setups, mostly for Winston 3.x. Each recipe is covered by a test (see the file named under it), so the code here runs as shown.

* [Logstash pipeline: use the json_lines codec](#logstash-pipeline-use-the-json_lines-codec)
* [Add app name, service or environment fields](#add-app-name-service-or-environment-fields)
* [Elastic Common Schema (ECS)](#elastic-common-schema-ecs)
* [Shut down cleanly in containers and serverless](#shut-down-cleanly-in-containers-and-serverless)

### Logstash pipeline: use the json_lines codec

The transport writes one JSON object per line. Logstash's `json_lines` codec reads exactly that, so each field you log becomes an event field without a `json` filter:

``` ruby
input {
  tcp {
    port => 28777
    codec => json_lines
  }
}
output {
  stdout { codec => rubydebug }
}
```

An older setup, which still works, reads lines with the default codec and parses `message` with a filter:

``` ruby
input { tcp { port => 28777 } }
filter { json { source => "message" } }
```

With `json_lines` the JSON is parsed once, in the input, so there is no intermediate `message` string and no filter stage to keep in sync with the input. (In both setups a line that is not valid JSON ends up in `message`, tagged `_jsonparsefailure`.)

Tests: `test-bench/winston-{2x,3x}/test/recipes_test.js` (the test-bench Logstash listens with `json_lines` on port 9666).

### Add app name, service or environment fields

The transport sends every field of the winston log entry. In Winston 3, use the logger's `defaultMeta` to add fields to every entry. (`node_name`, `label` and `meta` are Winston 2.x transport options; the Winston 3.x transport ignores them.)

``` js
const winston = require('winston');
const LogstashTransport = require('winston-logstash/winston3');

const logger = winston.createLogger({
  defaultMeta: {service: 'checkout', environment: process.env.NODE_ENV},
  transports: [new LogstashTransport({host: 'logstash', port: 28777})],
});

logger.info('order placed', {orderId: 42});
// Logstash receives: {"service":"checkout","environment":"production","orderId":42,"level":"info","message":"order placed"}
```

For fields of one part of the app, use a child logger: `logger.child({module: 'payments'})`.

Tests: `test-bench/winston-3x/test/recipes_test.js`.

### Elastic Common Schema (ECS)

To send ECS-formatted events, for example for Kibana's Logs app, use the logger format from [`@elastic/ecs-winston-format`](https://www.npmjs.com/package/@elastic/ecs-winston-format). The transport sends the fields that the format puts on the entry:

``` js
const winston = require('winston');
const {ecsFormat} = require('@elastic/ecs-winston-format');
const LogstashTransport = require('winston-logstash/winston3');

const logger = winston.createLogger({
  format: ecsFormat({serviceName: 'checkout'}),
  transports: [new LogstashTransport({host: 'logstash', port: 28777})],
});

logger.error('payment failed', {err: new Error('card declined')});
// Logstash receives "@timestamp", "log.level", "ecs.version",
// "service.name" and "error" {"type", "message", "stack_trace"} fields.
```

The transport sends the fields of the log entry, not the string that `ecsFormat` renders, so winston's own `level` field arrives too, next to `log.level`. If your index template is strict ECS, drop it in Logstash with `mutate { remove_field => ["level"] }`.

Use the `json_lines` codec above, so the ECS fields arrive as they were sent.

Tests: `test-bench/winston-3x/test/recipes_test.js`.

### Shut down cleanly in containers and serverless

When a container is stopped (SIGTERM) or a serverless function finishes, entries still queued in the transport are lost unless the logger is ended first. Set `close_timeout_ms` (see [Graceful shutdown](configuration.md#graceful-shutdown)), end the logger, and exit once it has finished:

``` js
const transport = new LogstashTransport({
  host: 'logstash',
  port: 28777,
  max_queue_size: 10000,
  close_timeout_ms: 5000,
});
const logger = winston.createLogger({transports: [transport]});
// Without a listener, the transport's 'error' (e.g. OFFLINE when Logstash
// stays unreachable) is thrown and crashes the process.
logger.on('error', (error) => console.error('logging error:', error.message));

process.once('SIGTERM', () => {
  logger.info('shutting down');
  // The transport's 'finish' comes once its queue is written, or after
  // close_timeout_ms. (The logger's own 'finish' can come earlier.)
  transport.once('finish', () => process.exit(0));
  logger.end();
});
```

Keep the container's stop grace period (Docker's default is 10 seconds) longer than `close_timeout_ms`.

In a serverless function the runtime can freeze the process as soon as the handler returns, and it reuses the process for the next invocation. An ended logger can't log again, so create the logger and transport inside the handler, and end it before returning:

``` js
exports.handler = async (event) => {
  const transport = new LogstashTransport({host: 'logstash', port: 28777, max_queue_size: 1000, close_timeout_ms: 2000});
  const logger = winston.createLogger({transports: [transport]});
  logger.on('error', (error) => console.error('logging error:', error.message));
  try {
    logger.info('handling event', {id: event.id});
    // ... the function's work ...
  } finally {
    await new Promise((resolve) => {
      transport.once('finish', resolve);
      logger.end();
    });
  }
};
```

With Winston 2.x, call `logger.close()` on SIGTERM, as in [Graceful shutdown](configuration.md#graceful-shutdown): it returns at once and the socket stays open until the queue is written or `close_timeout_ms` passes. Don't call `process.exit()` right after `close()`. Node exits on its own once the socket is closed, as long as nothing else keeps it running: in a server, also close the server and other handles in the SIGTERM handler, or the process waits until the container is killed.

Tests: `src/recipes.test.ts` (SIGTERM and the serverless handler, Winston 3.x) and `src/shutdown-transport.test.ts` (Winston 2.x `close()`).
