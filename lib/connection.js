"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports.UdpConnection = exports.SecureConnection = exports.PlainConnection = exports.MAX_UDP_PAYLOAD_BYTES = exports.ConnectionEvents = exports.ConnectionActions = exports.Connection = void 0;
exports.createConnection = createConnection;
exports.parseHosts = parseHosts;
var _net = require("net");
var _dns = _interopRequireDefault(require("dns"));
var _dgram = _interopRequireDefault(require("dgram"));
var _fs = require("fs");
var _tls = _interopRequireDefault(require("tls"));
var _events = require("events");
function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e }; }
/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */
let ConnectionActions = exports.ConnectionActions = /*#__PURE__*/function (ConnectionActions) {
  ConnectionActions["Initializing"] = "Initializing";
  ConnectionActions["Connecting"] = "Connecting";
  ConnectionActions["Closing"] = "Closing";
  ConnectionActions["Tranferring"] = "Transferring";
  ConnectionActions["HandlingError"] = "HandlingError";
  return ConnectionActions;
}({});
let ConnectionEvents = exports.ConnectionEvents = /*#__PURE__*/function (ConnectionEvents) {
  ConnectionEvents["Connected"] = "connection:connected";
  ConnectionEvents["Closed"] = "connection:closed";
  ConnectionEvents["ClosedByServer"] = "connection:closed:by-server";
  ConnectionEvents["Error"] = "connection:error";
  ConnectionEvents["Timeout"] = "connection:timeout";
  ConnectionEvents["Drain"] = "connection:drain";
  /** UDP only: an entry too large for one datagram was not sent. */
  ConnectionEvents["Dropped"] = "connection:dropped";
  return ConnectionEvents;
}({});
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 28777;
function isValidPort(port) {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * The endpoints from the `hosts` option, or undefined when it is not set
 * (null, '', false and [] count as unset, as config loaders often write them).
 * Entries without a port use the top-level `port`.
 */
function parseHosts(options) {
  const hosts = options?.hosts;
  if (hosts == null || hosts === '' || hosts === false || Array.isArray(hosts) && hosts.length === 0) {
    return undefined;
  }
  if (!Array.isArray(hosts) || hosts.length === 0) {
    throw new TypeError('[winston-logstash] hosts must be a non-empty array of {host, port} objects');
  }
  const defaultPort = options?.port ?? DEFAULT_PORT;
  return hosts.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.host !== 'string' || entry.host === '') {
      throw new TypeError(`[winston-logstash] hosts[${index}].host must be a non-empty string`);
    }
    const rawPort = entry.port ?? defaultPort;
    // Numeric strings (e.g. from environment variables) work without hosts
    // too, since net.connect accepts them.
    const port = typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort) : rawPort;
    if (!isValidPort(port)) {
      const source = entry.port == null ? ' (from the top-level port option)' : '';
      throw new TypeError(`[winston-logstash] hosts[${index}].port must be an integer from 1 to 65535, got ${JSON.stringify(rawPort)}${source}`);
    }
    return {
      host: entry.host,
      port
    };
  });
}
class Connection extends _events.EventEmitter {
  socket;
  host;
  port;
  action;
  socketTimeoutMs;
  // Failover endpoints (opt-in via hosts); undefined means host/port only.
  endpoints;
  endpointIndex = 0;
  constructor(options) {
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
  endpoint() {
    return {
      host: this.host,
      port: this.port
    };
  }
  usesHosts() {
    return this.endpoints !== undefined;
  }
  endpointCount() {
    return this.endpoints?.length ?? 1;
  }
  nextEndpoint() {
    if (!this.endpoints || this.endpoints.length < 2) {
      return false;
    }
    this.endpointIndex = (this.endpointIndex + 1) % this.endpoints.length;
    this.host = this.endpoints[this.endpointIndex].host;
    this.port = this.endpoints[this.endpointIndex].port;
    return true;
  }
  socketOnError(error) {
    this.action = ConnectionActions.HandlingError;
    this.emit(ConnectionEvents.Error, error);
  }
  socketOnTimeout() {
    this.action = ConnectionActions.HandlingError;
    this.emit(ConnectionEvents.Timeout, this.socket?.readyState);
  }
  socketOnConnect() {
    this.socket?.setKeepAlive(true, 60 * 1000);
    this.action = ConnectionActions.Tranferring;
    this.emit(ConnectionEvents.Connected);
  }
  socketOnDrain() {
    this.emit(ConnectionEvents.Drain);
  }
  socketOnClose(error) {
    if (this.action === ConnectionActions.Closing) {
      this.emit(ConnectionEvents.Closed, error);
    } else {
      this.emit(ConnectionEvents.ClosedByServer, error);
    }
  }
  addEventListeners(socket) {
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
  send(message, writeCallback) {
    return this.socket?.write(message, 'utf8', writeCallback) === true;
  }
  readyToSend() {
    return this.socket?.readyState === 'open';
  }
  connect() {
    this.action = ConnectionActions.Connecting;
  }
}
exports.Connection = Connection;
class PlainConnection extends Connection {
  connect() {
    super.connect();
    try {
      this.socket = new _net.Socket();
      super.addEventListeners(this.socket);
      this.socket.once('connect', super.socketOnConnect.bind(this));
      this.socket.connect(this.port, this.host);
    } catch (error) {
      this.emit(ConnectionEvents.Error, error);
    }
  }
}
exports.PlainConnection = PlainConnection;
class SecureConnection extends Connection {
  secureContextOptions;
  constructor(options) {
    super(options);
    this.secureContextOptions = SecureConnection.createSecureContextOptions(options);
  }
  static createSecureContextOptions(options) {
    const sslKey = options.ssl_key;
    const sslCert = options.ssl_cert;
    const ca = options.ca;
    const sslPassphrase = options.ssl_passphrase;
    // Default to true (secure) - verify server certificate
    const rejectUnauthorized = options.rejectUnauthorized !== false;

    // Warn if SSL verification is enabled but no CA is provided
    // This will likely fail with self-signed certificates
    if (rejectUnauthorized && !ca && !options.ca_content) {
      console.warn('[winston-logstash] SSL verification is enabled but no CA certificate provided. ' + 'Connection will fail if the server uses a self-signed certificate. ' + 'Either provide a "ca" option with the CA certificate path, ' + 'or set "rejectUnauthorized: false" (not recommended for production).');
    }
    const secureContextOptions = {
      // Inline PEM content (*_content) takes precedence over file paths.
      key: options.ssl_key_content || sslKey && (0, _fs.readFileSync)(sslKey),
      cert: options.ssl_cert_content || sslCert && (0, _fs.readFileSync)(sslCert),
      passphrase: sslPassphrase || undefined,
      rejectUnauthorized: rejectUnauthorized,
      ca: options.ca_content || ca && (0, _fs.readFileSync)(ca)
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
      this.socket = _tls.default.connect(this.port, this.host, this.secureContextOptions);
      super.addEventListeners(this.socket);
      this.socket.once('secureConnect', super.socketOnConnect.bind(this));
    } catch (error) {
      this.emit(ConnectionEvents.Error, error);
    }
  }
}

/**
 * Largest UDP payload over IPv4 (65,535 - 8 byte UDP - 20 byte IP header).
 * Also used for IPv6 (which allows 65,527) so the limit does not depend on
 * how the host name resolves.
 */
exports.SecureConnection = SecureConnection;
const MAX_UDP_PAYLOAD_BYTES = exports.MAX_UDP_PAYLOAD_BYTES = 65507;

/**
 * Opt-in UDP transport (protocol: 'udp'). Each entry is one datagram. There
 * is no TLS and no delivery guarantee: Logstash being down or a full
 * receive buffer loses entries without an error.
 */
class UdpConnection extends Connection {
  udpSocket;
  connected = false;
  onSocketError;
  /** Bumped by connect() and close(), so a stale DNS answer is ignored. */
  attempt = 0;
  connect() {
    super.connect();
    const attempt = ++this.attempt;
    const host = this.host;
    const port = this.port;
    const literal = (0, _net.isIP)(host);
    if (literal) {
      this.open(host, literal === 6 ? 'udp6' : 'udp4', port);
      return;
    }
    // Resolve first so a name with only an IPv6 address gets a udp6 socket,
    // as it would work over TCP.
    _dns.default.lookup(host, (error, address, family) => {
      if (attempt !== this.attempt) {
        return; // closed or reconnected while resolving
      }
      if (error) {
        this.emit(ConnectionEvents.Error, error);
        return;
      }
      this.open(address, family === 6 ? 'udp6' : 'udp4', port);
    });
  }
  open(address, type, port) {
    try {
      // A connected UDP socket: send() needs no address, and errors such
      // as ICMP port unreachable are reported on the socket.
      const socket = _dgram.default.createSocket(type);
      this.udpSocket = socket;
      const onSocketError = error => {
        if (this.udpSocket !== socket) {
          return;
        }
        this.connected = false;
        this.emit(ConnectionEvents.Error, error);
      };
      this.onSocketError = onSocketError;
      socket.once('error', onSocketError);
      socket.connect(port, address, error => {
        if (this.udpSocket !== socket) {
          return; // closed before it connected
        }
        // Address errors come here, not as an 'error' event.
        if (error) {
          this.emit(ConnectionEvents.Error, error);
          return;
        }
        this.connected = true;
        this.emit(ConnectionEvents.Connected);
      });
    } catch (error) {
      this.emit(ConnectionEvents.Error, error);
    }
  }
  close() {
    this.action = ConnectionActions.Closing;
    this.attempt++;
    const socket = this.udpSocket;
    this.udpSocket = undefined;
    this.connected = false;
    if (socket) {
      // Remove only our own listener: dgram relies on its internal
      // 'listening' listener to finish a close() called while connecting.
      if (this.onSocketError) {
        socket.removeListener('error', this.onSocketError);
      }
      socket.on('error', () => {});
      try {
        socket.close();
      } catch {
        // already closed
      }
    }
    this.onSocketError = undefined;
    this.emit(ConnectionEvents.Closed);
  }
  send(message, writeCallback) {
    const socket = this.udpSocket;
    if (!socket || !this.connected) {
      return false;
    }
    const bytes = Buffer.byteLength(message, 'utf8');
    if (bytes > MAX_UDP_PAYLOAD_BYTES) {
      // Can't be sent as one datagram, and retrying would never succeed:
      // report it and move on.
      this.emit(ConnectionEvents.Dropped, {
        reason: 'message_too_large',
        bytes
      });
      process.nextTick(writeCallback);
      return true;
    }
    socket.send(message, error => {
      if (!error) {
        writeCallback();
        return;
      }
      if (error.code === 'EMSGSIZE') {
        // Too large for this OS (e.g. macOS caps datagrams at 9216 bytes by
        // default): retrying would fail forever and stall the queue.
        this.emit(ConnectionEvents.Dropped, {
          reason: 'message_too_large',
          bytes
        });
        writeCallback();
        return;
      }
      // Keep the entry queued and reconnect through the usual retry path;
      // dgram does not also emit 'error' when a callback is given.
      writeCallback(error);
      if (this.udpSocket === socket) {
        this.connected = false;
        this.emit(ConnectionEvents.Error, error);
      }
    });
    return true;
  }
  readyToSend() {
    return this.connected && this.udpSocket !== undefined;
  }
}

/**
 * The connection for the transport options: TCP (default), TLS with
 * ssl_enable, or UDP with protocol: 'udp'.
 */
exports.UdpConnection = UdpConnection;
function createConnection(options) {
  const raw = options?.protocol;
  let protocol = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  // udp4/udp6 as other transports (e.g. winston-syslog) spell it; the
  // socket family still follows the host's address.
  if (protocol === 'udp4' || protocol === 'udp6') {
    protocol = 'udp';
  }
  // Before protocol existed the key was ignored, so anything other than
  // 'udp' keeps using TCP; an unknown value only warns.
  if (protocol !== undefined && protocol !== null && protocol !== false && protocol !== '' && protocol !== 'tcp' && protocol !== 'udp') {
    console.warn(`[winston-logstash] unknown protocol ${String(raw)}; using tcp. Use 'tcp' or 'udp'.`);
  }
  if (protocol === 'udp') {
    if (options?.ssl_enable) {
      throw new TypeError('[winston-logstash] protocol \'udp\' cannot be used with ssl_enable: UDP has no TLS');
    }
    return new UdpConnection(options);
  }
  return options?.ssl_enable ? new SecureConnection(options) : new PlainConnection(options);
}