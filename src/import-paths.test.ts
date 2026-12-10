import {describe, expect, test, beforeAll, afterAll} from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {execFileSync} from 'child_process';

// The published import paths (#227): the package root (Winston 2.x), the
// historical Winston 3.x deep import and the shorter winston3 alias, from
// CommonJS, ESM and TypeScript. These load the built files in lib/, so they
// cover what is published, not the TypeScript sources.

const root = path.resolve(__dirname, '..');
const tsc = path.join(root, 'node_modules', 'typescript7', 'bin', 'tsc');

let consumer: string;

beforeAll(() => {
  // A consumer project with this package installed (linked) as a dependency.
  consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'winston-logstash-consumer-'));
  const modules = path.join(consumer, 'node_modules');
  fs.mkdirSync(path.join(modules, '@types'), {recursive: true});
  // 'junction' works without extra rights on Windows and is 'dir' elsewhere.
  const link = (target: string, name: string) => fs.symlinkSync(target, path.join(modules, name), 'junction');
  link(root, 'winston-logstash');
  // A Winston 3 project: TypeScript (with preserveSymlinks) resolves
  // 'winston' and 'winston-transport' from here, not from this repository.
  link(path.join(root, 'node_modules', 'winston3'), 'winston');
  for (const dependency of ['winston-transport', 'logform', 'triple-beam']) {
    link(path.join(root, 'node_modules', dependency), dependency);
  }
  link(path.join(root, 'node_modules', '@types', 'node'), path.join('@types', 'node'));
  // A dependency whose name matches one of the bundled Winston 2.x module
  // declarations in lib/index.d.ts: the Winston 3.x typings must not shadow it.
  fs.mkdirSync(path.join(modules, 'manager'));
  fs.writeFileSync(path.join(modules, 'manager', 'package.json'), '{"name": "manager", "main": "index.js"}');
  fs.writeFileSync(path.join(modules, 'manager', 'index.js'), 'exports.hire = () => 1;');
  fs.writeFileSync(path.join(modules, 'manager', 'index.d.ts'), 'export declare function hire(): number;');
});

afterAll(() => {
  if (consumer) {
    fs.rmSync(consumer, {recursive: true, force: true});
  }
});

function typecheck(files: string[], extra: object = {}): string {
  write('tsconfig.json', JSON.stringify({
    compilerOptions: {
      strict: true,
      module: 'node16',
      moduleResolution: 'node16',
      esModuleInterop: true,
      // Resolve the package's own imports from the consumer's node_modules.
      preserveSymlinks: true,
      noEmit: true,
      types: ['node'],
      ...extra,
    },
    files,
  }));
  try {
    execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], {cwd: consumer, encoding: 'utf8'});
    return '';
  } catch (error: any) {
    // @types/node itself does not pass a full check with every TypeScript
    // version; everything else (this package's declarations included) must.
    return `${error.stdout}${error.stderr}`.split('\n')
      .filter((line) => line.trim() && !line.startsWith('node_modules/@types/node/') && !/^\s/.test(line))
      .join('\n');
  }
}

function write(file: string, content: string) {
  fs.writeFileSync(path.join(consumer, file), content);
}

function run(file: string): string {
  return execFileSync(process.execPath, [file], {cwd: consumer, encoding: 'utf8'}).trim();
}

describe('import paths', () => {
  test('CommonJS: winston-logstash/winston3 is the Winston 3.x transport', () => {
    write('cjs.js', `
      const latest = require('winston-logstash/lib/winston-logstash-latest');
      const latestJs = require('winston-logstash/lib/winston-logstash-latest.js');
      const alias = require('winston-logstash/winston3');
      const aliasJs = require('winston-logstash/winston3.js');
      const main = require('winston-logstash');
      console.log(JSON.stringify({
        same: alias === latest && aliasJs === latest && latestJs === latest,
        type: typeof alias,
        name: new alias({host: '192.0.2.1', port: 9, max_connect_retries: 0}).name,
        mainKeys: Object.keys(main),
      }));
      process.exit(0);
    `);

    expect(JSON.parse(run('cjs.js'))).toEqual({
      same: true,
      type: 'function',
      name: 'logstash',
      // The package root (Winston 2.x) is unchanged.
      mainKeys: ['Logstash'],
    });
  });

  test('ESM: the alias and the deep import give the same default export', () => {
    write('esm.mjs', `
      import alias from 'winston-logstash/winston3.js';
      import latest from 'winston-logstash/lib/winston-logstash-latest.js';
      console.log(alias === latest && typeof alias === 'function');
      process.exit(0);
    `);

    expect(run('esm.mjs')).toBe('true');
  });

  test('TypeScript: winston-logstash/winston3 is typed (CommonJS and ESM consumers)', () => {
    write('cjs.ts', `
      import LogstashTransport = require('winston-logstash/winston3');
      import {hire} from 'manager';
      const transport: LogstashTransport = new LogstashTransport({host: 'logstash', port: 28777, max_queue_size: 10});
      const queued: number = transport.getStats().queueLength;
      new LogstashTransport({port: 28777, host: '127.0.0.1', level: 'info'});
      const options: LogstashTransport.LogstashTransportOptions = {ssl_enable: true, ca_content: 'pem'};
      const retry: LogstashTransport.RetryStrategy = {strategy: 'fixedDelay', maxConnectRetries: 1, delayBeforeRetryMs: 1};
      new LogstashTransport({...options, retryStrategy: retry});
      // @ts-expect-error unknown options are rejected, so the types are real
      new LogstashTransport({no_such_option: true});
      // @ts-expect-error internal types are not exported
      export type Entry = LogstashTransport.LogEntry;
      export {queued, hire};
    `);
    write('esm.mts', `
      import LogstashTransport from 'winston-logstash/winston3.js';
      import winston from 'winston';
      const transport = new LogstashTransport({host: 'logstash'});
      winston.createLogger({transports: [transport]});
      transport.close();
      // @ts-expect-error unknown options are rejected
      new LogstashTransport({no_such_option: true});
    `);

    // Checked against Winston 3 typings and without skipLibCheck, so errors
    // inside the published declarations are reported too.
    expect(typecheck(['cjs.ts', 'esm.mts'])).toBe('');
  }, 30000);

  test('TypeScript: the deep import stays untyped, so existing code compiles as before', () => {
    write('deep.ts', `
      import Latest = require('winston-logstash/lib/winston-logstash-latest');
      // Anything goes on an untyped import, as before this alias existed.
      const transport = new Latest({port: process.env.PORT, node_name: 'node', anything: true});
      transport.manager.close();
    `);

    expect(typecheck(['deep.ts'], {noImplicitAny: false})).toBe('');
    // Under noImplicitAny it is still the same TS7016 as before.
    expect(typecheck(['deep.ts'])).toMatch(/TS7016/);
  }, 30000);

  test('TypeScript: the package root keeps its Winston 2.x typings', () => {
    write('main.ts', `
      import {Logstash} from 'winston-logstash';
      new Logstash({host: 'logstash', port: 28777, node_name: 'node'});
    `);

    // lib/index.d.ts is written against Winston 2.x; this project has
    // Winston 3 installed, so only the consumer code is checked here.
    expect(typecheck(['main.ts'], {skipLibCheck: true})).toBe('');
  }, 30000);

  test('the committed typings match a fresh build', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'winston-logstash-dts-'));
    try {
      const tmp = path.join(scratch, 'tmp');
      fs.mkdirSync(path.join(scratch, 'lib'));
      execFileSync(process.execPath, [tsc, '--project', 'tsconfig.types.json', '--outDir', tmp], {cwd: root});
      execFileSync(process.execPath, [path.join(root, 'scripts', 'build-index-dts.js')], {
        cwd: root,
        env: {...process.env, DTS_TMP_DIR: tmp, DTS_OUT_DIR: scratch},
      });

      // If this fails, run `npm run build` and commit lib/ and winston3.d.ts.
      for (const file of ['lib/index.d.ts', 'winston3.d.ts']) {
        expect(fs.readFileSync(path.join(scratch, file), 'utf8')).toBe(fs.readFileSync(path.join(root, file), 'utf8'));
      }
      expect(fs.existsSync(tmp)).toBe(false);
    } finally {
      fs.rmSync(scratch, {recursive: true, force: true});
    }
  }, 60000);

  test('the alias files are published', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

    expect(pkg.files).toEqual(expect.arrayContaining(['lib/', 'winston3.js', 'winston3.d.ts']));
    // No exports map: it would block every deep import that it doesn't list.
    expect(pkg.exports).toBeUndefined();
    expect(pkg.main).toBe('./lib/winston-logstash');
    expect(pkg.types).toBe('./lib/index.d.ts');
    for (const file of ['winston3.js', 'winston3.d.ts']) {
      expect(fs.existsSync(path.join(root, file))).toBe(true);
    }
    // The deep import deliberately has no declarations (see AGENTS.md).
    expect(fs.existsSync(path.join(root, 'lib', 'winston-logstash-latest.d.ts'))).toBe(false);
  });
});
