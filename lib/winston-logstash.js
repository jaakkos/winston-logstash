"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports.Logstash = void 0;
var _winston = require("winston");
var _manager = require("./manager");
var _events = require("./events");
var _connection = require("./connection");
var _serialize = require("./serialize");
/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

const common = require('winston/lib/winston/common');
class Logstash extends _winston.Transport {
  node_name;
  json = true;
  label;
  meta_defaults;
  manager;
  connection;
  acknowledgeOnEnqueue;
  // True while silent mode is on because the transport went OFFLINE (a
  // user's own silent: true is never cleared).
  silencedByOffline = false;
  constructor(options) {
    super(options);
    this.name = 'logstash';
    this.node_name = options.node_name || process.title;

    // Miscellaneous options
    this.label = options.label || this.node_name;
    this.meta_defaults = Object.assign({}, options.meta);
    this.connection = options.ssl_enable ? new _connection.SecureConnection(options) : new _connection.PlainConnection(options);
    this.manager = new _manager.Manager(options, this.connection);
    // Opt-in (max_queue_size, close_timeout_ms or recovery_interval_ms):
    // acknowledge entries when queued, not when written, as the Winston 3
    // transport does.
    this.acknowledgeOnEnqueue = options.max_queue_size != null || options.close_timeout_ms != null && options.close_timeout_ms > 0 || options.recovery_interval_ms != null && options.recovery_interval_ms > 0;
    this.manager.on('error', this.onError.bind(this));
    // With recovery_interval_ms: a recovered connection failed at once and
    // the transport is OFFLINE again (the OFFLINE error is not repeated).
    this.manager.on('offline', this.onOfflineAgain.bind(this));
    // Re-emit connection lifecycle events for monitoring (see docs).
    // Emitted on the next tick: a listener that throws or calls close()
    // must not run in the middle of the Manager's own state changes, and
    // events raised during construction must reach listeners attached
    // right after it.
    for (const event of _events.FORWARDED_MANAGER_EVENTS) {
      this.manager.on(event, (...args) => {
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
  log(level, msg, meta, callback) {
    if (this.silent) {
      return callback(null, true);
    }
    let logEntry;
    try {
      const fullMeta = Object.assign({}, meta, this.meta_defaults);
      logEntry = this.defaultTransform(level, msg, (0, _serialize.normalizeMeta)(fullMeta));
    } catch (error) {
      // Never throw from log() because of a value that can't be serialized.
      logEntry = (0, _serialize.safeStringify)({
        level: level,
        message: msg,
        label: this.label,
        serialization_error: error?.message ?? String(error)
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
  onError(error) {
    if (!this.silent) {
      // Remember that the transport, not the user, turned silent mode on.
      this.silencedByOffline = true;
    }
    this.silent = true;
    this.emit('error', error);
  }
  onOfflineAgain() {
    if (!this.silent) {
      this.silencedByOffline = true;
      this.silent = true;
    }
  }
  onConnected() {
    if (this.silencedByOffline) {
      this.silencedByOffline = false;
      this.silent = false;
    }
  }

  /**
   * A snapshot of the connection and queue state. Returns a new object on
   * each call.
   */
  getStats() {
    return {
      ...this.manager.getStats(),
      silent: this.silent === true
    };
  }
  close() {
    this.manager.close();
  }
  defaultTransform(level, msg, meta) {
    return common.log({
      level: level,
      message: msg,
      meta: meta,
      json: this.json,
      label: this.label,
      humanReadableUnhandledException: this.humanReadableUnhandledException
    });
  }
}
exports.Logstash = Logstash;