import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineChat } from './engine-chat.js';
import { windows } from './hook-helpers.js';

let chat: EngineChat;
let raised: string[];
let watched: number;
beforeEach(() => {
  watched = 0;
  const look = async (): Promise<null> => (watched++, null);
  chat = new EngineChat({ chatSettings: () => ({ autoMode: true }), setupWatch: { beforeShell: look, afterShell: () => void watched++ } });
  raised = [];
  chat.hooks.provider.onApprovalEvent((event) => raised.push(event.type));
});
afterEach(() => chat.clean());

describe.runIf(windows)('a title or memory call', () => {
  it('leaves no thread, runs no tool and never raises a card', async () => {
    const said: Record<string, string | undefined> = {};
    chat.codex.scripts = [async (turn) => {
      said.command = (await turn.check('a', 'Bash', { command: 'git status' })).deny;
      said.patch = (await turn.check('b', 'apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' })).deny;
      said.image = (await turn.check('c', 'view_image', { path: 'a.png' })).deny;
      said.web = (await turn.check('d', 'webrun', { search_query: [{ q: 'x' }] })).deny;
      said.tool = (await turn.check('e', 'mcp__other__add', {})).deny;
      said.leave = (await turn.escalate('a', 'git status')).decision;
      await turn.server.ask('item/tool/requestUserInput', { threadId: turn.threadId, turnId: turn.id, itemId: 'q', questions: [{ id: 'q', question: 'Which?' }] });
      turn.text('A title');
      turn.done();
    }];
    const reply = await chat.send('name this', { purpose: 'utility', messageId: 'title-gen:1' });
    expect(reply.events.map((e) => e.type)).toEqual(['text-delta', 'finish']);
    for (const tool of ['command', 'patch', 'image', 'web', 'tool']) expect(said[tool], tool).toEqual(expect.any(String));
    expect(said.leave).toBe('decline');
    expect(raised).toEqual([]);
    expect(chat.hooks.ran).toEqual([]);
    expect(watched).toBe(0);

    expect(chat.codex.asked('thread/start')).toMatchObject([{ ephemeral: true }]);
    expect(chat.hooks.store.engineSessions.get('codex', 'th-1')).toBeNull();
    expect(chat.codex.last.input.cwd).toMatch(/scratch[\\/]utility$/);
    expect(await chat.codex.last.listedTools()).toEqual([]);
  });

  it('takes no message while it runs', async () => {
    let taken: boolean | undefined;
    chat.codex.scripts = [async (turn) => {
      taken = await chat.engine.sendToReply('title-gen:1', { noteId: 'n1', parts: [{ type: 'text', text: 'hi' }] } as never);
      turn.done();
    }];
    await chat.send('name this', { purpose: 'utility', messageId: 'title-gen:1' });
    expect(taken).toBe(false);
    expect(chat.codex.asked('turn/steer')).toEqual([]);
  });
});
