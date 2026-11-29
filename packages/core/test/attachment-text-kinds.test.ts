import { describe, expect, it } from 'vitest';
import { classifyForExtraction, decodeTextFile, MAX_EXTRACTED_TEXT_CHARS, truncateExtracted, wasCut } from '../src/domain/attachment-text-kinds.js';

describe('classifyForExtraction', () => {
  it.each(['a.ps1', 'a.psm1', 'a.py', 'a.sh', 'a.bat', 'a.sql', 'a.yml', 'a.ts', 'a.cs', 'a.rs'])('reads %s as plain text', (name) => {
    expect(classifyForExtraction('application/octet-stream', name)).toBe('plain-text');
  });

  it('still classifies by MIME first and leaves unknown types alone', () => {
    expect(classifyForExtraction('application/pdf', 'x.ps1')).toBe('pdf');
    expect(classifyForExtraction('application/octet-stream', 'x.exe')).toBeNull();
  });
});

describe('decodeTextFile', () => {
  it('drops a UTF-8 BOM', () => expect(decodeTextFile(Buffer.from('﻿hi', 'utf8'))).toBe('hi'));

  it('decodes UTF-16 LE and BE with a BOM', () => {
    expect(decodeTextFile(Buffer.from('﻿hé', 'utf16le'))).toBe('hé');
    expect(decodeTextFile(Buffer.from([0xfe, 0xff, 0x00, 0x68]))).toBe('h');
  });

  it('reads UTF-8 without a BOM', () => expect(decodeTextFile(Buffer.from('c£5', 'utf8'))).toBe('c£5'));

  it('decodes bytes that are not valid UTF-8 as Windows-1252', () => expect(decodeTextFile(Buffer.from([0x63, 0xa3, 0x35]))).toBe('c£5'));

  it('refuses a file holding a NUL', () => expect(decodeTextFile(Buffer.from([0x4d, 0x5a, 0x00, 0x03]))).toBeNull());

  it('returns null for no bytes', () => expect(decodeTextFile(new Uint8Array())).toBeNull());
});

describe('wasCut', () => {
  it('knows a cut text', () => {
    expect(wasCut(truncateExtracted('x'.repeat(MAX_EXTRACTED_TEXT_CHARS + 1)))).toBe(true);
    expect(wasCut('x'.repeat(MAX_EXTRACTED_TEXT_CHARS))).toBe(false);
    expect(wasCut('body\n\n[OtherBench stopped reading here: the text reached its 100000-character limit.]')).toBe(true);
    expect(wasCut(null)).toBe(false);
  });

  it('leaves a text within the cap as it is', () => expect(truncateExtracted('short')).toBe('short'));
});
