import { useCallback } from 'react';
import type { Dispatch, DragEvent, RefObject, SetStateAction } from 'react';

import { isMacFilesKnownDisabled, macFilesApi } from '@/modules/mac-files/utils/macFilesApi';
import { formatMacReference } from '@/modules/mac-files/utils/macReferences';

/** Drag payload type set by the Mac file tree. */
export const MAC_DRAG_MIME = 'application/x-cloudcli-mac-path';

const MODIFIED_TOLERANCE_MS = 2_000;

type UseMacDropHandlingOptions = {
  textareaRef: RefObject<HTMLTextAreaElement>;
  setInput: Dispatch<SetStateAction<string>>;
};

/**
 * Turns drops on the chat composer into Mac path references. Used by the chat
 * module's composer state.
 *
 * - Entries dragged from the Mac file tree are inserted directly.
 * - Files dragged from Finder only expose name, size and mtime to the browser,
 *   so each is matched against the Mac; an exact match becomes a reference and
 *   anything unmatched (or every file while the Mac is offline) falls back to
 *   the regular attachment upload.
 */
export function useMacDropHandling({ textareaRef, setInput }: UseMacDropHandlingOptions) {
  const insertReferences = useCallback((macPaths: string[]) => {
    if (macPaths.length === 0) {
      return;
    }
    const insertion = `${macPaths.map(formatMacReference).join(' ')} `;
    const textarea = textareaRef.current;
    setInput((previous) => {
      const position = textarea && document.activeElement === textarea ? textarea.selectionStart : previous.length;
      const before = previous.slice(0, position);
      const separator = before && !/\s$/.test(before) ? ' ' : '';
      return `${before}${separator}${insertion}${previous.slice(position)}`;
    });
    textarea?.focus();
  }, [setInput, textareaRef]);

  const handleDragOverCapture = useCallback((event: DragEvent) => {
    if (event.dataTransfer.types.includes(MAC_DRAG_MIME)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  }, []);

  // Runs in the capture phase so the attachment dropzone never sees tree drags.
  const handleDropCapture = useCallback((event: DragEvent) => {
    const payload = event.dataTransfer.getData(MAC_DRAG_MIME);
    if (!payload) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    try {
      const { path } = JSON.parse(payload) as { path?: unknown };
      if (typeof path === 'string' && path.startsWith('/')) {
        insertReferences([path]);
      }
    } catch {
      // Ignore malformed payloads from other pages.
    }
  }, [insertReferences]);

  const routeDroppedFiles = useCallback(async (files: File[], attachFiles: (files: File[]) => void) => {
    // No status subscription here: an offline Mac makes resolveDrop fail and the files stay attachments.
    if (files.length === 0 || isMacFilesKnownDisabled()) {
      attachFiles(files);
      return;
    }

    const outcomes = await Promise.all(files.map(async (file) => {
      try {
        const { matches } = await macFilesApi.resolveDrop(file);
        const exact = matches.filter((match) => (
          match.type === 'directory'
          || Math.abs(Date.parse(match.modified) - file.lastModified) <= MODIFIED_TOLERANCE_MS
        ));
        // Only an unambiguous match becomes a reference; anything else stays an attachment.
        return { file, path: exact.length === 1 ? exact[0].path : null };
      } catch {
        return { file, path: null };
      }
    }));

    insertReferences(outcomes.flatMap((outcome) => (outcome.path ? [outcome.path] : [])));
    const unresolved = outcomes.filter((outcome) => !outcome.path).map((outcome) => outcome.file);
    if (unresolved.length > 0) {
      attachFiles(unresolved);
    }
  }, [insertReferences]);

  return { handleDragOverCapture, handleDropCapture, routeDroppedFiles };
}
