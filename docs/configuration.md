## Configuration

### Automatic Formatting

The transport automatically handles the following formatting:

* **ANSI Color Stripping**: ANSI escape codes (from `winston.format.colorize()` etc.) are automatically removed before sending to Logstash.
* **Circular Reference Handling**: Circular object references are replaced with `"[Circular]"` to prevent JSON serialization errors.
* **Shared References**: Objects referenced multiple times are fully serialized at each location (no data loss).
* **BigInt Values**: BigInt values are sent as strings (`10n` becomes `"10"`) instead of throwing.
* **Error Objects in Metadata**: Error instances nested in metadata are sent with their `name`, `message`, `stack`, `cause` and own properties such as `code`, instead of an empty `{}`.
* **Unserializable Entries**: If an entry still can't be serialized (for example a `toJSON` that throws), the transport sends `level`, `message` and a `serialization_error` field instead of crashing the application.

### Connection Options

* `host`
  * The host location of the logstash server.
  * Default: `127.0.0.1`
* `port`
  * The host port to connect.
  * Default: `28777`
* `socket_timeout_ms`
  * Idle socket timeout in milliseconds. When set to a positive value, an idle socket emits a timeout and the transport retries the connection (same path as other connection errors).
  * Default: unset / `0` (disabled)
* `protocol`
  * `'udp'` to send each entry as a UDP datagram instead of over TCP. See [UDP](#udp).
  * Default: unset / `'tcp'`
* `hosts`
  * Several Logstash endpoints for failover, as an array of `{host, port}`. See [Multiple hosts (failover)](#multiple-hosts-failover).
  * Default: unset (only `host` and `port` are used)

#### Multiple hosts (failover)

Set `hosts` to give the transport more than one Logstash endpoint:

``` js
new LogstashTransport({
  hosts: [
    {host: 'logstash-1.internal', port: 28777},
    {host: 'logstash-2.internal', port: 28777},
    {host: 'logstash-3.internal'}, // uses the top-level port
  ],
  port: 28777,
  max_connect_retries: -1,
});
```

* When `hosts` is set, `host` is ignored. An entry without `port` uses the top-level `port` (default `28777`).
* With `recovery_interval_ms`, each recovery attempt after OFFLINE goes to the next entry.
* The transport connects to the first entry. Whenever a connection attempt fails, or an established connection is lost, the next attempt goes to the next entry, wrapping around to the first. It stays on an entry as long as the connection to it is up, and does not switch back to the first entry on its own. When Logstash (or a proxy in front of it) closes an established connection, the transport moves on to the next entry; an idle timeout (`socket_timeout_ms`) of a working connection reconnects to the same entry.
* This is failover, not load balancing: entries are written to one at a time.
* The retry options apply as usual, and `max_connect_retries` counts attempts across all entries. With the default of 4, each of two entries is tried twice before the transport goes OFFLINE; set it to at least the number of entries, or use `-1` or a `retryStrategy`. A warning is logged when it is lower than the number of entries. The retry delay does not restart when the transport moves to the next entry, so with `exponentialBackoff` each dead entry before a healthy one adds to the wait.
* With `retry_transient_errors_only`, a non-retryable error (for example a certificate error) on one entry moves on to the next entry; the transport goes OFFLINE once that many entries in a row failed with non-retryable errors.
* With `ssl_enable`, the same TLS options are used for every entry, and each entry's `host` is used for SNI and certificate verification unless `servername` is set.
* The `connected` event gets the entry in use, `{host, port}` (only when `hosts` is set).
* `null`, `''`, `false` and `[]` count as unset; a numeric string port such as `'5000'` is accepted. `host` is ignored when `hosts` is set, with a warning.
* Set `socket_timeout_ms` for timely failover past an entry whose address drops packets: otherwise the move to the next entry waits for the operating system's connect timeout (about 2 minutes on Linux). Invalid entries throw a `TypeError` when the transport is created: `hosts` must be a non-empty array, each `host` a non-empty string, each `port` an integer from 1 to 65535.

#### UDP

Set `protocol: 'udp'` to send to a Logstash [udp input](https://www.elastic.co/guide/en/logstash/current/plugins-inputs-udp.html):

``` js
new LogstashTransport({host: 'logstash', port: 28777, protocol: 'udp'});
```

``` ruby
input {
  udp { port => 28777 codec => json }
}
```

Only use it where losing entries is acceptable:

* Each entry is one datagram (one JSON object followed by a newline). Nothing confirms delivery: entries are lost without an error when Logstash is down, restarting, or too busy to read its receive buffer, or when the network drops them.
* No TLS: `protocol: 'udp'` together with `ssl_enable` throws a `TypeError`.
* An entry whose JSON line, trailing newline included, is larger than 65,507 bytes (the most one IPv4 datagram can carry; the same limit is used for IPv6), or one the operating system refuses as too large (`EMSGSIZE`; macOS allows 9,216 bytes by default), is not sent. The transport emits `dropped` with `{count: 1, reason: 'message_too_large', bytes}` and counts it in `getStats().dropped`. Logstash's udp input reads up to `buffer_size` bytes (65,536 by default) per datagram.
* `connected` is emitted once the host name is resolved, not when Logstash answers, so the transport cannot tell that Logstash is down. A host name that does not resolve is a connection error and goes through the usual retries and OFFLINE. When the Logstash host answers with ICMP "port unreachable", every entry sent before that answer arrives is lost (each send itself succeeds), and the transport reconnects after the usual retry delay, moving to the next `hosts` entry if set. Because the reconnect succeeds, the retry count starts again, so a host that is up while Logstash is not makes the transport emit `retrying` again and again rather than go OFFLINE. The exception is the confirm window after a `recovery_interval_ms` probe, where such an error counts as the outage continuing.
* The socket is IPv4 or IPv6 to match `host`'s address; a host name is resolved first, so a name with only an IPv6 address works.
* `socket_timeout_ms` does not apply. `hosts`, the queue, recovery and graceful shutdown options work as with TCP.
* The value is not case-sensitive and surrounding spaces are ignored. `'udp4'` and `'udp6'` count as `'udp'`. Any other value than `'tcp'` or `'udp'` logs a warning and uses TCP; `null`, `false` and `''` count as unset.

### Retry Options

* `max_connect_retries`
  * Max number of attempts to reconnect to logstash before going into silence.
  * `-1` means retry forever.
  * Default: `4`
* `timeout_connect_retries`
  * The number of ms between each retry for a reconnect to logstash.
  * Default: `100`
* `retry_transient_errors_only`
  * When `true`, only retry **transient** network errors and fail-fast on permanent TLS/certificate failures (transport goes silent immediately).
  * When `false` or unset (default), **all** connection errors are retried until `max_connect_retries` — this is the historical behavior and must stay the default for existing users.
  * Transient examples: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ESOCKETTIMEDOUT`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNABORTED`, and socket idle timeouts.
  * Permanent examples: `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `CERT_HAS_EXPIRED`, `ERR_TLS_CERT_ALTNAME_INVALID`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `SELF_SIGNED_CERT_IN_CHAIN`, and other `ERR_TLS_*` / `ERR_SSL_*` failures.
  * Unknown errors are still retried (safe default when the flag is on).
  * Default: `false`
* `retryStrategy`
  * Advanced retry configuration. If provided, takes precedence over `max_connect_retries` and `timeout_connect_retries`.
  * Two strategies are available:
    * **Fixed delay** (default behavior): retry with a constant delay between attempts.
      ```js
      retryStrategy: {
        strategy: 'fixedDelay',
        maxConnectRetries: 4,      // -1 for unlimited
        delayBeforeRetryMs: 100
      }
      ```
    * **Exponential backoff**: start with a short delay, double it each time (recommended for production).
      ```js
      retryStrategy: {
        strategy: 'exponentialBackoff',
        maxConnectRetries: -1,     // -1 for unlimited
        initialDelayMs: 100,       // optional, default 100
        maxDelayBeforeRetryMs: 120000  // cap delay at 2 minutes
      }
      ```
  * For production services, exponential backoff with unlimited retries is recommended to handle temporary outages gracefully.
* `recovery_interval_ms`
  * Keep trying to reconnect, once per this many milliseconds, after the transport went OFFLINE. See [Recovering after OFFLINE](#recovering-after-offline).
  * Default: unset / `0` (OFFLINE is final)

#### Recovering after OFFLINE

By default, once the transport runs out of retries (or, with `retry_transient_errors_only`, hits a non-retryable error) it emits the OFFLINE `error`, goes silent and stays that way until the process restarts. With the default 4 retries 100 ms apart, a Logstash restart of half a second is enough for that.

Set `recovery_interval_ms` to opt in to recovery:

* After the OFFLINE `error`, the transport makes one connection attempt every `recovery_interval_ms` milliseconds. Failed attempts emit nothing: no `retrying` and no further `error`. The OFFLINE `error` is still emitted exactly once per outage, so you can keep alerting on it.
* It probes after both causes of OFFLINE: running out of retries, and a non-retryable error (a certificate can be fixed or rotated without restarting the app).
* When an attempt succeeds, the transport emits `connected`, leaves silent mode (`getStats().silent` is `false` again) and goes back to the normal retry cycle, so a later outage again goes through `retrying`, the OFFLINE `error` and probing.
* If the recovered connection fails within `recovery_interval_ms` or 5 seconds, whichever is shorter, the outage is treated as still going on: the transport goes back to silent mode and probing, without `retrying` or another OFFLINE `error`. This happens behind a TCP proxy or load balancer that accepts connections while Logstash itself is down; each such probe still emits `connected` (with no event when it drops again), and entries written in that moment can be lost. To monitor the state, read `getStats().silent` and `getStats().connected` rather than relying on events alone. An idle timeout (`socket_timeout_ms`) in that window counts as a working connection.
* After that window, a lost connection goes through the normal retry cycle again.
* Entries that were still queued when the transport went OFFLINE are sent after it recovers, in order (`max_queue_size` bounds how many). Entries logged while the transport was silent are dropped, as without the option.
* Like `max_queue_size`, `recovery_interval_ms` makes each entry acknowledged as soon as it is queued (see [Queue and backpressure](#queue-and-backpressure)), so winston does not hold entries back in its own buffers during an outage and send them all after recovery.
* A `silent: true` that you set yourself (when creating the transport, or before the outage) is never cleared.
* Winston 3.x: recovery needs winston 3.2 or later, which adds a transport back to the logger after it emitted an error. With older 3.x versions the transport is closed on the OFFLINE error, as without the option. To stop the transport from an `error` listener, call `transport.close()` (or `logger.close()`): winston adds a transport back to its logger after an error, so `logger.remove(transport)` inside a listener on the transport itself does not stop it.
* `close()` (and, for Winston 3, `logger.close()`) stops probing. A graceful close (`close_timeout_ms`) while OFFLINE still returns at once.
* The timer between attempts does not keep the process alive, so an app that is otherwise done still exits while Logstash is down. An attempt that is already connecting can delay the exit until it fails. If Logstash's address drops packets instead of refusing connections, that takes as long as the operating system's connect timeout (about 2 minutes on Linux) unless `socket_timeout_ms` is set, and probes are that far apart.
* It must be a non-negative number up to 2147483647; other values throw a `TypeError` when the transport is created.

Rather than `max_connect_retries: -1`, use a finite `max_connect_retries` with `recovery_interval_ms`: the logger is not held up while Logstash is down, and the OFFLINE `error` still tells you about the outage. Add `max_queue_size` to keep the entries queued before the outage bounded.

##### Winston 3.x

``` js
const transport = new LogstashTransport({
  host: 'logstash',
  port: 28777,
  max_connect_retries: 4,
  recovery_interval_ms: 5000,
  max_queue_size: 1000,
});
const logger = winston.createLogger({transports: [transport]});

logger.on('error', (error) => console.error('Logstash OFFLINE, will keep trying', error.message));
transport.on('connected', () => console.info('Logstash connected'));
```

##### Winston 2.x

``` js
const transport = new transports.Logstash({
  host: 'logstash',
  port: 28777,
  max_connect_retries: 4,
  recovery_interval_ms: 5000,
});
const logger = new winston.Logger({transports: [transport]});

transport.on('error', (error) => console.error('Logstash OFFLINE, will keep trying', error.message));
transport.on('connected', () => console.info('Logstash connected'));
```

### SSL Options

* `ssl_enable`
  * Enable SSL/TLS transfer of logs to logstash.
  * Default: `false`
* `ssl_key`
  * Path location of client private key.
  * Only needed if SSL client authentication is required on logstash.
  * No default
* `ssl_cert`
  * Path location of client public certificate.
  * Only needed if SSL client authentication is required on logstash.
  * No default
* `ca`
  * Path location of certificate authority (CA) certificate.
  * **Required for self-signed certificates** - provide the CA that signed the server certificate.
  * If not provided, the system's trusted CAs are used for verification.
  * No default
* `ssl_key_content`, `ssl_cert_content`, `ca_content`
  * The same key, certificate and CA as PEM content (a string or Buffer) instead of a file path, e.g. when certificates come from environment variables or a secrets manager.
  * `ca_content` also accepts an array of PEM strings or Buffers for several CAs.
  * When both are set, the `*_content` option takes precedence over its file path option.
  * No default
* `ssl_passphrase`
  * Passphrase for the SSL key.
  * Only needed if the private key has a passphrase.
  * No default
* `rejectUnauthorized`
  * If true, the connection will reject any server certificate that is not authorized with the list of supplied CAs.
  * Default: `true`
* `servername`
  * Server name sent for SNI and used to verify the server certificate.
  * Set it when `host` is not the name on the certificate, for example when connecting by IP address, through a private network address or an SSH tunnel.
  * Must be a host name, not an IP address.
  * Default: unset (Node.js uses `host`)

#### Certificates from Environment Variables

```js
{
  ssl_enable: true,
  ca_content: process.env.LOGSTASH_CA_PEM,
  ssl_key_content: process.env.LOGSTASH_CLIENT_KEY_PEM,   // only for client authentication
  ssl_cert_content: process.env.LOGSTASH_CLIENT_CERT_PEM, // only for client authentication
}
```

#### SSL with Self-Signed Certificates

If your Logstash server uses a self-signed certificate, you have two options:

1. **Recommended:** Provide the CA certificate that signed the server certificate:
   ```js
   {
     ssl_enable: true,
     ca: '/path/to/ca.cert'
   }
   ```

2. **Not recommended for production:** Disable certificate verification:
   ```js
   {
     ssl_enable: true,
     rejectUnauthorized: false  // Security risk - disables verification
   }
   ```

### Queue and backpressure

By default the queue is unbounded and a log call is acknowledged to winston only after its entry is written to the socket. While Logstash is unreachable, the entries wait in memory, and with Winston 3 the logger stops passing logs to its other transports (console, file) once 16 entries are pending.

Set `max_queue_size` to opt in to a bounded queue:

* `max_queue_size`: a positive integer. Each entry is acknowledged as soon as it is queued, so winston and its other transports keep flowing while Logstash is down, and at most this many entries wait to be written (plus the one whose write is in flight, so `getStats().queueLength` can be `max_queue_size + 1`). Unset or `null` by default (unbounded, historical behavior).
* `queue_overflow_policy`: which entries to drop when the queue is full. `'drop_oldest'` (default) removes the oldest waiting entry to make room; `'drop_newest'` discards the new entry. The entry whose write is in flight is never dropped.

Invalid values throw a `TypeError` when the transport is created. `queue_overflow_policy` without `max_queue_size` has no effect and logs a warning.

Things to know:

* `close_timeout_ms` (see [Graceful shutdown](#graceful-shutdown)) and `recovery_interval_ms` (see [Recovering after OFFLINE](#recovering-after-offline)) also turn on acknowledge-on-enqueue; without `max_queue_size` the queue is then unbounded.
* Acknowledged no longer means delivered. Winston's `finish` event and log callbacks fire once entries are queued, not written. An entry dropped because the queue was full is lost; listen to `dropped` and read `getStats().dropped` to see how many.
* By default `close()` does not wait for the queue: entries still waiting when the transport is closed or the process exits are lost. Set `close_timeout_ms` to write them first (see [Graceful shutdown](#graceful-shutdown)).
* Memory is bounded by `max_queue_size` (plus one) times the size of your entries.
* Entries are written in the order they were logged.

``` js
const transport = new LogstashTransport({
  host: 'logstash',
  port: 28777,
  max_connect_retries: -1,
  max_queue_size: 10000,
});
transport.on('dropped', ({count}) => console.warn(`Logstash queue full, dropped ${count} entries`));
```

### Graceful shutdown

By default `close()` closes the socket at once, and entries that are still queued are not sent. With Winston 3, `logger.end()` can also lose entries this way, and with more than 16 pending entries it can fail with `write after end`.

For a SIGTERM handler in containers and serverless functions, see the [shutdown recipe](recipes.md#shut-down-cleanly-in-containers-and-serverless).

Set `close_timeout_ms` to opt in to a graceful shutdown:

* `close_timeout_ms`: the longest time, in milliseconds, that closing waits for the queued entries to be written. Unset or `0` by default (close at once, historical behavior). It must be a non-negative number up to 2147483647; other values throw a `TypeError` when the transport is created.
* While closing, the transport keeps writing the queue and, if the connection is down, keeps reconnecting with its usual retry settings. When everything is written it closes the socket. If the transport is already OFFLINE (silent mode), it closes at once.
* At the deadline it stops: it closes the socket, stops retrying and emits `close_timeout` with `{undelivered}`, the number of entries that were not written.
* If the transport goes OFFLINE while closing (it runs out of retries), it stops at once without `close_timeout`; the OFFLINE `error` has already been emitted.
* Either way, entries that were not written are not sent later, and `getStats().queueLength` keeps their count.
* With Winston 3, ending the transport (`logger.end()`) waits the same way, so its `finish` event means everything was written, or closing gave up. `close_timeout` is emitted before `finish`.
* Calling `close()` more than once is safe. Entries logged after the close has finished are discarded.

Like `max_queue_size`, `close_timeout_ms` makes each entry acknowledged as soon as it is queued (see [Queue and backpressure](#queue-and-backpressure)). Otherwise winston would hold entries back in its own buffers, where closing could neither write nor count them, and a burst right before `logger.end()` could fail with `write after end`. Set `max_queue_size` too, so memory stays bounded while Logstash is unreachable.

#### Winston 3.x

``` js
const transport = new LogstashTransport({
  host: 'logstash',
  port: 28777,
  max_connect_retries: -1,
  max_queue_size: 10000,
  close_timeout_ms: 5000,
});
const logger = winston.createLogger({transports: [transport]});

transport.on('close_timeout', ({undelivered}) => console.warn(`${undelivered} log entries were not sent`));

process.on('SIGTERM', () => {
  transport.once('finish', () => process.exit(0));
  logger.end();
});
```

#### Winston 2.x

``` js
const transport = new transports.Logstash({host: 'logstash', port: 28777, close_timeout_ms: 5000});
const logger = new winston.Logger({transports: [transport]});

process.on('SIGTERM', () => {
  logger.close(); // returns at once; the socket stays open until the queue is written or 5 s pass
});
```

`logger.close()` stays synchronous. Keep the process alive until the queue is written: Node exits on its own once the socket is closed, as long as nothing else keeps it running. Do not call `process.exit()` right after `close()`.

### Winston 2.x Specific Options

These options are only applicable when using Winston 2.x:

* `node_name`
  * The name of the node/application.
  * Default: `process.title`
* `meta`
  * Default metadata to include with every log entry.
  * No default
* `label`
  * Label for the transport.
  * Default: value of `node_name`

### Events and stats

Both transports emit connection lifecycle events and expose a `getStats()` snapshot, so you can monitor the connection to Logstash.

Events (emitted on the transport, asynchronously on the next tick):

* `connected`: the socket to Logstash is open. Emitted on the first connection, after every reconnect, and when the transport recovers after OFFLINE (with `recovery_interval_ms`). With `hosts`, the listener gets the entry in use, `{host, port}`.
* `retrying`: the connection failed or was closed by Logstash, and the transport will try again.
* `error`: unchanged. Emitted once when the transport goes OFFLINE (silent mode). With `recovery_interval_ms`, once per outage.
* `close_timeout`: a graceful close (with `close_timeout_ms`) reached its deadline. The listener gets `{undelivered}`, the number of entries that were not written. See [Graceful shutdown](#graceful-shutdown).
* `dropped`: entries were dropped because the bounded queue was full (only with `max_queue_size`, see [Queue and backpressure](#queue-and-backpressure)). The listener gets `{count, reason: 'queue_full'}`, at most once per tick. With `protocol: 'udp'`, also `{count: 1, reason: 'message_too_large', bytes}` for an entry too large for one datagram (see [UDP](#udp)).

`getStats()` returns a new object on each call. Fields may be added in later versions.

* `connected`: `true` from the `connected` event (after the TLS handshake, when SSL is enabled) until the connection fails or is closed.
* `queueLength`: log entries not yet written to the socket, including one whose write is in flight.
* `retries`: connection attempts since the last successful connection. It is `0` on the first `retrying` after an established connection drops, and counts up from there.
* `dropped`: entries dropped because the bounded queue was full, or (with `protocol: 'udp'`) too large for one datagram. Always `0` without `max_queue_size` or UDP.
* `silent`: `true` while the transport drops logs: after it went OFFLINE (until it recovers, with `recovery_interval_ms`), or when it was created with `silent: true`.

#### Winston 3.x

``` js
const transport = new LogstashTransport({host: 'logstash', port: 28777, max_connect_retries: -1});
const logger = winston.createLogger({transports: [transport]});

transport.on('retrying', () => {
  const {queueLength} = transport.getStats();
  console.warn(`Logstash unreachable, retrying; ${queueLength} entries waiting`);
});
transport.on('connected', () => console.info('Logstash connected'));
```

#### Winston 2.x

``` js
const transport = new transports.Logstash({host: 'logstash', port: 28777, max_connect_retries: -1});
const logger = new winston.Logger({transports: [transport]});

transport.on('retrying', () => console.warn('Logstash unreachable', transport.getStats()));
```

