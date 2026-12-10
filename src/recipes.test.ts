import {describe, expect, test, beforeEach, afterEach} from '@jest/globals';
import net from 'net';
import path from 'path';
import {spawn} from 'child_process';

// The shutdown recipes in docs/recipes.md, run as written in a child
// process against a local server: SIGTERM in a container, and a serverless
// handler that is invoked more than once in the same process.

const root = path.resolve(__dirname, '..');

// Compile the TypeScript source on the fly, as jest does.
const prelude = `
  const babel = require('@babel/core');
  require.extensions['.ts'] = (module, file) => module._compile(babel.transformFileSync(file).code, file);
  const winston = require('winston3');
  const LogstashTransport = require(${JSON.stringify(path.join(root, 'src', 'winston-logstash-latest.ts'))});
`;

function run(script: string, onReady?: (child: ReturnType<typeof spawn>) => void) {
  return new Promise<{code: number | null; output: string; stderr: string}>((resolve) => {
    const child = spawn(process.execPath, ['-e', prelude + script], {cwd: root});
    // Only stdout is checked: tools may print warnings (e.g. Browserslist's
    // "data is old") to stderr.
    let output = '';
    let stderr = '';
    let ready = false;
    child.stdout.on('data', (data) => {
      output += data;
      if (!ready && output.split('\n').includes('ready')) {
        ready = true;
        onReady?.(child);
      }
    });
    child.stderr.on('data', (data) => stderr += data);
    const killer = setTimeout(() => child.kill('SIGKILL'), 20000);
    // 'close' comes after stdout and stderr have ended; 'exit' may not.
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({code, output, stderr});
    });
  });
}

describe('Shutdown recipes', () => {
  let server: net.Server;
  let port: number;
  let lines: string[];
  let openConnections: Set<Promise<void>>;

  beforeEach(async () => {
    lines = [];
    openConnections = new Set();
    server = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (data) => {
        buffer += data.toString();
        const parts = buffer.split('\n');
        buffer = parts.pop()!;
        lines.push(...parts);
      });
      socket.on('error', () => {});
      openConnections.add(new Promise((resolve) => socket.on('close', () => resolve())));
    });
    port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // Every byte the child sent has been read once its sockets are closed.
  const received = async () => {
    await Promise.all(openConnections);
    return lines.map((line) => JSON.parse(line).message);
  };

  test('SIGTERM: delivers every queued entry before the process exits', async () => {
    const total = 2000;
    const {code, output, stderr} = await run(`
      const transport = new LogstashTransport({
        host: '127.0.0.1',
        port: ${port},
        max_queue_size: 10000,
        close_timeout_ms: 5000,
      });
      const logger = winston.createLogger({transports: [transport]});
      logger.on('error', (error) => console.error('logging error:', error.message));

      process.once('SIGTERM', () => {
        logger.info('shutting down');
        transport.once('finish', () => process.exit(0));
        logger.end();
      });

      for (let i = 0; i < ${total}; i++) {
        logger.info('entry ' + i);
      }
      setInterval(() => {}, 1000); // keep running, like a server
      console.log('ready');
    `, (child) => child.kill('SIGTERM'));

    expect(output.split('\n')).toContain('ready');
    expect(stderr).not.toContain('logging error');
    expect(code).toBe(0);
    const messages = await received();
    expect(messages).toHaveLength(total + 1);
    expect(messages[total]).toBe('shutting down');
    expect(new Set(messages).size).toBe(total + 1);
  }, 30000);

  test('serverless: each invocation delivers its entries, also in a reused process', async () => {
    const {code, output, stderr} = await run(`
      const handler = async (event) => {
        const transport = new LogstashTransport({host: '127.0.0.1', port: ${port}, max_queue_size: 1000, close_timeout_ms: 2000});
        const logger = winston.createLogger({transports: [transport]});
        logger.on('error', (error) => console.error('logging error:', error.message));
        try {
          for (let i = 0; i < 100; i++) {
            logger.info('invocation ' + event.id + ' entry ' + i);
          }
        } finally {
          await new Promise((resolve) => {
            transport.once('finish', resolve);
            logger.end();
          });
        }
      };
      (async () => {
        // A warm runtime calls the handler again in the same process.
        for (let id = 0; id < 3; id++) {
          await handler({id});
        }
        console.log('done');
      })();
    `);

    expect(output.trim()).toBe('done');
    expect(stderr).not.toContain('logging error');
    expect(code).toBe(0);
    const messages = await received();
    expect(messages).toHaveLength(300);
    expect(new Set(messages).size).toBe(300);
  }, 30000);
});
