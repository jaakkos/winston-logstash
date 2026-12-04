import {describe, expect, test, beforeEach, afterEach, jest} from '@jest/globals';
import {EventEmitter} from 'events';
import {Manager} from './manager';
import {ConnectionEvents, IConnection} from './connection';

// Graceful shutdown with close_timeout_ms (#220): Manager behaviour.

type MockConnection = IConnection & {
  ready: boolean;
  writes: Array<{message: string; done: (error?: Error) => void}>;
};

function createMockConnection(ready = true): MockConnection {
  const connection = new EventEmitter() as MockConnection;
  connection.ready = ready;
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

// Complete every pending socket write, as the socket would.
function completeWrites(connection: MockConnection) {
  while (connection.writes.length) {
    connection.writes.shift()!.done();
    jest.runAllTicks();
  }
}

describe('Manager graceful shutdown', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('option validation', () => {
    test.each([-1, NaN, Infinity, '100', true, 2 ** 31])('rejects close_timeout_ms %p', (value) => {
      expect(() => new Manager({close_timeout_ms: value as any}, createMockConnection()))
        .toThrow(/close_timeout_ms must be a non-negative number/);
    });

    test.each([undefined, null, 0, 1, 2.5, 2 ** 31 - 1])('accepts close_timeout_ms %p', (value) => {
      expect(() => new Manager({close_timeout_ms: value as any}, createMockConnection())).not.toThrow();
    });
  });

  test.each([undefined, null, 0])(
    'default (close_timeout_ms %p): close() closes the socket at once, even with entries queued', (value) => {
      const connection = createMockConnection(false);
      const manager = new Manager({close_timeout_ms: value as any}, connection);
      manager.log('a', jest.fn());
      manager.log('b', jest.fn());

      manager.close();

      expect(connection.close).toHaveBeenCalledTimes(1);
      expect(manager.getStats().queueLength).toBe(2);
      jest.runAllTicks();
      expect(jest.getTimerCount()).toBe(0);
    });

  test('drains the queue before closing the socket, then calls back once', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 5000}, connection);
    const done = jest.fn();
    ['a', 'b', 'c'].forEach((entry) => manager.log(entry, jest.fn()));

    manager.close(done);
    jest.runAllTicks();
    expect(connection.close).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();

    completeWrites(connection);

    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(manager.getStats().queueLength).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('waits for the write in flight, not only for the queue', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 5000}, connection);
    const done = jest.fn();
    manager.log('a', jest.fn());
    jest.runAllTicks(); // 'a' is being written

    manager.close(done);
    jest.runAllTicks();
    expect(done).not.toHaveBeenCalled();

    completeWrites(connection);
    expect(done).toHaveBeenCalledTimes(1);
  });

  test('closes promptly when the queue is already empty', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 5000}, connection);
    const done = jest.fn();

    manager.close(done);
    jest.runAllTicks();

    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('gives up at the deadline and reports the undelivered entries', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 1000}, connection);
    const done = jest.fn();
    const timeouts: any[] = [];
    manager.on('close_timeout', (info) => timeouts.push(info));
    ['a', 'b', 'c'].forEach((entry) => manager.log(entry, jest.fn()));

    manager.close(done);
    jest.advanceTimersByTime(999);
    expect(done).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(timeouts).toEqual([{undelivered: 3}]);
    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(manager.getStats().queueLength).toBe(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('close() twice is safe: one drain, every callback called once', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 5000}, connection);
    const first = jest.fn();
    const second = jest.fn();
    manager.log('a', jest.fn());

    manager.close(first);
    manager.close(second);
    manager.close();
    jest.runAllTicks();
    completeWrites(connection);

    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    // After the close has finished, a later close() still calls back.
    const third = jest.fn();
    manager.close(third);
    jest.runAllTicks();
    expect(third).toHaveBeenCalledTimes(1);
    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('returns promptly when the transport is already OFFLINE', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 5000, max_connect_retries: 0}, connection);
    manager.on('error', () => {});
    manager.start();
    manager.log('a', jest.fn());
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));

    const done = jest.fn();
    manager.close(done);
    jest.runAllTicks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('finishes early when the transport goes OFFLINE during the drain', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 5000, max_connect_retries: 1}, connection);
    manager.on('error', () => {});
    manager.start();
    manager.log('a', jest.fn());
    const done = jest.fn();

    manager.close(done);
    expect(done).not.toHaveBeenCalled();
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    jest.runAllTicks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('keeps reconnecting during the drain and delivers when the connection comes back', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 5000, max_connect_retries: -1, timeout_connect_retries: 100},
      connection);
    manager.start();
    manager.log('a', jest.fn());
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED')); // retry scheduled
    const done = jest.fn();

    manager.close(done);
    jest.advanceTimersByTime(100); // the retry runs
    expect(connection.connect).toHaveBeenCalledTimes(2);
    connection.ready = true;
    connection.emit(ConnectionEvents.Connected);
    completeWrites(connection);

    expect(connection.writes).toEqual([]);
    expect((connection.send as jest.Mock).mock.calls.map((call) => call[0])).toEqual(['a\n']);
    expect(done).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a retry cannot restart the connection after the close finished', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 300, max_connect_retries: -1, timeout_connect_retries: 100},
      connection);
    manager.start();
    manager.log('a', jest.fn());
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    const done = jest.fn();

    manager.close(done);
    // Every retry fails until the deadline.
    for (let elapsed = 0; elapsed < 300; elapsed += 100) {
      jest.advanceTimersByTime(100);
      if (elapsed + 100 < 300) {
        connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
      }
    }
    expect(done).toHaveBeenCalledTimes(1);
    const connects = (connection.connect as jest.Mock).mock.calls.length;

    jest.advanceTimersByTime(10000);
    expect(connection.connect).toHaveBeenCalledTimes(connects);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a failed write during the drain stays queued until the deadline', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 1000}, connection);
    const timeouts: any[] = [];
    manager.on('close_timeout', (info) => timeouts.push(info));
    manager.log('a', jest.fn());
    const done = jest.fn();

    manager.close(done);
    jest.runAllTicks();
    connection.ready = false;
    connection.writes.shift()!.done(new Error('EPIPE'));
    jest.runAllTicks();
    expect(done).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);
    expect(timeouts).toEqual([{undelivered: 1}]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  test('at the deadline, each unwritten entry\'s callback runs once and the entries stay counted', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 1000}, connection);
    const callbacks = [jest.fn(), jest.fn()];
    callbacks.forEach((callback, i) => manager.log('e' + i, callback));
    const done = jest.fn();

    manager.close(done);
    jest.advanceTimersByTime(1000);
    callbacks.forEach((callback) => expect(callback).toHaveBeenCalledTimes(1));
    expect(manager.getStats().queueLength).toBe(2);

    // Nothing calls them again later.
    connection.ready = true;
    manager.flush();
    jest.runAllTicks();
    callbacks.forEach((callback) => expect(callback).toHaveBeenCalledTimes(1));
    expect(done).toHaveBeenCalledTimes(1);
  });

  test('going OFFLINE during the drain also releases the waiting callbacks', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({close_timeout_ms: 5000, max_connect_retries: 1}, connection);
    manager.on('error', () => {});
    manager.start();
    const callback = jest.fn();
    manager.log('a', callback);

    manager.close();
    connection.emit(ConnectionEvents.Error, new Error('ECONNREFUSED'));
    jest.runAllTicks();

    expect(callback).toHaveBeenCalledTimes(1);
    expect(manager.getStats().queueLength).toBe(1);
  });

  test('does not start a new write on the socket it is about to close at the deadline', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 1000}, connection);
    manager.log('a', jest.fn());
    manager.close();
    jest.runAllTicks();
    connection.writes.shift()!.done(new Error('EPIPE')); // 'a' stays queued
    jest.runAllTicks();
    const sends = (connection.send as jest.Mock).mock.calls.length;

    jest.advanceTimersByTime(1000);
    expect(connection.send).toHaveBeenCalledTimes(sends);
  });

  test('entries logged after the close finished are acknowledged and not kept', () => {
    const connection = createMockConnection();
    const manager = new Manager({close_timeout_ms: 1000}, connection);
    manager.close();
    jest.runAllTicks();

    const callback = jest.fn();
    manager.log('late', callback);
    expect(callback).not.toHaveBeenCalled();
    jest.runAllTicks();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(manager.getStats().queueLength).toBe(0);
    expect(connection.send).not.toHaveBeenCalled();
  });
});
