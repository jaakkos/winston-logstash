import {describe, expect, test, beforeEach, afterEach, jest} from '@jest/globals';
import {EventEmitter} from 'events';
import {Manager} from './manager';
import {ConnectionEvents, IConnection} from './connection';

// Recovery after OFFLINE with recovery_interval_ms (#224): Manager behaviour.

type MockConnection = IConnection & {
  ready: boolean;
  writes: Array<{message: string; done: (error?: Error) => void}>;
};

function createMockConnection(): MockConnection {
  const connection = new EventEmitter() as MockConnection;
  connection.ready = false;
  connection.writes = [];
  connection.connect = jest.fn();
  // Like Connection.close(): the socket is gone and Closed is emitted.
  connection.close = jest.fn(() => {
    connection.ready = false;
    connection.emit(ConnectionEvents.Closed);
  });
  connection.send = jest.fn((message: string, done: (error?: Error) => void) => {
    connection.writes.push({message, done});
    return true;
  }) as any;
  connection.readyToSend = jest.fn(() => connection.ready) as any;
  return connection;
}

function refuse(connection: MockConnection) {
  connection.emit(ConnectionEvents.Error, Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'}));
}

function accept(connection: MockConnection) {
  connection.ready = true;
  connection.emit(ConnectionEvents.Connected);
}

function completeWrites(connection: MockConnection) {
  while (connection.writes.length) {
    connection.writes.shift()!.done();
    jest.runAllTicks();
  }
}

const RETRY_MS = 10;
const INTERVAL_MS = 1000;

/**
 * Start a manager whose first attempt plus retries all fail, so it goes
 * OFFLINE. With the defaults below that is 2 attempts.
 */
function goOffline(options: object = {}) {
  const connection = createMockConnection();
  const manager = new Manager({
    max_connect_retries: 2,
    timeout_connect_retries: RETRY_MS,
    ...options,
  }, connection);
  const events: string[] = [];
  const errors: Error[] = [];
  manager.on('error', (error: Error) => {
    events.push('error');
    errors.push(error);
  });
  ['connected', 'retrying'].forEach((event) => manager.on(event, () => events.push(event)));

  manager.start();
  refuse(connection);
  jest.advanceTimersByTime(RETRY_MS);
  refuse(connection);
  jest.runAllTicks();
  expect(errors).toHaveLength(1);
  expect(errors[0].message).toMatch(/OFFLINE/);
  expect(connection.connect).toHaveBeenCalledTimes(2);
  events.length = 0;
  return {connection, manager, events, errors};
}

describe('Manager recovery after OFFLINE', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('option validation', () => {
    test.each([-1, NaN, Infinity, '100', true, 2 ** 31])('rejects recovery_interval_ms %p', (value) => {
      expect(() => new Manager({recovery_interval_ms: value as any}, createMockConnection()))
        .toThrow(/recovery_interval_ms must be a non-negative number/);
    });

    test.each([undefined, null, 0, 1, 2.5, 2 ** 31 - 1])('accepts recovery_interval_ms %p', (value) => {
      expect(() => new Manager({recovery_interval_ms: value as any}, createMockConnection())).not.toThrow();
    });
  });

  test.each([undefined, null, 0])('default (recovery_interval_ms %p): OFFLINE is final', (value) => {
    const {connection} = goOffline({recovery_interval_ms: value});

    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(connection.connect).toHaveBeenCalledTimes(2);
  });

  test('probes once per interval, silently', () => {
    const {connection, events, errors} = goOffline({recovery_interval_ms: INTERVAL_MS});

    jest.advanceTimersByTime(INTERVAL_MS - 1);
    expect(connection.connect).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    expect(connection.connect).toHaveBeenCalledTimes(3);

    for (let probe = 4; probe <= 6; probe++) {
      refuse(connection);
      jest.runAllTicks();
      // The next probe waits for a full interval after the failure.
      jest.advanceTimersByTime(INTERVAL_MS - 1);
      expect(connection.connect).toHaveBeenCalledTimes(probe - 1);
      jest.advanceTimersByTime(1);
      expect(connection.connect).toHaveBeenCalledTimes(probe);
    }

    expect(events).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test('a probe that never fails or connects does not start a second socket', () => {
    const {connection} = goOffline({recovery_interval_ms: INTERVAL_MS});

    jest.advanceTimersByTime(INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(3);
    // The probe is still connecting: nothing else is scheduled.
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10 * INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(3);
  });

  test('a successful probe reconnects, sends the pre-outage queue in order and resets retries', () => {
    const {connection, manager, events} = goOffline({recovery_interval_ms: INTERVAL_MS});
    // Entries queued before or during the outage (the transport stops
    // passing entries on once it is silent).
    const callbacks = ['a', 'b', 'c'].map((entry) => {
      const callback = jest.fn();
      manager.log(entry, callback);
      return callback;
    });
    jest.runAllTicks();
    expect(connection.writes).toHaveLength(0);

    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);
    jest.runAllTicks();
    completeWrites(connection);

    expect(events).toEqual(['connected']);
    expect((connection.send as jest.Mock).mock.calls.map((call) => call[0])).toEqual(['a\n', 'b\n', 'c\n']);
    callbacks.forEach((callback) => expect(callback).toHaveBeenCalledTimes(1));
    expect(manager.getStats()).toEqual({connected: true, queueLength: 0, retries: 0, dropped: 0});
    // Only the unref'd timer that confirms the recovery.
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(INTERVAL_MS);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('close() right after recovery leaves no timers', () => {
    const {connection, manager} = goOffline({recovery_interval_ms: INTERVAL_MS});
    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);

    manager.close();

    expect(jest.getTimerCount()).toBe(0);
  });

  test('after recovery a new outage goes through retries and OFFLINE again', () => {
    const {connection, events, errors} = goOffline({recovery_interval_ms: INTERVAL_MS});
    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);
    jest.runAllTicks();
    // The connection stays up for a full interval: recovery is confirmed.
    jest.advanceTimersByTime(INTERVAL_MS);

    // Logstash goes away again.
    connection.emit(ConnectionEvents.ClosedByServer);
    jest.advanceTimersByTime(RETRY_MS);
    refuse(connection);
    jest.advanceTimersByTime(RETRY_MS);
    refuse(connection);
    jest.runAllTicks();

    expect(events).toEqual(['connected', 'retrying', 'retrying', 'error']);
    expect(errors).toHaveLength(2);
    expect(errors[1].message).toMatch(/OFFLINE/);

    // And probing starts again.
    const attempts = (connection.connect as jest.Mock).mock.calls.length;
    jest.advanceTimersByTime(INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(attempts + 1);
  });

  test('a recovered connection that fails within the interval stays in the same outage', () => {
    const {connection, manager, events, errors} = goOffline({recovery_interval_ms: INTERVAL_MS});
    const offline = jest.fn();
    manager.on('offline', offline);

    for (let round = 1; round <= 3; round++) {
      jest.advanceTimersByTime(INTERVAL_MS);
      // A proxy in front of a dead Logstash accepts, then closes at once.
      accept(connection);
      jest.advanceTimersByTime(INTERVAL_MS - 1);
      connection.emit(ConnectionEvents.ClosedByServer);
      jest.runAllTicks();
      expect(offline).toHaveBeenCalledTimes(round);
    }

    // No retry cycle and no second OFFLINE error, only the connects.
    expect(events).toEqual(['connected', 'connected', 'connected']);
    expect(errors).toHaveLength(1);
    expect(manager.getStats().connected).toBe(false);
    // Still probing.
    const attempts = (connection.connect as jest.Mock).mock.calls.length;
    jest.advanceTimersByTime(INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(attempts + 1);
  });

  test('the confirm window is at most 5 seconds, even with a long interval', () => {
    const interval = 10 * 60 * 1000;
    const {connection, manager, events, errors} = goOffline({recovery_interval_ms: interval});
    const offline = jest.fn();
    manager.on('offline', offline);
    jest.advanceTimersByTime(interval);
    accept(connection);
    jest.advanceTimersByTime(5000);

    // Logstash restarts briefly: the normal retry cycle, not a 10 minute wait.
    connection.emit(ConnectionEvents.ClosedByServer);
    jest.advanceTimersByTime(RETRY_MS);

    expect(offline).not.toHaveBeenCalled();
    expect(events).toEqual(['connected', 'retrying']);
    expect(errors).toHaveLength(1);
    expect(connection.connect).toHaveBeenCalledTimes(4);
  });

  test('an idle timeout during the confirm window confirms the recovery', () => {
    const {connection, manager, events, errors} = goOffline({recovery_interval_ms: INTERVAL_MS});
    const offline = jest.fn();
    manager.on('offline', offline);
    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);

    // socket_timeout_ms fired: the connection was up, just idle.
    connection.emit(ConnectionEvents.Timeout);
    jest.advanceTimersByTime(RETRY_MS);

    expect(offline).not.toHaveBeenCalled();
    expect(events).toEqual(['connected', 'retrying']);
    expect(errors).toHaveLength(1);
    expect(connection.connect).toHaveBeenCalledTimes(4);
  });

  test('a graceful close returns promptly when the recovered connection fails', () => {
    const {connection, manager} = goOffline({recovery_interval_ms: INTERVAL_MS, close_timeout_ms: 30000});
    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);
    manager.log('queued', jest.fn());
    connection.ready = false; // not writable: the entry stays queued
    const done = jest.fn();
    manager.close(done);
    jest.runAllTicks();
    expect(done).not.toHaveBeenCalled();

    connection.emit(ConnectionEvents.ClosedByServer);
    jest.runAllTicks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('probes after a non-retryable error too', () => {
    const connection = createMockConnection();
    const manager = new Manager({retry_transient_errors_only: true, recovery_interval_ms: INTERVAL_MS}, connection);
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));
    manager.start();
    connection.emit(ConnectionEvents.Error, Object.assign(new Error('certificate has expired'), {code: 'CERT_HAS_EXPIRED'}));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/Non-retryable/);

    jest.advanceTimersByTime(INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(2);
    // The certificate is still bad: no second error.
    connection.emit(ConnectionEvents.Error, Object.assign(new Error('certificate has expired'), {code: 'CERT_HAS_EXPIRED'}));
    expect(errors).toHaveLength(1);
    jest.advanceTimersByTime(INTERVAL_MS);
    accept(connection);
    expect(manager.getStats().connected).toBe(true);
  });

  test('close() while waiting for the next probe stops probing', () => {
    const {connection, manager} = goOffline({recovery_interval_ms: INTERVAL_MS});

    manager.close();
    jest.advanceTimersByTime(10 * INTERVAL_MS);

    expect(connection.connect).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('close() while a probe is connecting stops probing', () => {
    const {connection, manager, events} = goOffline({recovery_interval_ms: INTERVAL_MS});
    jest.advanceTimersByTime(INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(3);

    manager.close();
    // Late events from the probe socket are ignored.
    refuse(connection);
    accept(connection);
    jest.advanceTimersByTime(10 * INTERVAL_MS);

    expect(connection.connect).toHaveBeenCalledTimes(3);
    expect(events).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('close() from the OFFLINE error listener prevents probing', () => {
    const connection = createMockConnection();
    const manager = new Manager({max_connect_retries: 1, recovery_interval_ms: INTERVAL_MS}, connection);
    manager.on('error', () => manager.close());
    manager.start();
    refuse(connection);

    jest.advanceTimersByTime(10 * INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a graceful close while probing returns promptly', () => {
    const {connection, manager} = goOffline({recovery_interval_ms: INTERVAL_MS, close_timeout_ms: 5000});
    manager.log('queued', jest.fn());
    const done = jest.fn();

    manager.close(done);
    jest.runAllTicks();

    expect(done).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10 * INTERVAL_MS);
    expect(connection.connect).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('failed probes do not leak listeners', () => {
    const {connection} = goOffline({recovery_interval_ms: INTERVAL_MS});
    const events = Object.values(ConnectionEvents);
    const before = events.map((event) => connection.listenerCount(event));

    for (let i = 0; i < 100; i++) {
      jest.advanceTimersByTime(INTERVAL_MS);
      refuse(connection);
    }

    expect(connection.connect).toHaveBeenCalledTimes(102);
    expect(events.map((event) => connection.listenerCount(event))).toEqual(before);
  });

  test('the probe timer is unref\'d', () => {
    jest.useRealTimers();
    const realSetTimeout = global.setTimeout;
    const unref = jest.fn();
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void, ms: number) => {
      const timer = realSetTimeout(callback, ms);
      if (ms === INTERVAL_MS) {
        const original = timer.unref.bind(timer);
        timer.unref = () => {
          unref();
          return original();
        };
      }
      return timer;
    }) as any);
    try {
      const connection = createMockConnection();
      const manager = new Manager({max_connect_retries: 1, recovery_interval_ms: INTERVAL_MS}, connection);
      manager.on('error', () => {});
      manager.start();
      refuse(connection);

      expect(unref).toHaveBeenCalledTimes(1);
      manager.close();
    } finally {
      spy.mockRestore();
    }
  });
});
