import { useCallback, useSyncExternalStore } from 'react';

import { macFilesApi } from '@/modules/mac-files/utils/macFilesApi';
import type { MacConnectionState, MacRoot } from '@/modules/mac-files/utils/macFilesApi';

export type MacStatus = {
  // `checking` until the first answer arrives.
  state: MacConnectionState | 'checking';
  roots: MacRoot[];
};

const POLL_INTERVAL_MS = 15_000;

// One poller shared by every subscriber (file tree, composer), started by the
// first and stopped by the last, so the status is consistent across the page.
let snapshot: MacStatus = { state: 'checking', roots: [] };
const listeners = new Set<() => void>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;

function publish(next: MacStatus): void {
  if (next.state === snapshot.state && next.roots.length === snapshot.roots.length) {
    return;
  }
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function refreshStatus(): Promise<void> {
  inFlight ??= macFilesApi.getStatus()
    .then((status) => publish({ state: status.state, roots: status.roots }))
    .catch(() => publish({ state: 'offline', roots: snapshot.roots }))
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

const handleFocus = () => {
  void refreshStatus();
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshStatus();
    pollTimer = setInterval(() => void refreshStatus(), POLL_INTERVAL_MS);
    window.addEventListener('focus', handleFocus);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
      window.removeEventListener('focus', handleFocus);
    }
  };
}

/** Shared Mac connection status for the Mac Files module and the chat composer. */
export function useMacStatus(): MacStatus & { refresh: () => Promise<void> } {
  const status = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  const refresh = useCallback(() => refreshStatus(), []);
  return { ...status, refresh };
}
