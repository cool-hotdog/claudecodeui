// MacFilesPanel: rendered by project-workspace as the Files sidebar (Mac/VPS switch).
export { default as MacFilesPanel } from '@/modules/mac-files/MacFilesPanel';
// Code editor: recognizes `mac:` paths and reads, saves and previews Mac files through the API client.
export { macFilesApi, MacFilesRequestError } from '@/modules/mac-files/utils/macFilesApi';
export { getMacPreviewMode, parseMacEditorPath } from '@/modules/mac-files/utils/macReferences';
export { getMacText } from '@/modules/mac-files/utils/macText';
// Chat composer: connection state beside the scheduling action, `@` search, drop-to-reference and the Claude note for Mac references.
export { MacStatusIndicator } from '@/modules/mac-files/MacStatusIndicator';
export { appendMacReferenceNote } from '@/modules/mac-files/utils/macReferences';
export { useMacMentionSearch } from '@/modules/mac-files/hooks/useMacMentionSearch';
export type { MacMentionItem } from '@/modules/mac-files/hooks/useMacMentionSearch';
export { useMacDropHandling } from '@/modules/mac-files/hooks/useMacDropHandling';
