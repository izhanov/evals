import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APPS_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
export const CLIENT_CAPABILITIES_META_KEY =
  'io.modelcontextprotocol/clientCapabilities';
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
export const PROTOCOL_VERSION_META_KEY =
  'io.modelcontextprotocol/protocolVersion';
export const DEFAULT_PROTOCOL_VERSION = '2026-07-28';
const DEFAULT_SECRET_URL_TEMPLATE =
  'https://supabase.com/dashboard/mcp/secrets?ref={ref}&name={name}';
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';
const LISTENING_LINE_RE =
  /Supabase MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s*$/;

const MCP_NAME_HEADER_SOURCE = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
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
    ? existingUi.mimeTypes.filter((value) => typeof value === 'string')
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
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    capabilities: withAppsExtension({}),
    clientInfo: { name: 'supabase-evals-mcp-apps-proxy', version: '1.0.0' },
  };
}

export function encodeMcpNameHeader(value) {
  const isPlainAscii = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value);
  const isSentinelLiteral =
    value.startsWith(BASE64_SENTINEL_PREFIX) &&
    value.endsWith(BASE64_SENTINEL_SUFFIX);
  if (isPlainAscii && !isSentinelLiteral) {
    return value;
  }
  return `${BASE64_SENTINEL_PREFIX}${Buffer.from(value, 'utf8').toString('base64')}${BASE64_SENTINEL_SUFFIX}`;
}

function resolveMcpNameHeader(method, params) {
  if (!Object.hasOwn(MCP_NAME_HEADER_SOURCE, method)) return undefined;
  const field = MCP_NAME_HEADER_SOURCE[method];
  const value = isRecord(params) ? params[field] : undefined;
  if (typeof value !== 'string') return undefined;
  return encodeMcpNameHeader(value);
}

export function buildProxiedRequest(message, state) {
  if (!isRecord(message)) {
    return { body: message, headers: {} };
  }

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

  if (message.id === undefined && typeof message.method === 'string') {
    // Stateless HTTP mode drops client notifications.
    return { skip: true, body: message, headers: {} };
  }

  const params = isRecord(message.params) ? message.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  const headers = {
    'MCP-Protocol-Version': state.protocolVersion,
  };
  if (typeof message.method === 'string') {
    headers['Mcp-Method'] = message.method;
    const mcpName = resolveMcpNameHeader(message.method, params);
    if (mcpName !== undefined) {
      headers['Mcp-Name'] = mcpName;
    }
  }

  return {
    body: {
      ...message,
      params: {
        ...params,
        _meta: {
          ...meta,
          [PROTOCOL_VERSION_META_KEY]: state.protocolVersion,
          [CLIENT_CAPABILITIES_META_KEY]: state.capabilities,
          [CLIENT_INFO_META_KEY]: state.clientInfo,
        },
      },
    },
    headers,
  };
}

export function parseMcpHttpBody(text, contentType = '') {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (contentType.includes('text/event-stream')) {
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
      if (Array.isArray(parsed)) {
        messages.push(...parsed);
      } else {
        messages.push(parsed);
      }
    }
    return messages;
  }

  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function parseProxyCliArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep === -1) {
    throw new Error('mcp-apps-proxy: missing `--` separator for child command');
  }
  const { values } = parseArgs({
    args: argv.slice(0, sep),
    options: {
      'access-token': { type: 'string' },
      features: { type: 'string' },
      'api-url': { type: 'string' },
      'request-timeout-ms': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  const accessToken = values['access-token'] ?? '';
  const features = values.features ?? '';
  const apiUrl = values['api-url'] ?? '';
  const requestTimeoutMs = values['request-timeout-ms']
    ? Number(values['request-timeout-ms'])
    : DEFAULT_REQUEST_TIMEOUT_MS;

  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error('mcp-apps-proxy: --request-timeout-ms must be positive');
  }

  const childArgs = argv.slice(sep + 1);
  if (childArgs.length === 0) {
    throw new Error('mcp-apps-proxy: missing child command after `--`');
  }
  if (!accessToken) {
    throw new Error('mcp-apps-proxy: missing --access-token');
  }
  return {
    accessToken,
    features,
    apiUrl,
    requestTimeoutMs,
    childCommand: childArgs[0],
    childArgs: childArgs.slice(1),
  };
}

function isJsonRpcResponseFor(value, id) {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    value.id === id &&
    ('result' in value || 'error' in value)
  );
}

function isValidServerNotification(value) {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    value.id === undefined &&
    typeof value.method === 'string' &&
    value.method.length > 0
  );
}

function makeJsonRpcError(id, code, message) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

function waitForChildUrl(child, timeoutMs = 30_000, signal) {
  return new Promise((resolve, reject) => {
    let stderrBuf = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      child.off('error', onError);
      child.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    const onAbort = () => {
      finish(
        reject,
        new Error('mcp-apps-proxy: interrupted while waiting for readiness')
      );
    };

    const onError = (err) => {
      finish(
        reject,
        new Error(`mcp-apps-proxy: failed to spawn child: ${err.message}`)
      );
    };

    const onExit = (code, exitSignal) => {
      const detail = exitSignal ? `signal ${exitSignal}` : `code ${code}`;
      finish(
        reject,
        new Error(
          `mcp-apps-proxy: child MCP server exited before ready (${detail}): ${stderrBuf}`
        )
      );
    };

    const timer = setTimeout(() => {
      finish(
        reject,
        new Error(
          `mcp-apps-proxy: timed out waiting for HTTP MCP server readiness: ${stderrBuf}`
        )
      );
    }, timeoutMs);

    const rl = createInterface({ input: child.stderr });
    rl.on('line', (line) => {
      stderrBuf += `${line}\n`;
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
      const match = line.match(LISTENING_LINE_RE);
      if (match) {
        finish(resolve, match[1]);
      }
    });

    child.on('error', onError);
    child.on('exit', onExit);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isProcessGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForGroupExit(child, pgid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const childDone = child.exitCode !== null || child.signalCode !== null;
    const groupDone = pgid === null || !isProcessGroupAlive(pgid);
    if (childDone && groupDone) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const childDone = child.exitCode !== null || child.signalCode !== null;
  const groupDone = pgid === null || !isProcessGroupAlive(pgid);
  return childDone && groupDone;
}

async function stopChild(child, graceMs = 2_000) {
  const pgid = process.platform !== 'win32' && child.pid ? child.pid : null;
  const childDone = child.exitCode !== null || child.signalCode !== null;
  if (childDone && (pgid === null || !isProcessGroupAlive(pgid))) return;

  const signalGroup = (signal) => {
    if (pgid !== null) {
      try {
        process.kill(-pgid, signal);
        return;
      } catch {
        // Fall back to direct child signal if process group already exited.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Child already gone.
    }
  };

  signalGroup('SIGTERM');
  const exitedCleanly = await waitForGroupExit(child, pgid, graceMs);
  if (!exitedCleanly) {
    signalGroup('SIGKILL');
    await waitForGroupExit(child, pgid, 500);
  }
}

export async function runProxy(argv) {
  const {
    accessToken,
    features,
    apiUrl,
    requestTimeoutMs,
    childCommand,
    childArgs,
  } = parseProxyCliArgs(argv);

  const spawnArgs = [...childArgs, '--port', '0'];
  if (apiUrl) {
    spawnArgs.push('--api-url', apiUrl);
    if (new URL(apiUrl).origin !== 'https://api.supabase.com') {
      spawnArgs.push('--secret-url-template', DEFAULT_SECRET_URL_TEMPLATE);
    }
  }

  const child = spawn(childCommand, spawnArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: process.env,
    detached: process.platform !== 'win32',
  });

  const inFlight = new Map();
  const pending = new Set();
  const startupController = new AbortController();
  let rl = null;
  let childDeadReason = null;
  let shuttingDown = null;

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      startupController.abort();
      rl?.close();
      for (const controller of inFlight.values()) {
        controller.abort(new Error('proxy shutting down'));
      }
      await Promise.allSettled(pending);
      await stopChild(child);
      process.exit(exitCode);
    })();
    return shuttingDown;
  };

  const onSigTerm = () => void shutdown(0);
  const onSigInt = () => void shutdown(0);
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);

  child.on('exit', (code, signal) => {
    childDeadReason = signal ? `signal ${signal}` : `code ${code}`;
    for (const controller of inFlight.values()) {
      controller.abort(new Error(`child exited (${childDeadReason})`));
    }
  });

  let baseUrl;
  try {
    baseUrl = await waitForChildUrl(child, 30_000, startupController.signal);
  } catch (err) {
    if (shuttingDown) {
      await shuttingDown;
      return;
    }
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigInt);
    await stopChild(child);
    throw err;
  }

  // Keep draining child stderr after readiness so the pipe never backpressures.
  child.stderr.resume();

  const endpoint = new URL(baseUrl);
  endpoint.searchParams.set('experimental_apps', 'true');
  if (features) {
    endpoint.searchParams.set('features', features);
  }

  const state = createProxyState();
  const writeMessage = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const forwardRequest = async (message, controller) => {
    const hasId = isRecord(message) && message.id !== undefined;
    const reqId = hasId ? message.id : undefined;

    if (controller?.signal.aborted) {
      if (hasId && controller.signal.reason !== 'cancelled') {
        const reason = controller.signal.reason;
        writeMessage(
          makeJsonRpcError(
            reqId,
            -32603,
            reason instanceof Error ? reason.message : String(reason)
          )
        );
      }
      if (hasId && inFlight.get(reqId) === controller) inFlight.delete(reqId);
      return;
    }

    const proxied = buildProxiedRequest(message, state);
    if (proxied.skip) {
      if (hasId && inFlight.get(reqId) === controller) inFlight.delete(reqId);
      return;
    }

    if (childDeadReason !== null) {
      if (hasId) {
        writeMessage(
          makeJsonRpcError(
            reqId,
            -32603,
            `HTTP MCP server is not running (${childDeadReason})`
          )
        );
      }
      if (hasId && inFlight.get(reqId) === controller) inFlight.delete(reqId);
      return;
    }

    const activeController = controller ?? new AbortController();
    const timeout = setTimeout(() => {
      activeController.abort(
        new Error(`HTTP MCP request timed out after ${requestTimeoutMs}ms`)
      );
    }, requestTimeoutMs);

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
        signal: activeController.signal,
      });

      const contentType = response.headers.get('content-type') ?? '';
      const text = await response.text();

      let parsed;
      try {
        parsed = parseMcpHttpBody(text, contentType);
      } catch (parseErr) {
        if (hasId) {
          writeMessage(
            makeJsonRpcError(
              reqId,
              -32603,
              `Invalid HTTP MCP response (status ${response.status}): ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }`
            )
          );
        }
        return;
      }

      if (!response.ok) {
        const matched = hasId
          ? parsed.find((m) => isJsonRpcResponseFor(m, reqId))
          : undefined;
        if (matched) {
          writeMessage(matched);
        } else if (hasId) {
          writeMessage(
            makeJsonRpcError(
              reqId,
              -32603,
              `HTTP MCP server returned ${response.status}: ${text.slice(0, 500)}`
            )
          );
        }
        return;
      }

      if (parsed.length === 0) {
        if (hasId) {
          writeMessage(
            makeJsonRpcError(
              reqId,
              -32603,
              'HTTP MCP server returned an empty response body'
            )
          );
        }
        return;
      }

      let replied = false;
      for (const item of parsed) {
        if (hasId && isJsonRpcResponseFor(item, reqId)) {
          if (!replied) {
            replied = true;
            writeMessage(item);
          }
          continue;
        }
        if (isValidServerNotification(item)) {
          writeMessage(item);
        }
      }
      if (hasId && !replied) {
        writeMessage(
          makeJsonRpcError(
            reqId,
            -32603,
            'HTTP MCP server response did not match request id'
          )
        );
      }
    } catch (err) {
      if (hasId && !activeController.signal.aborted) {
        writeMessage(
          makeJsonRpcError(
            reqId,
            -32603,
            err instanceof Error ? err.message : String(err)
          )
        );
      } else if (hasId && activeController.signal.reason !== 'cancelled') {
        const reason = activeController.signal.reason;
        const msg =
          reason instanceof Error
            ? reason.message
            : typeof reason === 'string'
              ? reason
              : err instanceof Error
                ? err.message
                : String(err);
        writeMessage(makeJsonRpcError(reqId, -32603, msg));
      }
    } finally {
      clearTimeout(timeout);
      if (hasId && inFlight.get(reqId) === activeController) {
        inFlight.delete(reqId);
      }
    }
  };

  let initPromise = Promise.resolve();

  const track = (promise) => {
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
  };

  rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (err) {
      writeMessage(
        makeJsonRpcError(
          null,
          -32700,
          `Parse error: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      return;
    }

    if (
      isRecord(message) &&
      message.method === 'notifications/cancelled' &&
      isRecord(message.params) &&
      message.params.requestId !== undefined
    ) {
      const controller = inFlight.get(message.params.requestId);
      if (controller) controller.abort('cancelled');
      return;
    }

    const controller =
      isRecord(message) && message.id !== undefined
        ? new AbortController()
        : null;
    if (controller) {
      inFlight.set(message.id, controller);
    }

    if (isRecord(message) && message.method === 'initialize') {
      initPromise = initPromise.then(() => forwardRequest(message, controller));
      track(initPromise);
      return;
    }

    const work = initPromise.then(() => forwardRequest(message, controller));
    track(work);
  });

  await once(rl, 'close');
  if (shuttingDown) {
    await shuttingDown;
    return;
  }
  await Promise.allSettled(pending);
  process.off('SIGTERM', onSigTerm);
  process.off('SIGINT', onSigInt);
  await stopChild(child);
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runProxy(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
    );
    process.exit(1);
  });
}
