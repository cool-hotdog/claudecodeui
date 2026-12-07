import { authenticatedFetch } from '@/shared/api';

export type MacConnectionState = 'disabled' | 'online' | 'offline' | 'auth_failed';

export type MacEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory';
};

export type MacRoot = {
  name: string;
  path: string;
};

export type MacTextFile = {
  path: string;
  content: string;
  size: number;
  modified: string;
  editable: boolean;
  readOnlyReason: string | null;
};

export type MacDropMatch = MacEntry & {
  size: number;
  modified: string;
};

/** Error raised for a failed Mac Files request; `code` carries the server's error code (e.g. MAC_OFFLINE). */
export class MacFilesRequestError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'MacFilesRequestError';
    this.code = code;
    this.status = status;
  }
}

const BASE_URL = '/api/mac-files';

// mtime returned by the last read or save of each Mac file, sent back on save for conflict detection.
const lastKnownModified = new Map<string, string>();

// Set once the server reports the feature as not configured, so callers can skip pointless requests.
let serverReportedDisabled = false;

/** True after any request answered MAC_DISABLED; used by the chat helpers to stay silent. */
export function isMacFilesKnownDisabled(): boolean {
  return serverReportedDisabled;
}

// Every request goes through here so that even a synchronous failure (for
// example a test double without `authenticatedFetch`) becomes a rejection the
// caller handles, instead of an exception thrown into React.
function request(url: string, options: Parameters<typeof authenticatedFetch>[1] = {}): Promise<Response> {
  return Promise.resolve().then(() => authenticatedFetch(url, options));
}

async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (data.code === 'MAC_DISABLED') {
    serverReportedDisabled = true;
  }
  if (!response.ok) {
    throw new MacFilesRequestError(
      typeof data.error === 'string' ? data.error : `Request failed (${response.status})`,
      typeof data.code === 'string' ? data.code : 'UNKNOWN',
      response.status,
    );
  }
  return data as T;
}

function withQuery(path: string, params: Record<string, string>): string {
  return `${BASE_URL}${path}?${new URLSearchParams(params).toString()}`;
}

/** Thin client for `/api/mac-files`, used by the Mac Files module and (through its barrel) the code editor. */
export const macFilesApi = {
  getStatus: (signal?: AbortSignal) =>
    request(`${BASE_URL}/status`, { signal })
      .then((response) => readJson<{ state: MacConnectionState; roots: MacRoot[] }>(response)),

  list: (path: string | null, signal?: AbortSignal) =>
    request(path ? withQuery('/list', { path }) : `${BASE_URL}/list`, { signal })
      .then((response) => readJson<{ path: string | null; entries: MacEntry[] }>(response)),

  async readFile(path: string, signal?: AbortSignal): Promise<MacTextFile> {
    const file = await readJson<MacTextFile>(await request(withQuery('/file', { path }), { signal }));
    lastKnownModified.set(path, file.modified);
    return file;
  },

  async saveFile(path: string, content: string): Promise<{ modified: string; size: number }> {
    const expectedModified = lastKnownModified.get(path);
    if (!expectedModified) {
      throw new MacFilesRequestError('Reopen the file before saving it', 'MAC_NOT_OPENED', 409);
    }
    const saved = await readJson<{ modified: string; size: number }>(await request(`${BASE_URL}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path, content, expectedModified }),
    }));
    lastKnownModified.set(path, saved.modified);
    return saved;
  },

  readImage: (path: string, options: { signal?: AbortSignal } = {}) =>
    request(withQuery('/content', { path }), { signal: options.signal }),

  search: (query: string, limit: number, signal?: AbortSignal) =>
    request(withQuery('/search', { q: query, limit: String(limit) }), { signal })
      .then((response) => readJson<{ results: MacEntry[]; partial: boolean }>(response)),

  resolveDrop: (file: File, signal?: AbortSignal) =>
    request(withQuery('/resolve-drop', {
      name: file.name,
      size: String(file.size),
      lastModified: String(file.lastModified),
    }), { signal }).then((response) => readJson<{ matches: MacDropMatch[] }>(response)),

  refreshIndex: () =>
    request(`${BASE_URL}/index/refresh`, { method: 'POST' })
      .then((response) => readJson<{ directories: number; partial: boolean }>(response)),
};
