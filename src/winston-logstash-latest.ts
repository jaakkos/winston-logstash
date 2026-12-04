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
  public name: string;
  constructor(options: LogstashTransportOptions) {
    super(options);

    this.name = 'logstash';

    this.connection = options.ssl_enable ? new SecureConnection(options) : new PlainConnection(options);
    this.manager = new Manager(options, this.connection);
    const closeTimeoutMs = options.close_timeout_ms ?? 0;
    // Opt-in (max_queue_size or close_timeout_ms): acknowledge entries when
    // queued, not when written. A graceful close needs this: otherwise
    // winston's backpressure keeps entries in its own buffers, where the
    // drain can neither write nor count them.
    this.acknowledgeOnEnqueue = options.max_queue_size != null || closeTimeoutMs > 0;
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
    // Re-emit connection lifecycle events for monitoring (see docs).
    // Emitted on the next tick: a listener that throws or calls close()
    // must not run in the middle of the Manager's own state changes, and
    // events raised during construction must reach listeners attached
    // right after it.
    for (const event of FORWARDED_MANAGER_EVENTS) {
      this.manager.on(event, (...args: unknown[]) => process.nextTick(() => this.emit(event, ...args)));
    }
    this.manager.start();
  }

  onError(error: Error) {
    this.silent = true;
    this.emit('error', error);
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
    this.manager.close();
  }
}

export = LogstashTransport;
