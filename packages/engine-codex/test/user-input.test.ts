import { describe, expect, it } from 'vitest';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { TOOLS_SERVER_NAME } from '../src/start-config.js';
import { startToolsServer } from '../src/tools-server.js';
import { instructionsFor } from '../src/user-input.js';

const tool = (name: string): ToolSpec => ({ name, description: 'd', parameters: { type: 'object', properties: {} }, risk: 'read', source: 'mcp', execute: async () => 'ok' });
const NAMES = ['read_file', 'mcp__nextcloud__deck_add', 'mcp__harbour-weather__get-harbour_wind'];
const told = (over: Partial<Parameters<typeof instructionsFor>[1]> = {}): string => instructionsFor('PROFILE', { shell: true, patches: true, tools: NAMES.map(tool), ...over }).text;

describe('what Codex is told of its tools', () => {
  it('names each by the very name the tools server gives it', async () => {
    const server = await startToolsServer(NAMES.map(tool), () => null);
    try {
      expect(server.toolNames.size).toBe(3);
      for (const name of server.toolNames) expect(told()).toContain(name);
    } finally {
      await server.close();
    }
  });

  it('says how the short names used elsewhere belong to them, and which name OtherBench has for one that was cut', () => {
    const full = `mcp__${TOOLS_SERVER_NAME}__`;
    // One of OtherBench's own, and one of an MCP server as rules write it.
    expect(told()).toContain(`read_file is ${full}read_file, and mcp__nextcloud__deck_add is ${full}nextcloud__deck_add.`);
    expect(told({ tools: [tool('recall')] })).toContain(`: recall is ${full}recall.`);
    expect(told({ tools: [tool('mcp__nextcloud__deck_add')] })).toContain(`: mcp__nextcloud__deck_add is ${full}nextcloud__deck_add.`);
    // The example is a tool the reply has.
    expect(told({ tools: [tool('recall')] })).not.toContain('read_file');
    expect(told()).toMatch(/harbour_weather__get_ha_\w{6} \(mcp__harbour-weather__get-harbour_wind\)/);
    expect(told()).not.toContain('(mcp__nextcloud__deck_add)');
  });

  it("tells of Codex's own shell and patches only where it has them", () => {
    expect(told()).toContain('your own shell tool');
    expect(told()).toContain('apply_patch');
    expect(told({ patches: false })).toContain('your own shell tool');
    expect(told({ patches: false })).not.toContain('apply_patch');
    expect(told({ shell: false, patches: false })).not.toMatch(/shell|apply_patch/);
  });

  it('never says that the list is all there is, and says to look before calling a tool missing', () => {
    for (const shell of [true, false]) expect(told({ shell })).toMatch(/not all you have[^]*Before you say that you lack a tool/);
    expect(told({ tools: [] })).toContain('your own shell tool');
    expect(told({ tools: [] })).not.toContain('OtherBench gives you these tools');
    expect(told({ tools: [], shell: false, patches: false })).not.toContain('# Your tools');
  });

  it('says to wait for a call that may be waiting for the user', () => {
    expect(told({ tools: [], shell: false, patches: false })).toMatch(/still running may be waiting for the user's answer: keep waiting for it/);
  });

  it('does not ask it to wait for a program that is meant to keep running', () => {
    expect(told()).toMatch(/don't end your reply, unless it is a program meant to keep running, such as a dev server\./);
  });
});
