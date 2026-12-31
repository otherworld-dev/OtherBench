import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HANDOVER_NO_TOOLS, HANDOVER_PROMPT } from '@otherbench/core/domain/handover.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { TOOLS_SERVER_NAME } from '../src/start-config.js';
import { EngineChat, type Outcome } from './engine-chat.js';
import { windows } from './hook-helpers.js';

let chat: EngineChat;
beforeEach(() => void (chat = new EngineChat({ chatSettings: () => ({ autoMode: true }) })));
afterEach(() => chat.clean());

const inputOf = (n: number): string => chat.codex.asked('turn/start')[n].input[0].text as string;
/** Asks for a handover summary, as HandoverService does. */
const handOver = (): Promise<Outcome> => {
  chat.messages = [...chat.messages, chat.message('user', '', { parts: [{ type: 'handover-request' }] })];
  return chat.answer({ handover: true });
};

describe.runIf(windows)('a handover to a fresh chat', () => {
  it("asks the chat's own thread for the summary, and refuses it every tool with no card", async () => {
    let ran = false;
    const own: ToolSpec = { name: 'recall', description: 'd', parameters: { type: 'object', properties: {} }, risk: 'read', source: 'recall', execute: async () => (ran = true) };
    chat.tools = [own];
    await chat.send('Design it');
    const said: (string | undefined)[] = [];
    let called: any;
    chat.codex.scripts = [async (turn) => {
      said.push((await turn.check('a', 'Bash', { command: 'git status' })).deny);
      said.push((await turn.check('b', 'apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' })).deny);
      said.push((await turn.check('c', `mcp__${TOOLS_SERVER_NAME}__recall`, {})).deny);
      // Refused there, it isn't called; and if it were, it isn't there.
      called = await turn.server.tool('recall', {});
      expect((await turn.escalate('a', 'git status')).decision).toBe('decline');
      turn.text('## Goal\nA rig.');
      turn.done();
    }];
    const reply = await handOver();
    expect(reply).toMatchObject({ text: '## Goal\nA rig.', error: undefined });
    expect(inputOf(1)).toBe(HANDOVER_PROMPT);
    expect(chat.codex.asked('turn/start')[1].threadId).toBe('th-1');
    expect(said).toEqual([HANDOVER_NO_TOOLS, HANDOVER_NO_TOOLS, HANDOVER_NO_TOOLS]);
    expect(called.isError).toBe(true);
    expect(ran).toBe(false);
    expect(chat.hooks.audit()).toEqual([]);
    // The same process: a big chat keeps its prompt cache.
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('is refused in words with no thread to write it, as a new one would see only part of the chat', async () => {
    chat.claude('Design it', 'Designed.');
    expect((await handOver()).error?.message).toMatch(/^There's no Codex thread here to hand over\./);
    chat.messages = [];
    await chat.send('x');
    chat.codex.threads.clear();
    await chat.codex.last.close();
    expect((await handOver()).error?.message).toMatch(/^There's no Codex thread here to hand over\./);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
  });

  it('a fresh chat starts on Codex from the summary', async () => {
    const first: Partial<CanonMessage> = { parts: [{ type: 'handover', direction: 'from', chatId: 'c0', title: 'Rig' }, { type: 'text', text: 'The plate is 200 mm.' }], producedBy: { profileId: 'p1', profileName: 'Codex', connectionId: 'conn1', modelId: 'gpt-x' } };
    chat.messages = [chat.message('assistant', '', first)];
    expect((await chat.send('Go on')).error).toBeUndefined();
    expect(inputOf(0)).toContain('The plate is 200 mm.');
    expect(inputOf(0)).toContain('Go on');
  });
});
