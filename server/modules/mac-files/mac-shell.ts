import type { MacMcpClient } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const BEGIN_MARKER = '__CLOUDCLI_BEGIN__';
const END_MARKER = '__CLOUDCLI_END__';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const FINISHED_PATTERN = /✅ Process (\d+) has finished execution/;
const STARTED_PATTERN = /Process started with PID (\d+)/;

/**
 * Quotes one value as a single zsh/bash word using single quotes.
 *
 * This is the only way user-controlled text may enter a Mac shell command. It
 * rejects control characters (including newlines and NUL) outright, so a quoted
 * value can never terminate the quote, start another command or hide a line
 * break; embedded single quotes are closed, escaped and reopened.
 */
export function quoteShellArgument(value: string): string {
  if (CONTROL_CHARACTERS.test(value)) {
    throw new AppError('Value contains control characters', { code: 'MAC_PATH_INVALID', statusCode: 400 });
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs one fixed shell command on the Mac through Desktop Commander's
 * `start_process` and returns its stdout lines.
 *
 * Desktop Commander silently truncates large outputs (the head is lost) and
 * returns control to the caller before slow commands finish. The command is
 * therefore wrapped in begin/end markers: a missing marker means truncation and
 * throws instead of returning partial data, and a command that did not finish
 * within the timeout is force-terminated. Callers must build `command` only
 * from fixed templates plus `quoteShellArgument` values.
 */
export async function runMacShell(
  client: MacMcpClient,
  command: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const result = await client.callTool(
    'start_process',
    { command: `echo ${BEGIN_MARKER}; ${command}; echo ${END_MARKER}`, timeout_ms: timeoutMs },
    { signal: options.signal, timeoutMs: timeoutMs + 5_000 },
  );

  if (result.isError) {
    throw new AppError('Mac shell command failed', {
      code: 'MAC_SHELL_FAILED',
      statusCode: 502,
      details: result.text.slice(0, 300),
    });
  }

  if (!FINISHED_PATTERN.test(result.text)) {
    const pid = STARTED_PATTERN.exec(result.text)?.[1];
    if (pid) {
      await client.callTool('force_terminate', { pid: Number(pid) }).catch(() => undefined);
    }
    throw new AppError('Mac shell command timed out', { code: 'MAC_SHELL_TIMEOUT', statusCode: 504 });
  }

  const outputStart = result.text.indexOf('Initial output:');
  const finishedMatch = FINISHED_PATTERN.exec(result.text);
  if (outputStart < 0 || !finishedMatch) {
    throw new AppError('Unexpected Mac shell output', { code: 'MAC_SHELL_FAILED', statusCode: 502 });
  }

  const lines = result.text
    .slice(outputStart + 'Initial output:'.length, finishedMatch.index)
    .split('\n');
  const begin = lines.indexOf(BEGIN_MARKER);
  const end = lines.lastIndexOf(END_MARKER);
  if (begin < 0 || end < begin) {
    throw new AppError('Mac shell output was truncated', { code: 'MAC_OUTPUT_TRUNCATED', statusCode: 502 });
  }

  return lines.slice(begin + 1, end);
}
