/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

/**
 * ANSI escape code regex pattern.
 * Matches all ANSI escape sequences used for terminal colors and formatting.
 */
const ANSI_REGEX = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

/**
 * Strip ANSI escape codes from a string.
 * This removes color codes added by winston.format.colorize() and similar formatters.
 */
export function stripAnsi(str: string): string {
  return str.replace(ANSI_REGEX, '');
}

/**
 * Convert an Error into a plain object so JSON keeps its non-enumerable
 * `name`, `message` and `stack` (plus `cause` and any own enumerable
 * properties such as `code`). The original error is not modified.
 */
function errorToObject(error: Error): Record<string, unknown> {
  const plain: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  const cause = (error as {cause?: unknown}).cause;
  if (cause !== undefined) {
    plain.cause = cause;
  }
  for (const key of Object.keys(error)) {
    plain[key] = (error as unknown as Record<string, unknown>)[key];
  }
  return plain;
}

/**
 * Safely stringify an object, handling circular references.
 * Only true circular references (cycles in the current path) are replaced with "[Circular]".
 * Shared object references (same object at multiple locations) are preserved.
 * Also strips ANSI color codes from all string values, serializes BigInt values
 * as strings and nested Error instances as plain objects.
 */
export function safeStringify(obj: any): string {
  const ancestors: any[] = [];
  // Maps a plain object created from an Error back to that Error, so a cycle
  // through the original error is still detected.
  const errorSources = new WeakMap<object, Error>();
  let isRoot = true;

  return JSON.stringify(obj, function(_key, value) {
    const root = isRoot;
    isRoot = false;

    // Strip ANSI codes from string values
    if (typeof value === 'string') {
      return stripAnsi(value);
    }

    // JSON.stringify throws on BigInt, so send it as a string
    if (typeof value === 'bigint') {
      return value.toString();
    }

    if (typeof value !== 'object' || value === null) {
      return value;
    }

    // `this` is the object containing the property being processed.
    // When we move to a sibling or go back up the tree, we need to
    // remove objects from ancestors that are no longer in our path.
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop();
    }

    // Check if value is already an ancestor (true circular reference)
    if (ancestors.some((ancestor) => ancestor === value || errorSources.get(ancestor) === value)) {
      return '[Circular]';
    }

    // The root entry keeps its historical shape; nested errors get their
    // message and stack instead of serializing as `{}`.
    if (!root && value instanceof Error) {
      const plain = errorToObject(value);
      errorSources.set(plain, value);
      ancestors.push(plain);
      return plain;
    }

    ancestors.push(value);
    return value;
  });
}

/**
 * Prepare Winston 2.x metadata for winston's own JSON serialization:
 * BigInt values become strings and Error instances become plain objects
 * (with name, message and stack). Plain objects and arrays are copied only
 * along the paths that contain such values, everything else is returned as-is,
 * and circular references are preserved for winston to handle as before.
 */
export function normalizeMeta(value: any): any {
  const seen = new Map<object, any>();

  const visit = (current: any): any => {
    if (typeof current === 'bigint') {
      return current.toString();
    }
    if (typeof current !== 'object' || current === null) {
      return current;
    }
    if (seen.has(current)) {
      return seen.get(current);
    }

    let source: any;
    if (current instanceof Error) {
      source = errorToObject(current);
    } else if (Array.isArray(current) || Object.getPrototypeOf(current) === Object.prototype ||
      Object.getPrototypeOf(current) === null) {
      source = current;
    } else {
      // Dates, Buffers, class instances etc. are left to winston as before
      return current;
    }

    // Register before visiting children so cycles resolve to the same value
    seen.set(current, current);
    let copy: any = source === current ? undefined : source;
    for (const key of Object.keys(source)) {
      const child = source[key];
      const normalized = visit(child);
      if (normalized !== child && copy === undefined) {
        copy = Array.isArray(source) ? source.slice() : Object.assign({}, source);
        seen.set(current, copy);
      }
      if (copy !== undefined) {
        copy[key] = normalized;
      }
    }

    const result = copy === undefined ? current : copy;
    seen.set(current, result);
    return result;
  };

  return visit(value);
}
