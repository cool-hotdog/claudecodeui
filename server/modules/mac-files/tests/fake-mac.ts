import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { MacMcpClient, MacMcpToolResult } from '@/shared/types.js';

export type FakeMac = {
  /** Directory standing in for the Mac's `/` (the roots live below it). */
  home: string;
  client: MacMcpClient & { calls: Array<{ name: string; args: Record<string, unknown> }> };
  cleanup(): void;
};

const text = (value: string, isError = false): MacMcpToolResult => ({ isError, text: value, images: [] });

/**
 * Builds a "Mac" backed by a real temporary directory. The Desktop Commander
 * tools are emulated with the output formats observed on the real gateway
 * (header line on read_file, dropped final newline, truncated listings are not
 * simulated), while `start_process` runs the real shell command, so quoting,
 * `find`, `realpath` and the byte-exact write path are exercised for real.
 */
export function createFakeMac(options: { stripCarriageReturns?: boolean } = {}): FakeMac {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-mac-')));
  const shimDirectory = path.join(home, '.shim');
  fs.mkdirSync(shimDirectory);
  // macOS spells base64 decoding "-D"; GNU coreutils uses "-d".
  // The shim must call the real binary by absolute path; going through PATH would find itself again.
  const realBase64 = execFileSync('/bin/sh', ['-c', 'command -v base64']).toString().trim();
  fs.writeFileSync(
    path.join(shimDirectory, 'base64'),
    `#!/bin/sh\nif [ "$1" = "-D" ]; then shift; exec ${realBase64} -d "$@"; fi\nexec ${realBase64} "$@"\n`,
    { mode: 0o755 },
  );

  const searches = new Map<string, string[]>();
  let searchCounter = 0;
  let processCounter = 100;
  const calls: FakeMac['client']['calls'] = [];

  function walk(directory: string, visit: (entryPath: string, isDirectory: boolean) => void): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const entryPath = path.join(directory, entry.name);
      visit(entryPath, entry.isDirectory());
      if (entry.isDirectory()) {
        walk(entryPath, visit);
      }
    }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<MacMcpToolResult> {
    calls.push({ name, args });
    const target = typeof args.path === 'string' ? args.path : '';

    if (name === 'get_file_info') {
      try {
        const stat = fs.statSync(target);
        return text([
          `size: ${stat.size}`,
          `created: "${stat.birthtime.toISOString()}"`,
          `modified: "${stat.mtime.toISOString()}"`,
          `isDirectory: ${stat.isDirectory()}`,
          `isFile: ${stat.isFile()}`,
          'permissions: 644',
        ].join('\n'));
      } catch {
        return text(`Error: ENOENT: no such file or directory, stat '${target}'`, true);
      }
    }

    if (name === 'list_directory') {
      if (!fs.existsSync(target)) {
        return text(`[NOT_FOUND] ${path.basename(target)} — path does not exist`);
      }
      return text(fs.readdirSync(target, { withFileTypes: true })
        .map((entry) => `[${entry.isDirectory() ? 'DIR' : 'FILE'}] ${entry.name}`)
        .join('\n'));
    }

    if (name === 'read_file') {
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(target);
      } catch {
        return text(`Error: ENOENT: no such file or directory, stat '${target}'`, true);
      }
      const extension = path.extname(target).slice(1).toLowerCase();
      if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) {
        return { isError: false, text: `Image file: ${target}`, images: [{ data: buffer.toString('base64'), mimeType: `image/${extension === 'jpg' ? 'jpeg' : extension}` }] };
      }
      if (extension === 'pdf') {
        return text(`PDF file: ${target} (1 pages)\n<!-- Page: 1 -->\n# extracted`);
      }

      const decoded = buffer.toString('utf8');
      const lines = (options.stripCarriageReturns ? decoded.replace(/\r/g, '') : decoded).split('\n');
      if (lines[lines.length - 1] === '') {
        lines.pop(); // The real read_file drops the final newline.
      }
      const offset = Number(args.offset ?? 0);
      const length = Number(args.length ?? 1000);
      const slice = lines.slice(offset, offset + length);
      const remaining = Math.max(lines.length - offset - slice.length, 0);
      const origin = offset === 0 ? 'start' : `line ${offset}`;
      return text(`[Reading ${slice.length} lines from ${origin} (total: ${lines.length} lines, ${remaining} remaining)]\n\n${slice.join('\n')}`);
    }

    if (name === 'start_search') {
      const pattern = String(args.pattern).toLowerCase();
      const found: string[] = [];
      walk(target, (entryPath, isDirectory) => {
        // Like the real tool, only files are matched, never directories.
        if (!isDirectory && path.basename(entryPath).toLowerCase().includes(pattern)) {
          found.push(entryPath);
        }
      });
      const sessionId = `search_${++searchCounter}_1`;
      searches.set(sessionId, found);
      return text(`Started file search session: ${sessionId}\nStatus: RUNNING\nTotal results: 0 matches`);
    }

    if (name === 'get_more_search_results') {
      const found = searches.get(String(args.sessionId)) ?? [];
      return text(`Search session: ${args.sessionId}\nStatus: COMPLETED\nTotal results: ${found.length} matches\n\nResults:\n${found.map((entry) => `📁 ${entry}`).join('\n')}\n\n✅ Search completed.`);
    }

    if (name === 'stop_search' || name === 'force_terminate') {
      return text('ok');
    }

    if (name === 'start_process') {
      const pid = ++processCounter;
      const output = await new Promise<string>((resolve) => {
        execFile('/bin/sh', ['-c', String(args.command)], {
          cwd: home,
          env: { ...process.env, PATH: `${shimDirectory}:${process.env.PATH}` },
          maxBuffer: 64 * 1024 * 1024,
        }, (_error, stdout) => resolve(stdout));
      });
      return text(`Process started with PID ${pid} (shell: /bin/zsh)\nInitial output:\n${output}\n✅ Process ${pid} has finished execution\n\nNote: the blocklist could not check the program this command runs.`);
    }

    return text(`Unknown tool ${name}`, true);
  }

  return {
    home,
    client: { calls, callTool, getState: () => 'online', probe: async () => 'online' },
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}
