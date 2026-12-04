import {describe, expect, test, beforeEach, afterEach, jest} from '@jest/globals';
import {EventEmitter} from 'events';
import {Manager} from './manager';
import {ConnectionEvents, IConnection} from './connection';

// Bounded queue with acknowledge-on-enqueue (#219): Manager behaviour.

function createMockConnection(ready = false): IConnection {
  const connection = new EventEmitter() as IConnection;
  connection.connect = jest.fn();
  connection.close = jest.fn();
  connection.send = jest.fn().mockReturnValue(true) as any;
  connection.readyToSend = jest.fn().mockReturnValue(ready) as any;
  return connection;
}

const queued = (manager: Manager) => manager['logQueue'].map(([entry]: [string, Function]) => entry);

describe('Manager bounded queue', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('option validation', () => {
    test.each([0, -1, 1.5, NaN, Infinity, '10', true])('rejects max_queue_size %p', (value) => {
      expect(() => new Manager({max_queue_size: value as any}, createMockConnection()))
        .toThrow(/max_queue_size must be a positive integer/);
    });

    test('rejects an unknown queue_overflow_policy', () => {
      expect(() => new Manager({max_queue_size: 10, queue_overflow_policy: 'drop_all' as any},
        createMockConnection())).toThrow(/queue_overflow_policy must be 'drop_oldest' or 'drop_newest'/);
    });

    test('accepts both policies and an unset max_queue_size', () => {
      expect(() => new Manager({}, createMockConnection())).not.toThrow();
      expect(() => new Manager({max_queue_size: 1, queue_overflow_policy: 'drop_oldest'},
        createMockConnection())).not.toThrow();
      expect(() => new Manager({max_queue_size: 1, queue_overflow_policy: 'drop_newest'},
        createMockConnection())).not.toThrow();
    });
  });

  test('null max_queue_size and queue_overflow_policy count as unset', () => {
    const manager = new Manager({max_queue_size: null as any, queue_overflow_policy: null as any},
      createMockConnection());
    for (let i = 0; i < 100; i++) {
      manager.log('e' + i, jest.fn());
    }
    expect(manager.getStats()).toEqual(expect.objectContaining({queueLength: 100, dropped: 0}));
  });

  test('warns when queue_overflow_policy is set without max_queue_size', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      new Manager({queue_overflow_policy: 'drop_newest'}, createMockConnection());
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/queue_overflow_policy has no effect without max_queue_size/);
      warn.mockClear();
      new Manager({max_queue_size: 5, queue_overflow_policy: 'drop_newest'}, createMockConnection());
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test.each(['drop_oldest', 'drop_newest'] as const)(
    '%s: runs the dropped entry\'s callback once, asynchronously', (policy) => {
      const manager = new Manager({max_queue_size: 1, queue_overflow_policy: policy}, createMockConnection());
      const first = jest.fn();
      const second = jest.fn();
      manager.log('a', first);
      manager.log('b', second);
      const droppedCallback = policy === 'drop_oldest' ? first : second;
      const keptCallback = policy === 'drop_oldest' ? second : first;

      expect(droppedCallback).not.toHaveBeenCalled();
      jest.runAllTicks();
      expect(droppedCallback).toHaveBeenCalledTimes(1);
      expect(keptCallback).not.toHaveBeenCalled();
    });

  test('default: the queue is unbounded and nothing is dropped', () => {
    const manager = new Manager({}, createMockConnection());
    for (let i = 0; i < 1000; i++) {
      manager.log('e' + i, jest.fn());
    }
    expect(manager.getStats().queueLength).toBe(1000);
    expect(manager.getStats().dropped).toBe(0);
  });

  test('drop_oldest (the default policy) keeps the newest entries', () => {
    const manager = new Manager({max_queue_size: 3}, createMockConnection());
    ['a', 'b', 'c', 'd', 'e'].forEach((entry) => manager.log(entry, jest.fn()));

    expect(queued(manager)).toEqual(['c', 'd', 'e']);
    expect(manager.getStats().dropped).toBe(2);
  });

  test('drop_newest keeps the oldest entries', () => {
    const manager = new Manager({max_queue_size: 3, queue_overflow_policy: 'drop_newest'},
      createMockConnection());
    ['a', 'b', 'c', 'd', 'e'].forEach((entry) => manager.log(entry, jest.fn()));

    expect(queued(manager)).toEqual(['a', 'b', 'c']);
    expect(manager.getStats().dropped).toBe(2);
  });

  test('never drops the entry whose write is in flight', () => {
    const connection = createMockConnection(true);
    const manager = new Manager({max_queue_size: 2}, connection);
    manager.log('a', jest.fn());
    jest.runAllTicks(); // 'a' is now being written; its callback has not run
    expect(connection.send).toHaveBeenCalledTimes(1);

    ['b', 'c', 'd'].forEach((entry) => manager.log(entry, jest.fn()));

    expect(queued(manager)).toEqual(['a', 'c', 'd']);
    expect(manager.getStats().dropped).toBe(1);
  });

  test('emits one dropped event per tick with the number of entries dropped', () => {
    const manager = new Manager({max_queue_size: 1}, createMockConnection());
    const events: any[] = [];
    manager.on('dropped', (info) => events.push(info));

    for (let i = 0; i < 101; i++) {
      manager.log('e' + i, jest.fn());
    }
    expect(events).toEqual([]);
    jest.runAllTicks();
    expect(events).toEqual([{count: 100, reason: 'queue_full'}]);

    manager.log('later', jest.fn());
    jest.runAllTicks();
    expect(events).toEqual([{count: 100, reason: 'queue_full'}, {count: 1, reason: 'queue_full'}]);
    expect(manager.getStats().dropped).toBe(101);
  });

  test('writes queued entries in order once connected', () => {
    const connection = createMockConnection(false);
    const manager = new Manager({max_queue_size: 3}, connection);
    ['a', 'b', 'c', 'd'].forEach((entry) => manager.log(entry, jest.fn()));

    (connection.readyToSend as jest.Mock).mockReturnValue(true);
    (connection.send as jest.Mock).mockImplementation((...args: any[]) => {
      process.nextTick(args[1] as () => void);
      return true;
    });
    manager.start();
    connection.emit(ConnectionEvents.Connected);
    jest.runAllTicks();

    expect((connection.send as jest.Mock).mock.calls.map((call) => call[0]))
      .toEqual(['b\n', 'c\n', 'd\n']);
    expect(manager.getStats().queueLength).toBe(0);
  });

  test('keeps 100,000 entries logged while disconnected at the limit', () => {
    const manager = new Manager({max_queue_size: 100}, createMockConnection());
    for (let i = 0; i < 100000; i++) {
      manager.log('e' + i, jest.fn());
    }
    expect(manager.getStats().queueLength).toBe(100);
    expect(manager.getStats().dropped).toBe(99900);
  });
});
