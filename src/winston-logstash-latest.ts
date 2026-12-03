/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

import Transport from 'winston-transport';
import {Manager} from './manager';
import type {LogstashTransportOptions} from './types';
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

//
// Inherit from `winston-transport` so you can take advantage
// of the base functionality and `.exceptions.handle()`.
//
class LogstashTransport extends Transport {
  private manager: Manager;
  private connection: IConnection;
  public name: string;
  constructor(options: LogstashTransportOptions) {
    super(options);

    this.name = 'logstash';

    this.connection = options.ssl_enable ? new SecureConnection(options) : new PlainConnection(options);
    this.manager = new Manager(options, this.connection);
    this.manager.on('error', this.onError.bind(this));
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
    this.manager.log(serializeEntry(info), callback);
  }

  close() {
    this.manager.close();
  }
}

export = LogstashTransport;
