import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';

import MacFileTree from '@/modules/mac-files/MacFileTree';
import { useMacStatus } from '@/modules/mac-files/hooks/useMacStatus';
import { useMacText } from '@/modules/mac-files/utils/macText';
import { cn } from '@/shared/utils';

type FileSource = 'mac' | 'vps';

type MacFilesPanelProps = {
  // The upstream project file tree, rendered unchanged in VPS mode.
  renderVpsTree: () => ReactNode;
  onFileOpen?: (path: string) => void;
  // Changes when chat asks to reveal a VPS folder; the panel then shows the VPS tree (not persisted).
  vpsRevealRequest?: unknown;
};

const SOURCE_STORAGE_KEY = 'cloudcli.files.source';

function readStoredSource(): FileSource {
  try {
    return window.localStorage.getItem(SOURCE_STORAGE_KEY) === 'vps' ? 'vps' : 'mac';
  } catch {
    return 'mac';
  }
}

/**
 * Files sidebar with a Mac/VPS switch. Used by the project-workspace module in
 * place of the bare project file tree. Defaults to the Mac; when the server
 * has the Mac integration disabled it renders the VPS tree alone, exactly like
 * upstream. Being offline never switches the source automatically.
 */
export default function MacFilesPanel({ renderVpsTree, onFileOpen, vpsRevealRequest }: MacFilesPanelProps) {
  const text = useMacText();
  const { state } = useMacStatus();
  const [storedSource, setStoredSource] = useState<FileSource>(readStoredSource);
  // The reveal request the user has already moved past by picking a source themselves.
  const [dismissedReveal, setDismissedReveal] = useState<unknown>(vpsRevealRequest);
  const source: FileSource = vpsRevealRequest && vpsRevealRequest !== dismissedReveal ? 'vps' : storedSource;

  const choose = useCallback((next: FileSource) => {
    setStoredSource(next);
    setDismissedReveal(vpsRevealRequest);
    try {
      window.localStorage.setItem(SOURCE_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable (private mode); the choice then lasts for this page only.
    }
  }, [vpsRevealRequest]);

  if (state === 'disabled') {
    return <>{renderVpsTree()}</>;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-border p-1.5" role="tablist" aria-label={text.sourceLabel}>
        {(['mac', 'vps'] as const).map((option) => (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={source === option}
            onClick={() => choose(option)}
            className={cn(
              'flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors',
              source === option ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent',
            )}
          >
            {option === 'mac' ? text.mac : text.vps}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {source === 'mac' ? <MacFileTree onFileOpen={onFileOpen} /> : renderVpsTree()}
      </div>
    </div>
  );
}
