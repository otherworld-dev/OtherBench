import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { HelperRegistry } from './helpers.js';
import { incognitoSessionCheck, realFolder, savedOutputFolder } from './incognito-sessions.js';
import type { CanUseTool, HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { AGENT_PATH_ARG_KEYS, classifyAgentTool, isSecretAgentPath, secretPathRefusal } from '@otherbench/core/domain/agent-tools.js';
import { HANDOVER_NO_TOOLS } from '@otherbench/core/domain/handover.js';
import { ARTIFACT_TOOL } from '@otherbench/core/domain/artifacts.js';
import { AGENT_ASK_TOOL, DECLINED_QUESTION, PLAN_TOOL, UNATTENDED_QUESTION, answersByQuestion, isInvalid, parseQuestions } from '@otherbench/core/domain/thread-tools.js';
import { desktopTextForResult, screenContentError } from '@otherbench/core/domain/computer-apps.js';
import { RECALL_TOOL } from '@otherbench/core/domain/recall.js';
import { STATUS_TOOL } from '@otherbench/core/domain/chat-status-tool.js';
import { AGENDA_TOOL } from '@otherbench/core/domain/chat-agenda-tool.js';
import { PROPOSE_COMMAND_TOOL } from '@otherbench/core/domain/propose-command.js';
import { closedNotesCheck, ownFolderCheck, ownFolderRefusal, type Closed, type OwnFolders } from '@otherbench/core/domain/own-folders.js';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';
import { containPath, containPathIn, type ContainedIn } from '@otherbench/core/domain/paths.js';
import type { ToolContext, ToolProvider, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { ToolPolicy, ToolSource } from '@otherbench/core/types/config.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';

/**
 * `about`: the line that says whose words a refusal's `reason` may hold, when
 * they may not be OtherBench's own (the tool provider sets it for a computer call
 * refused in the desktop app's words). It is what Claude Code is told first
 * (`denialText`): a refusal reaches the model as the result of its tool call.
 */
export type GateDecision = { allow: true; updatedInput?: Record<string, unknown> } | { allow: false; reason: string; about?: string } | { defer: true };

/**
 * A refusal as Claude Code is handed it, on both of its ways in (the
 * PreToolUse hook's reason and `canUseTool`'s message): the line that says
 * whose words follow, when the refusal has one, then the reason.
 */
export function denialText(decision: { reason: string; about?: string }): string {
  return typeof decision.about === 'string' && decision.about.length > 0 ? `${decision.about}\n\n${decision.reason}` : decision.reason;
}
/**
 * `signal` is the SDK's own signal for this hook/permission call; the wait for
 * an answer ends when it or the turn's signal aborts. `mayDefer` is set only by
 * the PreToolUse hook: in auto mode a call the broker would ask about may then
 * go to Claude Code's classifier instead of a card.
 */
/**
 * `opts.agentId`: Claude Code's own word that a helper made the call (the
 * PreToolUse hook's `agent_id`, canUseTool's `agentID`); absent for the main
 * agent's calls.
 *
 * `opts.shellCwd`: the folder Claude Code's shell is in now (the hook's `cwd`).
 *
 * `opts.own`: the call is to one of this process's own OtherBench tools -- the
 * engine matched the exact per-process name (otherbench-server.ts), never a name
 * alone. One of artifact, recall or plan, or `{ relay }`: a tool relayed from one of
 * OtherBench's MCP servers, carrying the ToolSpec an API model would get for it
 * (spec 2026-10-11-claude-code-clean-chat-and-mcp-design §2).
 */
export type Gate = (
  toolName: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  opts?: { mayDefer?: boolean; own?: OtherBenchTool | { relay: ToolSpec }; toolUseId?: string; agentId?: string; shellCwd?: string }
) => Promise<GateDecision>;

/** OtherBench's own tools on its per-process server, as the broker knows them. */
export type OtherBenchTool = 'artifact' | 'recall' | 'plan' | 'status' | 'agenda';

const OWN_TOOLS: Record<OtherBenchTool, { name: string; description: string; source: ToolSource }> = {
  artifact: { name: ARTIFACT_TOOL, description: 'OtherBench artifact tool', source: 'artifact' },
  recall: { name: RECALL_TOOL, description: 'OtherBench recall tool', source: 'recall' },
  plan: { name: PLAN_TOOL, description: 'OtherBench plan tool', source: 'thread' },
  status: { name: STATUS_TOOL, description: 'OtherBench chat status tool', source: 'thread' },
  agenda: { name: AGENDA_TOOL, description: 'OtherBench chat agenda tool', source: 'thread' },
};

/** A helper's call no registry can name yet: its card says only that a helper asked. */
const UNNAMED_HELPER = 'a helper';

/** When the engine was given no way to put a question to the user. */
const NO_ASK_REASON = "OtherBench can't put a question to the user here. Use your judgement, carry on, and say in your reply what you assumed.";

const PATTERN_KEYS: Record<string, string> = { Glob: 'pattern', Grep: 'glob' };

/** A clean chat's refusal for any Claude Code tool that needs a folder (everything but web and internal tools). */
export const NO_FOLDER_REASON = "This chat has no folder: Claude Code's file, shell and own MCP tools aren't available.";

function isAbsoluteLike(v: string): boolean {
  return isAbsolute(v) || /^[a-zA-Z]:/.test(v) || v.startsWith('/') || v.startsWith('\\');
}

/**
 * True on Windows for an MSYS-style drive path (`/c/...`, `\c`, `/d`). Claude
 * Code rewrites `/c/...` to `C:\...` before touching the file, but
 * `containPath` would resolve it on the server's current drive (`E:\c\...`),
 * so with a drive-root workspace it would be judged contained. Such values are
 * treated as outside the workspace.
 */
export function isDriveLetterPosixPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /^[\\/][a-zA-Z]([\\/]|$)/.test(value);
}

/** Everything before the first glob metachar, cut back to the last separator. */
function staticPrefix(pattern: string): string {
  const m = /[*?[{]/.exec(pattern);
  const head = m ? pattern.slice(0, m.index) : pattern;
  const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'));
  return cut < 0 ? '' : head.slice(0, cut + 1);
}

/**
 * For Claude Code's file tools only (classifyAgentTool category file-read /
 * file-write; every other tool's args pass through untouched), every present
 * path key is trimmed (as Claude Code does) and resolved through
 * `containPath` -- the same gate OtherBench's fs tools use. `~` paths are refused
 * (Claude Code expands them to the home dir), and so are `/c/...` paths on
 * Windows (see isDriveLetterPosixPath). The first path key also becomes
 * a workspace-relative forward-slash `path`, so `pathPrefix` grants and card
 * summaries work. Glob `pattern` / Grep `glob` values that are absolute, `~`,
 * or contain `..` must have a contained static prefix. A path outside the
 * workspace is reported as `outside`; a non-string/empty one as `unusable`.
 * Neither is ever sent to the broker.
 *
 * `folders` are the chat's extra folders (spec 2026-10-07-extra-folders): a
 * path in one is contained too (containPathIn), and its `path` is absolute,
 * since it isn't under the workspace. A file-write into a read-only one is
 * reported as `readOnly`, and never sent to the broker either.
 *
 * `isClosed` says which paths are in OtherBench's own folders: one is reported
 * as `own`. For Glob and Grep that goes for the folder they start in and the
 * one their pattern names; Claude Code itself keeps the secrets out of a search
 * of a folder above (process-options.ts ownDenyRules).
 */
export function normaliseAgentArgs(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRoot: string,
  folders: readonly ResolvedFolder[] = [],
  isClosed: (path: string) => Closed | null = () => null,
): { args: Record<string, unknown> } | { outside: string } | { home: string } | { unusable: string } | { readOnly: string } | { secret: string } | { shortName: string } | { own: string; why: Closed } {
  const { category } = classifyAgentTool(toolName);
  if (category !== 'file-read' && category !== 'file-write') return { args: { ...input } };
  const contain = (raw: string): ContainedIn | null => {
    if (raw.startsWith('~') || isDriveLetterPosixPath(raw)) return null;
    try {
      return containPathIn(workspaceRoot, folders, raw);
    } catch {
      return null;
    }
  };
  // A backstop only: what a Grep over a folder reads is filtered by Claude Code
  // itself, through the deny rules OtherBench gives every process (SECRET_DENY_RULES).
  if (toolName === 'Grep' && typeof input['glob'] === 'string' && /\.env|certificates/i.test(input['glob'])) return { secret: input['glob'] };
  let rel: string | undefined;
  let base: string | undefined;
  for (const key of AGENT_PATH_ARG_KEYS) {
    if (!(key in input)) continue;
    const v = input[key];
    if (typeof v !== 'string' || v.trim().length === 0) return { unusable: key };
    if (v.trim().startsWith('~')) return { home: v };
    const contained = contain(v.trim());
    if (contained === null) return { outside: v };
    // The rule every AI's file tools have (core secretPathRefusal). A refusal that isn't for a secret's name is for a short one.
    if (secretPathRefusal(v.trim(), { root: containPath(contained.root, '.'), path: contained.path }) !== null) {
      return isSecretAgentPath(v.trim()) || isSecretAgentPath(contained.path) ? { secret: v } : { shortName: v };
    }
    const why = isClosed(contained.path);
    if (why !== null) return { own: v, why };
    base ??= contained.path;
    if (category === 'file-write' && !contained.writable) return { readOnly: v };
    if (rel === undefined) {
      if (contained.root === workspaceRoot) {
        const r = relative(containPath(workspaceRoot, '.'), contained.path).split(sep).join('/');
        rel = r === '' ? '.' : r;
      } else {
        rel = contained.path;
      }
    }
  }
  // With no path they look in the chat's folder.
  if (base === undefined) {
    const why = isClosed((base = containPath(workspaceRoot, '.')));
    if (why !== null) return { own: base, why };
  }
  const patKey = PATTERN_KEYS[toolName];
  const pat = patKey ? input[patKey] : undefined;
  if (typeof pat === 'string') {
    const t = pat.trim();
    if (isDriveLetterPosixPath(t)) return { outside: pat };
    if (isAbsoluteLike(t) || t.startsWith('~') || t.split(/[\\/]/).includes('..')) {
      const prefix = staticPrefix(t);
      if (t.startsWith('~') || contain(prefix === '' ? '.' : prefix) === null) return { outside: pat };
    }
    const why = isClosed(resolve(base, staticPrefix(t)));
    if (why !== null) return { own: pat, why };
  }
  return { args: rel === undefined ? { ...input } : { ...input, path: rel } };
}

export function createGate(deps: {
  approvals: Pick<ToolProvider, 'requestApproval'> & Partial<Pick<ToolProvider, 'askUser'>>;
  policy: ToolPolicy;
  ctx: ToolContext;
  /** Whether calls OtherBench would ask about go to Claude Code's classifier instead; a function is asked at each call (the mode can be switched mid-reply). */
  autoMode?: boolean | (() => boolean);
  /**
   * Auto on an endpoint backend (LM Studio, Ollama), whose Claude Code can't
   * run its auto mode: a call OtherBench would ask about is approved instead
   * of raising a card, as there is no classifier to hand it to. Asked at each
   * call, like `autoMode`.
   */
  autoApprove?: boolean | (() => boolean);
  /** Keeps what the broker approved for a relayed call whose spec describes its calls (an approval ticket, spec 2026-10-12-model-browser-design §4), with the call's tool-use id when Claude Code gave one. */
  onApproved?: (spec: ToolSpec, input: Record<string, unknown>, args: unknown, toolUseId: string | undefined) => void;
  /** The reply's helpers: a call one of them made says so on its approval card. */
  helpers?: HelperRegistry;
  /**
   * The process's background tasks, for a call `helpers` doesn't know: an
   * earlier reply's helper still working, or one of this reply's whose
   * message hasn't been read yet. With `wait`, up to OWNER_WAIT_MS for the
   * message that says (BackgroundTasks.whenOwned).
   */
  backgroundOwner?: (toolUseId: string, wait: boolean) => Promise<{ callId: string; label: string } | null>;
  /**
   * Folders for Claude Code's file tools alone (the user's skills, read-only,
   * Claude Code's project folder, its memory writable, and the global CLAUDE.md:
   * engine-claude-code/src/skill-folders.ts): not in `ctx`, so no relayed tool
   * (the sandboxed shell above all) is given them.
   */
  claudeFolders?: readonly ResolvedFolder[];
  /** OtherBench's own folders on this machine, closed to Claude Code's file tools too. */
  ownFolders?: OwnFolders;
  /** Where Claude Code keeps its own files (process-options.ts claudePlaces): open even where its config folder is inside one of `ownFolders`. */
  claudePlaces?: readonly string[];
  /** Claude Code's folder for the chat's own (skill-folders.ts sessionsFolder), where every session in it is kept. */
  sessionsFolder?: string | null;
  /** The session this process is on, once known: an incognito chat may read the long output Claude Code saved for it. */
  sessionId?: () => string | null;
  /** A handover summary (spec 2026-11-06-fresh-chat-handover-design): every call is refused, so the reply never waits on a card. */
  handover?: boolean;
}): Gate {
  /** AskUserQuestion: the question card, answered through `updatedInput` (spec 2026-10-12-thread-cards-design section 6). */
  const askQuestion = async (input: Record<string, unknown>, signal: AbortSignal): Promise<GateDecision> => {
    const questions = parseQuestions(input);
    if (isInvalid(questions)) return { allow: false, reason: questions.invalid };
    if (!deps.approvals.askUser) return { allow: false, reason: NO_ASK_REASON };
    const outcome = await deps.approvals.askUser({ ...deps.ctx, signal }, { kind: 'question', toolName: AGENT_ASK_TOOL, questions });
    if ('unattended' in outcome) return { allow: false, reason: UNATTENDED_QUESTION };
    if ('cancelled' in outcome) return { allow: false, reason: 'The turn was stopped.' };
    if (!('answers' in outcome.reply)) return { allow: false, reason: DECLINED_QUESTION };
    return { allow: true, updatedInput: { ...input, answers: answersByQuestion(questions, outcome.reply.answers) } };
  };

  // canUseTool can ask about a call again and isn't told the shell's folder: it is the one the hook named.
  const shellFolders = new Map<string, string>();
  const decide: Gate = async (toolName, input, callSignal, opts) => {
    if (deps.handover) return { allow: false, reason: HANDOVER_NO_TOOLS };
    // OtherBench's own tools have no path arguments; each is checked as
    // OtherBench's (the profile's switch, no card), never as an MCP tool. A
    // relayed tool is checked exactly as an API model's call to it would be.
    const own = opts?.own;
    const relay = typeof own === 'object' ? own.relay : undefined;
    const ownTool = typeof own === 'string' ? own : undefined;
    // No approval card for a turn that is already dead. A relayed tool's call
    // goes on to the tool provider all the same, which refuses it as it does
    // an API model's (nothing is asked, described or run) and puts the stop
    // on record: the same audit row on either path.
    if (relay === undefined) {
      if (deps.ctx.signal.aborted) return { allow: false, reason: 'The turn was stopped.' };
      if (callSignal?.aborted) return { allow: false, reason: 'Claude Code stopped waiting for this tool call.' };
    }
    // A pending card is settled as a denial when either the turn stops or
    // Claude Code gives up on the call (e.g. the hook timed out), so no
    // card is left waiting for a call that no longer exists.
    const signal = callSignal ? AbortSignal.any([deps.ctx.signal, callSignal]) : deps.ctx.signal;
    try {
      const workspaceRoot = deps.ctx.workspaceRoot;
      // With no folder (a clean chat) only OtherBench's own tools, web tools and
      // Claude Code's internal ones (TodoWrite, AskUserQuestion) may go on.
      const category = classifyAgentTool(toolName).category;
      if (!workspaceRoot && !own && category !== 'web' && category !== 'internal') return { allow: false, reason: NO_FOLDER_REASON };
      // A job chat never reaches Claude Code's own folders (the user's skills, its project memory, the global
      // CLAUDE.md): a write there would carry the job's instructions into the user's own sessions.
      // Nor does an app's incognito chat, which those would tell what it isn't to know.
      const sealed = deps.ctx.job === true || deps.ctx.closedNotes !== undefined;
      const session = deps.ctx.closedNotes !== undefined ? (deps.sessionId?.() ?? null) : null;
      const saved = session !== null && deps.sessionsFolder ? savedOutputFolder(deps.sessionsFolder, session) : null;
      const extra: readonly ResolvedFolder[] = saved !== null ? [{ root: saved, access: 'read' }] : sealed ? [] : (deps.claudeFolders ?? []);
      const places = [workspaceRoot, ...(deps.ctx.folders ?? []).map((f) => f.root), ...(sealed ? (saved !== null ? [saved] : []) : (deps.claudePlaces ?? []))];
      const notes = closedNotesCheck(deps.ctx.closedNotes);
      const isNotes = (path: string): Closed | null => (saved !== null && relativeSegments(realFolder(saved), path) !== null ? null : notes(path));
      const isIncognitos = !sealed && deps.sessionsFolder ? incognitoSessionCheck(deps.sessionsFolder) : () => false;
      const isClosed = (path: string): Closed | null => (deps.ownFolders ? ownFolderCheck(deps.ownFolders, places)(path) : null) ?? isNotes(path) ?? (isIncognitos(path) ? 'incognito' : null);
      const normalised = own || !workspaceRoot ? { args: { ...input } } : normaliseAgentArgs(toolName, input, workspaceRoot, [...(deps.ctx.folders ?? []), ...extra], isClosed);
      if ('outside' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: ${normalised.outside} is outside this chat's workspace folder.` };
      }
      if ('home' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: OtherBench doesn't accept ~ paths. Use the full path (${normalised.home}).` };
      }
      if ('shortName' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: ${normalised.shortName} uses a Windows short name. Use the long name.` };
      }
      if ('secret' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: ${normalised.secret} is a secret file that OtherBench keeps from every AI.` };
      }
      if ('own' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: ${ownFolderRefusal(normalised.own, normalised.why)}` };
      }
      if ('readOnly' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: ${normalised.readOnly} is in a read-only folder.` };
      }
      if ('unusable' in normalised) {
        return { allow: false, reason: `"${toolName}" was blocked: it has an unusable path argument (${normalised.unusable}).` };
      }
      const spec: ToolSpec = relay ?? {
        name: ownTool ? OWN_TOOLS[ownTool].name : toolName,
        description: ownTool ? OWN_TOOLS[ownTool].description : 'Claude Code tool',
        parameters: {},
        risk: ownTool ? 'read' : classifyAgentTool(toolName).risk,
        source: ownTool ? OWN_TOOLS[ownTool].source : 'agent',
        execute: async () => undefined, // never called: Claude Code executes its own tools
      };
      // Only the PreToolUse hook, and only in auto mode, may hand a call to
      // Claude Code's classifier. canUseTool (reached when the classifier
      // can't decide) always gets a card.
      const auto = typeof deps.autoMode === 'function' ? deps.autoMode() : deps.autoMode === true;
      const approve = !auto && (typeof deps.autoApprove === 'function' ? deps.autoApprove() : deps.autoApprove === true);
      const deferAsk = (auto || approve) && opts?.mayDefer === true;
      // A helper's call is named on its card; the decision is the reply's own,
      // but for a generation, which a helper may never make (core refuses one
      // with `shownSubagent`). Claude Code says itself when a helper made the
      // call (`agentId`), so that never rests on this process having read the
      // helper's message yet. When it doesn't say, a generation alone waits
      // for the background tasks to learn whose call it is before it's decided.
      const toolUseId = opts?.toolUseId;
      const agentId = opts?.agentId;
      const shellCwd = category === 'shell' && !own ? (opts?.shellCwd ?? (toolUseId === undefined ? undefined : shellFolders.get(toolUseId))) : undefined;
      if (shellCwd !== undefined && toolUseId !== undefined) shellFolders.set(toolUseId, shellCwd);
      // A generation, a send to other chats or a proposed command (which no helper may make either) waits to learn whose call it is.
      const media = relay?.source === 'media' || relay?.source === 'chats' || (relay?.source === 'thread' && relay.name === PROPOSE_COMMAND_TOOL);
      let helper = deps.helpers?.ownerOf(toolUseId) ?? null;
      if (helper === null && toolUseId !== undefined && (agentId !== undefined || media)) helper = (await deps.backgroundOwner?.(toolUseId, agentId === undefined)) ?? null;
      // A helper's call nothing can name yet keeps the helper a between-replies context names, else is "a helper".
      const tag = helper ?? (agentId !== undefined && !deps.ctx.shownSubagent ? { callId: agentId, label: UNNAMED_HELPER } : null);
      const shown = tag ? { shownSubagent: { callId: tag.callId, label: tag.label, parentProfileId: deps.ctx.profileId } } : {};
      const outcome = await deps.approvals.requestApproval(spec, normalised.args, deps.policy, { ...deps.ctx, signal, ...shown, ...(shellCwd !== undefined ? { shellCwd } : {}) }, { deferAsk, ...(deferAsk && approve ? { approveDeferrable: true } : {}) });
      if ('deferred' in outcome && outcome.deferred === true) {
        return deferAsk ? { defer: true } : { allow: false, reason: 'OtherBench could not check this tool call: unexpected deferral.' };
      }
      if (!('allowed' in outcome)) return { allow: false, reason: 'OtherBench could not check this tool call: unrecognised approval outcome.' };
      if (!outcome.allowed) return { allow: false, reason: outcome.reason, ...(typeof outcome.about === 'string' ? { about: outcome.about } : {}) };
      // A relayed tool that describes its calls (the browser, computer use): keep what was approved, so only that runs.
      if (relay?.describeCall && outcome.args !== undefined) deps.onApproved?.(relay, input, outcome.args, opts?.toolUseId);
      // Allowed (internal, by policy): Claude Code's question now goes to the user as a card.
      if (!own && toolName === AGENT_ASK_TOOL) return await askQuestion(normalised.args, signal);
      return { allow: true };
    } catch (err) {
      return couldNotCheck(err, relay?.source === 'computer');
    }
  };

  // Claude Code can ask about one call twice (the hook, then canUseTool); one
  // question gets one card, so its decision is kept per tool use id for the reply.
  const asked = new Map<string, Promise<GateDecision>>();
  return (toolName, input, callSignal, opts) => {
    const id = opts?.toolUseId;
    if (id === undefined || opts?.own !== undefined || toolName !== AGENT_ASK_TOOL) return decide(toolName, input, callSignal, opts);
    const earlier = asked.get(id);
    if (earlier) return earlier;
    const decision = decide(toolName, input, callSignal, opts);
    asked.set(id, decision);
    return decision;
  };
}

/**
 * Claude Code's name for the computer tool relayed on an OtherBench server
 * (`mcp__otherbench_<hex>__computer`): what `safely` has to go on when the gate
 * itself threw before it could say which tool the call was for.
 */
const RELAYED_COMPUTER_TOOL_NAME = /^mcp__otherbench_[0-9a-f]+__computer$/;

/**
 * A check that threw, as the denial Claude Code is handed. The error's words
 * are not OtherBench's own (they can quote anything a tool or the desktop app
 * said): one clean line of at most 300 characters. For a computer call they
 * go under the line that says they may be from the screen (core's builder,
 * as the relay's error results do), which `denialText` puts first.
 */
function couldNotCheck(err: unknown, computer: boolean): Extract<GateDecision, { allow: false }> {
  const said = desktopTextForResult(err instanceof Error ? err.message : String(err)) || 'no reason was given';
  if (!computer) return { allow: false, reason: `OtherBench could not check this tool call: ${said}` };
  const { about, message } = screenContentError('computer_failed', `OtherBench could not check this tool call: ${said}`);
  return { allow: false, reason: message, about };
}

async function safely(gate: Gate, toolName: string, input: Record<string, unknown>, signal: AbortSignal | undefined, opts?: { mayDefer?: boolean; toolUseId?: string; agentId?: string; shellCwd?: string }): Promise<GateDecision> {
  try {
    return await gate(toolName, input, signal, opts);
  } catch (err) {
    return couldNotCheck(err, RELAYED_COMPUTER_TOOL_NAME.test(toolName));
  }
}

/**
 * The hook answer for a call OtherBench hands to Claude Code's auto-mode classifier.
 * It is an EMPTY result: no hookSpecificOutput, no permissionDecision. The live
 * probe (test/fixtures/README.md) showed that `permissionDecision: 'defer'`
 * does not hand off -- it pauses the turn (terminal_reason 'tool_deferred') --
 * whereas giving no decision lets the classifier decide.
 */
const DEFER_TO_AUTO_MODE = {} as const;

/** The primary gate: runs for every tool call before Claude Code applies settings rules or prompts. */
export function preToolUseHook(gate: Gate): HookCallback {
  return async (input, toolUseId, options) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const id = toolUseId ?? input.tool_use_id;
    const agentId = typeof input.agent_id === 'string' && input.agent_id ? input.agent_id : undefined;
    const shellCwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : undefined;
    const decision = await safely(gate, input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, options?.signal, { mayDefer: true, ...(id ? { toolUseId: id } : {}), ...(agentId ? { agentId } : {}), ...(shellCwd ? { shellCwd } : {}) });
    if ('defer' in decision) return { ...DEFER_TO_AUTO_MODE };
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision.allow ? 'allow' : 'deny',
        permissionDecisionReason: decision.allow ? 'Approved in OtherBench' : denialText(decision),
        // AskUserQuestion's answers ride on the input (the CLI's "hook satisfied user interaction via updatedInput").
        ...(decision.allow && decision.updatedInput ? { updatedInput: decision.updatedInput } : {}),
      },
    };
  };
}

/** Fallback for any permission prompt Claude Code still raises after the hook. Never defers. */
export function canUseToolFor(gate: Gate): CanUseTool {
  return async (toolName, input, options) => {
    const agentId = typeof options?.agentID === 'string' && options.agentID ? options.agentID : undefined;
    const ids = { ...(options?.toolUseID ? { toolUseId: options.toolUseID } : {}), ...(agentId ? { agentId } : {}) };
    const decision = await safely(gate, toolName, input, options?.signal, Object.keys(ids).length > 0 ? ids : undefined);
    // Unreachable (the gate defers only for mayDefer), but fail closed.
    if ('defer' in decision) return { behavior: 'deny', message: 'OtherBench could not check this tool call.' };
    return decision.allow ? { behavior: 'allow', updatedInput: decision.updatedInput ?? input } : { behavior: 'deny', message: denialText(decision) };
  };
}

const DENIAL_FALLBACK_REASON = 'Blocked by Claude Code auto mode.';
const MAX_TOOL_NAME = 200;

/**
 * Auto mode only: records each call Claude Code's classifier blocked in
 * OtherBench's audit trail (grantedBy `deny:auto`, the classifier's reason as the
 * summary). The payload comes from Claude Code, so it is coerced here. It
 * never changes the outcome and never throws.
 */
export function permissionDeniedHook(deps: { approvals: Pick<ToolProvider, 'recordAgentDenial'>; ctx: ToolContext }): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PermissionDenied') return {};
    try {
      const p = input as unknown as Record<string, unknown>;
      const toolName = (typeof p.tool_name === 'string' ? p.tool_name : String(p.tool_name ?? 'unknown')).slice(0, MAX_TOOL_NAME);
      const rawInput = p.tool_input;
      const raw: Record<string, unknown> = rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
      const reason = typeof p.reason === 'string' && p.reason.trim().length > 0 ? p.reason : DENIAL_FALLBACK_REASON;
      let args: Record<string, unknown> = raw;
      try {
        const root = deps.ctx.workspaceRoot;
        const normalised = root ? normaliseAgentArgs(toolName, raw, root, deps.ctx.folders ?? []) : null;
        if (normalised && 'args' in normalised) args = normalised.args;
      } catch {
        // keep the raw args
      }
      deps.approvals.recordAgentDenial(deps.ctx, toolName, args, reason);
    } catch (err) {
      console.error('[engine-claude-code] could not record an auto-mode denial:', err);
    }
    return {};
  };
}
