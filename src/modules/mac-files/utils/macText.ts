import { useTranslation } from 'react-i18next';

const zh = {
  mac: 'Mac',
  vps: 'VPS',
  sourceLabel: '文件来源',
  online: 'Mac 已连接',
  checking: '正在连接 Mac…',
  offline: 'Mac 离线：无法访问 Mac 文件（不会切换到 VPS）。请确认 Mac 已开机、mac-mcp 与隧道正在运行。',
  authFailed: 'Mac MCP 认证失败：请检查服务器上的 MAC_MCP_KEY。',
  retry: '重试',
  refresh: '刷新',
  loading: '加载中…',
  empty: '空文件夹',
  dragHint: '可拖到输入框以引用 Mac 路径',
  macBadge: 'Mac',
  readOnly: '只读',
  crlfReadOnly: '该文件使用 CRLF 换行，编辑器会改成 LF，因此在线编辑已禁用。',
  binaryDownload: '暂不支持下载 Mac 上的二进制文件',
};

const en: typeof zh = {
  mac: 'Mac',
  vps: 'VPS',
  sourceLabel: 'File source',
  online: 'Mac connected',
  checking: 'Connecting to the Mac…',
  offline: 'Mac offline: Mac files are unavailable (nothing falls back to the VPS). Check that the Mac is awake and mac-mcp and the tunnel are running.',
  authFailed: 'Mac MCP authentication failed: check MAC_MCP_KEY on the server.',
  retry: 'Retry',
  refresh: 'Refresh',
  loading: 'Loading…',
  empty: 'Empty folder',
  dragHint: 'Drag into the chat box to reference the Mac path',
  macBadge: 'Mac',
  readOnly: 'Read-only',
  crlfReadOnly: 'This file uses CRLF line endings and the editor would convert them to LF, so editing is disabled.',
  binaryDownload: 'Downloading binary files from the Mac is not supported yet',
};

export type MacText = typeof zh;

/** UI strings for the Mac Files module; kept local so no shared i18n namespace has to change. */
export function useMacText(): MacText {
  const { i18n } = useTranslation();
  return (i18n.language ?? '').toLowerCase().startsWith('zh') ? zh : en;
}

/** Non-hook variant for callers outside React render (e.g. the editor's load effect). */
export function getMacText(language: string | undefined): MacText {
  return (language ?? '').toLowerCase().startsWith('zh') ? zh : en;
}
