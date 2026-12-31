import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNATTENDED_QUESTION } from '@otherbench/core/domain/thread-tools.js';
import { EngineChat } from './engine-chat.js';
import { policy, windows } from './hook-helpers.js';
import type { ScriptedTurn } from './scripted-codex.js';

let chat: EngineChat;
/** What was raised for a person, cards and questions. Nobody answers any. */
let raised: string[];
beforeEach(() => {
  // The chat's own switch is on: a scheduled run goes by its schedule's.
  chat = new EngineChat({ chatSettings: () => ({ autoMode: true }) });
  chat.hooks.answer = null;
  raised = [];
  chat.hooks.provider.onApprovalEvent((event) => raised.push(event.type));
});
afterEach(() => chat.clean());

const scheduled = (auto: boolean) => ({ unattended: true, autoMode: auto });
const textOf = (result: any): string => result.content[0].text as string;
const auditOf = () => chat.hooks.audit().map((row) => [row.tool, row.grantedBy]);
const patch = (file: string) => ({ command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` });
const withDeck = async (): Promise<void> => {
  chat.hooks.mcp = [{ id: 's', name: 'deck', tools: [{ name: 'add', description: 'd', inputSchema: { type: 'object' } }] }];
  chat.policy = policy({ mcpServerIds: ['s'], browser: true });
  chat.tools = await chat.hooks.provider.listTools(chat.policy);
};
/** Everything that would ask about, in a chat: each with what it was told. */
const everything = async (turn: ScriptedTurn): Promise<Record<string, string>> => {
  const said: Record<string, string> = {};
  said.command = (await turn.check('a', 'Bash', { command: 'npm test' })).deny ?? 'ran';
  said.patch = (await turn.check('b', 'apply_patch', patch('a.txt'))).deny ?? 'ran';
  said.outside = (await turn.check('c', 'Bash', { command: 'gc ../other.txt' })).deny ?? 'ran';
  said.setup = (await turn.check('d', 'apply_patch', patch('AGENTS.md'))).deny ?? 'ran';
  said.write = textOf(await turn.ownTool('e', 'write_file', { path: 'b.txt', content: 'x' }));
  said.mcp = textOf(await turn.ownTool('f', 'deck__add', {}));
  said.chats = textOf(await turn.ownTool('g', 'message_chats', { command: 'send', messages: [{ chatId: 'c1', text: 'x' }] }));
  return said;
};

describe.runIf(windows)('a run nobody watches', () => {
  it('refuses anything that would raise a card, and says what to do instead', async () => {
    await withDeck();
    let said: Record<string, string> = {};
    chat.codex.scripts = [async (turn) => { said = await everything(turn); turn.done(); }];
    const reply = await chat.send('x', scheduled(false));
    expect(reply.error).toBeUndefined();
    for (const [what, answer] of Object.entries(said)) expect(answer, what).toContain('Nobody is watching this scheduled run');
    expect(said.command).toMatch(/say in your reply.*auto mode.*Always grant/s);
    // The advice for OtherBench's own sandbox isn't about Codex's.
    expect(said.command).not.toContain('a profile whose shell runs there');
    expect(auditOf().every(([, by]) => by === 'deny:unattended')).toBe(true);
    expect(chat.hooks.ran).toEqual([]);
    expect(raised).toEqual([]);
  });

  it("with the schedule's Auto runs what stays in the sandbox, and refuses the rest", async () => {
    await withDeck();
    let said: Record<string, string> = {};
    chat.codex.scripts = [async (turn) => {
      said = await everything(turn);
      turn.done();
    }];
    const reply = await chat.send('x', scheduled(true));
    expect(reply.error).toBeUndefined();
    expect([said.command, said.patch]).toEqual(['ran', 'ran']);
    expect(said.write).not.toContain('Nobody is watching');
    for (const what of ['outside', 'setup', 'mcp', 'chats']) expect(said[what], what).toContain('Nobody is watching this scheduled run');
    // It is on already, so turning it on is no way out.
    expect(said.outside).not.toContain('auto mode');
    expect(chat.hooks.ran).toEqual([]);
    expect(raised).toEqual([]);
  });

  it.each([true, false])('refuses a command that would leave the sandbox (Auto %s)', async (auto) => {
    chat.hooks.grant('PowerShell', { commandExact: 'git commit -m x' });
    let decision = '';
    chat.codex.scripts = [async (turn) => {
      await turn.check('a', 'Bash', { command: 'git commit -m x' });
      const item = turn.running('a', 'git commit -m x');
      ({ decision } = await turn.escalate('a', 'git commit -m x'));
      turn.item('completed', { ...item, status: 'declined', aggregatedOutput: null, exitCode: null });
      turn.done();
    }];
    expect((await chat.send('x', scheduled(auto))).error).toBeUndefined();
    expect(decision).toBe('decline');
    expect(auditOf().at(-1)).toEqual(['CodexOutsideSandbox', 'deny:unattended']);
    expect(raised).toEqual([]);
  });

  it.each([true, false])("refuses a host OtherBench's own sandbox would ask about (Auto %s)", async (auto) => {
    chat.hooks.sandboxAsks.push({ host: 'example.com' });
    chat.policy = policy({ shellRuns: 'sandbox' });
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    chat.codex.scripts = [async (turn) => { await turn.ownTool('a', 'run_command', { command: 'curl example.com' }); turn.done(); }];
    expect((await chat.send('x', scheduled(auto))).error).toBeUndefined();
    expect(auditOf()).toContainEqual(['sandbox_network', 'deny:unattended']);
    expect(raised).toEqual([]);
  });

  it.each([true, false])('a question gets the unattended answer (Auto %s)', async (auto) => {
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    let asked = '';
    let own: unknown;
    chat.codex.scripts = [async (turn) => {
      asked = textOf(await turn.ownTool('a', 'ask_user', { questions: [{ question: 'Red or blue?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] }] }));
      own = await turn.server.ask('item/tool/requestUserInput', { threadId: turn.threadId, turnId: turn.id, itemId: 'q', questions: [{ id: 'one', question: 'Big?' }, { id: 'two', question: 'Fast?' }], isBlocking: true });
      turn.done();
    }];
    const reply = await chat.send('x', scheduled(auto));
    expect(asked).toContain(UNATTENDED_QUESTION);
    expect(own).toEqual({ answers: { one: { answers: [UNATTENDED_QUESTION] }, two: { answers: [UNATTENDED_QUESTION] } } });
    expect(reply.events).toContainEqual({ type: 'notice', text: 'Codex asked: Big? Fast? Nobody was here to answer, so it was told to use its own judgement.' });
    expect(raised).toEqual([]);
  });

  it.each<[string, () => void, RegExp]>([
    ['signed out', () => (chat.signedOut = true), /Sign in to ChatGPT again/],
    ['without its sandbox', () => (chat.codex.answers['windowsSandbox/readiness'] = () => ({ status: 'notConfigured' })), /sandbox/],
  ])('fails with the reason when Codex is %s', async (_how, arrange, words) => {
    arrange();
    const reply = await chat.send('x', scheduled(true));
    expect(reply.error?.message).toMatch(words);
    expect(chat.codex.asked('turn/start')).toEqual([]);
  });
});
