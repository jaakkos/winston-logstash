import {describe, expect, test} from '@jest/globals';
import {normalizeMeta, safeStringify} from './serialize';

describe('safeStringify', () => {
  test('serializes BigInt values as strings', () => {
    const parsed = JSON.parse(safeStringify({n: 10n, nested: {big: 12345678901234567890n}, list: [1n]}));
    expect(parsed).toEqual({n: '10', nested: {big: '12345678901234567890'}, list: ['1']});
  });

  test('serializes nested Error instances with name, message and stack', () => {
    const err: any = new Error('boom');
    err.code = 'E_BOOM';
    const parsed = JSON.parse(safeStringify({message: 'failed', err}));
    expect(parsed.err.name).toBe('Error');
    expect(parsed.err.message).toBe('boom');
    expect(parsed.err.code).toBe('E_BOOM');
    expect(parsed.err.stack).toContain('boom');
  });

  test('keeps the error subclass name and cause', () => {
    const cause = new Error('root cause');
    const err = new TypeError('outer', {cause});
    const parsed = JSON.parse(safeStringify({err}));
    expect(parsed.err.name).toBe('TypeError');
    expect(parsed.err.cause.message).toBe('root cause');
  });

  test('replaces a cycle through an error with [Circular]', () => {
    const err: any = new Error('loop');
    err.self = err;
    err.holder = {err};
    const parsed = JSON.parse(safeStringify({err}));
    expect(parsed.err.self).toBe('[Circular]');
    expect(parsed.err.holder.err).toBe('[Circular]');
  });

  test('keeps the shape of a root-level object unchanged', () => {
    const root: any = new Error('root');
    root.level = 'error';
    expect(JSON.parse(safeStringify(root))).toEqual({level: 'error'});
  });

  test('strips ANSI codes inside serialized errors', () => {
    const parsed = JSON.parse(safeStringify({err: new Error('\u001b[31mred\u001b[39m')}));
    expect(parsed.err.message).toBe('red');
  });
});

describe('normalizeMeta', () => {
  test('returns the same object when nothing needs converting', () => {
    const date = new Date(0);
    const meta = {a: 1, b: {c: 'x'}, d: [1, 2], date};
    expect(normalizeMeta(meta)).toBe(meta);
  });

  test('converts BigInt and Error without mutating the input', () => {
    const err = new Error('boom');
    const meta = {n: 5n, nested: {err}, untouched: {x: 1}};
    const result = normalizeMeta(meta);
    expect(result).not.toBe(meta);
    expect(meta.n).toBe(5n);
    expect(meta.nested.err).toBe(err);
    expect(result.n).toBe('5');
    expect(result.nested.err).toEqual(expect.objectContaining({name: 'Error', message: 'boom'}));
    expect(result.untouched).toBe(meta.untouched);
    expect(JSON.parse(JSON.stringify(result)).nested.err.message).toBe('boom');
  });

  test('does not loop on circular references', () => {
    const meta: any = {a: {}};
    meta.a.parent = meta;
    expect(() => normalizeMeta(meta)).not.toThrow();
    expect(normalizeMeta(meta)).toBe(meta);
  });
});
