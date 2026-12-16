import { Laptop } from 'lucide-react';

import { useMacStatus } from '@/modules/mac-files/hooks/useMacStatus';
import { useMacText } from '@/modules/mac-files/utils/macText';
import { cn } from '@/shared/utils';

/** Used by the chat composer to show and refresh the shared Mac MCP connection state. */
export function MacStatusIndicator() {
  const { state, refresh } = useMacStatus();
  const text = useMacText();

  if (state === 'disabled') {
    return null;
  }

  const description = state === 'online'
    ? text.online
    : state === 'checking'
      ? text.checking
      : state === 'auth_failed'
        ? text.authFailed
        : text.offline;
  const actionLabel = `${description} · ${text.refresh}`;

  return (
    <button
      type="button"
      onClick={() => void refresh()}
      aria-label={actionLabel}
      title={actionLabel}
      className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Laptop className="h-4 w-4" aria-hidden="true" />
      <span
        aria-hidden="true"
        className={cn(
          'absolute bottom-1 right-1 h-2 w-2 rounded-full ring-2 ring-background',
          state === 'online' && 'bg-green-500',
          state === 'checking' && 'animate-pulse bg-yellow-400',
          (state === 'offline' || state === 'auth_failed') && 'bg-red-500',
        )}
      />
    </button>
  );
}
