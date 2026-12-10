/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

import type {GenericTextTransportOptions, GenericTransportOptions} from 'winston';
import type {TransportStreamOptions} from 'winston-transport';

export type LogEntry = [String, Function];
export type LogEntries = [LogEntry];

/** One Logstash endpoint in the `hosts` option. */
export interface LogstashHost {
  host: string;
  /** Default: the top-level `port` option (28777 when unset). */
  port?: number;
}

export interface ConnectionOptions {
  host?: string;
  port?: number;
  /**
   * Opt-in failover between several Logstash endpoints. When set, `host` is
   * ignored and the transport connects to the first entry; whenever a
   * connection attempt fails or an established connection is lost, the
   * next attempt goes to the next entry (wrapping around). Retries count
   * attempts across all entries. Default: unset — `host`/`port` only.
   */
  hosts?: LogstashHost[];
  /**
   * Idle socket timeout in ms. When set to a positive value, the socket
   * emits timeout (and the manager treats it like a connection error / retry).
   * Default: unset / 0 (disabled) — preserves historical behavior.
   */
  socket_timeout_ms?: number;
}


export interface ConnectionManagerOptions {
  max_connect_retries?: number;
  timeout_connect_retries?: number;
  retryStrategy?: RetryStrategy;
  /**
   * When true, only retry transient network errors (ECONNREFUSED, ETIMEDOUT, etc.)
   * and fail-fast on permanent TLS/certificate errors.
   * Default: false — retry all errors (historical behavior).
   */
  retry_transient_errors_only?: boolean;
  /**
   * Opt-in bounded queue. When set (a positive integer), each log entry is
   * acknowledged to winston as soon as it is queued, so an unreachable
   * Logstash no longer applies backpressure to the logger and its other
   * transports, and at most this many entries wait to be written; older or
   * newer ones are dropped according to `queue_overflow_policy`.
   * Default: unset — unbounded queue, entries acknowledged after the socket
   * write (historical behavior).
   */
  max_queue_size?: number;
  /**
   * Which entries to drop when the queue is full (only with max_queue_size).
   * Default: 'drop_oldest'.
   */
  queue_overflow_policy?: QueueOverflowPolicy;
  /**
   * Opt-in graceful shutdown. When set to a positive number of milliseconds,
   * close() (and, for Winston 3, ending the transport) first writes the
   * entries still queued, waiting at most this long, and then closes the
   * socket. Entries left at the deadline are reported with a 'close_timeout'
   * event. Like max_queue_size, it makes each entry acknowledged as soon as
   * it is queued. Default: unset or 0 — close() closes the socket at once
   * (historical behavior).
   */
  close_timeout_ms?: number;
  /**
   * Opt-in recovery after OFFLINE. When set to a positive number of
   * milliseconds, a transport that went OFFLINE (max retries reached, or a
   * non-retryable error) keeps trying to connect once per interval, without
   * emitting further events; when a connection succeeds it emits
   * 'connected', sends the entries that were queued before the outage and
   * leaves silent mode. Entries logged while silent stay dropped.
   * Default: unset or 0 — OFFLINE is final (historical behavior).
   */
  recovery_interval_ms?: number;
}

export type QueueOverflowPolicy = 'drop_oldest' | 'drop_newest';


/**
 * Retry strategy configuration for connection failures.
 * Choose between exponential backoff (recommended for production) or fixed delay.
 */
export type RetryStrategy = ExponentialBackoffStrategy | FixedDelayStrategy;

/**
 * Exponential backoff: start with a short delay, double it each time.
 * Good for production - quick recovery for transient issues, avoids
 * hammering the server when it's overloaded.
 */
export interface ExponentialBackoffStrategy {
  strategy: 'exponentialBackoff';
  /** How many times to retry before giving up. -1 for unlimited. */
  maxConnectRetries: number;
  /** Initial delay before first retry in ms. Default: 100 */
  initialDelayMs?: number;
  /** Maximum delay between retries in ms (caps exponential growth). */
  maxDelayBeforeRetryMs: number;
}

/**
 * Fixed delay: wait the same amount of time between each retry.
 * This is the legacy behavior.
 */
export interface FixedDelayStrategy {
  strategy: 'fixedDelay';
  /** How many times to retry before giving up. -1 for unlimited. */
  maxConnectRetries: number;
  /** How long to wait before each retry in ms. */
  delayBeforeRetryMs: number;
}

/**
 * Snapshot returned by the transport's getStats(). New fields may be added
 * in later versions; existing fields keep their meaning.
 */
export interface LogstashTransportStats {
  /**
   * Entries dropped because the queue was full (only with max_queue_size),
   * or too large for one datagram (only with protocol: 'udp').
   */
  dropped: number;
  /** True after 'connected' (TLS handshake done) until the connection fails or closes. */
  connected: boolean;
  /** Log entries not yet written to the socket (including one in flight). */
  queueLength: number;
  /** Connection attempts since the last successful connection. */
  retries: number;
  /**
   * True while the transport drops logs: after it went OFFLINE, or when it
   * was created with `silent: true`.
   */
  silent: boolean;
}

export interface SecureConnectionOptions extends ConnectionOptions {
  ssl_key?: string;
  ssl_cert?: string;
  ca?: string;
  ssl_passphrase?: string;
  rejectUnauthorized?: boolean;
  /**
   * Server name for SNI and for verifying the server certificate.
   * Set it when `host` differs from the name on the certificate, e.g. when
   * connecting by IP address, through a private address or a tunnel.
   * Default: unset, Node.js uses `host` (historical behavior).
   */
  servername?: string;
  /**
   * Client private key as PEM content (string or Buffer) instead of a file
   * path. Takes precedence over `ssl_key` when both are set.
   */
  ssl_key_content?: string | Buffer;
  /**
   * Client certificate as PEM content (string or Buffer) instead of a file
   * path. Takes precedence over `ssl_cert` when both are set.
   */
  ssl_cert_content?: string | Buffer;
  /**
   * CA certificate(s) as PEM content (string, Buffer or an array of them)
   * instead of a file path. Takes precedence over `ca` when both are set.
   */
  ca_content?: string | Buffer | Array<string | Buffer>;
}

export interface InstanceOptions extends ConnectionManagerOptions,
  SecureConnectionOptions {
  ssl_enable?: Boolean;
  /**
   * Opt-in UDP. 'udp' sends each entry as one datagram to a Logstash udp
   * input: no TLS (cannot be combined with ssl_enable), no delivery
   * guarantee, and entries larger than 65,507 bytes are dropped with a
   * 'dropped' event. Default: unset or 'tcp' (historical behavior).
   * Not case-sensitive; any other value warns and uses TCP. Typed to also
   * accept a plain string so configs that already carried a `protocol`
   * key keep compiling.
   */
  protocol?: 'tcp' | 'udp' | (string & {});
}

export interface LogstashOptions extends GenericTransportOptions,
  GenericTextTransportOptions, InstanceOptions {
  node_name?: string;
  meta?: Object;
}

export interface LogstashTransportOptions extends TransportStreamOptions, InstanceOptions {}

// Legacy export for backward compatibility
export interface LogstashTransportSSLOptions extends SecureConnectionOptions {}
