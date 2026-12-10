/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */
import {Transport} from 'winston';
const common = require('winston/lib/winston/common');
import {Manager} from './manager';
import {FORWARDED_MANAGER_EVENTS} from './events';
import type {LogstashOptions, LogstashTransportStats} from './types';
import {type IConnection, PlainConnection, SecureConnection} from './connection';
import {normalizeMeta, safeStringify} from './serialize';

export class Logstash extends Transport {
  private node_name: string;
  private json: boolean = true;
  private label: string;
  private meta_defaults: object;
  private manager: Manager;
  private connection: IConnection;
  private readonly acknowledgeOnEnqueue: boolean;
  // True while silent mode is on because the transport went OFFLINE (a
  // user's own silent: true is never cleared).
  private silencedByOffline = false;

  constructor(options: LogstashOptions) {
    super(options);
    this.name = 'logstash';
    this.node_name = options.node_name || process.title;

    // Miscellaneous options
    this.label = options.label || this.node_name;
    this.meta_defaults = Object.assign({}, options.meta);

    this.connection = options.ssl_enable ? new SecureConnection(options) : new PlainConnection(options);
    this.manager = new Manager(options, this.connection);
    // Opt-in (max_queue_size, close_timeout_ms or recovery_interval_ms):
    // acknowledge entries when queued, not when written, as the Winston 3
    // transport does.
    this.acknowledgeOnEnqueue = options.max_queue_size != null ||
      (options.close_timeout_ms != null && options.close_timeout_ms > 0) ||
      (options.recovery_interval_ms != null && options.recovery_interval_ms > 0);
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
    this.manager.start();
  }

  log(level: any, msg: string, meta: Object, callback: Function) {
    if (this.silent) {
      return callback(null, true);
    }

    let logEntry: string;
    try {
      const fullMeta = Object.assign({}, meta, this.meta_defaults);
      logEntry = this.defaultTransform(level, msg, normalizeMeta(fullMeta));
    } catch (error) {
      // Never throw from log() because of a value that can't be serialized.
      logEntry = safeStringify({
        level: level,
        message: msg,
        label: this.label,
        serialization_error: (error as Error)?.message ?? String(error),
      });
    }

    if (this.acknowledgeOnEnqueue) {
      this.manager.log(logEntry, () => {});
      callback(null, true);
    } else {
      this.manager.log(logEntry, () => {
        callback(null, true);
      });
    }

    this.emit('logged');
  }

  onError(error: Error) {
    if (!this.silent) {
      // Remember that the transport, not the user, turned silent mode on.
      this.silencedByOffline = true;
    }
    this.silent = true;
    this.emit('error', error);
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

  /**
   * A snapshot of the connection and queue state. Returns a new object on
   * each call.
   */
  getStats(): LogstashTransportStats {
    return {...this.manager.getStats(), silent: this.silent === true};
  }

  close() {
    this.manager.close();
  }

  private defaultTransform(level: any, msg: string, meta: any): string {
    return common.log({
      level: level,
      message: msg,
      meta: meta,
      json: this.json,
      label: this.label,
      humanReadableUnhandledException: this.humanReadableUnhandledException,
    });
  };
}
