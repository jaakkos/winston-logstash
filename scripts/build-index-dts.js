/*
 * Bundles the per-file declarations emitted by `tsc` (TypeScript 7 removed the
 * `outFile` option) into the single `lib/index.d.ts` that has always been
 * published, keeping the shape of the shipped typings unchanged.
 */
const fs = require('fs');
const path = require('path');

// DTS_TMP_DIR / DTS_OUT_DIR let a test build the typings into a scratch
// directory and compare them with the committed files.
const root = path.join(__dirname, '..');
const tmpDir = process.env.DTS_TMP_DIR || path.join(root, '.types-tmp');
const outDir = process.env.DTS_OUT_DIR || root;
const outFile = path.join(outDir, 'lib', 'index.d.ts');
const winston3OutFile = path.join(outDir, 'winston3.d.ts');

// Types the winston3 alias exposes as LogstashTransport.<name>; the rest of
// types.ts stays internal (visible only inside the namespace).
const WINSTON3_PUBLIC_TYPES = new Set([
  'LogstashTransportOptions',
  'LogstashTransportStats',
  'RetryStrategy',
  'ExponentialBackoffStrategy',
  'FixedDelayStrategy',
  'QueueOverflowPolicy',
]);

// Dependency order (same order the AMD `outFile` bundle used).
const modules = [
  'types',
  'connection',
  'retryable-error',
  'manager',
  'winston-logstash-latest',
  'winston-logstash',
];

function buildIndex() {
  return modules.map((name) => {
    const source = fs.readFileSync(path.join(tmpDir, `${name}.d.ts`), 'utf8');
    const body = source
      .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
      .replace(/^import type /gm, 'import ')
      .replace(/^import \{ type /gm, 'import { ')
      .replace(/from ["']\.\/([^"']+)["']/g, 'from "$1"')
      .replace(/^(export )?declare /gm, '$1')
      .trim()
      .split('\n')
      .map((line) => (line ? `    ${line}` : line))
      .join('\n');
    return `declare module "${name}" {\n${body}\n}\n`;
  }).join('');
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const indent = (text) => text.trim().split('\n').map((line) => (line ? `    ${line}` : line)).join('\n');

function fail(message) {
  throw new Error(`build-index-dts: ${message}; update the Winston 3.x typings step`);
}

/**
 * Standalone types for the winston3 alias (winston3.d.ts). The historical
 * deep import (lib/winston-logstash-latest) deliberately stays untyped, so
 * that existing TypeScript projects that use it compile exactly as before.
 * They must not load
 * lib/index.d.ts: that file needs Winston 2.x typings and declares global
 * module names ("types", "manager", ...) that would shadow a consumer's own
 * packages. So the class and its option types are inlined here, from the
 * same generated declarations.
 */
function buildWinston3() {
  const types = fs.readFileSync(path.join(tmpDir, 'types.d.ts'), 'utf8')
    .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
    // Winston 2.x only: the imports from 'winston' and the interface using them
    .replace(/^import (type )?\{[^}]*\} from ["']winston["'];\n/m, '')
    .replace(/^export interface LogstashOptions [^{]*\{[\s\S]*?^\}\n/m, '')
    .replace(/^import (type )?\{ TransportStreamOptions \} from ["']winston-transport["'];\n/m, '')
    .replace(/^(export )?declare /gm, '$1');
  if (/^import /m.test(types) || /\bLogstashOptions\b/.test(types)) {
    fail('unexpected import or Winston 2.x type in types.d.ts');
  }
  // Values would be typed as members of the class, which has none.
  if (/^(export )?(const|let|var|function|enum|class|namespace) /m.test(types)) {
    fail('types.d.ts declares a value; only types can be inlined');
  }
  const declared = [...types.matchAll(/^export (?:interface|type) ([\w$]+)/gm)].map((match) => match[1]);
  for (const name of WINSTON3_PUBLIC_TYPES) {
    if (!declared.includes(name)) {
      fail(`${name} is no longer declared in types.d.ts`);
    }
  }
  // Keep internal types unexported in the namespace.
  const namespaceTypes = types.replace(/^export ((?:interface|type) ([\w$]+))/gm,
    (whole, declaration, name) => (WINSTON3_PUBLIC_TYPES.has(name) ? whole : declaration));

  let body = fs.readFileSync(path.join(tmpDir, 'winston-logstash-latest.d.ts'), 'utf8')
    .replace(/^\/\/# sourceMappingURL=.*$/gm, '');
  const typeImport = body.match(/^import (?:type )?\{([^}]*)\} from ["']\.\/types["'];\n/m);
  if (!typeImport) {
    fail('winston-logstash-latest.d.ts no longer imports from ./types');
  }
  body = body
    .replace(typeImport[0], '')
    .replace(/^import Transport from ["']winston-transport["'];\n/m, '')
    .replace(/^export = LogstashTransport;\n?/m, '');
  if (/^import /m.test(body)) {
    fail('unexpected import in winston-logstash-latest.d.ts');
  }
  for (const specifier of typeImport[1].split(',').map((part) => part.trim()).filter(Boolean)) {
    // `X` or `X as Y` (and `type X`): the local name Y refers to the type X.
    const match = specifier.match(/^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/);
    if (!match) {
      fail(`cannot parse the import of ${specifier}`);
    }
    const [, exported, local = exported] = match;
    if (!new RegExp(`^(export )?(interface|type) ${escapeRegExp(exported)}\\b`, 'm').test(types)) {
      fail(`${exported} is not declared in types.d.ts`);
    }
    // Identifiers may contain $, so don't rely on \b at the edges.
    const usage = new RegExp(`(?<![\\w$.])${escapeRegExp(local)}(?![\\w$])`, 'g');
    if (!WINSTON3_PUBLIC_TYPES.has(exported)) {
      fail(`the class uses ${exported}, which is not in WINSTON3_PUBLIC_TYPES`);
    }
    if (!usage.test(body)) {
      fail(`${local} is imported but not used`);
    }
    // Only in code, not in JSDoc comment lines.
    body = body.split('\n')
      .map((line) => (/^\s*(\/\*\*|\*)/.test(line) ? line : line.replace(usage, `LogstashTransport.${exported}`)))
      .join('\n');
  }

  return [
    `// Types for require('winston-logstash/winston3'), the Winston 3.x transport.`,
    '// Generated by scripts/build-index-dts.js from src/; do not edit.',
    `import Transport = require('winston-transport');`,
    `import { TransportStreamOptions } from 'winston-transport';`,
    body.trim(),
    'declare namespace LogstashTransport {',
    indent(namespaceTypes),
    '    // Only the types marked export above are public.',
    '    export {};',
    '}',
    'export = LogstashTransport;',
    '',
  ].join('\n');
}

try {
  // Build both before writing either, so a failure leaves lib/ unchanged.
  const index = buildIndex();
  const winston3 = buildWinston3();
  fs.writeFileSync(outFile, index);
  fs.writeFileSync(winston3OutFile, winston3);
} finally {
  fs.rmSync(tmpDir, {recursive: true, force: true});
}
