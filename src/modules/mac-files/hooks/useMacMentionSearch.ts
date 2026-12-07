import { useEffect, useState } from 'react';

import { useMacStatus } from '@/modules/mac-files/hooks/useMacStatus';
import { macFilesApi } from '@/modules/mac-files/utils/macFilesApi';
import { formatMacReference, toDisplayMacPath } from '@/modules/mac-files/utils/macReferences';

/** One `@` dropdown row for a Mac file or folder; structurally compatible with the chat module's mention rows. */
export type MacMentionItem = {
  name: string;
  // The text inserted into the message (a backticked `mac:` reference).
  path: string;
  displayPath: string;
  source: 'mac';
  kind: 'file' | 'directory';
};

const DEBOUNCE_MS = 200;
const RESULT_LIMIT = 8;

/**
 * Searches the Mac (folders from the server-side index, files natively on the
 * Mac) for the current `@` query. Used by the chat module's file mentions.
 * Returns nothing while the Mac is not online, for an empty query, or when
 * `query` is null (dropdown closed). Superseded requests are aborted.
 */
export function useMacMentionSearch(query: string | null): MacMentionItem[] {
  const { state } = useMacStatus();
  const [items, setItems] = useState<MacMentionItem[]>([]);
  const trimmed = query?.trim() ?? '';

  useEffect(() => {
    if (state !== 'online' || !trimmed) {
      setItems([]);
      return undefined;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      macFilesApi.search(trimmed, RESULT_LIMIT, controller.signal)
        .then(({ results }) => {
          if (!controller.signal.aborted) {
            setItems(results.map((entry) => ({
              name: entry.type === 'directory' ? `${entry.name}/` : entry.name,
              path: formatMacReference(entry.path),
              displayPath: toDisplayMacPath(entry.path),
              source: 'mac' as const,
              kind: entry.type,
            })));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setItems([]);
          }
        });
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [state, trimmed]);

  return items;
}
