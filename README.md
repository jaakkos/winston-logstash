# winston-logstash

[![Build Status](https://github.com/jaakkos/winston-logstash/actions/workflows/build-test.yaml/badge.svg)](https://github.com/jaakkos/winston-logstash/actions/workflows/build-test.yaml)
[![Integration tests with Logstash instance](https://github.com/jaakkos/winston-logstash/actions/workflows/integration-test.yaml/badge.svg?branch=main)](https://github.com/jaakkos/winston-logstash/actions/workflows/integration-test.yaml)
[![npm version](https://img.shields.io/npm/v/winston-logstash.svg)](https://www.npmjs.com/package/winston-logstash)
[![node](https://img.shields.io/node/v/winston-logstash.svg)](https://www.npmjs.com/package/winston-logstash)
[![Test Coverage](https://img.shields.io/badge/coverage-99%25-brightgreen.svg)](https://github.com/jaakkos/winston-logstash)

A [Logstash TCP][0] transport for [winston][1].

**Requirements:** Node.js >= 18

## Usage

### Winston 2.x

``` js
// See test cases from test-bench/winston-2x/test/smoke_test.js
const winston = require("winston");
const transports = require("winston-logstash");

const logger = new winston.Logger({
  transports: [
    new transports.Logstash({
      port: 28777,
      node_name: "my node name",
      host: "127.0.0.1",
    }),
  ],
});

logger.info("Hello world!");
```

### Winston 3.x

``` js
// See test cases from test-bench/winston-3x/test/smoke_test.js
const winston = require("winston");
const LogstashTransport = require("winston-logstash/winston3");

const logger = winston.createLogger({
  transports: [
    new LogstashTransport({
      port: 28777,
      host: "127.0.0.1",
    }),
  ],
});

logger.info("Hello world!");
```

`winston-logstash/winston3` (added after 2.3.0) is the same transport as `winston-logstash/lib/winston-logstash-latest`, which keeps working unchanged; on 2.3.0 and older, use the deep import. The package root (`require("winston-logstash")`) stays the Winston 2.x transport.

ES modules and TypeScript (`winston-logstash/winston3` comes with TypeScript types; the deep import stays untyped, as before):

``` js
// ES modules: Node.js needs the .js extension on package subpaths
import LogstashTransport from "winston-logstash/winston3.js";
```

``` ts
// TypeScript with esModuleInterop
import LogstashTransport from "winston-logstash/winston3";
// TypeScript with "module": "node16" or "nodenext", in an ES module file
import LogstashTransport from "winston-logstash/winston3.js";
// TypeScript without esModuleInterop
import LogstashTransport = require("winston-logstash/winston3");
```

### Logstash config

``` ruby
# See example from test-bench/logstash/logstash/pipeline/default.conf
input {
  # Each line the transport sends is one JSON event
  tcp { port => 28777 codec => json_lines }
}
output {
  stdout { codec => rubydebug }
}
```

An older setup with a `json { source => "message" }` filter still works; see [docs/recipes](docs/recipes.md#logstash-pipeline-use-the-json_lines-codec) for why `json_lines` is recommended.

### Recipes

[docs/recipes](docs/recipes.md) shows how to add app or service fields with Winston 3 (`defaultMeta`), send Elastic Common Schema (ECS) events, and shut down cleanly in containers and serverless functions.

## FAQ

### Error handling with the transport

While this is a relatively complex transport with an internal state and IO, I think the current solution is the yet best approach to network failure. Transport is transparent about the errors and lets the user decide what to do in the case of an error. Suppose the developer chooses not to address them, it fallback to a safe default, an exception that stops the process. I think this way; it's simple but not always easy.

You can check the test case from `test-bench` folder where is the test case per Winston's version. The simplest ways to write the error logic would be:

#### Winston 2.x

For Winston 2.x you have to add the error listener to the transport.

``` js
const logstashTransport =  new LogstashTransport({...});

logstashTransport.on('error', (error) => {
  // Make the decission in here
  throw new Error('Stop the press, logging not working');
});

```

#### Winston 3.x

For Winston 3.x you have to add the error listener to the logger. Remember that there might be also other errors which are not originated from LogstashTransport.

``` js
const logger = winston.createLogger({
      transports: [
        new LogstashTransport({
              ...
               max_connect_retries: -1
              ...
              })]});

logger.on('error', (error) => {
  // Make the decission in here
  throw new Error('Stop the press, logging not working');
});
```

### What configuration options are available?

See documentation from [docs/configuration](docs/configuration.md)

### How to keep the connection open while Logstash is restarting?

It's possible to set max_connect_retries to -1 (infinite) so the client keeps trying to connect to the Logstash. So when Logstash is restarted the retry logic will reconnect when it comes back online.

``` js
    const logger = winston.createLogger({
      transports: [
        new LogstashTransport({
              ...
               max_connect_retries: -1
              ...
              })]});
```

## Run Tests

```shell
  npm test
```

## Run integration tests with Logstash

```shell
# Start Logstash
cd test-bench/logstash
docker compose up -d

# Run Winston 2.x tests
cd ../winston-2x
npm install && npm test

# Run Winston 3.x tests
cd ../winston-3x
npm install && npm test

# Stop Logstash
cd ../logstash
docker compose down
```

## Inspiration

[winston-loggly][2]

## Author: [Jaakko Suutarla](https://github.com/jaakkos)

## License: MIT

See LICENSE for the full license text.

[0]: http://logstash.net/
[1]: https://github.com/flatiron/winston
[2]: https://github.com/indexzero/winston-loggly
