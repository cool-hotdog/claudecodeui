import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { quoteShellArgument, runMacShell } from '@/modules/mac-files/mac-shell.js';
import type {
  MacBinaryFile,
  MacDropMatch,
  MacEntry,
  MacFilesServices,
  MacMcpClient,
  MacMcpToolResult,
  MacPathPolicy,
  MacTextFile,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type MacFilesServiceDependencies = {
  client: MacMcpClient;
  policy: MacPathPolicy;
  logger: { error(message: string, error?: unknown): void };
  now?: () => number;
  createTemporaryId?: () => string;
  maximumTextBytes?: number;
  indexTtlMs?: number;
};

type FileInfo = {
  size: number;
  modified: string;
  isDirectory: boolean;
  isFile: boolean;
};

type DropCandidate = {
  match: MacDropMatch;
  exact: boolean;
};

type DirectoryIndex = {
  directories: Array<{ path: string; name: string; comparableName: string }>;
  loadedAt: number;
  partial: boolean;
};

const DEFAULT_MAXIMUM_TEXT_BYTES = 2 * 1024 * 1024;
const MAXIMUM_IMAGE_BYTES = 15 * 1024 * 1024;
const DEFAULT_INDEX_TTL_MS = 10 * 60 * 1000;
const READ_PAGE_LINES = 1000;
const READ_PAGE_CONCURRENCY = 4;
const WRITE_CHUNK_CHARACTERS = 96_000; // Multiple of 4 so every base64 chunk decodes on its own.
const SEARCH_DEADLINE_MS = 4_000;
const SEARCH_RESULTS_PER_ROOT = 200;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
// Desktop Commander extracts text from these; they are previewed read-only.
const DOCUMENT_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'xls', 'xlsm']);
const BINARY_EXTENSIONS = new Set([
  'zip', 'gz', 'tgz', 'rar', '7z', 'dmg', 'pkg', 'iso', 'exe', 'bin', 'dylib', 'so', 'o', 'a',
  'class', 'jar', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'flac', 'm4a', 'aac', 'ttf', 'otf',
  'woff', 'woff2', 'pyc', 'sqlite', 'db', 'pptx', 'ppt', 'doc', 'pages', 'numbers', 'psd', 'ai',
  'heic', 'tiff', 'tif', 'ico', 'icns',
]);

const READ_HEADER_PATTERN = /^\[Reading \d+ lines? from (?:start|line \d+) \(total: (\d+) lines?, (\d+) remaining\)\]\r?\n?\r?\n?/;
const SEARCH_RESULT_LINE_PATTERN = /^\S{1,4}\s(\/.+)$/u;
const SEARCH_SESSION_PATTERN = /(search_[\w-]+)/;
const SEARCH_FINISHED_PATTERN = /Status:\s*(COMPLETED|ERROR|TIMED_OUT|CANCELLED)/i;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function toComparable(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function extensionOf(filePath: string): string {
  return path.posix.extname(filePath).slice(1).toLowerCase();
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function mapToolFailure(message: string): AppError {
  if (/ENOENT|no such file|not found|does not exist/i.test(message)) {
    return new AppError('File or directory not found on the Mac', { code: 'MAC_NOT_FOUND', statusCode: 404 });
  }
  if (/EACCES|EPERM|permission denied|operation not permitted/i.test(message)) {
    return new AppError(
      'macOS denied access. Grant the Desktop Commander host app "Full Disk Access" or approve the privacy prompt.',
      { code: 'MAC_PERMISSION_DENIED', statusCode: 403 },
    );
  }
  return new AppError('The Mac tool call failed', {
    code: 'MAC_TOOL_ERROR',
    statusCode: 502,
    details: message.slice(0, 300),
  });
}

function assertToolOk(result: MacMcpToolResult): MacMcpToolResult {
  if (result.isError) {
    throw mapToolFailure(result.text);
  }
  return result;
}

function parseFileInfo(text: string): FileInfo {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const separator = line.indexOf(':');
    if (separator > 0) {
      fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
    }
  }

  const unquote = (value: string | undefined): string => (value ?? '').replace(/^"(.*)"$/, '$1');
  const size = Number(fields.get('size'));
  const modified = unquote(fields.get('modified'));
  if (!Number.isFinite(size) || !modified) {
    throw new AppError('Unexpected file info from the Mac', { code: 'MAC_TOOL_ERROR', statusCode: 502 });
  }
  return {
    size,
    modified,
    isDirectory: fields.get('isDirectory') === 'true',
    isFile: fields.get('isFile') === 'true',
  };
}

function parseDirectoryListing(text: string): Array<{ name: string; type: 'file' | 'directory' }> {
  const firstLine = text.trimStart().split('\n', 1)[0] ?? '';
  if (firstLine.startsWith('[NOT_FOUND]')) {
    throw new AppError('Directory not found on the Mac', { code: 'MAC_NOT_FOUND', statusCode: 404 });
  }
  if (firstLine.startsWith('[DENIED]')) {
    throw mapToolFailure('permission denied');
  }

  const entries: Array<{ name: string; type: 'file' | 'directory' }> = [];
  for (const line of text.split('\n')) {
    const match = /^\[(FILE|DIR)\] (.+)$/.exec(line);
    if (match) {
      entries.push({ name: match[2], type: match[1] === 'DIR' ? 'directory' : 'file' });
    }
  }
  return entries;
}

function scoreMatch(comparableName: string, tokens: string[]): number | null {
  let score = 0;
  for (const token of tokens) {
    const index = comparableName.indexOf(token);
    if (index < 0) {
      return null;
    }
    const startsWord = index === 0 || /[^\p{L}\p{N}]/u.test(comparableName[index - 1]);
    score += index === 0 ? 0 : startsWord ? 1 : 2;
  }
  return score;
}

/**
 * Creates the Mac Files application service.
 *
 * All file access goes through the Desktop Commander MCP client; nothing here
 * touches the VPS filesystem. Every path is validated by the lexical policy and
 * additionally by a `realpath` containment check on the Mac, so symlinks cannot
 * lead out of the configured roots or into hidden/sensitive locations. Large
 * listings come from a cached directory index, file-name search runs natively
 * on the Mac, and saves are written byte-exactly through a temporary file.
 */
export function createMacFilesService(dependencies: MacFilesServiceDependencies): MacFilesServices {
  const { client, policy, logger } = dependencies;
  const now = dependencies.now ?? Date.now;
  const createTemporaryId = dependencies.createTemporaryId ?? (() => randomBytes(8).toString('hex'));
  const maximumTextBytes = dependencies.maximumTextBytes ?? DEFAULT_MAXIMUM_TEXT_BYTES;
  const indexTtlMs = dependencies.indexTtlMs ?? DEFAULT_INDEX_TTL_MS;

  let index: DirectoryIndex | null = null;
  let indexRefresh: Promise<DirectoryIndex> | null = null;
  let rootRealPaths: Promise<Array<{ real: string; comparable: string }>> | null = null;

  const publicRoots = policy.roots.map((root) => ({ name: root.name, path: root.path }));

  async function getInfo(filePath: string, signal?: AbortSignal): Promise<FileInfo> {
    const result = assertToolOk(await client.callTool('get_file_info', { path: filePath }, { signal }));
    return parseFileInfo(result.text);
  }

  function getRootRealPaths(signal?: AbortSignal): Promise<Array<{ real: string; comparable: string }>> {
    rootRealPaths ??= Promise.all(policy.roots.map(async (root) => {
      const lines = await runMacShell(client, `realpath ${quoteShellArgument(root.path)} 2>/dev/null`, { signal });
      const real = lines.find((line) => line.startsWith('/'));
      if (!real) {
        throw new AppError(`Mac root is missing: ${root.path}`, { code: 'MAC_NOT_FOUND', statusCode: 404 });
      }
      return { real, comparable: toComparable(real) };
    })).catch((error) => {
      rootRealPaths = null;
      throw error;
    });
    return rootRealPaths;
  }

  // Containment check after resolving every symlink on the Mac.
  async function assertRealPathAllowed(resolvedPath: string, signal?: AbortSignal): Promise<void> {
    const [roots, lines] = await Promise.all([
      getRootRealPaths(signal),
      runMacShell(client, `realpath ${quoteShellArgument(resolvedPath)} 2>/dev/null`, { signal }),
    ]);
    const real = lines.find((line) => line.startsWith('/'));
    if (!real) {
      throw new AppError('File or directory not found on the Mac', { code: 'MAC_NOT_FOUND', statusCode: 404 });
    }

    const comparableReal = toComparable(real);
    const root = roots.find((entry) => comparableReal === entry.comparable || comparableReal.startsWith(`${entry.comparable}/`));
    const remainder = root ? real.normalize('NFC').slice(root.real.normalize('NFC').length) : '';
    const visible = remainder.split('/').filter(Boolean).every((segment) => policy.isVisibleName(segment));
    if (!root || !visible) {
      throw new AppError('This Mac path is not accessible', { code: 'MAC_PATH_FORBIDDEN', statusCode: 403 });
    }
  }

  async function refreshDirectoryIndex(): Promise<DirectoryIndex> {
    let partial = false;
    let succeeded = 0;
    const directories: DirectoryIndex['directories'] = [];

    await Promise.all(policy.roots.map(async (root) => {
      const quotedRoot = quoteShellArgument(root.path);
      try {
        // Hidden folders and node_modules are pruned; .app bundles are listed but not entered.
        const lines = await runMacShell(
          client,
          `find ${quotedRoot} \\( -name '.*' -o -name node_modules \\) -prune -o -type d -name '*.app' -print -prune -o -type d -print 2>/dev/null`,
          { timeoutMs: 30_000 },
        );
        succeeded += 1;
        for (const line of lines) {
          const candidate = line.normalize('NFC');
          if (candidate !== root.path && candidate.startsWith('/') && policy.isVisiblePath(candidate)) {
            const name = path.posix.basename(candidate);
            directories.push({ path: candidate, name, comparableName: toComparable(name) });
          }
        }
      } catch (error) {
        partial = true;
        logger.error(`Mac directory index failed for ${root.path}`, error);
      }
    }));

    if (succeeded === 0) {
      throw new AppError('Could not index the Mac directories', { code: 'MAC_OFFLINE', statusCode: 503 });
    }

    index = { directories, loadedAt: now(), partial };
    return index;
  }

  function refreshIndexOnce(): Promise<DirectoryIndex> {
    indexRefresh ??= refreshDirectoryIndex().finally(() => {
      indexRefresh = null;
    });
    return indexRefresh;
  }

  async function getDirectoryIndex(): Promise<DirectoryIndex> {
    if (!index) {
      return refreshIndexOnce();
    }
    if (now() - index.loadedAt > indexTtlMs) {
      // Serve the stale index immediately and refresh in the background.
      refreshIndexOnce().catch((error) => logger.error('Background Mac index refresh failed', error));
    }
    return index;
  }

  async function readPage(filePath: string, offset: number, signal?: AbortSignal): Promise<{ body: string; total: number; remaining: number }> {
    const result = assertToolOk(await client.callTool(
      'read_file',
      { path: filePath, offset, length: READ_PAGE_LINES },
      { signal },
    ));
    const header = READ_HEADER_PATTERN.exec(result.text);
    return header
      ? { body: result.text.slice(header[0].length), total: Number(header[1]), remaining: Number(header[2]) }
      : { body: result.text, total: 0, remaining: 0 };
  }

  async function readAllTextPages(filePath: string, signal?: AbortSignal): Promise<string> {
    const first = await readPage(filePath, 0, signal);
    const pages = [first.body];
    const offsets: number[] = [];
    for (let offset = READ_PAGE_LINES; offset < first.total; offset += READ_PAGE_LINES) {
      offsets.push(offset);
    }

    for (let start = 0; start < offsets.length; start += READ_PAGE_CONCURRENCY) {
      const batch = await Promise.all(
        offsets.slice(start, start + READ_PAGE_CONCURRENCY).map((offset) => readPage(filePath, offset, signal)),
      );
      pages.push(...batch.map((page) => page.body));
    }
    return pages.join('\n');
  }

  async function searchFilesInRoot(
    rootPath: string,
    pattern: string,
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<{ paths: string[]; complete: boolean }> {
    const started = assertToolOk(await client.callTool('start_search', {
      path: rootPath,
      pattern,
      searchType: 'files',
      literalSearch: true,
      ignoreCase: true,
      maxResults: SEARCH_RESULTS_PER_ROOT,
      timeout_ms: SEARCH_DEADLINE_MS,
    }, { signal }));
    const sessionId = SEARCH_SESSION_PATTERN.exec(started.text)?.[1];
    if (!sessionId) {
      return { paths: [], complete: false };
    }

    const stop = () => client.callTool('stop_search', { sessionId }).catch(() => undefined);
    let delay = 120;
    try {
      while (now() < deadline) {
        await wait(delay);
        delay = 250;
        if (signal?.aborted) {
          throw new AppError('Search cancelled', { code: 'MAC_SEARCH_CANCELLED', statusCode: 499 });
        }

        const page = assertToolOk(await client.callTool(
          'get_more_search_results',
          { sessionId, offset: 0, length: SEARCH_RESULTS_PER_ROOT },
          { signal },
        ));
        if (SEARCH_FINISHED_PATTERN.test(page.text)) {
          return { paths: parseSearchPaths(page.text), complete: true };
        }
        if (now() + delay >= deadline) {
          await stop();
          return { paths: parseSearchPaths(page.text), complete: false };
        }
      }
      await stop();
      return { paths: [], complete: false };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  function parseSearchPaths(text: string): string[] {
    const paths: string[] = [];
    for (const line of text.split('\n')) {
      const match = SEARCH_RESULT_LINE_PATTERN.exec(line.trim());
      if (match) {
        paths.push(match[1].normalize('NFC'));
      }
    }
    return paths;
  }

  async function searchFileNames(pattern: string, signal?: AbortSignal): Promise<{ paths: string[]; partial: boolean }> {
    const deadline = now() + SEARCH_DEADLINE_MS;
    const outcomes = await Promise.all(policy.roots.map((root) => (
      searchFilesInRoot(root.path, pattern, signal, deadline).then(
        (outcome) => ({ root, ...outcome, failed: false }),
        (error) => {
          if (error instanceof AppError && (error.code === 'MAC_OFFLINE' || error.code === 'MAC_AUTH_FAILED' || error.code === 'MAC_SEARCH_CANCELLED')) {
            throw error;
          }
          logger.error(`Mac file search failed in ${root.path}`, error);
          return { root, paths: [] as string[], complete: false, failed: true };
        },
      )
    )));

    const paths = outcomes.flatMap((outcome) => outcome.paths.filter((candidate) => {
      const inRoot = toComparable(candidate).startsWith(`${toComparable(outcome.root.path)}/`);
      return inRoot && policy.isVisiblePath(candidate);
    }));
    return { paths, partial: outcomes.some((outcome) => !outcome.complete) };
  }

  function normalizeQuery(query: string): string[] {
    return query.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
  }

  return {
    async getStatus() {
      const state = await client.probe();
      return { state, roots: publicRoots };
    },

    async listDirectory(requestedPath, signal) {
      if (requestedPath === null) {
        return {
          path: null,
          entries: publicRoots.map((root) => ({ name: root.name, path: root.path, type: 'directory' as const })),
        };
      }

      const resolved = policy.resolve(requestedPath);
      const [listing, symlinkLines] = await Promise.all([
        client.callTool('list_directory', { path: resolved, depth: 1 }, { signal }),
        runMacShell(client, `find ${quoteShellArgument(resolved)} -maxdepth 1 -mindepth 1 -type l 2>/dev/null`, { signal }),
        assertRealPathAllowed(resolved, signal),
      ]);

      // Symlinked children are never listed: their targets are not covered by the root check.
      const symlinkNames = new Set(symlinkLines.map((line) => toComparable(path.posix.basename(line))));
      const entries: MacEntry[] = parseDirectoryListing(assertToolOk(listing).text)
        .filter((entry) => policy.isVisibleName(entry.name) && !symlinkNames.has(toComparable(entry.name)))
        .map((entry) => ({
          name: entry.name.normalize('NFC'),
          path: `${resolved}/${entry.name.normalize('NFC')}`,
          type: entry.type,
        }))
        .sort((left, right) => (
          left.type === right.type ? collator.compare(left.name, right.name) : left.type === 'directory' ? -1 : 1
        ));

      return { path: resolved, entries };
    },

    async readTextFile(requestedPath, signal) {
      const resolved = policy.resolve(requestedPath);
      const extension = extensionOf(resolved);
      if (IMAGE_EXTENSIONS.has(extension) || BINARY_EXTENSIONS.has(extension)) {
        throw new AppError('This file type cannot be shown as text', { code: 'MAC_UNSUPPORTED_TYPE', statusCode: 415 });
      }

      const [info] = await Promise.all([getInfo(resolved, signal), assertRealPathAllowed(resolved, signal)]);
      if (!info.isFile) {
        throw new AppError('Not a file', { code: 'MAC_NOT_A_FILE', statusCode: 400 });
      }
      if (info.size > maximumTextBytes) {
        throw new AppError('File is too large to open', { code: 'MAC_FILE_TOO_LARGE', statusCode: 413 });
      }

      if (DOCUMENT_EXTENSIONS.has(extension)) {
        const preview = assertToolOk(await client.callTool('read_file', { path: resolved }, { signal }));
        const file: MacTextFile = {
          path: resolved,
          content: preview.text,
          size: info.size,
          modified: info.modified,
          editable: false,
          readOnlyReason: 'Extracted text preview of a binary document',
        };
        return file;
      }

      let content = await readAllTextPages(resolved, signal);
      let editable = true;
      let readOnlyReason: string | null = null;

      // read_file drops the final newline, so the byte size decides whether it must be restored.
      const byteLength = Buffer.byteLength(content, 'utf8');
      if (byteLength + 1 === info.size) {
        content += '\n';
      } else if (byteLength !== info.size || content.includes('\u0000') || content.includes('�')) {
        editable = false;
        readOnlyReason = 'The file could not be read back byte-exactly (line endings, encoding or binary data)';
      }

      return { path: resolved, content, size: info.size, modified: info.modified, editable, readOnlyReason };
    },

    async readBinaryFile(requestedPath, signal): Promise<MacBinaryFile> {
      const resolved = policy.resolve(requestedPath);
      if (!IMAGE_EXTENSIONS.has(extensionOf(resolved))) {
        throw new AppError('Only images can be previewed as binary', { code: 'MAC_UNSUPPORTED_TYPE', statusCode: 415 });
      }

      const [info] = await Promise.all([getInfo(resolved, signal), assertRealPathAllowed(resolved, signal)]);
      if (!info.isFile || info.size > MAXIMUM_IMAGE_BYTES) {
        throw new AppError('Image is unavailable or too large', { code: 'MAC_FILE_TOO_LARGE', statusCode: 413 });
      }

      const result = assertToolOk(await client.callTool('read_file', { path: resolved }, { signal }));
      const image = result.images[0];
      if (!image) {
        throw new AppError('The Mac did not return image data', { code: 'MAC_UNSUPPORTED_TYPE', statusCode: 415 });
      }
      return { contentType: image.mimeType, data: Buffer.from(image.data, 'base64') };
    },

    async saveTextFile(requestedPath, content, expectedModified) {
      const resolved = policy.resolve(requestedPath);
      const extension = extensionOf(resolved);
      if (IMAGE_EXTENSIONS.has(extension) || BINARY_EXTENSIONS.has(extension) || DOCUMENT_EXTENSIONS.has(extension)) {
        throw new AppError('This file type cannot be edited', { code: 'MAC_UNSUPPORTED_TYPE', statusCode: 415 });
      }
      if (typeof content !== 'string' || content.includes('\u0000')) {
        throw new AppError('Content must be text', { code: 'MAC_INVALID_CONTENT', statusCode: 400 });
      }

      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > maximumTextBytes) {
        throw new AppError('File is too large to save', { code: 'MAC_FILE_TOO_LARGE', statusCode: 413 });
      }

      const [info] = await Promise.all([getInfo(resolved), assertRealPathAllowed(resolved)]);
      if (!info.isFile) {
        throw new AppError('Not a file', { code: 'MAC_NOT_A_FILE', statusCode: 400 });
      }
      if (info.modified !== expectedModified) {
        throw new AppError('The file changed on the Mac since it was opened', { code: 'MAC_FILE_CONFLICT', statusCode: 409 });
      }

      // Bytes travel as base64 into a hidden temp file next to the target, are verified by size,
      // then copied over the target with cat so permissions, tags and the inode are preserved.
      const temporaryPath = `${path.posix.dirname(resolved)}/.cloudcli-${createTemporaryId()}.tmp`;
      const quotedTemporary = quoteShellArgument(temporaryPath);
      const quotedTarget = quoteShellArgument(resolved);
      const encoded = bytes.toString('base64');

      try {
        if (encoded.length === 0) {
          await runMacShell(client, `: > ${quotedTemporary}`);
        }
        for (let offset = 0; offset < encoded.length; offset += WRITE_CHUNK_CHARACTERS) {
          const chunk = encoded.slice(offset, offset + WRITE_CHUNK_CHARACTERS);
          const redirect = offset === 0 ? '>' : '>>';
          await runMacShell(client, `printf '%s' ${quoteShellArgument(chunk)} | base64 -D ${redirect} ${quotedTemporary}`, { timeoutMs: 30_000 });
        }

        const outcome = await runMacShell(
          client,
          `if [ "$(wc -c < ${quotedTemporary} | tr -d ' ')" = "${bytes.length}" ]; then cat ${quotedTemporary} > ${quotedTarget} && echo SAVED; else echo SIZE_MISMATCH; fi`,
          { timeoutMs: 30_000 },
        );
        if (!outcome.includes('SAVED')) {
          throw new AppError('The file could not be written on the Mac', { code: 'MAC_WRITE_FAILED', statusCode: 502 });
        }
      } finally {
        await runMacShell(client, `rm -f ${quotedTemporary}`).catch((error) => {
          logger.error('Could not remove Mac temporary file', error);
        });
      }

      const saved = await getInfo(resolved);
      if (saved.size !== bytes.length) {
        throw new AppError('The saved file does not match the edited content', { code: 'MAC_WRITE_FAILED', statusCode: 502 });
      }
      return { modified: saved.modified, size: saved.size };
    },

    async search(query, limit, signal) {
      const tokens = normalizeQuery(query);
      if (tokens.length === 0) {
        return { results: [], partial: false };
      }

      const longestToken = [...tokens].sort((left, right) => right.length - left.length)[0];
      const [directoryIndex, files] = await Promise.all([
        getDirectoryIndex(),
        searchFileNames(longestToken, signal),
      ]);

      const ranked: Array<{ entry: MacEntry; score: number }> = [];
      for (const directory of directoryIndex.directories) {
        const score = scoreMatch(directory.comparableName, tokens);
        if (score !== null) {
          ranked.push({ entry: { name: directory.name, path: directory.path, type: 'directory' }, score });
        }
      }
      for (const filePath of files.paths) {
        const name = path.posix.basename(filePath);
        const score = scoreMatch(toComparable(name), tokens);
        if (score !== null) {
          ranked.push({ entry: { name, path: filePath, type: 'file' }, score });
        }
      }

      ranked.sort((left, right) => (
        left.score - right.score
        || left.entry.path.length - right.entry.path.length
        || collator.compare(left.entry.name, right.entry.name)
      ));
      return {
        results: ranked.slice(0, limit).map((item) => item.entry),
        partial: files.partial || directoryIndex.partial,
      };
    },

    async resolveDroppedFile(input, signal) {
      const name = typeof input.name === 'string' ? input.name.normalize('NFC') : '';
      if (!name || name.length > 255 || name.includes('/') || /[\u0000-\u001f\u007f]/.test(name)) {
        throw new AppError('A valid file name is required', { code: 'MAC_PATH_INVALID', statusCode: 400 });
      }

      const comparableName = toComparable(name);
      const found = await searchFileNames(name, signal);
      const candidates = [...new Set(found.paths)]
        .filter((candidate) => toComparable(path.posix.basename(candidate)) === comparableName)
        .slice(0, 12);

      const matches = (await Promise.all(candidates.map(async (candidate): Promise<DropCandidate | null> => {
        try {
          const info = await getInfo(candidate, signal);
          const modifiedMs = Date.parse(info.modified);
          const exact = info.size === input.size && Math.abs(modifiedMs - input.lastModified) <= 2_000;
          return info.isFile && info.size === input.size
            ? { match: { name, path: candidate, type: 'file', size: info.size, modified: info.modified }, exact }
            : null;
        } catch {
          return null;
        }
      }))).filter((item): item is DropCandidate => item !== null);

      if (matches.length === 0 && input.size <= 4096) {
        // Finder reports folders as tiny "files"; fall back to a folder-name match from the index.
        const directoryIndex = await getDirectoryIndex();
        return directoryIndex.directories
          .filter((directory) => directory.comparableName === comparableName)
          .slice(0, 12)
          .map((directory) => ({ name: directory.name, path: directory.path, type: 'directory' as const, size: 0, modified: '' }));
      }

      return matches
        .sort((left, right) => Number(right.exact) - Number(left.exact))
        .map((item) => item.match);
    },

    async refreshIndex() {
      const refreshed = await refreshIndexOnce();
      return { directories: refreshed.directories.length, partial: refreshed.partial };
    },
  };
}

/**
 * Service used when the Mac integration is not configured. Status reports
 * `disabled`; every other operation fails with a clear 503 so the UI never
 * falls back to VPS files.
 */
export function createDisabledMacFilesService(): MacFilesServices {
  const disabled = async (): Promise<never> => {
    throw new AppError('Mac Files is not configured on this server', { code: 'MAC_DISABLED', statusCode: 503 });
  };
  return {
    getStatus: async () => ({ state: 'disabled', roots: [] }),
    listDirectory: disabled,
    readTextFile: disabled,
    readBinaryFile: disabled,
    saveTextFile: disabled,
    search: disabled,
    resolveDroppedFile: disabled,
    refreshIndex: disabled,
  };
}
