import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildProxiedRequest,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createProxyState,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_RESOURCE_MIME_TYPE,
  MODERN_PROTOCOL_VERSION,
  parseMcpHttpBody,
  parseProxyCliArgs,
  PROTOCOL_VERSION_META_KEY,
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
        'example/other': { enabled: true },
        [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/plain'], extra: 1 },
      },
    });

    expect(result).toEqual({
      roots: { listChanged: true },
      extensions: {
        'example/other': { enabled: true },
        [MCP_APPS_EXTENSION_ID]: {
          mimeTypes: ['text/plain', MCP_APPS_RESOURCE_MIME_TYPE],
          extra: 1,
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
  it('injects capability on initialize and attaches 2026-07-28 _meta on calls', () => {
    const state = createProxyState();

    const init = buildProxiedRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: { sampling: {} },
          clientInfo: { name: 'codex', version: '1.0.0' },
        },
      },
      state
    );

    expect(init?.headers).toEqual({});
    expect(init?.body.params.capabilities).toEqual({
      sampling: {},
      extensions: {
        [MCP_APPS_EXTENSION_ID]: {
          mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
        },
      },
    });

    const notification = buildProxiedRequest(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      state
    );
    expect(notification).toBeNull();

    const listTools = buildProxiedRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      state
    );
    expect(listTools?.headers).toEqual({
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
    });
    expect(listTools?.body.params._meta).toEqual({
      [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
      [CLIENT_CAPABILITIES_META_KEY]: {
        sampling: {},
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
          },
        },
      },
      [CLIENT_INFO_META_KEY]: { name: 'codex', version: '1.0.0' },
    });
  });
});

describe('parseMcpHttpBody', () => {
  it('parses JSON and SSE bodies', () => {
    expect(
      parseMcpHttpBody(
        '{"jsonrpc":"2.0","id":1,"result":{}}',
        'application/json'
      )
    ).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);

    expect(
      parseMcpHttpBody(
        'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n',
        'text/event-stream; charset=utf-8'
      )
    ).toEqual([{ jsonrpc: '2.0', id: 2, result: { tools: [] } }]);
  });
});

describe('parseProxyCliArgs', () => {
  it('parses flags and child command after --', () => {
    expect(
      parseProxyCliArgs([
        '--access-token',
        'tok',
        '--features',
        'debugging,database',
        '--api-url',
        'http://127.0.0.1:54321',
        '--',
        'node',
        '/tmp/cli.js',
        '--http',
      ])
    ).toEqual({
      accessToken: 'tok',
      features: 'debugging,database',
      apiUrl: 'http://127.0.0.1:54321',
      childCommand: 'node',
      childArgs: ['/tmp/cli.js', '--http'],
    });
  });

  it('rejects missing separator or token', () => {
    expect(() => parseProxyCliArgs(['--access-token', 'tok'])).toThrow(
      'separator'
    );
    expect(() => parseProxyCliArgs(['--', 'node', 'x.js'])).toThrow(
      '--access-token'
    );
  });
});

describe('mcp-apps-proxy stdio-to-HTTP', () => {
  it('forwards requests with experimental_apps=true and capability metadata', async () => {
    const stubServerScript = `
      import { createServer } from 'node:http';
      const args = process.argv.slice(2);
      const port = Number(args[args.indexOf('--port') + 1]);
      const seen = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seen.push({
          url: req.url,
          auth: req.headers.authorization,
          proto: req.headers['mcp-protocol-version'],
          method: body.method,
          meta: body.params?._meta,
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { echo: seen[seen.length - 1] },
        }));
      });
      server.listen(port, '127.0.0.1');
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
        result: { echo: { url: string; auth: string; method: string } };
      };
      expect(initRes.id).toBe(1);
      expect(initRes.result.echo.url).toContain('experimental_apps=true');
      expect(initRes.result.echo.url).toContain(
        'features=debugging%2Cdatabase'
      );
      expect(initRes.result.echo.auth).toBe('Bearer test-token');

      const toolsPromise = nextLine();
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`
      );
      const toolsRes = (await toolsPromise) as {
        id: number;
        result: {
          echo: {
            proto: string;
            meta: Record<string, unknown>;
          };
        };
      };
      expect(toolsRes.id).toBe(2);
      expect(toolsRes.result.echo.proto).toBe(MODERN_PROTOCOL_VERSION);
      expect(toolsRes.result.echo.meta[CLIENT_CAPABILITIES_META_KEY]).toEqual({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
          },
        },
      });
    } finally {
      child.stdin.end();
      await once(child, 'exit');
    }
    expect(stderr).toBe('');
  });
});
