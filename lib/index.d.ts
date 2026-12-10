declare module "types" {
    import { GenericTextTransportOptions, GenericTransportOptions } from 'winston';
    import { TransportStreamOptions } from 'winston-transport';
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
    export interface InstanceOptions extends ConnectionManagerOptions, SecureConnectionOptions {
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
    export interface LogstashOptions extends GenericTransportOptions, GenericTextTransportOptions, InstanceOptions {
        node_name?: string;
        meta?: Object;
    }
    export interface LogstashTransportOptions extends TransportStreamOptions, InstanceOptions {
    }
    export interface LogstashTransportSSLOptions extends SecureConnectionOptions {
    }
}
declare module "connection" {
    import { Socket } from 'net';
    import tls from 'tls';
    import { ConnectionOptions, InstanceOptions, SecureConnectionOptions } from "types";
    import { EventEmitter } from 'events';
    export enum ConnectionActions {
        Initializing = "Initializing",
        Connecting = "Connecting",
        Closing = "Closing",
        Tranferring = "Transferring",
        HandlingError = "HandlingError"
    }
    export enum ConnectionEvents {
        Connected = "connection:connected",
        Closed = "connection:closed",
        ClosedByServer = "connection:closed:by-server",
        Error = "connection:error",
        Timeout = "connection:timeout",
        Drain = "connection:drain",
        /** UDP only: an entry too large for one datagram was not sent. */
        Dropped = "connection:dropped"
    }
    export interface IConnection extends EventEmitter {
        connect(): void;
        close(): void;
        send(message: string, callback: Function): boolean;
        readyToSend(): boolean;
        /** With `hosts`: the endpoint the next connect() uses. */
        endpoint?(): {
            host: string;
            port: number;
        };
        /** With `hosts`: move to the next endpoint; false when there is only one. */
        nextEndpoint?(): boolean;
        /** True when the `hosts` option is set. */
        usesHosts?(): boolean;
        /** The number of endpoints (1 without `hosts`). */
        endpointCount?(): number;
    }
    /**
     * The endpoints from the `hosts` option, or undefined when it is not set
     * (null, '', false and [] count as unset, as config loaders often write them).
     * Entries without a port use the top-level `port`.
     */
    export function parseHosts(options?: ConnectionOptions): Array<{
        host: string;
        port: number;
    }> | undefined;
    export abstract class Connection extends EventEmitter implements IConnection {
        protected socket: Socket | undefined;
        protected host: string;
        protected port: number;
        protected action: ConnectionActions;
        protected socketTimeoutMs: number;
        private readonly endpoints?;
        private endpointIndex;
        constructor(options: ConnectionOptions);
        endpoint(): {
            host: string;
            port: number;
        };
        usesHosts(): boolean;
        endpointCount(): number;
        nextEndpoint(): boolean;
        private socketOnError;
        private socketOnTimeout;
        protected socketOnConnect(): void;
        private socketOnDrain;
        private socketOnClose;
        protected addEventListeners(socket: Socket): void;
        close(): void;
        send(message: string, writeCallback: (error?: Error) => void): boolean;
        readyToSend(): boolean;
        connect(): void;
    }
    export class PlainConnection extends Connection {
        connect(): void;
    }
    export class SecureConnection extends Connection {
        private secureContextOptions;
        constructor(options: SecureConnectionOptions);
        static createSecureContextOptions(options: SecureConnectionOptions): tls.ConnectionOptions;
        connect(): void;
    }
    /**
     * Largest UDP payload over IPv4 (65,535 - 8 byte UDP - 20 byte IP header).
     * Also used for IPv6 (which allows 65,527) so the limit does not depend on
     * how the host name resolves.
     */
    export const MAX_UDP_PAYLOAD_BYTES = 65507;
    /**
     * Opt-in UDP transport (protocol: 'udp'). Each entry is one datagram. There
     * is no TLS and no delivery guarantee: Logstash being down or a full
     * receive buffer loses entries without an error.
     */
    export class UdpConnection extends Connection {
        private udpSocket;
        private connected;
        private onSocketError;
        /** Bumped by connect() and close(), so a stale DNS answer is ignored. */
        private attempt;
        connect(): void;
        private open;
        close(): void;
        send(message: string, writeCallback: (error?: Error) => void): boolean;
        readyToSend(): boolean;
    }
    /**
     * The connection for the transport options: TCP (default), TLS with
     * ssl_enable, or UDP with protocol: 'udp'.
     */
    export function createConnection(options: InstanceOptions): IConnection;
}
declare module "retryable-error" {
    export function isPermanentConnectionError(error: unknown): boolean;
    /**
     * Whether a connection error should be retried when retry_transient_errors_only is enabled.
     * Permanent TLS/cert failures return false; known transient and unknown errors return true.
     */
    export function isTransientConnectionError(error: unknown): boolean;
}
declare module "manager" {
    import { IConnection } from "connection";
    import { EventEmitter } from 'events';
    import { ConnectionManagerOptions } from "types";
    export class Manager extends EventEmitter {
        private connection;
        private logQueue;
        private options;
        private retries;
        private readonly retryStrategy;
        private nextRetryDelayMs;
        private retryTimeout?;
        private isFlushing;
        private isConnected;
        private readonly maxQueueSize?;
        private readonly overflowPolicy;
        private droppedTotal;
        private droppedSinceLastEvent;
        private readonly closeTimeoutMs;
        private drainState;
        private drainCallbacks;
        private drainDeadline?;
        private isOffline;
        private readonly recoveryIntervalMs;
        private probeTimeout?;
        private isRecovering;
        private recoveryConfirmTimeout?;
        private isClosed;
        private rotateOnRetry;
        private nonRetryableStreak;
        private stoppedByNonRetryable;
        private connectionCallbacks;
        constructor(options: ConnectionManagerOptions, connection: IConnection);
        private addEventListeners;
        private removeEventListeners;
        /** UDP: an entry too large for one datagram was not sent. */
        private onEntryDropped;
        private onConnected;
        private onConnectionClosed;
        private isRetryableError;
        private shouldTryToReconnect;
        private onConnectionTimeout;
        private onConnectionError;
        private retry;
        /**
         * With recovery_interval_ms: one connection attempt after the interval.
         * A failed attempt schedules the next one (onConnectionError), so there is
         * never more than one probe socket at a time. The timer is unref'd: nothing
         * waits on it, so it must not keep an otherwise finished process alive.
         */
        private scheduleProbe;
        private clearRecoveryConfirm;
        /**
         * Connection and queue state for the transports' getStats().
         */
        getStats(): {
            connected: boolean;
            queueLength: number;
            retries: number;
            dropped: number;
        };
        setConnection(connection: IConnection): void;
        start(): void;
        log(entry: string, callback: Function): void;
        /** Entries in the queue that are not currently being written. */
        private waitingCount;
        /** Count a dropped entry; emit one 'dropped' event per tick. */
        private recordDropped;
        /**
         * Close the connection. By default the socket is closed at once. With
         * close_timeout_ms, the queued entries are written first (reconnecting if
         * needed) for at most that long; `callback` runs once the socket is closed.
         * Safe to call more than once: later calls join the same close.
         */
        close(callback?: () => void): void;
        /** During a graceful close: finish once nothing is left to write. */
        private checkDrained;
        private finishDrain;
        private runDrainCallbacks;
        private closeNow;
        flush(): void;
    }
}
declare module "winston-logstash-latest" {
    import Transport from 'winston-transport';
    import { LogstashTransportOptions, LogstashTransportStats } from "types";
    class LogstashTransport extends Transport {
        private manager;
        private connection;
        private readonly acknowledgeOnEnqueue;
        private silencedByOffline;
        private emittingOfflineError;
        private skipNextClose;
        private skipCandidate?;
        private skippedFor?;
        private readonly onSkippedLoggerClosed;
        private repiped;
        name: string;
        constructor(options: LogstashTransportOptions);
        /**
         * The OFFLINE 'error' makes Node's pipe() unpipe the transport from the
         * logger, and winston-transport closes a transport when its logger
         * unpipes it, which would stop recovery for good. winston then adds the
         * transport back (winstonjs/winston#1364), but winston-transport only
         * closes on the first unpipe. So with recovery_interval_ms: skip the close
         * caused by the OFFLINE error, and close when that logger later unpipes
         * the transport (logger.remove(), logger.close(), logger.end()) or emits
         * 'close' (logger.close() while the transport is not piped back yet).
         */
        private keepOpenAcrossOfflineUnpipe;
        /** The logger the close was skipped for is done with the transport. */
        private closeForSkippedLogger;
        onError(error: Error): void;
        private onOfflineAgain;
        private onConnected;
        log(info: any, callback: Function): any;
        /**
         * A snapshot of the connection and queue state. Returns a new object on
         * each call.
         */
        getStats(): LogstashTransportStats;
        close(): void;
    }
    export = LogstashTransport;
}
declare module "winston-logstash" {
    import { Transport } from 'winston';
    import { LogstashOptions, LogstashTransportStats } from "types";
    export class Logstash extends Transport {
        private node_name;
        private json;
        private label;
        private meta_defaults;
        private manager;
        private connection;
        private readonly acknowledgeOnEnqueue;
        private silencedByOffline;
        constructor(options: LogstashOptions);
        log(level: any, msg: string, meta: Object, callback: Function): any;
        onError(error: Error): void;
        private onOfflineAgain;
        private onConnected;
        /**
         * A snapshot of the connection and queue state. Returns a new object on
         * each call.
         */
        getStats(): LogstashTransportStats;
        close(): void;
        private defaultTransform;
    }
}
