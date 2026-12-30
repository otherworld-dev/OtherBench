import { describe, expect, it } from 'vitest';
import { toolsForEngine, usesCodexShell } from '../src/domain/engine-tools.js';
import type { ToolSpec } from '../src/ports/tool-provider.js';
import type { ConnectionKind, ToolPolicy } from '../src/types/config.js';

const tool = (name: string, source: ToolSpec['source'], risk: ToolSpec['risk'] = 'read'): ToolSpec => ({ name, source, risk, description: `About ${name}.`, parameters: {}, execute: async () => null });
const FS = [tool('read_file', 'fs'), tool('list_dir', 'fs'), tool('search_files', 'fs'), tool('write_file', 'fs', 'mutate'), tool('edit_file', 'fs', 'mutate')];
const ALL = [...FS, tool('load_skill', 'skill'), tool('run_command', 'shell', 'execute'), tool('artifact', 'artifact'), tool('subagent', 'subagent'), tool('mcp__files__read_file', 'mcp')];
const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });
const given = (kind: ConnectionKind, over: Partial<ToolPolicy> = {}, tools = ALL, root: string | null = 'C:\\w'): ToolSpec[] => toolsForEngine({ kind }, tools, policy(over), root);
const names = (...args: Parameters<typeof given>): string[] => given(...args).map((t) => t.name);

describe('toolsForEngine', () => {
  it('gives an API engine every tool, just as it is', () => {
    for (const kind of ['anthropic', 'openai', 'openai_compatible', 'google', 'ollama', 'lmstudio', 'mock'] as const) {
      const tools = given(kind);
      expect(tools).toHaveLength(ALL.length);
      tools.forEach((one, i) => expect(one).toBe(ALL[i]));
    }
  });

  it('gives Claude Code every tool but the sub-agents, just as they are', () => {
    const tools = given('claude_code');
    const wanted = ALL.filter((t) => t.name !== 'subagent');
    expect(tools).toHaveLength(wanted.length);
    tools.forEach((one, i) => expect(one).toBe(wanted[i]));
  });

  it('gives Codex neither the host shell nor sub-agents', () => {
    for (const shell of [true, false]) for (const name of ['run_command', 'subagent']) expect(names('codex', { shell })).not.toContain(name);
  });

  it("with Codex's shell on, leaves out the reads it does itself, bar read_file for its skills", () => {
    expect(names('codex')).toEqual(['read_file', 'write_file', 'edit_file', 'load_skill', 'artifact', 'mcp__files__read_file']);
    expect(given('codex')[0]!.description).toMatch(/^About read_file\. Here it is for/);
    expect(names('codex', {}, ALL.filter((t) => t.source !== 'skill'))).toEqual(['write_file', 'edit_file', 'artifact', 'mcp__files__read_file']);
  });

  it('with no shell of its own, Codex has every file tool as it is', () => {
    const sandboxed = [...FS, tool('run_command', 'sandbox', 'execute')];
    for (const [over, root] of [[{ shell: false }, 'C:\\w'], [{ shellRuns: 'sandbox' }, 'C:\\w'], [{}, null]] as const) {
      expect(given('codex', over, sandboxed, root)).toEqual(sandboxed);
    }
  });

  it('knows when a chat has the shell of Codex', () => {
    expect(usesCodexShell({ kind: 'codex' }, policy(), 'C:\\w')).toBe(true);
    expect(usesCodexShell({ kind: 'codex' }, policy({ fs: 'read' }), 'C:\\w')).toBe(true);
    expect(usesCodexShell({ kind: 'codex' }, policy({ fs: 'off' }), 'C:\\w')).toBe(false);
    for (const kind of ['claude_code', 'mock'] as const) expect(usesCodexShell({ kind }, policy(), 'C:\\w')).toBe(false);
  });
});
