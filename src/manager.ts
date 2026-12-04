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
    this.connectionCallbacks.set(ConnectionEvents.Timeout, this.onConnectionError.bind(this));
    this.connectionCallbacks.set(ConnectionEvents.Drain, this.flush.bind(this));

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
  }

  private addEventListeners() {
    this.connection.once(ConnectionEvents.Connected, this.connectionCallbacks.get(ConnectionEvents.Connected)!);
    this.connection.once(ConnectionEvents.Closed, this.connectionCallbacks.get(ConnectionEvents.Closed)!);
    this.connection.once(ConnectionEvents.ClosedByServer, this.connectionCallbacks.get(ConnectionEvents.ClosedByServer)!);
    this.connection.once(ConnectionEvents.Error, this.connectionCallbacks.get(ConnectionEvents.Error)!);
    this.connection.once(ConnectionEvents.Timeout, this.connectionCallbacks.get(ConnectionEvents.Timeout)!);
    this.connection.on(ConnectionEvents.Drain, this.connectionCallbacks.get(ConnectionEvents.Drain)!);
  }

  private removeEventListeners() {
    this.connection.off(ConnectionEvents.Connected, this.connectionCallbacks.get(ConnectionEvents.Connected)!);
    this.connection.off(ConnectionEvents.Closed, this.connectionCallbacks.get(ConnectionEvents.Closed)!);
    this.connection.off(ConnectionEvents.ClosedByServer, this.connectionCallbacks.get(ConnectionEvents.ClosedByServer)!);
    this.connection.off(ConnectionEvents.Error, this.connectionCallbacks.get(ConnectionEvents.Error)!);
    this.connection.off(ConnectionEvents.Timeout, this.connectionCallbacks.get(ConnectionEvents.Timeout)!);
    this.connection.off(ConnectionEvents.Drain, this.connectionCallbacks.get(ConnectionEvents.Drain)!);
  }

  private onConnected() {
    this.isConnected = true;
    this.retries = 0;
    // Reset exponential backoff delay on successful connection
    if (this.retryStrategy.strategy === 'exponentialBackoff') {
      this.nextRetryDelayMs = this.retryStrategy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    }
    // Emit after resetting state so 'connected' listeners see current stats.
    this.emit('connected');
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
    if (this.isRetryableError(error)) {
      const {maxConnectRetries} = this.retryStrategy;
      return maxConnectRetries < 0 || this.retries < maxConnectRetries;
    }
    return false;
  }

  private onConnectionError(error: Error) {
    this.isConnected = false;
    if (this.shouldTryToReconnect(error)) {
      this.retry();
    } else {
      this.removeEventListeners();
      this.connection?.close();
      const offlineError = this.isRetryableError(error) ?
        new Error(MAX_RETRIES_OFFLINE_MESSAGE) :
        Object.assign(new Error(NON_RETRYABLE_OFFLINE_MESSAGE), {cause: error});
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

  close() {
    this.isConnected = false;
    this.emit('closing');
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = undefined;
    }
    this.flush();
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
      process.nextTick(() => this.flush());
    });

    // When write returns false, wait for Drain (and/or the write callback) before continuing.
    if (!canWriteMore) {
      return;
    }
  }
};
