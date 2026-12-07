import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createMacFilesRouter } from '@/modules/mac-files/mac-files.routes.js';
import { createDisabledMacFilesService } from '@/modules/mac-files/mac-files.service.js';
import type { MacFilesServices } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

function createServices(overrides: Partial<MacFilesServices> = {}): MacFilesServices {
  return { ...createDisabledMacFilesService(), ...overrides };
}

async function withServer(
  services: MacFilesServices,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/mac-files', createMacFilesRouter(services, { error: () => undefined }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mac-files`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('reports the disabled state and 503 for everything else when unconfigured', async () => {
  await withServer(createServices(), async (baseUrl) => {
    assert.deepEqual(await (await fetch(`${baseUrl}/status`)).json(), { state: 'disabled', roots: [] });
    const response = await fetch(`${baseUrl}/list`);
    assert.equal(response.status, 503);
    assert.equal(((await response.json()) as { code: string }).code, 'MAC_DISABLED');
  });
});

test('passes parsed list, file and search parameters to the service', async () => {
  const received: unknown[] = [];
  const services = createServices({
    listDirectory: async (path) => { received.push(['list', path]); return { path, entries: [] }; },
    readTextFile: async (path) => { received.push(['file', path]); throw new AppError('nope', { code: 'MAC_NOT_FOUND', statusCode: 404 }); },
    search: async (query, limit) => { received.push(['search', query, limit]); return { results: [], partial: false }; },
    resolveDroppedFile: async (input) => { received.push(['drop', input]); return []; },
  });

  await withServer(services, async (baseUrl) => {
    await fetch(`${baseUrl}/list`);
    await fetch(`${baseUrl}/list?path=${encodeURIComponent('/Users/james/Desktop/概率 统计')}`);
    const missing = await fetch(`${baseUrl}/file?path=${encodeURIComponent('/x')}`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'nope', code: 'MAC_NOT_FOUND' });
    assert.equal((await fetch(`${baseUrl}/file`)).status, 400);

    await fetch(`${baseUrl}/search?q=${encodeURIComponent('概率 b')}&limit=5000`);
    await fetch(`${baseUrl}/search?q=a`);
    assert.equal((await fetch(`${baseUrl}/search?q=a&limit=-1`)).status, 400);

    await fetch(`${baseUrl}/resolve-drop?name=${encodeURIComponent('a b.pdf')}&size=12&lastModified=1700000000000`);
    assert.equal((await fetch(`${baseUrl}/resolve-drop?name=a&size=x&lastModified=1`)).status, 400);
  });

  assert.deepEqual(received, [
    ['list', null],
    ['list', '/Users/james/Desktop/概率 统计'],
    ['file', '/x'],
    ['search', '概率 b', 100],
    ['search', 'a', 30],
    ['drop', { name: 'a b.pdf', size: 12, lastModified: 1_700_000_000_000 }],
  ]);
});

test('validates the save body and maps conflicts to 409', async () => {
  const services = createServices({
    saveTextFile: async (_path, content, expected) => {
      if (expected === 'stale') {
        throw new AppError('changed', { code: 'MAC_FILE_CONFLICT', statusCode: 409 });
      }
      return { modified: '2026-01-01T00:00:00.000Z', size: content.length };
    },
  });

  await withServer(services, async (baseUrl) => {
    const send = (body: unknown) => fetch(`${baseUrl}/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await send({ path: '/a', content: 'x' })).status, 400);
    assert.equal((await send({ path: '/a', content: 5, expectedModified: 'm' })).status, 400);
    assert.equal((await send({ path: '/a', content: 'x', expectedModified: 'stale' })).status, 409);
    const ok = await send({ path: '/a', content: 'xyz', expectedModified: 'fresh' });
    assert.deepEqual(await ok.json(), { modified: '2026-01-01T00:00:00.000Z', size: 3 });
  });
});

test('serves image bytes with nosniff and private caching', async () => {
  const services = createServices({
    readBinaryFile: async () => ({ contentType: 'image/png', data: Buffer.from([1, 2, 3]) }),
  });
  await withServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/content?path=%2Fa.png`);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('cache-control') ?? '', /private/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([1, 2, 3]));
  });
});

test('turns unexpected errors into a generic 500 without leaking details', async () => {
  const services = createServices({
    getStatus: async () => { throw new Error('secret internal detail'); },
  });
  await withServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/status`);
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(await response.json()), /secret internal detail/);
  });
});
