import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createFakeMac, type FakeMac } from '@/modules/mac-files/tests/fake-mac.js';
import { createMacFilesService } from '@/modules/mac-files/mac-files.service.js';
import { createMacPathPolicy } from '@/modules/mac-files/mac-path-policy.js';
import type { MacFilesServices } from '@/shared/types.js';

type Fixture = {
  mac: FakeMac;
  desktop: string;
  documents: string;
  outside: string;
  service: MacFilesServices;
  errors: unknown[];
};

function createFixture(overrides: { maximumTextBytes?: number; stripCarriageReturns?: boolean } = {}): Fixture {
  const mac = createFakeMac({ stripCarriageReturns: overrides.stripCarriageReturns });
  const desktop = path.join(mac.home, 'Users/james/Desktop');
  const documents = path.join(mac.home, 'Users/james/Documents');
  const downloads = path.join(mac.home, 'Users/james/Downloads');
  const outside = path.join(mac.home, 'Users/james/Library');
  for (const directory of [desktop, documents, downloads, outside]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  const errors: unknown[] = [];
  const service = createMacFilesService({
    client: mac.client,
    policy: createMacPathPolicy([desktop, downloads, documents]),
    logger: { error: (_message, error) => errors.push(error) },
    createTemporaryId: () => 'testid',
    maximumTextBytes: overrides.maximumTextBytes,
  });
  return { mac, desktop, documents, outside, service, errors };
}

async function withFixture(run: (fixture: Fixture) => Promise<void>, overrides: { maximumTextBytes?: number; stripCarriageReturns?: boolean } = {}): Promise<void> {
  const fixture = createFixture({ maximumTextBytes: overrides.maximumTextBytes, stripCarriageReturns: overrides.stripCarriageReturns });
  try {
    await run(fixture);
  } finally {
    fixture.mac.cleanup();
  }
}

test('lists the three roots without calling the Mac', async () => {
  await withFixture(async ({ service, mac }) => {
    const { entries } = await service.listDirectory(null);
    assert.deepEqual(entries.map((entry) => entry.name), ['Desktop', 'Downloads', 'Documents']);
    assert.equal(mac.client.calls.length, 0);
  });
});

test('lists a directory: folders first, hides dotfiles, secrets and symlinks, keeps Chinese and spaces', async () => {
  await withFixture(async ({ service, desktop, outside }) => {
    fs.mkdirSync(path.join(desktop, '概率统计B'));
    fs.mkdirSync(path.join(desktop, 'IELTS Practice.app'));
    fs.writeFileSync(path.join(desktop, '推荐信.docx'), 'x');
    fs.writeFileSync(path.join(desktop, 'notes b.md'), 'x');
    fs.writeFileSync(path.join(desktop, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(desktop, 'api_key.docx'), 'x');
    fs.writeFileSync(path.join(desktop, 'server.pem'), 'x');
    fs.symlinkSync(outside, path.join(desktop, 'escape'));

    const { entries } = await service.listDirectory(desktop);
    assert.deepEqual(entries.map((entry) => [entry.name, entry.type]), [
      ['IELTS Practice.app', 'directory'],
      ['概率统计B', 'directory'],
      ['notes b.md', 'file'],
      ['推荐信.docx', 'file'],
    ]);
    assert.equal(entries[1].path, `${desktop}/概率统计B`);
  });
});

test('rejects traversal, outside paths and symlinks that leave the roots', async () => {
  await withFixture(async ({ service, desktop, outside }) => {
    fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
    fs.symlinkSync(outside, path.join(desktop, 'escape'));
    fs.symlinkSync(path.join(outside, 'private.txt'), path.join(desktop, 'link.txt'));

    await assert.rejects(service.listDirectory(`${desktop}/../Library`), { statusCode: 403 });
    await assert.rejects(service.listDirectory(outside), { statusCode: 403 });
    await assert.rejects(service.listDirectory(`${desktop}/escape`), { code: 'MAC_PATH_FORBIDDEN' });
    await assert.rejects(service.readTextFile(`${desktop}/escape/private.txt`), { code: 'MAC_PATH_FORBIDDEN' });
    await assert.rejects(service.readTextFile(`${desktop}/link.txt`), { code: 'MAC_PATH_FORBIDDEN' });
    await assert.rejects(service.saveTextFile(`${desktop}/link.txt`, 'pwned', 'x'), { code: 'MAC_PATH_FORBIDDEN' });
    assert.equal(fs.readFileSync(path.join(outside, 'private.txt'), 'utf8'), 'private');
  });
});

test('refuses to read or list sensitive names even when asked directly', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.mkdirSync(path.join(desktop, '.ssh'));
    fs.writeFileSync(path.join(desktop, '.ssh/id_rsa'), 'KEY');
    fs.writeFileSync(path.join(desktop, '.env'), 'A=1');
    await assert.rejects(service.readTextFile(`${desktop}/.env`), { statusCode: 403 });
    await assert.rejects(service.listDirectory(`${desktop}/.ssh`), { statusCode: 403 });
    await assert.rejects(service.readTextFile(`${desktop}/.ssh/id_rsa`), { statusCode: 403 });
  });
});

test('returns 404 for missing paths', async () => {
  await withFixture(async ({ service, desktop }) => {
    await assert.rejects(service.listDirectory(`${desktop}/不存在`), { code: 'MAC_NOT_FOUND', statusCode: 404 });
    await assert.rejects(service.readTextFile(`${desktop}/missing.txt`), { statusCode: 404 });
  });
});

test('reads text byte-exactly, restoring the dropped final newline, and marks it editable', async () => {
  await withFixture(async ({ service, desktop }) => {
    const cases: Record<string, string> = {
      'with-newline.md': '# 标题\n第二行\n',
      'no-newline.txt': 'abc\ndef',
      'empty.txt': '',
      'blank-lines.txt': 'a\n\n\n',
      'only-newline.txt': '\n',
    };
    for (const [name, content] of Object.entries(cases)) {
      fs.writeFileSync(path.join(desktop, name), content);
      const file = await service.readTextFile(`${desktop}/${name}`);
      assert.equal(file.content, content, name);
      assert.equal(file.editable, true, name);
      assert.equal(file.size, Buffer.byteLength(content), name);
    }
  });
});

test('reads files longer than one page', async () => {
  await withFixture(async ({ service, desktop }) => {
    const content = `${Array.from({ length: 4321 }, (_, index) => `line ${index} 中文`).join('\n')}\n`;
    fs.writeFileSync(path.join(desktop, 'long.txt'), content);
    const file = await service.readTextFile(`${desktop}/long.txt`);
    assert.equal(file.content, content);
    assert.equal(file.editable, true);
  });
});

test('marks files that cannot round-trip (CR stripped by the Mac, binary) read-only instead of risking corruption', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.writeFileSync(path.join(desktop, 'windows.txt'), 'a\r\nb\r\n');
    const crlf = await service.readTextFile(`${desktop}/windows.txt`);
    assert.equal(crlf.editable, false);
    assert.match(crlf.readOnlyReason ?? '', /byte-exactly/);

    fs.writeFileSync(path.join(desktop, 'blob.dat'), Buffer.from([0x61, 0x00, 0xff, 0xfe, 0x62]));
    assert.equal((await service.readTextFile(`${desktop}/blob.dat`)).editable, false);
  }, { stripCarriageReturns: true });
});

test('keeps CRLF files editable when the Mac preserves the carriage returns', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.writeFileSync(path.join(desktop, 'windows.txt'), 'a\r\nb\r\n');
    const file = await service.readTextFile(`${desktop}/windows.txt`);
    assert.equal(file.content, 'a\r\nb\r\n');
    assert.equal(file.editable, true);
  });
});

test('limits file size and rejects unsupported types for text', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.writeFileSync(path.join(desktop, 'big.txt'), 'x'.repeat(200));
    await assert.rejects(service.readTextFile(`${desktop}/big.txt`), { statusCode: 413 });
    fs.writeFileSync(path.join(desktop, 'a.zip'), 'x');
    fs.writeFileSync(path.join(desktop, 'a.png'), 'x');
    await assert.rejects(service.readTextFile(`${desktop}/a.zip`), { statusCode: 415 });
    await assert.rejects(service.readTextFile(`${desktop}/a.png`), { statusCode: 415 });
  }, { maximumTextBytes: 100 });
});

test('previews documents as read-only extracted text and serves images as bytes', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.writeFileSync(path.join(desktop, '手册.pdf'), '%PDF');
    const pdf = await service.readTextFile(`${desktop}/手册.pdf`);
    assert.equal(pdf.editable, false);
    assert.match(pdf.content, /extracted/);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    fs.writeFileSync(path.join(desktop, 'shot.png'), png);
    const image = await service.readBinaryFile(`${desktop}/shot.png`);
    assert.equal(image.contentType, 'image/png');
    assert.deepEqual(image.data, png);
    await assert.rejects(service.readBinaryFile(`${desktop}/手册.pdf`), { statusCode: 415 });
  });
});

test('saves bytes exactly, keeps the inode, leaves no temp file and reports the new mtime', async () => {
  await withFixture(async ({ service, desktop }) => {
    const target = path.join(desktop, '笔记 with space.md');
    fs.writeFileSync(target, 'old\n');
    const inodeBefore = fs.statSync(target).ino;
    const opened = await service.readTextFile(target);

    const content = '# 新内容\r\nline with \'quotes\' and $(touch /tmp/x) `id`\nlast line no newline';
    const saved = await service.saveTextFile(target, content, opened.modified);

    assert.equal(fs.readFileSync(target, 'utf8'), content);
    assert.equal(fs.statSync(target).ino, inodeBefore);
    assert.equal(saved.size, Buffer.byteLength(content));
    assert.equal(saved.modified, fs.statSync(target).mtime.toISOString());
    assert.deepEqual(fs.readdirSync(desktop).filter((name) => name.includes('.cloudcli-')), []);
  });
});

test('saves empty and multi-chunk content', async () => {
  await withFixture(async ({ service, desktop }) => {
    const target = path.join(desktop, 'big.txt');
    fs.writeFileSync(target, 'seed');
    let opened = await service.readTextFile(target);
    await service.saveTextFile(target, '', opened.modified);
    assert.equal(fs.readFileSync(target, 'utf8'), '');

    opened = await service.readTextFile(target);
    const large = `${'中文行 0123456789\n'.repeat(30_000)}end`;
    assert.ok(Buffer.byteLength(large) > 400_000);
    await service.saveTextFile(target, large, opened.modified);
    assert.equal(fs.readFileSync(target, 'utf8'), large);
  }, { maximumTextBytes: 2 * 1024 * 1024 });
});

test('rejects a save when the file changed since it was opened and leaves the file untouched', async () => {
  await withFixture(async ({ service, desktop }) => {
    const target = path.join(desktop, 'conflict.txt');
    fs.writeFileSync(target, 'v1');
    const opened = await service.readTextFile(target);
    fs.writeFileSync(target, 'changed elsewhere');
    fs.utimesSync(target, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

    await assert.rejects(service.saveTextFile(target, 'mine', opened.modified), { code: 'MAC_FILE_CONFLICT', statusCode: 409 });
    assert.equal(fs.readFileSync(target, 'utf8'), 'changed elsewhere');
  });
});

test('save validates size, type, NUL bytes and never creates new files', async () => {
  await withFixture(async ({ service, desktop }) => {
    const target = path.join(desktop, 'small.txt');
    fs.writeFileSync(target, 'a');
    const opened = await service.readTextFile(target);
    await assert.rejects(service.saveTextFile(target, 'x'.repeat(101), opened.modified), { statusCode: 413 });
    await assert.rejects(service.saveTextFile(target, 'a\u0000b', opened.modified), { statusCode: 400 });
    await assert.rejects(service.saveTextFile(`${desktop}/new.txt`, 'x', opened.modified), { statusCode: 404 });
    fs.writeFileSync(path.join(desktop, 'a.pdf'), 'x');
    await assert.rejects(service.saveTextFile(`${desktop}/a.pdf`, 'x', opened.modified), { statusCode: 415 });
  }, { maximumTextBytes: 100 });
});

test('search finds Chinese and spaced names, folders and files, and hides sensitive results', async () => {
  await withFixture(async ({ service, desktop, documents }) => {
    fs.mkdirSync(path.join(desktop, '概率统计B/期末'), { recursive: true });
    fs.writeFileSync(path.join(desktop, '概率统计B/期末/概率统计B_2025春.pdf'), 'x');
    fs.mkdirSync(path.join(desktop, 'IELTS Practice.app'));
    fs.writeFileSync(path.join(documents, 'IELTS notes (v2).md'), 'x');
    fs.writeFileSync(path.join(desktop, 'api_key.docx'), 'x');
    fs.mkdirSync(path.join(desktop, '.git'));
    fs.writeFileSync(path.join(desktop, '.git/ielts-hidden.txt'), 'x');
    fs.mkdirSync(path.join(desktop, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(desktop, 'node_modules/pkg/ielts.js'), 'x');

    const chinese = await service.search('概率', 20);
    assert.deepEqual(chinese.results.map((entry) => [entry.type, entry.name]), [
      ['directory', '概率统计B'],
      ['file', '概率统计B_2025春.pdf'],
    ]);

    const spaced = await service.search('ielts', 20);
    assert.deepEqual(spaced.results.map((entry) => entry.name).sort(), ['IELTS Practice.app', 'IELTS notes (v2).md']);

    assert.deepEqual((await service.search('api_key', 20)).results, []);
    assert.deepEqual((await service.search('(v2', 20)).results.map((entry) => entry.name), ['IELTS notes (v2).md']);
    assert.deepEqual((await service.search('   ', 20)).results, []);
    assert.equal((await service.search('ielts', 1)).results.length, 1);
  });
});

test('search requires every token and ranks prefix matches before inner matches', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.writeFileSync(path.join(desktop, 'final report.md'), 'x');
    fs.writeFileSync(path.join(desktop, 'report final draft.md'), 'x');
    fs.writeFileSync(path.join(desktop, 'my_report.md'), 'x');
    fs.writeFileSync(path.join(desktop, 'xreportx.md'), 'x');

    const both = await service.search('report final', 10);
    assert.deepEqual(both.results.map((entry) => entry.name), ['final report.md', 'report final draft.md']);

    const single = await service.search('report', 10);
    assert.equal(single.results[0].name, 'report final draft.md');
    assert.equal(single.results[single.results.length - 1].name, 'xreportx.md');
    assert.equal(single.results.length, 4);
  });
});

test('resolves a file dropped from Finder by name, size and modified time', async () => {
  await withFixture(async ({ service, desktop, documents }) => {
    fs.writeFileSync(path.join(desktop, 'report.pdf'), '12345');
    fs.writeFileSync(path.join(documents, 'report.pdf'), '123456789');
    const modified = fs.statSync(path.join(documents, 'report.pdf')).mtimeMs;

    const exact = await service.resolveDroppedFile({ name: 'report.pdf', size: 9, lastModified: modified });
    assert.deepEqual(exact.map((match) => match.path), [`${documents}/report.pdf`]);

    const none = await service.resolveDroppedFile({ name: 'report.pdf', size: 42, lastModified: modified });
    assert.deepEqual(none, []);

    await assert.rejects(service.resolveDroppedFile({ name: '../x', size: 1, lastModified: 0 }), { statusCode: 400 });
  });
});

test('resolves a dropped folder by name through the directory index', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.mkdirSync(path.join(desktop, '大二上学期'));
    const matches = await service.resolveDroppedFile({ name: '大二上学期', size: 0, lastModified: 0 });
    assert.deepEqual(matches.map((match) => [match.type, match.path]), [['directory', `${desktop}/大二上学期`]]);
  });
});

test('a hostile file name cannot break out of the shell commands', async () => {
  await withFixture(async ({ service, desktop, mac }) => {
    const hostile = "evil'; touch injected_one; echo '.txt";
    const substitution = 'evil$(touch injected_two)`touch injected_three`.txt';
    fs.writeFileSync(path.join(desktop, hostile), 'data');
    fs.writeFileSync(path.join(desktop, substitution), 'data');

    const listing = await service.listDirectory(desktop);
    assert.deepEqual(listing.entries.map((entry) => entry.name).sort(), [hostile, substitution].sort());
    for (const name of [hostile, substitution]) {
      const file = await service.readTextFile(`${desktop}/${name}`);
      await service.saveTextFile(`${desktop}/${name}`, 'changed', file.modified);
      assert.equal(fs.readFileSync(path.join(desktop, name), 'utf8'), 'changed');
    }
    await service.search('evil', 5);
    await service.resolveDroppedFile({ name: hostile, size: 7, lastModified: 0 });

    // The fake Mac runs commands with its home as working directory, so any injected touch lands here.
    assert.deepEqual(fs.readdirSync(mac.home).filter((name) => name.startsWith('injected')), []);
    assert.deepEqual(fs.readdirSync(desktop).filter((name) => name.startsWith('injected')), []);
  });
});

test('offline errors propagate instead of falling back to anything local', async () => {
  const fixture = createFixture();
  try {
    const offlineClient = {
      ...fixture.mac.client,
      callTool: async () => { throw Object.assign(new Error('offline'), { code: 'MAC_OFFLINE', statusCode: 503 }); },
    };
    const service = createMacFilesService({
      client: offlineClient,
      policy: createMacPathPolicy([fixture.desktop]),
      logger: { error: () => undefined },
    });
    await assert.rejects(service.listDirectory(fixture.desktop), { code: 'MAC_OFFLINE', statusCode: 503 });
    await assert.rejects(service.search('x', 5), { code: 'MAC_OFFLINE' });
  } finally {
    fixture.mac.cleanup();
  }
});

test('refreshIndex reports the directory count and the index serves later searches', async () => {
  await withFixture(async ({ service, desktop }) => {
    fs.mkdirSync(path.join(desktop, 'a/b'), { recursive: true });
    fs.mkdirSync(path.join(desktop, '.hidden/c'), { recursive: true });
    assert.deepEqual(await service.refreshIndex(), { directories: 2, partial: false });
  });
});
