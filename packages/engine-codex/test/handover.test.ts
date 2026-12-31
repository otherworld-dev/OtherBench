import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HANDOVER_NO_TOOLS, HANDOVER_PROMPT } from '@otherbench/core/domain/handover.js';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { CanonMessage, Part } from '@otherbench/core/types/messages.js';
import { TOOLS_SERVER_NAME } from '../src/start-config.js';
import { EngineChat, type Outcome } from './engine-chat.js';
import { windows } from './hook-helpers.js';
import type { Script } from './scripted-codex.js';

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
      said.push((await turn.check('d', 'update_plan', { plan: [] })).deny);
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
    expect(said).toEqual([HANDOVER_NO_TOOLS, HANDOVER_NO_TOOLS, HANDOVER_NO_TOOLS, HANDOVER_NO_TOOLS]);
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

  it("is refused on a thread that hasn't been told what another AI did since", async () => {
    await chat.send('Design it');
    chat.claude('Change the plate', 'Now 300 mm.');
    expect((await chat.send('/compact')).error?.message).toMatch(/^Codex hasn't been told yet what another AI did/);
    chat.messages = chat.messages.slice(0, -2);
    expect((await handOver()).error?.message).toMatch(/^Codex hasn't been told yet what another AI did in this chat\. Send a message first/);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
    // The next message tells it, and then it can.
    chat.messages = chat.messages.slice(0, -2);
    await chat.send('Go on');
    expect((await handOver()).error).toBeUndefined();
  });

  describe('that failed or was stopped', () => {
    const fails: Script = (turn) => turn.complete('failed', { message: 'Used up.', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
    const sumsUp: Script = (turn) => { turn.text('A rig.'); turn.done(); };
    let runner: TurnRunner;
    const profile = () => chat.request().profile;
    const over = (id: string) => vi.waitFor(() => {
      const message = chat.hooks.store.messages.get(id)!;
      expect(message.status).not.toBe('streaming');
      return message;
    });
    const start = async (parentId: string | null, part: Part): Promise<string> => (await runner.run({ chatId: 'c1', parentId, userParts: [part], profiles: [profile()] })).assistantMessageIds[0]!;
    const handOverAgain = (reply: string) => start(reply, { type: 'handover-request' });
    let reply: string;
    beforeEach(async () => {
      runner = new TurnRunner(chat.hooks.store, chat.engine, { pathExists: () => true });
      reply = await start(null, { type: 'text', text: 'Design it' });
      expect((await over(reply)).status).toBe('complete');
    });
    const threads = () => chat.codex.asked('turn/start').map((params) => params.threadId as string);

    it('starts again on the same thread, as often as it takes', async () => {
      chat.codex.scripts = [fails, fails, sumsUp];
      for (const status of ['error', 'error', 'complete']) expect((await over(await handOverAgain(reply))).status).toBe(status);
      expect(threads()).toEqual(['th-1', 'th-1', 'th-1', 'th-1']);
    });

    it('is tried again with Retry on the same thread, and after that from the start', async () => {
      chat.codex.scripts = [fails, fails, sumsUp];
      const summary = await handOverAgain(reply);
      await over(summary);
      await runner.retry('c1', summary, profile());
      expect((await over(summary)).status).toBe('error');
      expect((await over(await handOverAgain(reply))).status).toBe('complete');
      expect(threads()).toEqual(['th-1', 'th-1', 'th-1', 'th-1']);
    });

    it('starts again after a Stop', async () => {
      chat.codex.scripts = [() => {}, sumsUp];
      const summary = await handOverAgain(reply);
      await vi.waitFor(() => expect(chat.codex.asked('turn/start')).toHaveLength(2));
      runner.cancel(summary);
      expect((await over(summary)).status).toBe('cancelled');
      expect((await over(await handOverAgain(reply))).status).toBe('complete');
      expect(threads()).toEqual(['th-1', 'th-1', 'th-1']);
    });

    it('is refused once the chat went on under it, as the thread then holds more', async () => {
      chat.codex.scripts = [fails, sumsUp];
      const summary = await handOverAgain(reply);
      await over(summary);
      expect((await over(await start(summary, { type: 'text', text: 'Go on' }))).status).toBe('complete');
      expect((await over(await handOverAgain(reply))).error?.message).toMatch(/^There's no Codex thread here to hand over\./);
      expect(threads()).toEqual(['th-1', 'th-1', 'th-1']);
    });
  });

  it('a fresh chat starts on Codex from the summary', async () => {
    const first: Partial<CanonMessage> = { parts: [{ type: 'handover', direction: 'from', chatId: 'c0', title: 'Rig' }, { type: 'text', text: 'The plate is 200 mm.' }], producedBy: { profileId: 'p1', profileName: 'Codex', connectionId: 'conn1', modelId: 'gpt-x' } };
    chat.messages = [chat.message('assistant', '', first)];
    expect((await chat.send('Go on')).error).toBeUndefined();
    expect(inputOf(0)).toContain('The plate is 200 mm.');
    expect(inputOf(0)).toContain('Go on');
  });
});
