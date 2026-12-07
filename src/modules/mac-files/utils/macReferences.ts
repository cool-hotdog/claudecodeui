/** Prefix that marks a Mac file inside the editor and in chat references. */
export const MAC_PATH_PREFIX = 'mac:';

// Must match the server's image/binary lists in server/modules/mac-files/mac-files.service.ts.
const MAC_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const MAC_BINARY_EXTENSIONS = new Set([
  'zip', 'gz', 'tgz', 'rar', '7z', 'dmg', 'pkg', 'iso', 'exe', 'bin', 'dylib', 'so', 'o', 'a',
  'class', 'jar', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'flac', 'm4a', 'aac', 'ttf', 'otf',
  'woff', 'woff2', 'pyc', 'sqlite', 'db', 'pptx', 'ppt', 'doc', 'pages', 'numbers', 'psd', 'ai',
  'heic', 'tiff', 'tif', 'ico', 'icns',
]);

const MAC_REFERENCE_PATTERN = /`mac:(\/[^`\n]+)`/g;

/** Marker that starts the note appended to messages containing Mac references. */
export const MAC_REFERENCE_NOTE_MARKER = '[Mac 文件引用]';

export type MacPreviewMode = 'image' | 'text' | 'binary';

/** Editor path for a Mac file: the Mac tree opens files with it, the code editor recognizes it. */
export function toMacEditorPath(macPath: string): string {
  return `${MAC_PATH_PREFIX}${macPath}`;
}

/** Returns the absolute Mac path for an editor path created by `toMacEditorPath`, otherwise null. */
export function parseMacEditorPath(editorPath: string | null | undefined): string | null {
  return typeof editorPath === 'string' && editorPath.startsWith(`${MAC_PATH_PREFIX}/`)
    ? editorPath.slice(MAC_PATH_PREFIX.length)
    : null;
}

/** Chat reference for a Mac path. Backticks delimit paths that contain spaces. */
export function formatMacReference(macPath: string): string {
  return `\`${MAC_PATH_PREFIX}${macPath}\``;
}

/** Every distinct Mac path referenced in a message, in order of appearance. */
export function extractMacReferences(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(MAC_REFERENCE_PATTERN), (match) => match[1]))];
}

/**
 * Appends one short note telling Claude that the referenced paths live on the
 * user's Mac and must be read through the `mac` MCP server, never on the VPS.
 * Messages without Mac references, or that already carry the note, are returned unchanged.
 */
export function appendMacReferenceNote(text: string): string {
  if (extractMacReferences(text).length === 0 || text.includes(MAC_REFERENCE_NOTE_MARKER)) {
    return text;
  }
  return `${text}\n\n${MAC_REFERENCE_NOTE_MARKER} 上面以 mac: 开头的路径位于用户的 Mac，不在当前服务器上。`
    + '请使用 mac MCP 工具读取（如 mcp__mac__read_file、mcp__mac__list_directory），'
    + '使用去掉 "mac:" 前缀后的原路径；不要在本机文件系统中查找。';
}

/** How the editor should show a Mac file: image preview, (possibly extracted) text, or not at all. */
export function getMacPreviewMode(fileName: string): MacPreviewMode {
  const dot = fileName.lastIndexOf('.');
  const extension = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  if (MAC_IMAGE_EXTENSIONS.has(extension)) {
    return 'image';
  }
  return MAC_BINARY_EXTENSIONS.has(extension) ? 'binary' : 'text';
}

/** Shortens `/Users/<name>/Desktop/x` to `~/Desktop/x` for display only. */
export function toDisplayMacPath(macPath: string): string {
  return macPath.replace(/^\/Users\/[^/]+\//, '~/');
}
