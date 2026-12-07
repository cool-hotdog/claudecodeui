import { describe, expect, it } from 'vitest';

import {
  MAC_REFERENCE_NOTE_MARKER,
  appendMacReferenceNote,
  extractMacReferences,
  formatMacReference,
  getMacPreviewMode,
  parseMacEditorPath,
  toDisplayMacPath,
  toMacEditorPath,
} from '@/modules/mac-files/utils/macReferences';

describe('Mac editor paths', () => {
  it('round-trips absolute Mac paths, including spaces and Chinese', () => {
    const macPath = '/Users/james/Desktop/概率统计B/期末 答案.pdf';
    expect(parseMacEditorPath(toMacEditorPath(macPath))).toBe(macPath);
  });

  it('ignores VPS paths and malformed prefixes', () => {
    expect(parseMacEditorPath('/root/project/a.ts')).toBeNull();
    expect(parseMacEditorPath('mac:relative/a.ts')).toBeNull();
    expect(parseMacEditorPath(undefined)).toBeNull();
  });
});

describe('Mac chat references', () => {
  it('backticks references so paths with spaces stay whole', () => {
    const reference = formatMacReference('/Users/james/Downloads/IELTS Writing (v2).pdf');
    expect(reference).toBe('`mac:/Users/james/Downloads/IELTS Writing (v2).pdf`');
    expect(extractMacReferences(`看看 ${reference} 和 ${reference}`)).toEqual(['/Users/james/Downloads/IELTS Writing (v2).pdf']);
  });

  it('appends the note once, only when the message has Mac references', () => {
    expect(appendMacReferenceNote('plain message')).toBe('plain message');
    expect(appendMacReferenceNote('/Users/james/x without prefix')).toBe('/Users/james/x without prefix');

    const withReference = `总结 ${formatMacReference('/Users/james/Desktop/a.md')}`;
    const noted = appendMacReferenceNote(withReference);
    expect(noted.startsWith(withReference)).toBe(true);
    expect(noted).toContain(MAC_REFERENCE_NOTE_MARKER);
    expect(noted).toContain('mcp__mac__read_file');
    expect(appendMacReferenceNote(noted)).toBe(noted);
  });

  it('shortens home paths for display only', () => {
    expect(toDisplayMacPath('/Users/james/Desktop/a.md')).toBe('~/Desktop/a.md');
    expect(toDisplayMacPath('/Volumes/x/a.md')).toBe('/Volumes/x/a.md');
  });
});

describe('getMacPreviewMode', () => {
  it('previews images, shows documents as extracted text and refuses binaries', () => {
    expect(getMacPreviewMode('shot.PNG')).toBe('image');
    expect(getMacPreviewMode('handbook.pdf')).toBe('text');
    expect(getMacPreviewMode('plan.docx')).toBe('text');
    expect(getMacPreviewMode('notes')).toBe('text');
    expect(getMacPreviewMode('archive.zip')).toBe('binary');
    expect(getMacPreviewMode('movie.mov')).toBe('binary');
  });
});
