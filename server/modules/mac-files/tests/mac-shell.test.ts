import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { quoteShellArgument, runMacShell } from '@/modules/mac-files/mac-shell.js';
import type { MacMcpClient, MacMcpToolResult } from '@/shared/types.js';

function clientReturning(text: string, isError = false): MacMcpClient & { terminated: number[] } {
  const terminated: number[] = [];
  return {
    terminated,
    getState: () => 'online',
    probe: async () => 'online',
    callTool: async (name, args): Promise<MacMcpToolResult> => {
      if (name === 'force_terminate') {
        terminated.push(args.pid as number);
        return { isError: false, text: 'ok', images: [] };
      }
      return { isError, text, images: [] };
    },
  };
}

test('quoted values survive a real shell round trip, including hostile names', () => {
  for (const value of [
    "plain", "it's", "a b", "中文 名称.md", "$(touch /tmp/pwned)", "`id`", "a;b|c&d", '"quoted"', '\\backslash', "'; rm -rf / #",
  ]) {
    const echoed = execFileSync('/bin/sh', ['-c', `printf '%s' ${quoteShellArgument(value)}`]).toString();
    assert.equal(echoed, value);
  }
});

test('rejects newlines, NUL and other control characters', () => {
  for (const value of ['a\nb', 'a\rb', 'a\u0000b', 'a\u001bb']) {
    assert.throws(() => quoteShellArgument(value), { code: 'MAC_PATH_INVALID' });
  }
});

test('returns the lines between the markers', async () => {
  const client = clientReturning(
    'Process started with PID 11 (shell: /bin/zsh)\nInitial output:\n__CLOUDCLI_BEGIN__\n/a\n/b c\n__CLOUDCLI_END__\n\n✅ Process 11 has finished execution\n\nNote: blocklist',
  );
  assert.deepEqual(await runMacShell(client, 'find /x'), ['/a', '/b c']);
});

test('detects a truncated head and a missing end marker', async () => {
  const headCut = clientReturning(
    'Process started with PID 12 (shell: /bin/zsh)\nInitial output:\nsers/x\n__CLOUDCLI_END__\n\n✅ Process 12 has finished execution',
  );
  await assert.rejects(runMacShell(headCut, 'find /x'), { code: 'MAC_OUTPUT_TRUNCATED' });

  const tailCut = clientReturning(
    'Process started with PID 13 (shell: /bin/zsh)\nInitial output:\n__CLOUDCLI_BEGIN__\n/a\n\n✅ Process 13 has finished execution',
  );
  await assert.rejects(runMacShell(tailCut, 'find /x'), { code: 'MAC_OUTPUT_TRUNCATED' });
});

test('force-terminates a command that did not finish and reports a timeout', async () => {
  const client = clientReturning('Process started with PID 14 (shell: /bin/zsh)\nInitial output:\n__CLOUDCLI_BEGIN__\n');
  await assert.rejects(runMacShell(client, 'sleep 99'), { code: 'MAC_SHELL_TIMEOUT', statusCode: 504 });
  assert.deepEqual(client.terminated, [14]);
});

test('maps a tool error to a shell failure', async () => {
  await assert.rejects(runMacShell(clientReturning('Command blocked', true), 'sudo x'), { code: 'MAC_SHELL_FAILED' });
});
