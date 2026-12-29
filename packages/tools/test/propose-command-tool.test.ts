import { describe, expect, it, vi } from 'vitest';
import type { CommandDraft } from '@otherbench/core/domain/commands.js';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import { failedSaveReason, PROPOSE_COMMAND_TOOL } from '@otherbench/core/domain/propose-command.js';
import type { CommandShelf } from '@otherbench/core/ports/command-shelf.js';
import type { ToolApprovalEvent, ToolContext, UserAsk } from '@otherbench/core/ports/tool-provider.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { McpServerManager } from '../src/mcp/manager.js';
import { OtherBenchToolProvider } from '../src/provider.js';

const emptyMcp: Pick<McpServerManager, 'listFor' | 'refresh' | 'shutdown'> = { listFor: () => [], refresh: async () => {}, shutdown: async () => {} };
const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });
const ctx = (o: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'chat-1', messageId: 'msg-1', profileId: 'p1', workspaceRoot: null, signal: new AbortController().signal, ...o });
const args = { name: 'release', description: 'Make a release', instructions: 'Release $ARGUMENTS.' };

function setup(there: CommandDraft | null = null) {
  const saved: { draft: CommandDraft; seen: string | null }[] = [];
  const shelf: CommandShelf = {
    look: async (name) => (name === 'broken' ? { problem: 'broken.md is there already.' } : there && { draft: there, version: 'v1', otherLines: true }),
    saveProposed: async (draft, seen) => void saved.push({ draft, seen }),
    claudeHas: async (name) => name === 'init',
  };
  const store = new InMemoryStore();
  const provider = new OtherBenchToolProvider(store, new PermissionBroker(store), emptyMcp, { commands: shelf });
  const asks: UserAsk[] = [];
  const cards: unknown[] = [];
  provider.onApprovalEvent((e: ToolApprovalEvent) => {
    if (e.type === 'ask') asks.push(e.ask);
    if (e.type === 'request') cards.push(e.request);
  });
  const tool = async (over?: Partial<ToolPolicy>) => (await provider.listTools(policy(over))).find((t) => t.name === PROPOSE_COMMAND_TOOL)!;
  return { store, provider, shelf, saved, asks, cards, tool };
}

describe('propose_command', () => {
  it('is offered only with a library to save to, to API engines and Claude Code', async () => {
    const { provider } = setup();
    expect((await provider.relayTools(policy())).map((t) => [t.name, t.source, t.risk])).toEqual([[PROPOSE_COMMAND_TOOL, 'thread', 'mutate']]);
    const bare = new OtherBenchToolProvider(new InMemoryStore(), new PermissionBroker(new InMemoryStore()), emptyMcp);
    expect([...(await bare.listTools(policy())), ...(await bare.relayTools(policy()))].some((t) => t.name === PROPOSE_COMMAND_TOOL)).toBe(false);
  });

  it('writes nothing until Save, then exactly what the card showed', async () => {
    const { provider, asks, saved, tool, store } = setup();
    const running = (await tool()).execute({ ...args, instructions: ' Release\r\n$ARGUMENTS. ' }, ctx());
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    const shown = { name: 'release', description: 'Make a release', argumentHint: '', instructions: 'Release\n$ARGUMENTS.' };
    expect(asks[0]).toMatchObject({ kind: 'command', toolName: PROPOSE_COMMAND_TOOL, ...shown, replaces: null, claudeToo: false });
    expect(saved).toEqual([]);
    expect(provider.answerAsk(asks[0]!.id, { approve: true })).toBe('answered');
    expect(await running).toMatch(/^saved/);
    expect(saved).toEqual([{ draft: shown, seen: null }]);
    expect(store.audit.list('chat-1')).toHaveLength(1);
  });

  it('is not saved on Not now, when the reply is stopped, or when the file changed meanwhile', async () => {
    const { provider, asks, saved, shelf, tool } = setup();
    const propose = await tool();
    const declined = propose.execute(args, ctx());
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    provider.answerAsk(asks[0]!.id, { declined: true });
    expect(await declined).toMatch(/^not saved/);

    const stop = new AbortController();
    const stopped = propose.execute(args, ctx({ signal: stop.signal }));
    await vi.waitFor(() => expect(asks).toHaveLength(2));
    stop.abort();
    expect(await stopped).toMatch(/^not saved/);
    expect(saved).toEqual([]);

    shelf.saveProposed = async () => {
      throw new Error('/release was changed on disk since it was shown.');
    };
    const late = propose.execute(args, ctx());
    await vi.waitFor(() => expect(asks).toHaveLength(3));
    provider.answerAsk(asks[2]!.id, { approve: true });
    const said = await late;
    expect(said).toMatch(/^not saved.*changed on disk/);
    // Only this one is told in the chat: the user clicked Save, and it didn't happen.
    expect(failedSaveReason(said)).toBe('/release was changed on disk since it was shown.');
    expect(failedSaveReason(await declined)).toBeNull();
    expect(failedSaveReason(await stopped)).toBeNull();
  });

  it('shows the one it would replace, and keeps its hint', async () => {
    const mine = { name: 'release', description: 'Mine', argumentHint: '[version]', instructions: 'Mine.' };
    const { provider, asks, saved, tool } = setup(mine);
    const running = (await tool()).execute(args, ctx());
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    expect(asks[0]).toMatchObject({ argumentHint: '[version]', replaces: { description: 'Mine', argumentHint: '[version]', instructions: 'Mine.', dropsLines: true } });
    provider.answerAsk(asks[0]!.id, { approve: true });
    await running;
    expect(saved).toEqual([{ draft: { ...args, argumentHint: '[version]' }, seen: 'v1' }]);
    expect(await (await tool()).execute({ ...args, description: 'Mine', instructions: 'Mine.' }, ctx())).toMatch(/^not saved.*already/);
    expect(asks).toHaveLength(1);
  });

  it('refuses a name or a text that cannot be saved without asking anyone', async () => {
    const { asks, tool } = setup();
    for (const bad of [{ name: 'clear' }, { name: '../x' }, { name: 'broken' }, { description: '' }, { instructions: undefined }]) {
      expect(await (await tool()).execute({ ...args, ...bad }, ctx())).toMatchObject({ error: true });
    }
    expect(asks).toEqual([]);
  });

  it('is for this machine only, whatever else the model sends', async () => {
    const { provider, asks, saved, tool } = setup();
    expect(Object.keys((await tool()).parameters['properties'] as object)).toEqual(['name', 'description', 'instructions']);
    const running = (await tool()).execute({ ...args, name: 'init', level: 'project', project: 'E:/App', folder: 'E:/App/.agents/commands' }, ctx({ workspaceRoot: 'E:/App' }));
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    expect(asks[0]).toMatchObject({ claudeToo: true });
    expect(JSON.stringify(asks[0])).not.toMatch(/project|E:\/App/);
    provider.answerAsk(asks[0]!.id, { approve: true });
    await running;
    expect(saved[0]!.draft).toEqual({ ...args, name: 'init', argumentHint: '' });
  });

  it('is never saved by Auto, a grant or an approval: its own card waits all the same', async () => {
    const { provider, store, asks, saved, cards } = setup();
    store.grants.create({ id: 'g', scope: 'always', chatId: null, profileId: 'p1', toolName: PROPOSE_COMMAND_TOOL, matcher: { type: 'any' } } as never);
    const spec = (await provider.relayTools(policy())).find((t) => t.name === PROPOSE_COMMAND_TOOL)!;
    // As Claude Code's Auto and a local endpoint's Auto ask.
    const outcome = await provider.requestApproval(spec, args, policy(), ctx(), { deferAsk: true, approveDeferrable: true });
    expect(outcome).toMatchObject({ allowed: true, grantedBy: 'policy' });
    const running = spec.execute((outcome as { args: unknown }).args, ctx());
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    expect(saved).toEqual([]);
    provider.answerAsk(asks[0]!.id, { declined: true });
    expect(await running).toMatch(/^not saved/);
    expect(cards).toEqual([]);
  });

  it.each<[string, Partial<ToolContext>]>([
    ['unattended', { unattended: true }],
    ['a job', { job: true, unattended: true }],
    ['a sub-agent', { subagent: { callId: 'c', label: 'x', parentProfileId: 'p1' } }],
    ['a Claude Code helper', { shownSubagent: { callId: 'c', label: 'x', parentProfileId: 'p1' } }],
  ])('is refused for %s, with no card', async (_, over) => {
    const { asks, saved, tool } = setup();
    expect(await (await tool()).execute(args, ctx(over))).toMatchObject({ error: true });
    expect([asks, saved]).toEqual([[], []]);
  });
});
