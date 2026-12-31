import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexAutoGrant } from '../src/domain/permissions.js';
import type { ApprovalRequest } from '../src/ports/tool-provider.js';
import type { ToolSource } from '../src/types/config.js';

let ws: string;
beforeEach(() => (ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'ob-codex-auto-')))));
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const grant = (source: ToolSource, toolName: string, args: unknown = {}, over: Partial<ApprovalRequest> = {}) =>
  codexAutoGrant(
    { id: 'r', chatId: 'c', messageId: 'm', toolName, risk: 'mutate', source, args, summary: '', ...over },
    { chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: ws, signal: new AbortController().signal, codexAuto: () => true }
  );

describe('codexAutoGrant', () => {
  it("approves Codex's own calls and a named list of OtherBench's tools", () => {
    expect(grant('agent', 'PowerShell', { command: 'npm test' })).toBe('auto:codex');
    expect(grant('fs', 'write_file', { path: 'src/a.ts' })).toBe('auto');
    for (const source of ['sandbox', 'artifact', 'recall', 'thread', 'skill', 'note'] as const) expect(grant(source, 'x'), source).toBe('auto');
  });
  it('asks about searching the web and opening a page: neither is in the sandbox', () => {
    for (const name of ['WebSearch', 'WebFetch']) expect(grant('agent', name, { query: 'x' })).toBeNull();
  });
  it('asks about opening a website', () => expect(grant('browser', 'browser', { command: 'open', url: 'https://example.com' })).toBeNull());
  it('asks about using the computer', () => expect(grant('computer', 'computer', { action: 'left_click', coordinate: [1, 1] })).toBeNull());
  it('asks about every other source, one added later included', () => {
    for (const source of ['shell', 'mcp', 'media', 'chats', 'addon', 'network', 'subagent', 'new'] as ToolSource[]) expect(grant(source, 'x'), source).toBeNull();
  });
  it('asks about what may only be allowed once, whatever its source', () => {
    for (const source of ['agent', 'fs', 'sandbox', 'note'] as const) expect(grant(source, 'x', { path: 'a' }, { onceOnly: true }), source).toBeNull();
  });
  it("asks about a file tool's write among git's own files, however it is written", () => {
    mkdirSync(join(ws, 'sub', '.git', 'hooks'), { recursive: true });
    symlinkSync(join(ws, 'sub', '.git'), join(ws, 'plain'), 'junction');
    for (const name of ['write_file', 'edit_file']) {
      for (const path of ['.git', '.git/config', '.git/hooks/x', 'sub/.git/hooks/x', 'a/b/.git/config', '.GIT/config', '.git./config', '.git /config', '.git::$DATA', '.git:x/config', 'src/../.git/config', join(ws, '.git', 'config'), 'plain/config', 'plain/hooks/x', '../x/a']) expect(grant('fs', name, { path }), path).toBeNull();
      for (const path of ['.gitignore', '.github/x.yml', 'src/git/config', 'a.git.ts']) expect(grant('fs', name, { path }), path).toBe('auto');
    }
    expect(grant('fs', 'read_file', { path: '.git/config' }, { risk: 'read' })).toBe('auto');
  });
});
