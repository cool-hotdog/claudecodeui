import assert from 'node:assert/strict';
import test from 'node:test';

import { createMacPathPolicy } from '@/modules/mac-files/mac-path-policy.js';

const policy = createMacPathPolicy([
  '/Users/alice/Desktop',
  '/Users/alice/Downloads',
  '/Users/alice/Documents',
]);

function rejects(input: string, statusCode?: number): void {
  assert.throws(() => policy.resolve(input), (error: { statusCode?: number }) => (
    statusCode === undefined || error.statusCode === statusCode
  ));
}

test('accepts paths inside the roots, including spaces and Chinese names', () => {
  assert.equal(policy.resolve('/Users/alice/Desktop'), '/Users/alice/Desktop');
  assert.equal(policy.resolve('/Users/alice/Desktop/IELTS Practice.app'), '/Users/alice/Desktop/IELTS Practice.app');
  assert.equal(policy.resolve('/Users/alice/Desktop/课程资料/线性代数A.md'), '/Users/alice/Desktop/课程资料/线性代数A.md');
  assert.equal(policy.resolve('/Users/alice/Documents/密码学/笔记.md'), '/Users/alice/Documents/密码学/笔记.md');
});

test('rewrites the root prefix to the canonical spelling and collapses slashes', () => {
  assert.equal(policy.resolve('/users/ALICE/desktop//a///b.txt'), '/Users/alice/Desktop/a/b.txt');
  assert.equal(policy.resolve('/Users/alice/Desktop/'), '/Users/alice/Desktop');
});

test('normalizes decomposed (NFD) names to NFC', () => {
  const decomposed = '/Users/alice/Desktop/é.txt';
  assert.equal(policy.resolve(decomposed), '/Users/alice/Desktop/é.txt');
});

test('rejects traversal, relative and malformed paths', () => {
  rejects('/Users/alice/Desktop/../.ssh/id_rsa', 403);
  rejects('/Users/alice/Desktop/a/./b', 403);
  rejects('Users/alice/Desktop', 400);
  rejects('', 400);
  rejects('/Users/alice/Desktop/a\u0000b', 400);
  rejects('/Users/alice/Desktop/a\nb', 400);
  rejects(`/Users/alice/Desktop/${'a'.repeat(5000)}`, 400);
  rejects(undefined as unknown as string, 400);
});

test('rejects paths outside the roots and sibling-prefix tricks', () => {
  rejects('/etc/passwd', 403);
  rejects('/Users/alice', 403);
  rejects('/Users/alice/DesktopEvil/a', 403);
  rejects('/Users/alice/.ssh/id_rsa', 403);
});

test('hides dotfiles, key material and credential-like names', () => {
  for (const name of [
    '.ssh', '.env', '.env.local', '.session', '.git', '.DS_Store', 'node_modules',
    'server.pem', 'my.key', 'cert.p12', 'wallet.kdbx', 'bot.session', 'prod.env',
    'id_rsa', 'id_ed25519.pub', 'api_key.docx', 'recovery-codes.docx', 'Passwords.xlsx',
    'client_secret.json', 'aws-credentials.txt', '备份密码.txt', '私钥.txt', '恢复码.png',
  ]) {
    assert.equal(policy.isVisibleName(name), false, name);
    rejects(`/Users/alice/Desktop/${name}`, 403);
    rejects(`/Users/alice/Desktop/${name}/child.txt`, 403);
  }
});

test('keeps ordinary names visible', () => {
  for (const name of ['report.pdf', '简历.docx', '密码学.pdf', 'keyboard.md', 'monkey.png', 'env-notes.md', 'IELTS Practice.app']) {
    assert.equal(policy.isVisibleName(name), true, name);
  }
});

test('identifies roots and visible paths', () => {
  assert.equal(policy.isRootPath('/Users/alice/Desktop'), true);
  assert.equal(policy.isRootPath('/users/alice/desktop/'), true);
  assert.equal(policy.isRootPath('/Users/alice/Desktop/a'), false);
  assert.equal(policy.isVisiblePath('/Users/alice/Desktop/a.txt'), true);
  assert.equal(policy.isVisiblePath('/Users/alice/Desktop/.env'), false);
  assert.deepEqual(policy.roots.map((root) => root.name), ['Desktop', 'Downloads', 'Documents']);
});

test('refuses unsafe root configuration', () => {
  assert.throws(() => createMacPathPolicy(['relative/path']));
  assert.throws(() => createMacPathPolicy(['/Users/alice/Desktop', '/Users/alice/Desktop/sub']));
  assert.throws(() => createMacPathPolicy(['/Users/../etc']));
});
