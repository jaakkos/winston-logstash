/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

import {Socket} from 'net';
import {readFileSync} from 'fs';
import tls from 'tls';
import type {ConnectionOptions, LogstashHost, SecureConnectionOptions} from './types';
import {EventEmitter} from 'events';

export enum ConnectionActions {
  Initializing = 'Initializing',
  Connecting = 'Connecting',
  Closing = 'Closing',
  Tranferring = 'Transferring',
  HandlingError = 'HandlingError',
}

export enum ConnectionEvents {
  Connected = 'connection:connected',
  Closed = 'connection:closed',
  ClosedByServer = 'connection:closed:by-server',
  Error = 'connection:error',
  Timeout = 'connection:timeout',
  Drain = 'connection:drain',
}

export interface IConnection extends EventEmitter {
  connect(): void;
  close(): void;
  send(message: string, callback: Function): boolean;
  readyToSend(): boolean;
  /** With `hosts`: the endpoint the next connect() uses. */
  endpoint?(): {host: string; port: number};
  /** With `hosts`: move to the next endpoint; false when there is only one. */
  nextEndpoint?(): boolean;
  /** True when the `hosts` option is set. */
  usesHosts?(): boolean;
  /** The number of endpoints (1 without `hosts`). */
  endpointCount?(): number;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 28777;

function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * The endpoints from the `hosts` option, or undefined when it is not set
 * (null, '', false and [] count as unset, as config loaders often write them).
 * Entries without a port use the top-level `port`.
 */
export function parseHosts(options?: ConnectionOptions): Array<{host: string; port: number}> | undefined {
  const hosts = options?.hosts as unknown;
  if (hosts == null || hosts === '' || hosts === false || (Array.isArray(hosts) && hosts.length === 0)) {
    return undefined;
  }
  if (!Array.isArray(hosts) || hosts.length === 0) {
    throw new TypeError('[winston-logstash] hosts must be a non-empty array of {host, port} objects');
  }
  const defaultPort = options?.port ?? DEFAULT_PORT;
  return (hosts as LogstashHost[]).map((entry: LogstashHost, index: number) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.host !== 'string' || entry.host === '') {
      throw new TypeError(`[winston-logstash] hosts[${index}].host must be a non-empty string`);
    }
    const rawPort: unknown = entry.port ?? defaultPort;
    // Numeric strings (e.g. from environment variables) work without hosts
    // too, since net.connect accepts them.
    const port = typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort) : rawPort;
    if (!isValidPort(port)) {
      const source = entry.port == null ? ' (from the top-level port option)' : '';
      throw new TypeError(
        `[winston-logstash] hosts[${index}].port must be an integer from 1 to 65535, got ${JSON.stringify(rawPort)}${source}`);
    }
    return {host: entry.host, port};
  });
}

export abstract class Connection extends EventEmitter implements IConnection {
  protected socket: Socket | undefined;
  protected host: string;
  protected port: number;
  protected action: ConnectionActions;
  protected socketTimeoutMs: number;
  // Failover endpoints (opt-in via hosts); undefined means host/port only.
  private readonly endpoints?: Array<{host: string; port: number}>;
  private endpointIndex = 0;

  constructor(options: ConnectionOptions) {
    super();
    this.action = ConnectionActions.Initializing;
    this.endpoints = parseHosts(options);
    if (this.endpoints && options?.host != null) {
      console.warn('[winston-logstash] host is ignored when hosts is set; add it to hosts to use it.');
    }
    if (this.endpoints) {
      this.host = this.endpoints[0].host;
      this.port = this.endpoints[0].port;
    } else {
      this.host = options?.host ?? DEFAULT_HOST;
      this.port = options?.port ?? DEFAULT_PORT;
    }
    this.socketTimeoutMs = options?.socket_timeout_ms ?? 0;
  }

  endpoint(): {host: string; port: number} {
    return {host: this.host, port: this.port};
  }

  usesHosts(): boolean {
    return this.endpoints !== undefined;
  }

  endpointCount(): number {
    return this.endpoints?.length ?? 1;
  }

  nextEndpoint(): boolean {
    if (!this.endpoints || this.endpoints.length < 2) {
      return false;
    }
    this.endpointIndex = (this.endpointIndex + 1) % this.endpoints.length;
    this.host = this.endpoints[this.endpointIndex].host;
    this.port = this.endpoints[this.endpointIndex].port;
    return true;
  }

  private socketOnError(error: Error) {
    this.action = ConnectionActions.HandlingError;
    this.emit(ConnectionEvents.Error, error);
  }

  private socketOnTimeout() {
    this.action = ConnectionActions.HandlingError;
    this.emit(ConnectionEvents.Timeout, this.socket?.readyState);
  }

  protected socketOnConnect() {
    this.socket?.setKeepAlive(true, 60 * 1000);
    this.action = ConnectionActions.Tranferring;
    this.emit(ConnectionEvents.Connected);
  }

  private socketOnDrain() {
    this.emit(ConnectionEvents.Drain);
  }

  private socketOnClose(error: Error) {
    if (this.action === ConnectionActions.Closing) {
      this.emit(ConnectionEvents.Closed, error);
    } else {
      this.emit(ConnectionEvents.ClosedByServer, error);
    }
  }

  protected addEventListeners(socket: Socket) {
    socket.on('drain', this.socketOnDrain.bind(this));
    socket.once('error', this.socketOnError.bind(this));
    socket.once('timeout', this.socketOnTimeout.bind(this));
    socket.once('close', this.socketOnClose.bind(this));
    if (this.socketTimeoutMs > 0) {
      socket.setTimeout(this.socketTimeoutMs);
    }
  }


  close() {
    this.action = ConnectionActions.Closing;
    this.socket?.removeAllListeners();
    // Try to close the socket gracefully before destroying
    this.socket?.end();
    this.socket?.destroy();
    this.socket = undefined;
    this.emit(ConnectionEvents.Closed);
  }

  send(message: string, writeCallback: (error?: Error) => void): boolean {
    return this.socket?.write(message, 'utf8', writeCallback) === true;
  }

  readyToSend(): boolean {
    return this.socket?.readyState === 'open';
  }

  connect() {
    this.action = ConnectionActions.Connecting;
  }
}

export class PlainConnection extends Connection {
  connect() {
    super.connect();
    try {
      this.socket = new Socket();
      super.addEventListeners(this.socket);
      this.socket.once('connect', super.socketOnConnect.bind(this));
      this.socket.connect(this.port, this.host);
    } catch (error) {
      this.emit(ConnectionEvents.Error, error);
    }
  }
}

export class SecureConnection extends Connection {
  private secureContextOptions: tls.ConnectionOptions;
  constructor(options: SecureConnectionOptions) {
    super(options);
    this.secureContextOptions =
      SecureConnection.createSecureContextOptions(options);
  }

  static createSecureContextOptions(options: SecureConnectionOptions): tls.ConnectionOptions {
    const sslKey = options.ssl_key;
    const sslCert = options.ssl_cert;
    const ca = options.ca;
    const sslPassphrase = options.ssl_passphrase;
    // Default to true (secure) - verify server certificate
    const rejectUnauthorized = options.rejectUnauthorized !== false;

    // Warn if SSL verification is enabled but no CA is provided
    // This will likely fail with self-signed certificates
    if (rejectUnauthorized && !ca && !options.ca_content) {
      console.warn(
        '[winston-logstash] SSL verification is enabled but no CA certificate provided. ' +
        'Connection will fail if the server uses a self-signed certificate. ' +
        'Either provide a "ca" option with the CA certificate path, ' +
        'or set "rejectUnauthorized: false" (not recommended for production).',
      );
    }

    const secureContextOptions: tls.ConnectionOptions = {
      // Inline PEM content (*_content) takes precedence over file paths.
      key: options.ssl_key_content || (sslKey && readFileSync(sslKey)),
      cert: options.ssl_cert_content || (sslCert && readFileSync(sslCert)),
      passphrase: sslPassphrase || undefined,
      rejectUnauthorized: rejectUnauthorized,
      ca: options.ca_content || (ca && readFileSync(ca)),
    };

    // Only set when configured, so tls.connect keeps deriving it from host.
    if (options.servername) {
      secureContextOptions.servername = options.servername;
    }

    return secureContextOptions;
  }

  connect() {
    super.connect();
    try {
      this.socket = tls.connect(this.port,
        this.host,
        this.secureContextOptions);
      super.addEventListeners(this.socket);
      this.socket.once('secureConnect', super.socketOnConnect.bind(this));
    } catch (error) {
      this.emit(ConnectionEvents.Error, error);
    }
  }
}
