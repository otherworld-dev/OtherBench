/**
 * The per-source branches of the permission broker (`../permissions.ts`):
 * what each kind of tool needs before the grants are looked at. Tier 2 of
 * the broker's model lives here: the workspace requirement, each source's
 * refusals before any card, and the narrow shortcuts that skip the card
 * (OtherBench's own tools, the sandbox under ask_on_mutate, the ask-on-mutate
 * read pass). The browser's and computer use's branches are big enough to
 * have their own modules (`browser.ts`, `computer.ts`). Nothing here stores
 * or matches a grant; a branch only adds refusals and shortcuts, and every
 * call it lets past goes on to the grants and a card in `decide()`.
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { AGENT_PATH_ARG_KEYS, classifyAgentTool, codexCallPaths, isProtectedAgentPath, isSecretAgentPath, secretPathRefusal, setupFolderTail } from '../agent-tools.js';
import { confirmPromptsOf } from '../media.js';
import { canonicalHost, isLocalOrPrivateHost } from '../network-hosts.js';
import { containPath, containPathIn } from '../paths.js';
import type { ToolContext, ToolSpec } from '../../ports/tool-provider.js';
import type { Store } from '../../ports/store.js';
import type { ToolPolicy } from '../../types/config.js';
import { browserDecision } from './browser.js';
import { computerDecision } from './computer.js';
import type { Decision } from './decision.js';
import { stringField } from './fields.js';
import { isInLibrary } from './library-place.js';
import { UNATTENDED_REASON } from './modes.js';
import { SUBAGENT_CHATS_REFUSAL } from '../chat-sends.js';
import { STATUS_TOOL, SUBAGENT_STATUS_REFUSAL } from '../chat-status-tool.js';
import { AGENDA_TOOL, SUBAGENT_AGENDA_REFUSAL } from '../chat-agenda-tool.js';
import { PROPOSE_COMMAND_TOOL, SUBAGENT_COMMAND_REFUSAL, UNATTENDED_COMMAND_REFUSAL } from '../propose-command.js';

/** A media call made from inside a sub-agent, or a helper Claude Code's own agent started. */
export const SUBAGENT_MEDIA_REFUSAL = "Sub-agents can't generate images or video.";

/** A thread tool (question, plan, checklist) called from inside a sub-agent. */
export const SUBAGENT_THREAD_REFUSAL = "A sub-agent can't ask the user, propose a plan or keep the reply's checklist. Put what you need to say in your answer.";

/** `save_note` called from inside a sub-agent. */
export const SUBAGENT_NOTE_REFUSAL = "A sub-agent can't save project notes. Put what is worth keeping in your answer.";

/** `save_note` in a chat whose project has no notes folder it may write. */
export const NO_NOTES_REFUSAL = 'This chat has no project notes folder to save to.';

/** `load_skill` in a reply that has no skills. */
export const NO_SKILLS_REFUSAL = 'This chat has no skills to load.';

/** Why a call that acts on a workspace can't go ahead without one, or null when it can. */
export function workspaceDenial(tool: ToolSpec, ctx: ToolContext): Decision | null {
  // fs/shell tools act ON a workspace; without one configured for this
  // chat there is nothing for them to legitimately operate on (shell's
  // cwd is forced to workspace_root -- task 24 -- agent (Claude Code) tools run in it too, and every fs tool call
  // goes through containPath(workspaceRoot, ...), which itself denies a
  // null root). mcp tools carry no such requirement, and neither do Claude
  // Code's web tools, which reach nothing local: a clean Claude Code chat
  // (spec 2026-10-11-claude-code-clean-chat-and-mcp-design) may use them.
  // Claude Code's internal tools (TodoWrite, AskUserQuestion) touch nothing
  // local either, so a clean chat may use them.
  const agentCategory = tool.source === 'agent' ? classifyAgentTool(tool.name).category : null;
  const needsWorkspace =
    tool.source === 'fs' ||
    tool.source === 'note' ||
    tool.source === 'shell' ||
    tool.source === 'sandbox' ||
    (agentCategory !== null && agentCategory !== 'web' && agentCategory !== 'internal');
  if (needsWorkspace && !ctx.workspaceRoot) {
    return {
      kind: 'deny',
      reason: `"${tool.name}" requires a workspace root, and none is configured for this chat.`,
    };
  }
  return null;
}

/**
 * Why a file tool's call can't go ahead because its path is a secret
 * (`secretPathRefusal`), or null. Asked before a job's own rules, which allow
 * writes, and before every shortcut, grant and card, so none can let one
 * through. fs-tools' `locate` refuses it again when the call runs.
 */
export function secretDenial(tool: ToolSpec, args: unknown, ctx: ToolContext): Decision | null {
  if (tool.source !== 'fs') return null;
  // A listing or search with no path means the workspace.
  const raw = stringField(args, 'path') ?? '.';
  let reason: string | null;
  try {
    const { root, path } = containPathIn(ctx.workspaceRoot, ctx.folders ?? [], raw);
    reason = secretPathRefusal(raw, { root: containPath(root, '.'), path });
  } catch {
    // In none of the chat's folders, which the tool refuses: only a secret's own name is refused here, so it gets no card.
    reason = isSecretAgentPath(raw) ? secretPathRefusal(raw, { root: '', path: raw }) : null;
  }
  return reason === null ? null : { kind: 'deny', reason, ...(ctx.job === true ? { job: true as const } : {}) };
}

/**
 * What the call's own source decides before the read pass and the grants,
 * or null to carry on to them. Sources are exclusive, so at most one branch
 * applies to a call.
 */
export function sourceDecision(store: Store, tool: ToolSpec, args: unknown, policy: ToolPolicy, ctx: ToolContext, allowLoopbackPorts: readonly number[]): Decision | null {
  switch (tool.source) {
    // The sandbox never reaches this machine or the local network, whatever
    // a grant says, and a host with no canonical spelling can't be compared
    // with one: both are refused before the grants are looked at.
    case 'network': {
      const refusal = networkHostRefusal(args);
      if (refusal) return { kind: 'deny', reason: refusal };
      return null;
    }

    // A write into one of the chat's read-only extra folders is refused here,
    // before any card (spec 2026-10-07-extra-folders). A path in no folder at
    // all is left to the tool, which refuses it as it always has.
    case 'fs': {
      if (tool.risk === 'mutate') {
        const path = stringField(args, 'path');
        if (path !== null && inReadOnlyFolder(ctx, path)) {
          return { kind: 'deny', reason: `"${tool.name}" can't change ${path}: it's in a read-only folder.` };
        }
      }
      return null;
    }

    case 'browser':
      return browserDecision(store, args, policy, ctx, allowLoopbackPorts);

    // Claude Code's bookkeeping tools (TodoWrite, Task/Agent, AskUserQuestion)
    // have no side effects of their own; a subagent's real tool calls come
    // back through here individually.
    case 'agent':
      if (classifyAgentTool(tool.name).category === 'internal') {
        return { kind: 'allow', grantedBy: 'policy' };
      }
      return null;

    // Artifacts (Deck #896) change nothing outside OtherBench and keep every
    // version, so they never need a card; the profile's switch (checkPolicy,
    // checked first) is how they're turned off. Only the source says a call is
    // OtherBench's: never a Claude Code tool's name, which any MCP server can take
    // (the Claude Code engine marks its own server's call itself).
    case 'artifact':
      return { kind: 'allow', grantedBy: 'policy' };

    // A sandboxed command (spec 2026-10-12-sandbox-design) can reach only the
    // chat's folders and allowlisted hosts, so under ask-on-changes it needs
    // no card, which is what lets unattended runs use the shell. Under
    // always-ask it falls through to the grants and a card like the host
    // shell. Its network requests (source 'network') never take this pass.
    case 'sandbox':
      if (policy.approvalMode === 'ask_on_mutate') {
        return { kind: 'allow', grantedBy: 'sandbox' };
      }
      return null;

    // Thread tools (spec 2026-10-12-thread-cards-design): a checklist, a
    // question or a plan for the user. They change nothing, so they never
    // need a card; they are still audited like every call. A sub-agent gets
    // none of them: it can't ask the user anything, a plan it proposed would
    // open its parent's plan gate, and the checklist is the reply's own.
    // SubagentRunner never offers them; this refuses one that arrives anyway.
    // A Claude Code helper (`shownSubagent`) may not set its parent chat's
    // status either (spec 2026-11-15-chat-done-status-design); the other
    // thread tools keep the helper rule they had.
    case 'thread':
      if (ctx.subagent) return { kind: 'deny', reason: tool.name === PROPOSE_COMMAND_TOOL ? SUBAGENT_COMMAND_REFUSAL : SUBAGENT_THREAD_REFUSAL };
      if (ctx.shownSubagent && tool.name === STATUS_TOOL) return { kind: 'deny', reason: SUBAGENT_STATUS_REFUSAL };
      if (ctx.shownSubagent && tool.name === AGENDA_TOOL) return { kind: 'deny', reason: SUBAGENT_AGENDA_REFUSAL };
      // A proposed command is saved by a click on its own card, so there has to be someone, and in the chat itself.
      if (tool.name === PROPOSE_COMMAND_TOOL) {
        if (ctx.shownSubagent) return { kind: 'deny', reason: SUBAGENT_COMMAND_REFUSAL };
        if (ctx.unattended === true) return { kind: 'deny', reason: UNATTENDED_COMMAND_REFUSAL, unattended: true };
      }
      return { kind: 'allow', grantedBy: 'policy' };

    // Sub-agents (spec 2026-10-12-api-subagents-design): the call itself has
    // no effect; every tool call the sub-agent makes comes back through here
    // on its own, under a policy never wider than this one. One level only.
    case 'subagent':
      return ctx.subagent ? { kind: 'deny', reason: "A sub-agent can't start another sub-agent." } : { kind: 'allow', grantedBy: 'policy' };

    case 'computer':
      return computerDecision(args, ctx);

    // Generation (media-generation plan, task 2). Needs no workspace. Never a
    // sub-agent's, nor a helper Claude Code's own Task/Agent tool started
    // (`shownSubagent`), whatever grants exist. Under ask-on-changes the
    // profile's choice (checkPolicy, checked first) is the consent, so no card, unattended
    // included. Under always-ask with the generation ask on (`confirmPrompts`)
    // and someone there, that ask is the confirmation, so no second card: one
    // card per generation. With it off, always-ask falls through to the grants
    // and a card, and with nobody there and no grant it is refused (in `decide()`).
    case 'media':
      if (ctx.subagent || ctx.shownSubagent) return { kind: 'deny', reason: SUBAGENT_MEDIA_REFUSAL };
      if (policy.approvalMode === 'ask_on_mutate') return { kind: 'allow', grantedBy: 'policy' };
      if (confirmPromptsOf(policy) && ctx.unattended !== true) return { kind: 'allow', grantedBy: 'policy' };
      return null;

    // Sending work to other chats (spec 2026-11-06-chat-to-chat-design): never
    // from a sub-agent, a Claude Code helper or a scheduled run. Otherwise no
    // shortcut: like recall it reaches the user's other chats, so it falls
    // through to the grants, and the card's "for this chat" answer covers the
    // rest of the chat.
    case 'chats':
      if (ctx.subagent || ctx.shownSubagent) return { kind: 'deny', reason: SUBAGENT_CHATS_REFUSAL };
      if (ctx.unattended === true) return { kind: 'deny', reason: UNATTENDED_REASON, unattended: true };
      return null;

    // A project note (`save_note`) outlives the chat and is put in front of
    // every later one, so it gets no shortcut in either approval mode: a grant
    // or a card. Never from a sub-agent, whose request carries no notes folder
    // either.
    case 'note':
      if (ctx.subagent || ctx.shownSubagent) return { kind: 'deny', reason: SUBAGENT_NOTE_REFUSAL };
      return ctx.notesRoot === undefined ? { kind: 'deny', reason: NO_NOTES_REFUSAL } : null;

    // Loading a skill (`load_skill`) reads one the user keeps in the library, or allowed for this project, so it needs no
    // card. Only a reply `TurnRunner` gave skills has any, and never a sub-agent's call.
    case 'skill':
      return ctx.subagent || ctx.shownSubagent || ctx.skills === undefined ? { kind: 'deny', reason: NO_SKILLS_REFUSAL } : { kind: 'allow', grantedBy: 'policy' };

    // Nothing of their own before the read pass and the grants: the host
    // shell is always grant- or ask-gated, MCP has only the policy ceiling and
    // the read pass, and recall gets no shortcut at all (see `decide()`).
    case 'shell':
    case 'mcp':
    case 'recall':
      return null;

    default:
      return null;
  }
}

/** The ask-on-mutate read pass: a read-risk fs, Claude Code file-read or MCP call needs no card. Null when it doesn't apply. */
export function askOnMutateReadPass(tool: ToolSpec, policy: ToolPolicy): Decision | null {
  if (policy.approvalMode === 'ask_on_mutate' && tool.risk === 'read') {
    if (tool.source === 'fs') return { kind: 'allow', grantedBy: 'auto_read' };
    // Name-based, not declared-risk-based: only Claude Code's known file-read tools.
    if (tool.source === 'agent' && classifyAgentTool(tool.name).category === 'file-read') return { kind: 'allow', grantedBy: 'auto_read' };
    // An mcp server was already explicitly enabled by the user (a policy
    // action distinct from any single tool call), so a READ-risk call
    // against it is treated as pre-authorised by that policy decision --
    // distinct from auto_read, which is specifically the workspace-scoped
    // filesystem shortcut. Mutate/execute-risk mcp tools get no such
    // shortcut and fall through to the grant/ask path in decide() like any
    // other mutating call.
    if (tool.source === 'mcp') return { kind: 'allow', grantedBy: 'policy' };
  }
  return null;
}

/**
 * A file write that would change an AI's setup (`isProtectedAgentPath`),
 * whichever AI makes it: OtherBench's own file tools
 * (`isProtectedFsWrite`), or a Claude Code file-write call where the
 * workspace-relative `path` (set by the engine's gate,
 * engine-claude-code/src/approval.ts), or any other path key, is setup, by its
 * name or by where the workspace sits (`isSetupPlace`).
 * A file-write call with no usable `path` cannot be checked, so it counts as
 * protected too (fail closed: ask, store nothing).
 *
 * `library` is OtherBench's own library of skills and commands, wherever the
 * data folder is: a write into it counts as well (`isInLibrary`).
 */
export function isProtectedAgentWrite(tool: ToolSpec, args: unknown, ctx: ToolContext, library: string | null): boolean {
  if (tool.source === 'fs') return tool.risk !== 'read' && isProtectedFsWrite(args, ctx, library);
  if (tool.source !== 'agent' || classifyAgentTool(tool.name).category !== 'file-write') return false;
  const path = stringField(args, 'path');
  if (path === null || isProtectedAgentPath(path)) return true;
  // The normalised `path` is the first path key present; a tool may carry
  // others (`file_path`, `notebook_path`). Any protected one protects the call.
  // A Codex patch names every file it changes.
  const patched = codexCallPaths(tool.name, args) ?? [];
  if (patched.some((p) => typeof p !== 'string' || p.trim() === '')) return true;
  for (const raw of [...AGENT_PATH_ARG_KEYS.map((key) => stringField(args, key)), ...(patched as string[])]) {
    if (raw === null) continue;
    if (isProtectedAgentPath(raw) || leadsToSetup(ctx, raw.trim(), library) === true) return true;
    // Also one of Claude Code's own folders, which the context doesn't name.
    if (library !== null && isInLibrary(library, [resolve(ctx.workspaceRoot ?? '.', raw.trim())])) return true;
  }
  return false;
}

/**
 * Whether an fs tool's write is to an AI's setup file, by where the path leads
 * (what the tool will open) and by how it is written: a link out of
 * `.claude/commands` is still read from there. A path that can't be judged
 * (missing, or in none of the chat's folders) counts as one.
 */
function isProtectedFsWrite(args: unknown, ctx: ToolContext, library: string | null): boolean {
  const raw = stringField(args, 'path');
  return raw === null || raw.trim() === '' || leadsToSetup(ctx, raw, library) !== false;
}

/** `isSetupPlace` for a path as a call gave it, or null when it can't be judged: it is in none of the chat's folders. */
function leadsToSetup(ctx: ToolContext, raw: string, library: string | null): boolean | null {
  if (!ctx.workspaceRoot) return null;
  try {
    const { root, path } = containPathIn(ctx.workspaceRoot, ctx.folders ?? [], raw);
    return isSetupPlace(ctx.workspaceRoot, root, raw, path, library);
  } catch {
    return null;
  }
}

/**
 * Whether a path in one of a chat's folders (`folder`: the workspace or an
 * extra one) is an AI's setup, or in OtherBench's own `library`, by where it
 * leads (`path`, links resolved) or by how it is written (`raw`). The file tools ask it again as they open the
 * file, about the very path they open.
 */
export function isSetupPlace(workspace: string, folder: string, raw: string, path: string, library: string | null): boolean {
  const written = isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw);
  return isSetupIn(workspace, folder, path) || isSetupIn(workspace, folder, written) || (library !== null && isInLibrary(library, [path, written]));
}

/**
 * `isProtectedAgentPath` for an absolute path in one of a chat's folders. In
 * the workspace it is judged from the last setup folder the workspace is or
 * sits in (`setupFolderTail`), so everything in a workspace that is a
 * `.claude/skills` is setup, and a git worktree in `.claude/worktrees/` is
 * judged by what is in it. An extra folder is judged by its whole path, as Claude
 * Code's edits there are: `.claude/skills/x` given as a folder is still a
 * skill. Its own short names are spelled out first; a `~` left after that is
 * only part of a name.
 */
function isSetupIn(workspace: string, folder: string, path: string): boolean {
  const inWorkspace = placeIn(workspace, path);
  if (inWorkspace !== null) {
    return isProtectedAgentPath(join(setupFolderTail(longName(workspace)), inWorkspace));
  }
  const inFolder = placeIn(folder, path);
  return isProtectedAgentPath(inFolder === null ? path : join(longName(folder), inFolder));
}

/** `path` relative to `root`, given as either its own spelling or its resolved one, or null when it isn't in it. */
function placeIn(root: string, path: string): string | null {
  for (const from of [containPath(root, '.'), resolve(root)]) {
    const rel = relative(from, path);
    if (!isAbsolute(rel) && !/^\.\.([\\/]|$)/.test(rel)) return rel;
  }
  return null;
}

/** `dir` with links and Windows short names resolved, or as it is when that can't be asked (a `~` in it then still counts as a short name). */
function longName(dir: string): string {
  try {
    return realpathSync.native(dir).replaceAll('~', '-');
  } catch {
    return dir;
  }
}

/** Whether `path` resolves into one of the chat's read-only extra folders. False when it resolves nowhere. */
function inReadOnlyFolder(ctx: ToolContext, path: string): boolean {
  if (!ctx.folders || ctx.folders.length === 0) return false;
  try {
    return !containPathIn(ctx.workspaceRoot, ctx.folders, path).writable;
  } catch {
    return false;
  }
}

/**
 * Why a network call is refused outright, or null when it may go on to the
 * grants and a card: its host has no canonical spelling, or is this machine
 * or a private, link-local or CGNAT address.
 */
function networkHostRefusal(args: unknown): string | null {
  const raw = typeof args === 'object' && args !== null ? (args as Record<string, unknown>)['host'] : undefined;
  const host = canonicalHost(raw);
  if (host === null) return `The sandbox can't reach ${JSON.stringify(raw ?? null)}: it isn't a valid host name.`;
  if (isLocalOrPrivateHost(host)) return `The sandbox can't reach ${host}: it's this machine or a private network address.`;
  return null;
}
