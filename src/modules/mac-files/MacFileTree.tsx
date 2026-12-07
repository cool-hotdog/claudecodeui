import { useCallback, useEffect, useState } from 'react';
import type { DragEvent } from 'react';
import { ChevronDown, ChevronRight, File, FileImage, Folder, FolderOpen, Loader2, RefreshCw, WifiOff } from 'lucide-react';

import { MAC_DRAG_MIME } from '@/modules/mac-files/hooks/useMacDropHandling';
import { useMacStatus } from '@/modules/mac-files/hooks/useMacStatus';
import { macFilesApi } from '@/modules/mac-files/utils/macFilesApi';
import type { MacEntry } from '@/modules/mac-files/utils/macFilesApi';
import { formatMacReference, getMacPreviewMode, toMacEditorPath } from '@/modules/mac-files/utils/macReferences';
import { useMacText } from '@/modules/mac-files/utils/macText';
import { ScrollArea } from '@/shared/ui';
import { cn } from '@/shared/utils';

type DirectoryState = {
  entries: MacEntry[] | null;
  loading: boolean;
  error: string | null;
};

type MacFileTreeProps = {
  // Receives a `mac:`-prefixed editor path.
  onFileOpen?: (editorPath: string) => void;
};

// Key used for the virtual top level that holds the configured roots.
const ROOT_KEY = '';

/**
 * Lazily loaded tree of the configured Mac directories. Rendered by
 * MacFilesPanel in this module. Each folder is listed only when expanded;
 * files open in the code editor and every row can be dragged into the chat
 * composer to insert a `mac:` reference.
 */
export default function MacFileTree({ onFileOpen }: MacFileTreeProps) {
  const text = useMacText();
  const status = useMacStatus();
  const [directories, setDirectories] = useState<Record<string, DirectoryState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const loadDirectory = useCallback(async (directoryPath: string) => {
    setDirectories((previous) => ({
      ...previous,
      [directoryPath]: { entries: previous[directoryPath]?.entries ?? null, loading: true, error: null },
    }));
    try {
      const { entries } = await macFilesApi.list(directoryPath || null);
      setDirectories((previous) => ({ ...previous, [directoryPath]: { entries, loading: false, error: null } }));
    } catch (error) {
      setDirectories((previous) => ({
        ...previous,
        [directoryPath]: {
          entries: previous[directoryPath]?.entries ?? null,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  }, []);

  const isOnline = status.state === 'online';

  // Load the roots once the Mac is reachable, and again after it comes back online.
  useEffect(() => {
    if (isOnline) {
      void loadDirectory(ROOT_KEY);
    }
  }, [isOnline, loadDirectory]);

  const toggleDirectory = useCallback((directoryPath: string) => {
    const willExpand = !expanded.has(directoryPath);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (willExpand) {
        next.add(directoryPath);
      } else {
        next.delete(directoryPath);
      }
      return next;
    });
    // Folders load on first expand only; the refresh button reloads expanded ones.
    if (willExpand && !directories[directoryPath]?.entries) {
      void loadDirectory(directoryPath);
    }
  }, [directories, expanded, loadDirectory]);

  const refreshAll = useCallback(async () => {
    await status.refresh();
    await Promise.all([ROOT_KEY, ...expanded].map((directoryPath) => loadDirectory(directoryPath)));
    macFilesApi.refreshIndex().catch(() => undefined);
  }, [expanded, loadDirectory, status]);

  const handleDragStart = useCallback((event: DragEvent, entry: MacEntry) => {
    event.dataTransfer.setData(MAC_DRAG_MIME, JSON.stringify({ path: entry.path, type: entry.type }));
    event.dataTransfer.setData('text/plain', formatMacReference(entry.path));
    event.dataTransfer.effectAllowed = 'copy';
  }, []);

  const renderEntries = (directoryPath: string, depth: number) => {
    const directory = directories[directoryPath];
    if (!directory) {
      return null;
    }
    if (directory.error && !directory.entries) {
      return (
        <div className="px-2 py-1 text-xs text-destructive" style={{ paddingLeft: depth * 14 + 8 }}>
          {directory.error}
        </div>
      );
    }
    if (directory.loading && !directory.entries) {
      return (
        <div className="flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground" style={{ paddingLeft: depth * 14 + 8 }}>
          <Loader2 className="h-3 w-3 animate-spin" /> {text.loading}
        </div>
      );
    }
    if (directory.entries?.length === 0) {
      return (
        <div className="px-2 py-1 text-xs italic text-muted-foreground" style={{ paddingLeft: depth * 14 + 8 }}>
          {text.empty}
        </div>
      );
    }

    return directory.entries?.map((entry) => {
      const isDirectory = entry.type === 'directory';
      const isExpanded = expanded.has(entry.path);
      const childState = directories[entry.path];
      const FileIcon = getMacPreviewMode(entry.name) === 'image' ? FileImage : File;
      return (
        <div key={entry.path}>
          <button
            type="button"
            draggable
            onDragStart={(event) => handleDragStart(event, entry)}
            onClick={() => (isDirectory ? toggleDirectory(entry.path) : onFileOpen?.(toMacEditorPath(entry.path)))}
            title={`${entry.path}\n${text.dragHint}`}
            className="flex w-full items-center gap-1 rounded px-2 py-1 text-left text-sm hover:bg-accent/60"
            style={{ paddingLeft: depth * 14 + 8 }}
          >
            {isDirectory ? (
              <>
                {isExpanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                {isExpanded ? <FolderOpen className="h-4 w-4 shrink-0 text-blue-500" /> : <Folder className="h-4 w-4 shrink-0 text-blue-500" />}
              </>
            ) : (
              <>
                <span className="w-3.5 shrink-0" />
                <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
              </>
            )}
            <span className="truncate">{entry.name}</span>
            {isDirectory && childState?.loading && <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin text-muted-foreground" />}
          </button>
          {isDirectory && isExpanded && renderEntries(entry.path, depth + 1)}
        </div>
      );
    });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              'inline-block h-2 w-2 rounded-full',
              isOnline ? 'bg-green-500' : status.state === 'checking' ? 'bg-yellow-400' : 'bg-red-500',
            )}
          />
          {isOnline ? text.online : status.state === 'checking' ? text.checking : status.state === 'auth_failed' ? text.authFailed : text.mac}
        </span>
        <button type="button" onClick={() => void refreshAll()} className="rounded p-1 hover:bg-accent" title={text.refresh}>
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      {(status.state === 'offline' || status.state === 'auth_failed') && (
        <div className="m-2 flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-700 dark:text-red-300">
          <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex-1">
            <p>{status.state === 'auth_failed' ? text.authFailed : text.offline}</p>
            <button type="button" onClick={() => void refreshAll()} className="mt-1 underline">
              {text.retry}
            </button>
          </div>
        </div>
      )}

      <ScrollArea className="flex-1">
        <div className="py-1">{renderEntries(ROOT_KEY, 0)}</div>
      </ScrollArea>
    </div>
  );
}
