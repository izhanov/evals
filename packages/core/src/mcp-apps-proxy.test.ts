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
});
