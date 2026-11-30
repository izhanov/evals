import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildProxiedRequest,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createProxyState,
  DEFAULT_PROTOCOL_VERSION,
  encodeMcpNameHeader,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_RESOURCE_MIME_TYPE,
  PROTOCOL_VERSION_META_KEY,
  parseMcpHttpBody,
  parseProxyCliArgs,
  withAppsExtension,
} from './mcp-apps-proxy.mjs';
const PROXY_PATH = fileURLToPath(
  new URL('./mcp-apps-proxy.mjs', import.meta.url)
);

describe('withAppsExtension', () => {
  it('merges MCP Apps mime type into existing capabilities', () => {
    const result = withAppsExtension({
      roots: { listChanged: true },
      extensions: {
        'example/custom': { enabled: true },
      },
    });
    expect(result).toEqual({
      roots: { listChanged: true },
      extensions: {
        'example/custom': { enabled: true },
        [MCP_APPS_EXTENSION_ID]: {
          mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
        },
      },
    });
  });

  it('avoids duplicating existing mime type', () => {
    const result = withAppsExtension({
      extensions: {
        [MCP_APPS_EXTENSION_ID]: {
          mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
        },
      },
    });
    expect(result.extensions[MCP_APPS_EXTENSION_ID].mimeTypes).toEqual([
      MCP_APPS_RESOURCE_MIME_TYPE,
    ]);
  });
});

describe('buildProxiedRequest', () => {
  it('injects capability on initialize and attaches 2026-07-28 headers and _meta on calls', () => {
    const state = createProxyState();
    const init = buildProxiedRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: { sampling: {} },
          clientInfo: { name: 'codex', version: '0.1.0' },
        },
      },
      state
    );
    expect(init.skip).toBeUndefined();
    expect(init.headers).toEqual({});
    expect(init.body.params.capabilities).toEqual({
      sampling: {},
      extensions: {
        [MCP_APPS_EXTENSION_ID]: {
          mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
        },
      },
    });

    const notif = buildProxiedRequest(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      state
    );
    expect(notif.skip).toBe(true);

    const list = buildProxiedRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      state
    );
    expect(list.headers).toEqual({
      'MCP-Protocol-Version': DEFAULT_PROTOCOL_VERSION,
      'Mcp-Method': 'tools/list',
    });

    const call = buildProxiedRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'show_issues', arguments: {} },
      },
      state
    );
    expect(call.headers).toEqual({
      'MCP-Protocol-Version': DEFAULT_PROTOCOL_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'show_issues',
    });
    expect(call.body.params._meta).toEqual({
      [PROTOCOL_VERSION_META_KEY]: DEFAULT_PROTOCOL_VERSION,
      [CLIENT_CAPABILITIES_META_KEY]: state.capabilities,
      [CLIENT_INFO_META_KEY]: { name: 'codex', version: '0.1.0' },
    });
  });
});

describe('parseMcpHttpBody', () => {
  it('parses JSON and SSE responses', () => {
    expect(
      parseMcpHttpBody(
        '{"jsonrpc":"2.0","id":1,"result":{}}',
        'application/json'
      )
    ).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);

    const sse = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}',
      '',
      'data: [DONE]',
    ].join('\n');
    expect(parseMcpHttpBody(sse, 'text/event-stream')).toEqual([
      { jsonrpc: '2.0', id: 2, result: { tools: [] } },
    ]);
  });
});

describe('parseProxyCliArgs', () => {
  it('splits proxy flags from child command after --', () => {
    const parsed = parseProxyCliArgs([
      '--access-token',
      'tok',
      '--features',
      'debugging,database',
      '--api-url',
      'http://127.0.0.1:54321',
      '--',
      'node',
      '/path/to/cli.js',
      '--http',
    ]);
    expect(parsed).toEqual({
      accessToken: 'tok',
      features: 'debugging,database',
      apiUrl: 'http://127.0.0.1:54321',
      requestTimeoutMs: 60_000,
      childCommand: 'node',
      childArgs: ['/path/to/cli.js', '--http'],
    });
  });

  it('rejects missing separator or token', () => {
    expect(() => parseProxyCliArgs(['--access-token', 'tok'])).toThrow(
      /missing `--`/
    );
    expect(() => parseProxyCliArgs(['--', 'node', 'cli.js'])).toThrow(
      /missing --access-token/
    );
  });
});

describe('mcp-apps-proxy stdio-to-HTTP', () => {
  it('uses child-reported port 0 URL, sends MCP v2 headers, and handles errors, timeouts, and cancellation', async () => {
    const stubServerScript = `
      import { createServer } from 'node:http';
      const args = process.argv.slice(2);
      const portIdx = args.indexOf('--port');
      const port = Number(args[portIdx + 1]);
      if (port !== 0) throw new Error('expected --port 0');
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'tools/call' && body.params?.name === 'slow') {
          await new Promise((r) => setTimeout(r, 3000));
        }
        if (body.method === 'tools/call' && body.params?.name === 'empty') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('');
          return;
        }
        if (body.method === 'tools/call' && body.params?.name === 'bad_http') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad request' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            echo: {
              url: req.url,
              auth: req.headers.authorization,
              protocolVersion: req.headers['mcp-protocol-version'],
              mcpMethod: req.headers['mcp-method'],
              mcpName: req.headers['mcp-name'],
              capabilities: body.params?.capabilities,
              meta: body.params?._meta,
            },
          },
        }));
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        console.error(\`Supabase MCP server listening on http://127.0.0.1:\${addr.port}/mcp\`);
      });
    `;

    const child = spawn(
      process.execPath,
      [
        PROXY_PATH,
        '--access-token',
        'test-token',
        '--features',
        'debugging,database',
        '--api-url',
        'http://127.0.0.1:9999',
        '--request-timeout-ms',
        '800',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        stubServerScript,
        '--',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const lines = createInterface({ input: child.stdout });
    const nextLine = () => {
      const { promise, resolve } =
        Promise.withResolvers<Record<string, unknown>>();
      lines.once('line', (line) => resolve(JSON.parse(line)));
      return promise;
    };

    try {
      const initPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '0.1.0' },
          },
        })}\n`
      );
      const initRes = (await initPromise) as {
        id: number;
        result: {
          echo: {
            url: string;
            auth: string;
            capabilities: Record<string, unknown>;
          };
        };
      };
      expect(initRes).not.toHaveProperty('error');
      expect(initRes.id).toBe(1);
      expect(initRes.result.echo.url).toContain('experimental_apps=true');
      expect(initRes.result.echo.url).toContain(
        'features=debugging%2Cdatabase'
      );
      expect(initRes.result.echo.auth).toBe('Bearer test-token');
      expect(initRes.result.echo.capabilities).toEqual({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
          },
        },
      });

      const callPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'show_issues', arguments: {} },
        })}\n`
      );
      const callRes = (await callPromise) as {
        id: number;
        result: {
          echo: {
            protocolVersion: string;
            mcpMethod: string;
            mcpName: string;
            meta: Record<string, unknown>;
          };
        };
      };
      expect(callRes.id).toBe(2);
      expect(callRes.result.echo.protocolVersion).toBe(
        DEFAULT_PROTOCOL_VERSION
      );
      expect(callRes.result.echo.mcpMethod).toBe('tools/call');
      expect(callRes.result.echo.mcpName).toBe('show_issues');
      expect(callRes.result.echo.meta[CLIENT_CAPABILITIES_META_KEY]).toEqual({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
          },
        },
      });

      // Empty HTTP 200 body must return a correlated JSON-RPC error.
      const emptyPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'empty', arguments: {} },
        })}\n`
      );
      const emptyRes = (await emptyPromise) as {
        id: number;
        error?: { code: number; message: string };
      };
      expect(emptyRes.id).toBe(3);
      expect(emptyRes.error?.message).toMatch(/empty response/i);

      // Plain JSON HTTP 400 error must return a correlated JSON-RPC error.
      const badHttpPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'bad_http', arguments: {} },
        })}\n`
      );
      const badHttpRes = (await badHttpPromise) as {
        id: number;
        error?: { code: number; message: string };
      };
      expect(badHttpRes.id).toBe(4);
      expect(badHttpRes.error?.message).toMatch(/400/);

      // Slow request times out and returns a correlated error without stranding later calls.
      const slowPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'slow', arguments: {} },
        })}\n`
      );
      const slowRes = (await slowPromise) as {
        id: number;
        error?: { code: number; message: string };
      };
      expect(slowRes.id).toBe(5);
      expect(slowRes.error?.message).toMatch(/timed out/i);

      // Cancelled request is aborted cleanly while a subsequent fast request still succeeds.
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'slow', arguments: {} },
        })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 6 },
        })}\n`
      );
      const afterCancelPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/list',
          params: {},
        })}\n`
      );
      const afterCancelRes = (await afterCancelPromise) as {
        id: number;
        result?: { echo?: { mcpMethod?: string } };
      };
      expect(afterCancelRes.id).toBe(7);
      expect(afterCancelRes.result?.echo?.mcpMethod).toBe('tools/list');
    } finally {
      child.stdin.end();
      await once(child, 'exit');
    }
    expect(stderr).toBe('');
  });

  it('encodes Mcp-Name using the SDK 2.0.0 base64 sentinel for non-ASCII, whitespace, and literal sentinels', () => {
    const decodeSdkSentinel = (header: string): string => {
      if (header.startsWith('=?base64?') && header.endsWith('?=')) {
        return Buffer.from(header.slice(9, -2), 'base64').toString('utf8');
      }
      return header;
    };

    expect(encodeMcpNameHeader('show_issues')).toBe('show_issues');
    for (const raw of [
      'file:///café.txt',
      ' show_issues ',
      '=?base64?Zm9v?=',
    ]) {
      const encoded = encodeMcpNameHeader(raw);
      expect(encoded.startsWith('=?base64?')).toBe(true);
      expect(encoded.endsWith('?=')).toBe(true);
      expect(decodeSdkSentinel(encoded)).toBe(raw);
    }
  });

  it('never forwards a mismatched-id HTTP response onto another concurrent request', async () => {
    const stubServerScript = `
      import { createServer } from 'node:http';
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
          return;
        }
        if (body.id === 10) {
          // Wrong id for request 10.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 11, result: { bogus: true } }));
          return;
        }
        if (body.id === 11) {
          await new Promise((r) => setTimeout(r, 80));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 11, result: { real: true } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        console.error(\`Supabase MCP server listening on http://127.0.0.1:\${addr.port}/mcp\`);
      });
    `;

    const child = spawn(
      process.execPath,
      [
        PROXY_PATH,
        '--access-token',
        'test-token',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        stubServerScript,
        '--',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const lines: Array<Record<string, unknown>> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => lines.push(JSON.parse(line)));

    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`
      );
      await new Promise<void>((resolve) => {
        const check = () =>
          lines.length >= 1 ? resolve() : setTimeout(check, 10);
        check();
      });

      child.stdin.write(
        [
          JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/list',
            params: {},
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/list',
            params: {},
          }),
        ].join('\n') + '\n'
      );
      await new Promise<void>((resolve) => {
        const check = () =>
          lines.length >= 3 ? resolve() : setTimeout(check, 10);
        check();
      });

      const res10 = lines.filter((m) => m.id === 10);
      const res11 = lines.filter((m) => m.id === 11);
      expect(res10).toHaveLength(1);
      expect(res10[0]).toHaveProperty('error');
      expect(res11).toHaveLength(1);
      expect(res11[0].result).toEqual({ real: true });
    } finally {
      child.stdin.end();
      await once(child, 'exit');
    }
  });

  it('prevents a coalesced cancelled request from reaching HTTP or emitting a response', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mcp-proxy-cancel-'));
    const logPath = join(tmpDir, 'received.jsonl');
    const stubServerScript = `
      import { appendFileSync } from 'node:fs';
      import { createServer } from 'node:http';
      const logPath = ${JSON.stringify(logPath)};
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        appendFileSync(logPath, JSON.stringify({ id: body.id, method: body.method }) + '\\n');
        if (body.method === 'initialize') {
          await new Promise((r) => setTimeout(r, 80));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        console.error(\`Supabase MCP server listening on http://127.0.0.1:\${addr.port}/mcp\`);
      });
    `;

    const child = spawn(
      process.execPath,
      [
        PROXY_PATH,
        '--access-token',
        'test-token',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        stubServerScript,
        '--',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const lines: Array<Record<string, unknown>> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => lines.push(JSON.parse(line)));

    try {
      child.stdin.write(
        [
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {},
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'show_issues', arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 2 },
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/list',
            params: {},
          }),
        ].join('\n') + '\n'
      );
      await new Promise<void>((resolve) => {
        const check = () =>
          lines.length >= 2 ? resolve() : setTimeout(check, 10);
        check();
      });
      // Give any stray dispatch a chance to land before closing stdin.
      await new Promise((r) => setTimeout(r, 60));
      child.stdin.end();
      await once(child, 'exit');

      expect(lines.map((m) => m.id)).toEqual([1, 3]);
      const received = readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { id: number; method: string });
      expect(received.map((r) => r.id)).toEqual([1, 3]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reaps the detached child when terminated with SIGTERM before readiness', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mcp-proxy-sigterm-'));
    const pidPath = join(tmpDir, 'child.pid');
    const neverReadyScript = `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;

    const proxy = spawn(
      process.execPath,
      [
        PROXY_PATH,
        '--access-token',
        'test-token',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        neverReadyScript,
        '--',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    try {
      let childPid = 0;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const raw = readFileSync(pidPath, 'utf8').trim();
          if (raw) {
            childPid = Number(raw);
            break;
          }
        } catch {
          // Child has not written pid file yet.
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(childPid).toBeGreaterThan(0);

      proxy.kill('SIGTERM');
      await once(proxy, 'exit');

      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('escalates to process-group SIGKILL when launcher exits before a SIGTERM-ignoring descendant', async () => {
    if (process.platform === 'win32') return;
    const tmpDir = mkdtempSync(join(tmpdir(), 'mcp-proxy-pgroup-'));
    const pidPath = join(tmpDir, 'descendant.pid');
    const descendantScript = `
      import { writeFileSync } from 'node:fs';
      process.on('SIGTERM', () => {});
      writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const launcherScript = `
      import { spawn } from 'node:child_process';
      const sub = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(descendantScript)}], {
        stdio: 'ignore',
      });
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `;

    const proxy = spawn(
      process.execPath,
      [
        PROXY_PATH,
        '--access-token',
        'test-token',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        launcherScript,
        '--',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    let descendantPid = 0;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const raw = readFileSync(pidPath, 'utf8').trim();
          if (raw) {
            descendantPid = Number(raw);
            break;
          }
        } catch {
          // Descendant has not written pid file yet.
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(descendantPid).toBeGreaterThan(0);

      proxy.kill('SIGTERM');
      await once(proxy, 'exit');

      let alive = true;
      try {
        process.kill(descendantPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (descendantPid > 0) {
        try {
          process.kill(descendantPid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 10_000);
});
