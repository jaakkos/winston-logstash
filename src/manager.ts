/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

import {type IConnection, ConnectionEvents} from './connection';
import {EventEmitter} from 'events';
import type {ConnectionManagerOptions, QueueOverflowPolicy, RetryStrategy} from './types';
import {isTransientConnectionError} from './retryable-error';

const DEFAULT_INITIAL_DELAY_MS = 100;
function noop() {}
// Largest delay setTimeout accepts (2^31 - 1 ms); larger values fire at once.
const MAX_TIMEOUT_MS = 2147483647;
// A recovered connection that fails within this long (or within
// recovery_interval_ms, if shorter) means the outage is still going on.
const RECOVERY_CONFIRM_MAX_MS = 5000;
const MAX_RETRIES_OFFLINE_MESSAGE =
  'Max retries reached, transport in silent mode, OFFLINE';
const NON_RETRYABLE_OFFLINE_MESSAGE =
  'Non-retryable connection error, transport in silent mode, OFFLINE';

export class Manager extends EventEmitter {
  private connection: IConnection;
  private logQueue: Array<[string, Function]>;
  private options: ConnectionManagerOptions;
  private retries: number = -1;
  private readonly retryStrategy: RetryStrategy;
  private nextRetryDelayMs: number = DEFAULT_INITIAL_DELAY_MS;
  private retryTimeout?: ReturnType<typeof setTimeout> = undefined;
  private isFlushing = false;
  // True between 'connected' and the next connection error, retry or close.
  // Tracked separately from readyToSend(), which is already true for a TLS
  // socket before its handshake has finished.
  private isConnected = false;
  // Bounded queue (opt-in via max_queue_size); undefined means unbounded.
  private readonly maxQueueSize?: number;
  private readonly overflowPolicy: QueueOverflowPolicy = 'drop_oldest';
  private droppedTotal = 0;
  private droppedSinceLastEvent = 0;
  // Graceful shutdown (opt-in via close_timeout_ms); 0 means close at once.
  private readonly closeTimeoutMs: number = 0;
  private drainState: 'open' | 'draining' | 'closed' = 'open';
  private drainCallbacks: Array<() => void> = [];
  private drainDeadline?: ReturnType<typeof setTimeout>;
  // Set when the transport went OFFLINE: nothing will be written any more,
  // unless recovery_interval_ms is set and a probe reconnects.
  private isOffline = false;
  // Recovery after OFFLINE (opt-in via recovery_interval_ms); 0 means never.
  private readonly recoveryIntervalMs: number = 0;
  private probeTimeout?: ReturnType<typeof setTimeout>;
  // A probe connected, but the connection has not yet stayed up for one
  // recovery interval. If it fails in that time (e.g. a TCP proxy that
  // accepts connections while Logstash itself is down), the outage goes on:
  // back to probing, without a new retry cycle or OFFLINE error.
  private isRecovering = false;
  private recoveryConfirmTimeout?: ReturnType<typeof setTimeout>;
  // Set by close(): no probe may start a connection after it.
  private isClosed = false;

  // With hosts: whether the next retry should move to the next endpoint
  // (not after an idle timeout of a working connection), and how many
  // endpoints in a row failed with a non-retryable error.
  private rotateOnRetry = true;
  private nonRetryableStreak = 0;
  // Why the last shouldTryToReconnect() said no, for the OFFLINE message.
  private stoppedByNonRetryable = false;

  private connectionCallbacks: Map<ConnectionEvents, (e:Error) => void> = new Map<ConnectionEvents, () => void>;

  constructor(options: ConnectionManagerOptions, connection: IConnection) {
    super();
    this.options = options;
    this.connection = connection;
    this.logQueue = [];

    this.connectionCallbacks.set(ConnectionEvents.Connected, this.onConnected.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Closed, this.onConnectionClosed.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.ClosedByServer, this.onConnectionError.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Error, this.onConnectionError.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Timeout, this.onConnectionTimeout.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Drain, this.flush.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Dropped, this.onEntryDropped.bind(this) as any);

    // Connection retry attributes
    this.retries = 0;

    // null counts as unset, like undefined (config loaders often write null)
    if (options?.max_queue_size != null) {
      const size = options.max_queue_size;
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 1) {
        throw new TypeError(`[winston-logstash] max_queue_size must be a positive integer, got ${String(size)}`);
      }
      this.maxQueueSize = size;
    }
    if (options?.queue_overflow_policy != null) {
      const policy = options.queue_overflow_policy;
      if (policy !== 'drop_oldest' && policy !== 'drop_newest') {
        throw new TypeError(
          `[winston-logstash] queue_overflow_policy must be 'drop_oldest' or 'drop_newest', got ${String(policy)}`);
      }
      this.overflowPolicy = policy;
      if (this.maxQueueSize === undefined) {
        console.warn('[winston-logstash] queue_overflow_policy has no effect without max_queue_size; ' +
          'the queue stays unbounded.');
      }
    }

    if (options?.close_timeout_ms != null) {
      const timeout = options.close_timeout_ms;
      if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0 || timeout > MAX_TIMEOUT_MS) {
        throw new TypeError(
          `[winston-logstash] close_timeout_ms must be a non-negative number of milliseconds up to ${MAX_TIMEOUT_MS}, ` +
          `got ${String(timeout)}`);
      }
      this.closeTimeoutMs = timeout;
    }

    if (options?.recovery_interval_ms != null) {
      const interval = options.recovery_interval_ms;
      if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 0 || interval > MAX_TIMEOUT_MS) {
        throw new TypeError(
          `[winston-logstash] recovery_interval_ms must be a non-negative number of milliseconds up to ` +
          `${MAX_TIMEOUT_MS}, got ${String(interval)}`);
      }
      this.recoveryIntervalMs = interval;
    }

    // Initialize retry strategy: explicit retryStrategy takes precedence,
    // otherwise use legacy options converted to fixedDelay (maintains backward compatibility)
    if (options?.retryStrategy) {
      this.retryStrategy = options.retryStrategy;
      // Set initial delay for exponential backoff
      if (this.retryStrategy.strategy === 'exponentialBackoff') {
        this.nextRetryDelayMs = this.retryStrategy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
      }
    } else {
      // Legacy behavior: fixed delay with provided or default values
      this.retryStrategy = {
        strategy: 'fixedDelay',
        maxConnectRetries: options?.max_connect_retries ?? 4,
        delayBeforeRetryMs: options?.timeout_connect_retries ?? 100,
      };
    }

    const endpoints = connection?.endpointCount?.() ?? 1;
    const {maxConnectRetries} = this.retryStrategy;
    if (endpoints > 1 && maxConnectRetries >= 0 && Math.max(1, maxConnectRetries) < endpoints) {
      const setting = options?.retryStrategy ? 'retryStrategy.maxConnectRetries' : 'max_connect_retries';
      console.warn(`[winston-logstash] hosts has ${endpoints} entries but ${setting} allows only ` +
        `${Math.max(1, maxConnectRetries)} connection attempts, so some entries are never tried before the ` +
        `transport goes OFFLINE. Set ${setting} to at least the number of entries, or -1.`);
    }
  }

  private addEventListeners() {
    this.connection.once(ConnectionEvents.Connected, this.connectionCallbacks.get(ConnectionEvents.Connected)!);
    this.connection.once(ConnectionEvents.Closed, this.connectionCallbacks.get(ConnectionEvents.Closed)!);
    this.connection.once(ConnectionEvents.ClosedByServer, this.connectionCallbacks.get(ConnectionEvents.ClosedByServer)!);
    this.connection.once(ConnectionEvents.Error, this.connectionCallbacks.get(ConnectionEvents.Error)!);
    this.connection.once(ConnectionEvents.Timeout, this.connectionCallbacks.get(ConnectionEvents.Timeout)!);
    this.connection.on(ConnectionEvents.Drain, this.connectionCallbacks.get(ConnectionEvents.Drain)!);
    this.connection.on(ConnectionEvents.Dropped, this.connectionCallbacks.get(ConnectionEvents.Dropped)!);
  }

  private removeEventListeners() {
    this.connection.off(ConnectionEvents.Connected, this.connectionCallbacks.get(ConnectionEvents.Connected)!);
    this.connection.off(ConnectionEvents.Closed, this.connectionCallbacks.get(ConnectionEvents.Closed)!);
    this.connection.off(ConnectionEvents.ClosedByServer, this.connectionCallbacks.get(ConnectionEvents.ClosedByServer)!);
    this.connection.off(ConnectionEvents.Error, this.connectionCallbacks.get(ConnectionEvents.Error)!);
    this.connection.off(ConnectionEvents.Timeout, this.connectionCallbacks.get(ConnectionEvents.Timeout)!);
    this.connection.off(ConnectionEvents.Drain, this.connectionCallbacks.get(ConnectionEvents.Drain)!);
    this.connection.off(ConnectionEvents.Dropped, this.connectionCallbacks.get(ConnectionEvents.Dropped)!);
  }

  /** UDP: an entry too large for one datagram was not sent. */
  private onEntryDropped(info: {reason: string; bytes: number}) {
    this.droppedTotal++;
    this.emit('dropped', {count: 1, reason: info.reason, bytes: info.bytes});
  }

  private onConnected() {
    this.isConnected = true;
    this.nonRetryableStreak = 0;
    if (this.isOffline) {
      // A recovery probe connected: the transport is back online.
      this.isOffline = false;
      this.isRecovering = true;
      this.recoveryConfirmTimeout = setTimeout(() => {
        this.recoveryConfirmTimeout = undefined;
        this.isRecovering = false;
      }, Math.min(this.recoveryIntervalMs, RECOVERY_CONFIRM_MAX_MS));
      this.recoveryConfirmTimeout.unref?.();
    }
    this.retries = 0;
    // Reset exponential backoff delay on successful connection
    if (this.retryStrategy.strategy === 'exponentialBackoff') {
      this.nextRetryDelayMs = this.retryStrategy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    }
    // Emit after resetting state so 'connected' listeners see current stats.
    if (this.connection.usesHosts?.()) {
      // With hosts: tell listeners which endpoint is in use.
      this.emit('connected', this.connection.endpoint?.());
    } else {
      this.emit('connected');
    }
    this.flush();
  }

  private onConnectionClosed(error: Error) {
    this.emit('closed');
    this.removeEventListeners();
  }

  private isRetryableError(error: Error) {
    // Default: retry all errors (historical behavior / original implementation).
    // Opt-in: only retry transient network errors; fail-fast on permanent TLS/cert failures.
    if (!this.options.retry_transient_errors_only) {
      return true;
    }
    return isTransientConnectionError(error);
  }

  private shouldTryToReconnect(error: Error) {
    this.stoppedByNonRetryable = false;
    if (this.isRetryableError(error)) {
      this.nonRetryableStreak = 0;
    } else {
      // With hosts, a permanent error (e.g. a certificate) on one endpoint
      // still lets the others be tried; OFFLINE once all of them failed so.
      this.nonRetryableStreak++;
      const endpoints = this.connection?.endpointCount?.() ?? 1;
      if (this.nonRetryableStreak >= endpoints) {
        this.stoppedByNonRetryable = true;
        return false;
      }
    }
    const {maxConnectRetries} = this.retryStrategy;
    return maxConnectRetries < 0 || this.retries < maxConnectRetries;
  }

  private onConnectionTimeout(error: Error) {
    // An idle timeout (socket_timeout_ms) of a working connection says
    // nothing about the endpoint: reconnect to the same one (with hosts).
    this.rotateOnRetry = !this.isConnected;
    // The connection was up and working: it confirms a recovery rather than
    // undoing it (with recovery_interval_ms).
    this.clearRecoveryConfirm();
    this.onConnectionError(error);
  }

  private onConnectionError(error: Error) {
    this.isConnected = false;
    if (this.isRecovering) {
      // The recovered connection failed right away: the outage goes on.
      this.clearRecoveryConfirm();
      this.isOffline = true;
      // A graceful close in progress has nothing left to wait for.
      process.nextTick(() => this.checkDrained());
      // Internal (not forwarded): the transports go back to silent mode.
      this.emit('offline');
    }
    if (this.isOffline) {
      // A recovery probe failed: try again later, silently. The OFFLINE
      // error was already emitted once for this outage.
      this.removeEventListeners();
      this.connection?.close();
      this.scheduleProbe();
      return;
    }
    if (this.shouldTryToReconnect(error)) {
      this.retry();
    } else {
      this.removeEventListeners();
      this.connection?.close();
      this.isOffline = true;
      // A graceful close in progress has nothing left to wait for.
      process.nextTick(() => this.checkDrained());
      const offlineError = !this.stoppedByNonRetryable ?
        new Error(MAX_RETRIES_OFFLINE_MESSAGE) :
        Object.assign(new Error(NON_RETRYABLE_OFFLINE_MESSAGE), {cause: error});
      if (!this.stoppedByNonRetryable && !this.isRetryableError(error)) {
        // With hosts, the retry limit can run out on a non-retryable error:
        // keep that error as the cause.
        Object.assign(offlineError, {cause: error});
      }
      // Scheduled before the error is emitted, so that close() from an
      // 'error' listener also cancels the probe.
      this.scheduleProbe();
      this.emit('error', offlineError);
    }
  }

  private retry() {
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
    }

    this.emit('retrying');
    this.removeEventListeners();

    const self = this;
    this.connection.once(ConnectionEvents.Closed, () => {
      self.removeEventListeners();
      // With hosts: the next attempt goes to the next endpoint.
      if (self.rotateOnRetry) {
        self.connection.nextEndpoint?.();
      }
      self.rotateOnRetry = true;

      // Calculate retry delay based on strategy
      let retryDelayMs: number;
      if (self.retryStrategy.strategy === 'exponentialBackoff') {
        retryDelayMs = self.nextRetryDelayMs;
        // Double the delay for next time, capped at max
        self.nextRetryDelayMs = Math.min(
          self.nextRetryDelayMs * 2,
          self.retryStrategy.maxDelayBeforeRetryMs,
        );
      } else {
        retryDelayMs = self.retryStrategy.delayBeforeRetryMs;
      }

      self.retryTimeout = setTimeout(() => {
        self.start();
      }, retryDelayMs);
    });
    this.connection.close();
  }

  /**
   * With recovery_interval_ms: one connection attempt after the interval.
   * A failed attempt schedules the next one (onConnectionError), so there is
   * never more than one probe socket at a time. The timer is unref'd: nothing
   * waits on it, so it must not keep an otherwise finished process alive.
   */
  private scheduleProbe() {
    if (this.recoveryIntervalMs <= 0 || this.isClosed || this.drainState !== 'open') {
      return;
    }
    if (this.probeTimeout) {
      clearTimeout(this.probeTimeout);
    }
    this.probeTimeout = setTimeout(() => {
      this.probeTimeout = undefined;
      if (this.isClosed || !this.isOffline) {
        return;
      }
      // With hosts: each probe tries the next endpoint.
      this.connection.nextEndpoint?.();
      this.start();
    }, this.recoveryIntervalMs);
    this.probeTimeout.unref?.();
  }

  private clearRecoveryConfirm() {
    this.isRecovering = false;
    if (this.recoveryConfirmTimeout) {
      clearTimeout(this.recoveryConfirmTimeout);
      this.recoveryConfirmTimeout = undefined;
    }
  }

  /**
   * Connection and queue state for the transports' getStats().
   */
  public getStats(): {connected: boolean; queueLength: number; retries: number; dropped: number} {
    return {
      connected: this.isConnected,
      queueLength: this.logQueue.length,
      retries: this.retries,
      dropped: this.droppedTotal,
    };
  }

  public setConnection(connection: IConnection): void {
    this.connection = connection;
  }

  start() {
    this.retries++;
    this.addEventListeners();
    this.connection.connect();
  }

  log(entry: string, callback: Function) {
    if (this.drainState === 'closed') {
      // After a graceful close has finished nothing will be written: don't
      // keep the entry, and don't leave its caller waiting.
      process.nextTick(callback);
      return;
    }
    if (this.maxQueueSize !== undefined && this.waitingCount() >= this.maxQueueSize) {
      // A dropped entry's callback runs asynchronously, like a written one's.
      if (this.overflowPolicy === 'drop_newest') {
        this.recordDropped();
        process.nextTick(callback);
        return;
      }
      // drop_oldest: never the head entry while its write is in flight
      const [, droppedCallback] = this.logQueue.splice(this.isFlushing ? 1 : 0, 1)[0];
      this.recordDropped();
      process.nextTick(droppedCallback);
    }
    this.logQueue.push([entry, callback]);
    process.nextTick(this.flush.bind(this));
  }

  /** Entries in the queue that are not currently being written. */
  private waitingCount(): number {
    return this.logQueue.length - (this.isFlushing ? 1 : 0);
  }

  /** Count a dropped entry; emit one 'dropped' event per tick. */
  private recordDropped() {
    this.droppedTotal++;
    if (this.droppedSinceLastEvent++ === 0) {
      process.nextTick(() => {
        const count = this.droppedSinceLastEvent;
        this.droppedSinceLastEvent = 0;
        this.emit('dropped', {count, reason: 'queue_full'});
      });
    }
  }

  /**
   * Close the connection. By default the socket is closed at once. With
   * close_timeout_ms, the queued entries are written first (reconnecting if
   * needed) for at most that long; `callback` runs once the socket is closed.
   * Safe to call more than once: later calls join the same close.
   */
  close(callback?: () => void) {
    if (this.closeTimeoutMs <= 0) {
      this.closeNow();
      if (callback) {
        process.nextTick(callback);
      }
      return;
    }

    if (callback) {
      this.drainCallbacks.push(callback);
    }
    if (this.drainState === 'closed') {
      process.nextTick(() => this.runDrainCallbacks());
      return;
    }
    if (this.drainState === 'draining') {
      return;
    }

    this.drainState = 'draining';
    this.drainDeadline = setTimeout(() => {
      this.drainDeadline = undefined;
      this.emit('close_timeout', {undelivered: this.logQueue.length});
      this.finishDrain();
    }, this.closeTimeoutMs);
    this.flush();
    process.nextTick(() => this.checkDrained());
  }

  /** During a graceful close: finish once nothing is left to write. */
  private checkDrained() {
    if (this.drainState !== 'draining') {
      return;
    }
    const drained = this.logQueue.length === 0 && !this.isFlushing;
    if (drained || this.isOffline) {
      this.finishDrain();
    }
  }

  private finishDrain() {
    if (this.drainState !== 'draining') {
      return;
    }
    this.drainState = 'closed';
    if (this.drainDeadline) {
      clearTimeout(this.drainDeadline);
      this.drainDeadline = undefined;
    }
    // Don't start another write on a socket that is about to be destroyed.
    this.closeNow(false);
    // Entries that were not written stay queued (getStats().queueLength
    // reports them), but their callbacks run now: nothing will write them,
    // and a caller still waiting (winston's write callback without
    // max_queue_size) must not hang.
    for (const queued of this.logQueue) {
      const callback = queued[1];
      queued[1] = noop;
      callback();
    }
    this.runDrainCallbacks();
  }

  private runDrainCallbacks() {
    for (const callback of this.drainCallbacks.splice(0)) {
      callback();
    }
  }

  private closeNow(flushFirst = true) {
    this.isConnected = false;
    this.isClosed = true;
    this.emit('closing');
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = undefined;
    }
    if (this.probeTimeout) {
      clearTimeout(this.probeTimeout);
      this.probeTimeout = undefined;
    }
    this.clearRecoveryConfirm();
    if (flushFirst) {
      this.flush();
    }
    this.removeEventListeners();
    this.connection?.close();
  }

  flush() {
    this.emit('flushing');
    if (this.isFlushing || !this.logQueue.length || !this.connection?.readyToSend()) {
      return;
    }

    const logEntry = this.logQueue[0];
    const [entry, callback] = logEntry;
    this.isFlushing = true;

    const canWriteMore = this.connection.send(entry + '\n', (error?: Error) => {
      this.isFlushing = false;
      if (error) {
        // Leave the entry at the front of the queue for a later flush/retry.
        return;
      }
      this.logQueue.shift();
      callback();
      if (this.drainState === 'draining') {
        this.checkDrained();
      }
      process.nextTick(() => this.flush());
    });

    // When write returns false, wait for Drain (and/or the write callback) before continuing.
    if (!canWriteMore) {
      return;
    }
  }
};
