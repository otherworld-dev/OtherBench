import type { ToolSpec } from '../ports/tool-provider.js';
import type { Connection, ToolPolicy } from '../types/config.js';
import { engineTraits } from './engine-traits.js';

/** Whether Codex runs commands with its own shell in a chat: only in a folder, and not where the profile's shell is OtherBench's sandbox. */
export function codexHasShell(policy: ToolPolicy, workspaceRoot: string | null): boolean {
  return workspaceRoot !== null && policy.fs !== 'off' && policy.shell && policy.shellRuns !== 'sandbox';
}

/** `codexHasShell` for a connection of any kind. */
export function usesCodexShell(connection: Pick<Connection, 'kind'>, policy: ToolPolicy, workspaceRoot: string | null): boolean {
  return engineTraits(connection).engine === 'codex' && codexHasShell(policy, workspaceRoot);
}

const CODEX_READS =
  "Here it is for what your own commands can't open: the other files of a skill you loaded with load_skill, and files in this chat's folders that your sandbox keeps from them. Read any other file with your own shell. A .env or anything in .claude/certificates can't be read here either.";

/**
 * Which of a reply's tools its engine is given. The only place that decides it: the prompt's list, the skills' notes and
 * the request are all made from what this returns, and an engine offers exactly what it is handed.
 *
 * An engine that runs its own tools has its own sub-agents, or none, so never OtherBench's. Codex never gets the host
 * shell either, having its own in its sandbox. With that shell on it isn't given the reads it does itself, bar
 * `read_file` when it can load skills: its commands may not open OtherBench's library. The writes stay, as they are its
 * only way to change a setup file.
 */
export function toolsForEngine(connection: Pick<Connection, 'kind'>, tools: readonly ToolSpec[], policy: ToolPolicy, workspaceRoot: string | null): ToolSpec[] {
  const { engine, runsOwnTools } = engineTraits(connection);
  const own = runsOwnTools ? tools.filter((tool) => tool.source !== 'subagent') : [...tools];
  if (engine !== 'codex') return own;
  const shell = codexHasShell(policy, workspaceRoot);
  const skills = own.some((tool) => tool.source === 'skill');
  return own.flatMap((tool) => {
    if (tool.source === 'shell') return [];
    if (!shell || tool.source !== 'fs' || tool.risk !== 'read') return [tool];
    return skills && tool.name === 'read_file' ? [{ ...tool, description: `${tool.description} ${CODEX_READS}` }] : [];
  });
}
