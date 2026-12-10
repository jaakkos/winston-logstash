/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

import Transport from 'winston-transport';
import {Manager} from './manager';
import {FORWARDED_MANAGER_EVENTS} from './events';
import type {LogstashTransportOptions, LogstashTransportStats} from './types';
import {type IConnection, PlainConnection, SecureConnection} from './connection';
import {safeStringify} from './serialize';

/**
 * Serialize a log entry without ever throwing: a value that can't be
 * serialized (e.g. a throwing toJSON or getter) must not crash the
 * application from inside the stream write.
 */
function serializeEntry(info: any): string {
  try {
    return safeStringify(info);
  } catch (error) {
    return safeStringify({
      level: info?.level,
      message: typeof info?.message === 'string' ? info.message : String(info?.message),
      serialization_error: (error as Error)?.message ?? String(error),
    });
  }
}

function noop() {}

//
// Inherit from `winston-transport` so you can take advantage
// of the base functionality and `.exceptions.handle()`.
//
class LogstashTransport extends Transport {
  private manager: Manager;
  private connection: IConnection;
  private readonly acknowledgeOnEnqueue: boolean;
  // True while silent mode is on because the transport went OFFLINE (a
  // user's own silent: true is never cleared).
  private silencedByOffline = false;
  // Keeping the transport open across the OFFLINE error (recovery_interval_ms),
  // see keepOpenAcrossOfflineUnpipe().
  private emittingOfflineError = false;
  private skipNextClose = false;
  private skipCandidate?: any;
  // The logger whose OFFLINE unpipe did not close the transport.
  private skippedFor?: any;
  private readonly onSkippedLoggerClosed = () => this.closeForSkippedLogger();
  private repiped = false;
  public name: string;
  constructor(options: LogstashTransportOptions) {
    super(options);

    this.name = 'logstash';

    this.connection = options.ssl_enable ? new SecureConnection(options) : new PlainConnection(options);
    this.manager = new Manager(options, this.connection);
    const closeTimeoutMs = options.close_timeout_ms ?? 0;
    const recoveryIntervalMs = options.recovery_interval_ms ?? 0;
    // Opt-in (max_queue_size, close_timeout_ms or recovery_interval_ms):
    // acknowledge entries when queued, not when written. A graceful close
    // needs this: otherwise winston's backpressure keeps entries in its own
    // buffers, where the drain can neither write nor count them. Recovery
    // needs it so that entries logged while OFFLINE are dropped, not held
    // in those buffers (growing without bound) and sent after recovery.
    this.acknowledgeOnEnqueue = options.max_queue_size != null || closeTimeoutMs > 0 || recoveryIntervalMs > 0;
    // Opt-in (close_timeout_ms): ending the transport waits until the queue
    // is written or closing gives up, so 'finish' means written or given up.
    // Assigned only when opted in, so the default stream lifecycle is
    // untouched.
    if (closeTimeoutMs > 0) {
      (this as any)._final = (callback: (error?: Error | null) => void) => {
        // A tick later, so the forwarded 'close_timeout' comes before 'finish'.
        this.manager.close(() => process.nextTick(callback));
      };
    }
    this.manager.on('error', this.onError.bind(this));
    // With recovery_interval_ms: a recovered connection failed at once and
    // the transport is OFFLINE again (the OFFLINE error is not repeated).
    this.manager.on('offline', this.onOfflineAgain.bind(this));
    // Re-emit connection lifecycle events for monitoring (see docs).
    // Emitted on the next tick: a listener that throws or calls close()
    // must not run in the middle of the Manager's own state changes, and
    // events raised during construction must reach listeners attached
    // right after it.
    for (const event of FORWARDED_MANAGER_EVENTS) {
      this.manager.on(event, (...args: unknown[]) => {
        if (event === 'connected') {
          // With recovery_interval_ms the Manager can reconnect after
          // OFFLINE: leave the silent mode that onError() set, before
          // 'connected' listeners run.
          this.onConnected();
        }
        process.nextTick(() => this.emit(event, ...args));
      });
    }
    if (recoveryIntervalMs > 0) {
      this.keepOpenAcrossOfflineUnpipe();
    }
    this.manager.start();
  }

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
  private keepOpenAcrossOfflineUnpipe() {
    this.prependListener('unpipe', (src: any) => {
      if (this.emittingOfflineError && src === (this as any).parent) {
        // Only the unpipe done by pipe() itself; an unpipe from an 'error'
        // listener (logger.close() or logger.remove()) closes as usual.
        this.emittingOfflineError = false;
        this.skipNextClose = true;
        this.skipCandidate = src;
      } else if (this.skippedFor && src === this.skippedFor) {
        this.closeForSkippedLogger();
      }
    });
    // Runs after winston-transport's own 'unpipe' listener: if it didn't
    // call close(), don't skip a later one.
    this.on('unpipe', () => {
      this.skipNextClose = false;
      this.skipCandidate = undefined;
    });
    this.on('pipe', (src: any) => {
      this.repiped = true;
      // winston-transport only records its logger on the first 'pipe', and
      // its unpipe listener cleared it: restore it, so that the logger's
      // level still applies to this transport after recovery.
      if (src === this.skippedFor && !(this as any).parent) {
        (this as any).parent = src;
      }
    });
  }

  /** The logger the close was skipped for is done with the transport. */
  private closeForSkippedLogger() {
    const logger = this.skippedFor;
    this.skippedFor = undefined;
    logger?.off?.('close', this.onSkippedLoggerClosed);
    this.close();
  }

  onError(error: Error) {
    if (!this.silent) {
      // Remember that the transport, not the user, turned silent mode on.
      this.silencedByOffline = true;
    }
    this.silent = true;
    this.emittingOfflineError = true;
    this.repiped = false;
    try {
      this.emit('error', error);
    } finally {
      this.emittingOfflineError = false;
    }
    if (this.skippedFor && !this.repiped && !(this as any).parent) {
      // The logger did not add the transport back (winston before 3.2):
      // nothing can close it later, so close it now as before.
      this.closeForSkippedLogger();
    }
  }

  private onOfflineAgain() {
    if (!this.silent) {
      this.silencedByOffline = true;
      this.silent = true;
    }
  }

  private onConnected() {
    if (this.silencedByOffline) {
      this.silencedByOffline = false;
      this.silent = false;
    }
  }

  log(info: any, callback: Function) {
    if (this.silent) {
      return callback();
    }

    setImmediate(() => {
      this.emit('logged', info);
    });

    // Perform the writing to the remote service
    // Use safeStringify to handle circular references (e.g., Axios errors)
    if (this.acknowledgeOnEnqueue) {
      this.manager.log(serializeEntry(info), noop);
      callback();
    } else {
      this.manager.log(serializeEntry(info), callback);
    }
  }

  /**
   * A snapshot of the connection and queue state. Returns a new object on
   * each call.
   */
  getStats(): LogstashTransportStats {
    return {...this.manager.getStats(), silent: this.silent === true};
  }

  close() {
    if (this.skipNextClose) {
      this.skipNextClose = false;
      this.skippedFor = this.skipCandidate;
      this.skippedFor?.once?.('close', this.onSkippedLoggerClosed);
      return;
    }
    this.manager.close();
  }
}

export = LogstashTransport;
