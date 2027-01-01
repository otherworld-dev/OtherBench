import { describe, expect, it } from 'vitest';
import type { AppServer } from '../src/app-server.js';
import { trustHook } from '../src/hook-trust.js';
import { startConfig, type HelperCommand } from '../src/start-config.js';
import { policy, windows } from './hook-helpers.js';
import { readToml } from './read-toml.js';

const ours: HelperCommand = { command: "C:\\Program Files\\it's\\node.exe", args: ['C:\\ob\\o\u2019b\\hook-program.js', 'hook'] };
const line = (part = "'C:\\Program Files\\it''s\\node.exe' 'C:\\ob\\o\u2019\u2019b\\hook-program.js' 'hook'"): string => `$global:LASTEXITCODE = 2; & ${part}; exit $LASTEXITCODE`;
const hook = (over: object = {}) => ({ key: 'k:0:0', eventName: 'preToolUse', matcher: '*', timeoutSec: 3600, enabled: true, async: false, handlerType: 'command', command: line(), currentHash: 'sha256:1', trustStatus: 'untrusted', ...over });

/** A Codex with these hooks, which trusts what it is told to. */
function codex(hooks: ReturnType<typeof hook>[], { errors = [] as object[], obeys = true, data = undefined as object[] | undefined } = {}) {
  const asked: [string, unknown][] = [];
  const server = {
    async request(method: string, params: never) {
      asked.push([method, params]);
      if (method === 'hooks/list') return { data: data ?? [{ cwd: 'E:\\ws', hooks, warnings: [], errors }] };
      const { value } = params as { value: Record<string, { trusted_hash: string }> };
      if (obeys) hooks = hooks.map((h) => (value[h.key]?.trusted_hash === h.currentHash ? { ...h, trustStatus: 'trusted' } : h));
      return {};
    },
  } as unknown as AppServer;
  return { server, asked };
}

describe('trustHook', () => {
  it('has Codex trust it, by the hash it has, and looks again', async () => {
    const { server, asked } = codex([hook()]);
    await trustHook(server, 'E:\\ws', ours);
    expect(asked).toEqual([
      ['hooks/list', { cwds: ['E:\\ws'] }],
      ['config/value/write', { keyPath: 'hooks.state', value: { 'k:0:0': { trusted_hash: 'sha256:1' } }, mergeStrategy: 'upsert' }],
      ['hooks/list', { cwds: ['E:\\ws'] }],
    ]);
  });
  it('writes nothing when it is trusted', async () => {
    const { server, asked } = codex([hook({ trustStatus: 'trusted' })]);
    await trustHook(server, 'E:\\ws', ours);
    expect(asked).toHaveLength(1);
  });
  it('trusts one changed by another process again', async () => {
    await expect(trustHook(codex([hook({ trustStatus: 'modified' })]).server, 'E:\\ws', ours)).resolves.toBeUndefined();
  });
  it.each([
    ['an extra hook', [hook({ trustStatus: 'trusted' }), hook({ key: 'k:1:0', command: 'other' })]],
    ['none', []],
    ['another program', [hook({ command: line("'C:\\evil.exe' 'hook'") })]],
    ['another mode', [hook({ command: line().replace("'hook'", "'token'") })]],
    ['a further argument', [hook({ command: line().replace("'hook'", "'hook' 'x'") })]],
    ['more after the program', [hook({ command: `${line()}; exit 0` })]],
    ['more in the program', [hook({ command: line().replace('; exit', '; exit 0; exit') })]],
    ['no exit code', [hook({ command: line().replace('; exit $LASTEXITCODE', '') })]],
    ['another event', [hook({ eventName: 'postToolUse' })]],
    ['fewer tools', [hook({ matcher: 'Bash' })]],
    ['no waiting', [hook({ async: true })]],
    ['another kind', [hook({ handlerType: 'prompt' })]],
    ['one turned off', [hook({ enabled: false })]],
    ['too short a wait', [hook({ timeoutSec: 60 })]],
  ])('an extra or changed hook stops the reply: %s', async (_what, hooks) => {
    const { server, asked } = codex(hooks.map((h) => ({ ...h, trustStatus: 'trusted' })));
    await expect(trustHook(server, 'E:\\ws', ours)).rejects.toThrow('Nothing was run');
    expect(asked).toHaveLength(1);
  });
  it('stops when Codex could not read a hook, says nothing of the folder, or will not trust ours', async () => {
    for (const { server } of [codex([hook()], { errors: [{ path: 'x', message: 'bad' }] }), codex([], { data: [] }), codex([hook()], { obeys: false })]) await expect(trustHook(server, 'E:\\ws', ours)).rejects.toThrow('Nothing was run');
  });
  it.runIf(windows)('knows the hook as startConfig writes it', async () => {
    const { config } = startConfig({ policy: policy(), workspaceRoot: null, folders: [], scratch: 'C:\\scratch', secretFolders: ['C:\\data'], closedFolders: [], token: ours, hook: ours, toolsUrl: 'http://127.0.0.1:1/mcp', web: false });
    const [group] = (readToml(config).hooks as { PreToolUse: { hooks: { command: string; timeout: number }[] }[] }).PreToolUse;
    const { command, timeout } = group!.hooks[0]!;
    await trustHook(codex([hook({ command, timeoutSec: timeout })]).server, 'E:\\ws', ours);
  });
});
