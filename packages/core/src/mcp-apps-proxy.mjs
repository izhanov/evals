import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APPS_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const CLIENT_CAPABILITIES_META_KEY =
  'io.modelcontextprotocol/clientCapabilities';
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
export const PROTOCOL_VERSION_META_KEY =
  'io.modelcontextprotocol/protocolVersion';

const DEFAULT_SECRET_URL_TEMPLATE =
  'https://supabase.com/dashboard/mcp/secrets?ref={ref}&name={name}';
const PRODUCTION_API_ORIGINS = {
  'https://api.supabase.com': true,
  'https://api.supabase.green': true,
};

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withAppsExtension(capabilities) {
  const base = isRecord(capabilities) ? capabilities : {};
  const existingExtensions = isRecord(base.extensions) ? base.extensions : {};
  const existingUi = isRecord(existingExtensions[MCP_APPS_EXTENSION_ID])
    ? existingExtensions[MCP_APPS_EXTENSION_ID]
    : {};
  const existingMimeTypes = Array.isArray(existingUi.mimeTypes)
    ? existingUi.mimeTypes.filter((v) => typeof v === 'string')
    : [];
  const mimeTypes = existingMimeTypes.includes(MCP_APPS_RESOURCE_MIME_TYPE)
    ? existingMimeTypes
    : [...existingMimeTypes, MCP_APPS_RESOURCE_MIME_TYPE];

  return {
    ...base,
    extensions: {
      ...existingExtensions,
      [MCP_APPS_EXTENSION_ID]: {
        ...existingUi,
        mimeTypes,
      },
    },
  };
}

export function createProxyState() {
  return {
    capabilities: withAppsExtension({}),
    clientInfo: undefined,
  };
}

export function buildProxiedRequest(message, state) {
  if (!isRecord(message)) return null;

  if (message.method === 'initialize') {
    const params = isRecord(message.params) ? message.params : {};
    state.capabilities = withAppsExtension(params.capabilities);
    if (isRecord(params.clientInfo)) {
      state.clientInfo = params.clientInfo;
    }
    return {
      body: {
        ...message,
        params: {
          ...params,
          capabilities: state.capabilities,
        },
      },
      headers: {},
    };
  }

  // Stateless HTTP mode drops client notifications.
  if (message.id === undefined) {
    return null;
  }

  const params = isRecord(message.params) ? message.params : {};
  const existingMeta = isRecord(params._meta) ? params._meta : {};
  return {
    body: {
      ...message,
      params: {
        ...params,
        _meta: {
          ...existingMeta,
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: state.capabilities,
          ...(state.clientInfo
            ? { [CLIENT_INFO_META_KEY]: state.clientInfo }
            : {}),
        },
      },
    },
    headers: {
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
    },
  };
}

export function parseMcpHttpBody(text, contentType = '') {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const messages = [];
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    }
    return messages;
  }

  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function parseProxyCliArgs(argv) {
  const separator = argv.indexOf('--');
  if (separator === -1) {
    throw new Error(
      'mcp-apps-proxy: expected `-- <child-command> [args...]` separator'
    );
  }
  const ownArgs = argv.slice(0, separator);
  const child = argv.slice(separator + 1);
  if (child.length === 0) {
    throw new Error('mcp-apps-proxy: missing child command after `--`');
  }

  let accessToken;
  let features;
  let apiUrl;
  for (let i = 0; i < ownArgs.length; i += 1) {
    const flag = ownArgs[i];
    const value = ownArgs[i + 1];
    if (flag === '--access-token') {
      accessToken = value;
      i += 1;
    } else if (flag === '--features') {
      features = value;
      i += 1;
    } else if (flag === '--api-url') {
      apiUrl = value;
      i += 1;
    } else {
      throw new Error(`mcp-apps-proxy: unknown flag ${flag}`);
    }
  }

  if (!accessToken) {
    throw new Error('mcp-apps-proxy: missing --access-token');
  }

  return {
    accessToken,
    features,
    apiUrl,
    childCommand: child[0],
    childArgs: child.slice(1),
  };
}

async function getFreePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  if (!address || typeof address === 'string') {
    throw new Error('mcp-apps-proxy: failed to allocate loopback port');
  }
  return address.port;
}

async function waitForPort(port, child, getStderr, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `mcp-apps-proxy: child MCP server exited with code ${child.exitCode}: ${getStderr()}`
      );
    }
    const { promise: connectedPromise, resolve } = Promise.withResolvers();
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.end();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    if (await connectedPromise) return;
    const { promise: delayPromise, resolve: resolveDelay } =
      Promise.withResolvers();
    setTimeout(resolveDelay, 50);
    await delayPromise;
  }
  throw new Error(
    `mcp-apps-proxy: timed out waiting for HTTP MCP server on port ${port}: ${getStderr()}`
  );
}

async function runProxy(argv) {
  const { accessToken, features, apiUrl, childCommand, childArgs } =
    parseProxyCliArgs(argv);

  const port = await getFreePort();
  const spawnArgs = [...childArgs, '--port', String(port)];
  if (apiUrl) {
    spawnArgs.push('--api-url', apiUrl);
    if (!PRODUCTION_API_ORIGINS[new URL(apiUrl).origin]) {
      spawnArgs.push('--secret-url-template', DEFAULT_SECRET_URL_TEMPLATE);
    }
  }

  let stderrChunks = '';
  const child = spawn(childCommand, spawnArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: process.env,
  });
  child.stderr?.on('data', (chunk) => {
    const text = String(chunk);
    stderrChunks = (stderrChunks + text).slice(-4096);
    process.stderr.write(text);
  });

  const cleanup = () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
    }
  };
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });

  await waitForPort(port, child, () => stderrChunks);

  const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
  endpoint.searchParams.set('experimental_apps', 'true');
  if (features) {
    endpoint.searchParams.set('features', features);
  }

  const state = createProxyState();
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch (err) {
        process.stderr.write(`mcp-apps-proxy: invalid JSON on stdin: ${err}\n`);
        return;
      }

      const proxied = buildProxiedRequest(message, state);
      if (!proxied) return;

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${accessToken}`,
            ...proxied.headers,
          },
          body: JSON.stringify(proxied.body),
        });
        const text = await response.text();
        const responses = parseMcpHttpBody(
          text,
          response.headers.get('content-type') ?? ''
        );
        for (const res of responses) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        }
      } catch (err) {
        const errorResponse = {
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        };
        process.stdout.write(`${JSON.stringify(errorResponse)}\n`);
      }
    });
  });

  rl.once('close', () => {
    chain.finally(() => {
      cleanup();
      process.exit(0);
    });
  });
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runProxy(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
    );
    process.exit(1);
  });
}
