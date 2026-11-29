/**
 * Which uploads are read as text, and how a plain-text one is decoded. Here
 * in core, not the server, because the turn runner reads a long text file
 * again in full when it copies it into an artifact (attachment-artifacts.ts).
 */

/** Hard cap on how many characters of extracted text are kept. A pathological multi-megabyte `.csv` (still under the 25MB attachment cap) would otherwise dump its entire content into every message sent to a model -- plausibly blowing past its context window on its own. */
export const MAX_EXTRACTED_TEXT_CHARS = 100_000;

const PLAIN_TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.csv', '.tsv', '.txt', '.json', '.log',
  // Code and config: a browser often gives these no type at all, or one that isn't text/*.
  '.ps1', '.psm1', '.psd1', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.sh', '.bash', '.bat', '.cmd', '.sql',
  '.yaml', '.yml', '.toml', '.ini', '.xml', '.html', '.css', '.scss', '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs',
  '.java', '.kt', '.rb', '.php', '.lua', '.r', '.swift',
]);
/** Read as text only: OtherBench never makes a macro-enabled file. */
const OFFICE_EXTENSIONS = new Set(['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm']);
const OFFICE_MIME = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

export type ExtractionKind = 'plain-text' | 'pdf' | 'office' | null;

/** Classifies an upload by MIME type first, then by a fixed extension allowlist, since a browser may send a generic type (a .csv as application/vnd.ms-excel, an .xlsx or a .ps1 as application/octet-stream). An Office file's main part decides what it really is (server office/extract.ts). */
export function classifyForExtraction(mime: string, filename: string): ExtractionKind {
  if (mime.startsWith('text/') || mime === 'application/json') return 'plain-text';
  if (mime === 'application/pdf') return 'pdf';
  if (OFFICE_MIME.has(mime)) return 'office';

  const dot = filename.lastIndexOf('.');
  const ext = dot === -1 ? '' : filename.slice(dot).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (PLAIN_TEXT_EXTENSIONS.has(ext)) return 'plain-text';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  return null;
}

/**
 * A plain-text upload's bytes as text, or null when they aren't text. A BOM
 * decides (UTF-8, UTF-16 LE or BE) and is dropped. Without one: a NUL byte
 * means a binary file; valid UTF-8 is UTF-8; anything else is read as
 * Windows-1252, which is what an "ANSI" script or an Excel CSV is.
 */
export function decodeTextFile(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

const CUT_MARKER = `\n[...truncated at ${MAX_EXTRACTED_TEXT_CHARS} characters]`;
/** The Office readers' own note when they stop at the cap (server office/extract.ts). */
const OFFICE_CUT_NOTE = `[OtherBench stopped reading here: the text reached its ${MAX_EXTRACTED_TEXT_CHARS}-character limit.]`;

/** `text` held to MAX_EXTRACTED_TEXT_CHARS, with a marker at the end when it was longer. */
export function truncateExtracted(text: string): string {
  if (text.length <= MAX_EXTRACTED_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_EXTRACTED_TEXT_CHARS)}${CUT_MARKER}`;
}

/** Whether an attachment's stored text is only the start of the file. Nothing else records it, so the markers are what say so. */
export function wasCut(extractedText: string | null): boolean {
  return extractedText !== null && (extractedText.endsWith(CUT_MARKER) || extractedText.includes(OFFICE_CUT_NOTE));
}
