import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createMacMcpClient } from '@/modules/mac-files/mac-mcp-client.js';

type FakeGateway = {
  url: string;
  sessions: Set<string>;
  calls: Array<{ method: string; session: string | undefined }>;
  forgetSessions(): void;
  setRejectKey(value: boolean): void;
  close(): Promise<void>;
};

async function startFakeGateway(): Promise<FakeGateway> {
  const sessions = new Set<string>();
  const calls: FakeGateway['calls'] = [];
  let rejectKey = false;
  let counter = 0;

  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      if (rejectKey || request.headers.authorization !== 'Bearer test-key') {
        response.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Unauthorized"}');
        return;
      }
      const body = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      const session = request.headers['mcp-session-id'] as string | undefined;
      calls.push({ method: body.method, session });

      if (body.method === 'initialize') {
        const created = `session-${++counter}`;
        sessions.add(created);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': created });
        response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { serverInfo: { name: 'fake' } } })}\n\n`);
        return;
      }
      if (!session || !sessions.has(session)) {
        response.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"No valid session ID provided"}}');
        return;
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end();
        return;
      }
      if (body.method === 'ping') {
        response.writeHead(200).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
        return;
      }

      // Log notifications arrive before the real answer, exactly like Supergateway.
      const noise = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'debug' } })}\n\n`;
      const answer = {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          isError: body.params?.name === 'fail',
          content: [
            { type: 'text', text: `echo:${JSON.stringify(body.params?.arguments)}` },
            { type: 'image', data: 'QUJD', mimeType: 'image/png' },
          ],
        },
      };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`${noise}event: message\ndata: ${JSON.stringify(answer)}\n\n`);
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sessions,
    calls,
    forgetSessions: () => sessions.clear(),
    setRejectKey: (value) => { rejectKey = value; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('initializes one session and matches the response by id despite log noise', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    const [first, second] = await Promise.all([
      client.callTool('list_directory', { path: '/a b/中文', depth: 1 }),
      client.callTool('list_directory', { path: '/x' }),
    ]);

    assert.equal(first.text, 'echo:{"path":"/a b/中文","depth":1}');
    assert.deepEqual(first.images, [{ data: 'QUJD', mimeType: 'image/png' }]);
    assert.equal(second.isError, false);
    assert.equal(gateway.calls.filter((call) => call.method === 'initialize').length, 1);
    assert.equal(client.getState(), 'online');
  } finally {
    await gateway.close();
  }
});

test('surfaces tool errors as results instead of throwing', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    assert.equal((await client.callTool('fail', {})).isError, true);
  } finally {
    await gateway.close();
  }
});

test('re-initializes transparently when the gateway forgets the session', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    await client.callTool('list_directory', {});
    gateway.forgetSessions();
    const result = await client.callTool('list_directory', { path: '/again' });

    assert.equal(result.text, 'echo:{"path":"/again"}');
    assert.equal(gateway.calls.filter((call) => call.method === 'initialize').length, 2);
  } finally {
    await gateway.close();
  }
});

test('reports auth_failed without leaking the key and recovers once the key works', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    gateway.setRejectKey(true);
    await assert.rejects(client.callTool('list_directory', {}), (error: { code?: string; message: string }) => (
      error.code === 'MAC_AUTH_FAILED' && !error.message.includes('test-key')
    ));
    assert.equal(client.getState(), 'auth_failed');

    gateway.setRejectKey(false);
    await client.callTool('list_directory', {});
    assert.equal(client.getState(), 'online');
  } finally {
    await gateway.close();
  }
});

test('reports offline, fails fast during the cooldown and recovers afterwards', async () => {
  const gateway = await startFakeGateway();
  let clock = 1_000;
  const client = createMacMcpClient({
    url: gateway.url,
    apiKey: 'Bearer test-key',
    offlineCooldownMs: 5_000,
    now: () => clock,
  });
  await client.callTool('list_directory', {});
  await gateway.close();

  await assert.rejects(client.callTool('list_directory', {}), { code: 'MAC_OFFLINE', statusCode: 503 });
  assert.equal(client.getState(), 'offline');

  // Inside the cooldown no network attempt is made (the fake server is gone anyway).
  clock += 1_000;
  await assert.rejects(client.callTool('list_directory', {}), { code: 'MAC_OFFLINE' });

  const revived = await startFakeGateway();
  try {
    const recovered = createMacMcpClient({ url: revived.url, apiKey: 'Bearer test-key' });
    assert.equal(await recovered.probe(), 'online');
  } finally {
    await revived.close();
  }
});

test('probe treats a JSON-RPC "method not found" ping as online', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    assert.equal(await client.probe(), 'online');
  } finally {
    await gateway.close();
  }
});

test('a caller abort is not treated as the Mac going offline', async () => {
  const gateway = await startFakeGateway();
  try {
    const client = createMacMcpClient({ url: gateway.url, apiKey: 'Bearer test-key' });
    await client.callTool('list_directory', {});
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.callTool('list_directory', {}, { signal: controller.signal }));
    assert.equal(client.getState(), 'online');
  } finally {
    await gateway.close();
  }
});
