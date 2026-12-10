import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';

// Running CloudCLI as root makes the default workspace root `/root`, which is
// also on the system-directory deny list. WORKSPACES_ROOT is read when the
// utils module is first imported, so it has to be set before that import.
const workspaceRoot = '/root';
const rootIsReadable = await access(workspaceRoot).then(() => true, () => false);
process.env.WORKSPACES_ROOT = workspaceRoot;

const { validateWorkspacePath } = await import('@/shared/utils.js');

test('a workspace root that is a system directory still accepts itself and its children', { skip: !rootIsReadable }, async () => {
  assert.equal((await validateWorkspacePath('/root')).valid, true);
  assert.equal((await validateWorkspacePath('/root/new-project')).valid, true);
});

test('other system directories stay forbidden', { skip: !rootIsReadable }, async () => {
  assert.equal((await validateWorkspacePath('/etc')).valid, false);
  assert.equal((await validateWorkspacePath('/')).valid, false);
});

test('CLOUDCLI_ALLOW_SYSTEM_DIRS=1 allows every directory', { skip: !rootIsReadable }, async () => {
  process.env.CLOUDCLI_ALLOW_SYSTEM_DIRS = '1';
  try {
    assert.equal((await validateWorkspacePath('/etc')).valid, false, 'still bound by WORKSPACES_ROOT=/root');
    assert.equal((await validateWorkspacePath('/root/x')).valid, true);
  } finally {
    delete process.env.CLOUDCLI_ALLOW_SYSTEM_DIRS;
  }
});
