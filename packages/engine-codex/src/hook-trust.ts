import type { AppServer } from './app-server.js';
import { ANSWER_WITHIN_MS } from './hook-gate.js';
import type { HookMetadata } from './protocol/v2/HookMetadata.js';
import type { HelperCommand } from './start-config.js';

/**
 * Has Codex trust OtherBench's hook, and makes sure that it is the only one. Throws otherwise, and then no reply may
 * run: Codex skips a hook it doesn't trust and runs the call unchecked, saying nothing.
 *
 * Call it before every `thread/start` and `thread/resume`, not once per process: a thread keeps the hooks it began
 * with, and what a home trusts can be changed by another process meanwhile.
 */
export async function trustHook(server: AppServer, cwd: string, hook: HelperCommand): Promise<void> {
  const found = await ourHook(server, cwd, hook);
  if (found.trustStatus === 'trusted') return;
  await server.request('config/value/write', { keyPath: 'hooks.state', value: { [found.key]: { trusted_hash: found.currentHash } }, mergeStrategy: 'upsert' });
  const now = await ourHook(server, cwd, hook);
  if (now.trustStatus !== 'trusted' || now.currentHash !== found.currentHash) throw refusal(`Codex doesn't trust it (${now.trustStatus})`);
}

async function ourHook(server: AppServer, cwd: string, hook: HelperCommand): Promise<HookMetadata> {
  const { data } = await server.request('hooks/list', { cwds: [cwd] });
  const [entry] = data;
  if (data.length !== 1 || entry === undefined) throw refusal('Codex did not say which checks it has');
  if (entry.errors.length > 0) throw refusal(`Codex could not read them all (${entry.errors.map((error) => error.message).join('; ')})`);
  const [found] = entry.hooks;
  if (found === undefined) throw refusal('Codex does not have it');
  if (entry.hooks.length > 1) throw refusal('Codex has others besides it');
  const ours = found.handlerType === 'command' && found.eventName === 'preToolUse' && found.matcher === '*' && !found.async && isCommand(found.command, hook);
  if (!ours) throw refusal('Codex has another in its place');
  if (!found.enabled) throw refusal('it is turned off');
  // Codex lets a call through when this runs out.
  if (found.timeoutSec * 1000 <= ANSWER_WITHIN_MS) throw refusal('Codex would not wait long enough for an answer');
  return found;
}

/** Whether a command line runs this program with these arguments and hands on its exit code, as startConfig writes it. */
function isCommand(line: string, { command, args }: HelperCommand): boolean {
  const quoted = /^\$global:LASTEXITCODE = 2; & ('(?:[^']|'')*'(?: '(?:[^']|'')*')*); exit \$LASTEXITCODE$/.exec(line)?.[1];
  if (quoted === undefined) return false;
  // PowerShell takes the curly single quotes for plain ones, so those are doubled too.
  const parts = [...quoted.matchAll(/'((?:[^']|'')*)'(?: |$)/g)].map((part) => (part[1] ?? '').replace(/(['\u2018-\u201b])\1/g, '$1'));
  const wanted = [command, ...args];
  return parts.length === wanted.length && parts.every((part, i) => part === wanted[i]);
}

const refusal = (why: string): Error => new Error(`Nothing was run, because OtherBench's check on Codex's calls isn't in place: ${why}.`);
