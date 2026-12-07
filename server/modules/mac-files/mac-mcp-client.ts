import type {
  MacConnectionState,
  MacMcpCallOptions,
  MacMcpClient,
  MacMcpToolResult,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type MacMcpClientOptions = {
  url: string;
  apiKey: string;
  fetchImplementation?: typeof fetch;
  requestTimeoutMs?: number;
  // After a network failure calls fail fast for this long instead of piling up timeouts.
  offlineCooldownMs?: number;
  now?: () => number;
};

type HttpResult = {
  status: number;
  headers: Headers;
  text: string;
};

type JsonRpcMessage = {
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_OFFLINE_COOLDOWN_MS = 5_000;
const PROTOCOL_VERSION = '2025-03-26';

function offlineError(cause?: unknown): AppError {
  return new AppError('The Mac is offline or the MCP tunnel is down', {
    code: 'MAC_OFFLINE',
    statusCode: 503,
    details: cause instanceof Error ? cause.message : undefined,
  });
}

function authError(): AppError {
  return new AppError('The Mac MCP gateway rejected the API key', {
    code: 'MAC_AUTH_FAILED',
    statusCode: 502,
  });
}

function protocolError(message: string): AppError {
  return new AppError(`Mac MCP protocol error: ${message}`, {
    code: 'MAC_PROTOCOL_ERROR',
    statusCode: 502,
  });
}

/**
 * Picks the JSON-RPC message with the requested id out of a gateway response.
 *
 * Supergateway answers with an SSE stream in which log notifications
 * (`notifications/message`) are interleaved before the real response, so the
 * first `data:` line must not be assumed to be the answer. A plain JSON body is
 * also accepted.
 */
function findResponseMessage(body: string, requestId: number): JsonRpcMessage | null {
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) {
      continue;
    }
    try {
      const message = JSON.parse(line.slice(5)) as JsonRpcMessage;
      if (message.id === requestId) {
        return message;
      }
    } catch {
      // Ignore partial or non-JSON SSE data lines.
    }
  }

  try {
    const message = JSON.parse(body) as JsonRpcMessage;
    return message.id === requestId ? message : null;
  } catch {
    return null;
  }
}

/**
 * Creates the standalone MCP client used by the Mac Files service.
 *
 * It speaks streamable-HTTP MCP to the Supergateway endpoint with its own
 * session (independent of the Claude Code session), re-initializes
 * transparently when the gateway forgets the session, tracks the connection
 * state and trips a short circuit breaker after network failures so the UI can
 * show "Mac offline" quickly. It never falls back to any local filesystem.
 */
export function createMacMcpClient(options: MacMcpClientOptions): MacMcpClient {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const offlineCooldownMs = options.offlineCooldownMs ?? DEFAULT_OFFLINE_COOLDOWN_MS;
  const now = options.now ?? Date.now;

  let state: MacConnectionState = 'offline';
  let sessionId: string | null = null;
  let initializing: Promise<void> | null = null;
  let nextRequestId = 1;
  let offlineUntil = 0;

  async function post(
    body: Record<string, unknown>,
    session: string | null,
    callOptions: MacMcpCallOptions,
  ): Promise<HttpResult> {
    const timeoutSignal = AbortSignal.timeout(callOptions.timeoutMs ?? requestTimeoutMs);
    const signal = callOptions.signal ? AbortSignal.any([callOptions.signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: options.apiKey,
    };
    if (session) {
      headers['Mcp-Session-Id'] = session;
    }

    try {
      const response = await fetchImplementation(options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      return { status: response.status, headers: response.headers, text: await response.text() };
    } catch (error) {
      if (callOptions.signal?.aborted) {
        throw error;
      }
      state = 'offline';
      offlineUntil = now() + offlineCooldownMs;
      throw offlineError(error);
    }
  }

  function failFastWhenOffline(): void {
    if (state === 'offline' && now() < offlineUntil) {
      throw offlineError();
    }
  }

  function assertGatewayStatus(status: number): void {
    if (status === 401 || status === 403) {
      state = 'auth_failed';
      sessionId = null;
      throw authError();
    }
    if (status === 502 || status === 503 || status === 504) {
      state = 'offline';
      offlineUntil = now() + offlineCooldownMs;
      throw offlineError(`gateway status ${status}`);
    }
  }

  async function initializeSession(callOptions: MacMcpCallOptions): Promise<void> {
    const requestId = nextRequestId++;
    const initialize = await post({
      jsonrpc: '2.0',
      id: requestId,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'cloudcli-mac-files', version: '1' },
      },
    }, null, callOptions);

    assertGatewayStatus(initialize.status);
    const message = findResponseMessage(initialize.text, requestId);
    const newSessionId = initialize.headers.get('mcp-session-id');
    if (initialize.status !== 200 || !message || message.error || !newSessionId) {
      throw protocolError(`initialize failed (status ${initialize.status})`);
    }

    const acknowledgement = await post(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      newSessionId,
      callOptions,
    );
    assertGatewayStatus(acknowledgement.status);
    if (acknowledgement.status >= 400) {
      throw protocolError(`initialized notification failed (status ${acknowledgement.status})`);
    }

    sessionId = newSessionId;
    state = 'online';
  }

  async function ensureSession(callOptions: MacMcpCallOptions): Promise<string> {
    if (sessionId) {
      return sessionId;
    }
    // Concurrent callers share one initialize so the gateway sees one session.
    initializing ??= initializeSession(callOptions).finally(() => {
      initializing = null;
    });
    await initializing;
    if (!sessionId) {
      throw protocolError('session was not established');
    }
    return sessionId;
  }

  async function request(
    method: string,
    params: Record<string, unknown>,
    callOptions: MacMcpCallOptions,
    allowSessionRetry = true,
  ): Promise<JsonRpcMessage> {
    const activeSession = await ensureSession(callOptions);
    const requestId = nextRequestId++;
    const response = await post({ jsonrpc: '2.0', id: requestId, method, params }, activeSession, callOptions);
    assertGatewayStatus(response.status);

    // The gateway answers 400/404 when it no longer knows the session (restart, expiry).
    if ((response.status === 400 || response.status === 404) && allowSessionRetry) {
      sessionId = null;
      return request(method, params, callOptions, false);
    }

    const message = findResponseMessage(response.text, requestId);
    if (response.status >= 400 || !message) {
      throw protocolError(`${method} failed (status ${response.status})`);
    }

    state = 'online';
    return message;
  }

  return {
    getState: () => state,

    async probe() {
      try {
        // A gateway without ping support still answers with a JSON-RPC error,
        // which proves the tunnel and the key work.
        await request('ping', {}, { timeoutMs: 5_000 });
      } catch (error) {
        if (!(error instanceof AppError)) {
          throw error;
        }
      }
      return state;
    },

    async callTool(name, args, callOptions = {}) {
      failFastWhenOffline();
      const message = await request('tools/call', { name, arguments: args }, callOptions);
      if (message.error) {
        throw protocolError(message.error.message ?? `tool ${name} failed`);
      }

      const content = Array.isArray(message.result?.content) ? message.result.content as Array<Record<string, unknown>> : [];
      const result: MacMcpToolResult = {
        isError: message.result?.isError === true,
        text: content
          .filter((part) => part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text as string)
          .join('\n'),
        images: content
          .filter((part) => part.type === 'image' && typeof part.data === 'string')
          .map((part) => ({ data: part.data as string, mimeType: String(part.mimeType ?? 'application/octet-stream') })),
      };
      return result;
    },
  };
}
