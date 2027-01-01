import { basename, parse } from 'node:path';
import type { Options, Settings } from '@anthropic-ai/claude-agent-sdk';
import { claudeConfigDir } from '@otherbench/core/domain/claude-config-dir.js';
import { CLEAN_CHAT_AGENT_TOOLS, agentDisallowedTools } from '@otherbench/core/domain/agent-tools.js';
import { jobGitProblem, plantedCommandInFolder, plantedCommandReason } from '@otherbench/core/domain/job.js';
import { hardenedGitEnv, UNSAFE_GIT_ENV } from '@otherbench/core/domain/hardened-git.js';
import type { OwnFolders } from '@otherbench/core/domain/own-folders.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';
import type { ClaudeCodeEngineDeps } from './deps.js';
import { buildChildEnv } from './env.js';
import { closedNotesRules, settingsRules } from './settings-deny.js';
import { claudeGlobalFiles, claudePlaces, claudeProjectFolders, claudeSkillFolders, sessionsFolder } from './skill-folders.js';

/**
 * Deny rules for the claude-setup standard's secrets (core isSecretAgentPath),
 * on the SDK's flag-settings layer, so they hold whatever the project's own
 * settings say. OtherBench's gate refuses a file tool aimed at one, but a Grep
 * or Glob over a whole folder reads what it finds there: Claude Code turns
 * these rules into exclusions inside those tools. Unanchored patterns apply to
 * every search wherever it starts (the chat's folder, an extra folder, the
 * user's skills); a `//` one only covers the drive the process runs on.
 */
export const SECRET_DENY_RULES: readonly string[] = ['Read', 'Edit'].flatMap((tool) =>
  ['**/.env', '**/.env.*', '**/.claude/certificates/**'].map((p) => `${tool}(${p})`)
);

/**
 * The same for the secrets in OtherBench's own folders, by the folder's name: they keep them out of a search of a
 * folder above, and out of what Claude Code reads by itself (an `@` import in a CLAUDE.md, an `@` file in a command).
 * One rule for the whole folder would close the library and the jobs' folders too, and a negated rule doesn't open them
 * again. A drive's root has no name, so there the rule is anchored: only a process on that drive could look in it.
 */
export function ownDenyRules(own: OwnFolders | undefined): string[] {
  const plain = (text: string, special: RegExp): string => text.replace(special, '\\$&');
  return (own?.secrets ?? []).flatMap(({ folder, names }) => {
    const { root } = parse(folder);
    // Exactly one `/` before the name: `parse` gives a network share's root without one.
    const top = `/${root.replace(/^(\w):/, (_, drive: string) => drive.toLowerCase()).replaceAll('\\', '/')}/`.replace(/\/{2,}/g, '/');
    const at = folder === root ? `/${top}` : `**/${plain(basename(folder), /[\\*?!#()[\]{}]/g)}/`;
    return names.flatMap((name) => {
      const path = at + plain(name, /[\\?!#()[\]{}]/g).replace(/\/$/, '/**');
      return [`Read(${path})`, `Edit(${path})`];
    });
  });
}

/**
 * The flag-settings layer every turn's process gets (above user/project/local):
 * skills and slash commands may not run their inline !`cmd` shell, which would
 * run inside the 'internal' Skill tool and get no card (R14); and the secrets'
 * deny rules.
 */
const processSettings = (deps: ClaudeCodeEngineDeps): Settings => ({ disableSkillShellExecution: true, permissions: { deny: [...SECRET_DENY_RULES, ...ownDenyRules(deps.ownFolders)] } });

/**
 * The user's own skills and plugins, read-only, and Claude Code's own project
 * folder for the workspace, its memory writable, and the global CLAUDE.md, for
 * the gate alone (skill-folders.ts): a skill may read its own files and Claude
 * Code may keep its notes and edit the global instructions with its file tools. Not part of the reply's tool context, so the
 * sandboxed shell and relayed tools never get them.
 */
export function claudeFolders(deps: ClaudeCodeEngineDeps, workspaceRoot: string | null, account: ClaudeAccountRef | undefined): ResolvedFolder[] {
  if (!workspaceRoot) return [];
  const env = accountEnv(deps, account);
  return [...claudeSkillFolders(env, workspaceRoot), ...claudeProjectFolders(env, workspaceRoot), ...claudeGlobalFiles(env, workspaceRoot)];
}

/** Where Claude Code keeps the sessions of a workspace, for a login. */
export const sessionsFolderOf = (deps: ClaudeCodeEngineDeps, workspaceRoot: string, account: ClaudeAccountRef | undefined): string => sessionsFolder(accountEnv(deps, account), workspaceRoot);

/** What the gate is told of OtherBench's own folders, of Claude Code's places, which stay open inside them, and of its sessions. */
export function closedToClaude(deps: ClaudeCodeEngineDeps, workspaceRoot: string | null, account: ClaudeAccountRef | undefined): { ownFolders?: OwnFolders; claudePlaces?: string[]; sessionsFolder?: string } {
  const sessions = workspaceRoot ? { sessionsFolder: sessionsFolderOf(deps, workspaceRoot, account) } : {};
  if (!deps.ownFolders) return sessions;
  return { ...sessions, ownFolders: deps.ownFolders, claudePlaces: workspaceRoot ? claudePlaces(accountEnv(deps, account), workspaceRoot) : [] };
}

/** Another account's skills and projects are in its own config folder; main reads the inherited one. */
function accountEnv(deps: ClaudeCodeEngineDeps, account: ClaudeAccountRef | undefined): NodeJS.ProcessEnv {
  const base = deps.baseEnv ?? process.env;
  return account?.configDir ? { ...base, CLAUDE_CONFIG_DIR: account.configDir } : base;
}

/**
 * Added to Claude Code's own system prompt, ahead of the profile's. Claude Code tells the model that text between
 * tool calls may not be shown and that the final message should stand on its own, so after a tool call (most often
 * set_chat_status) it wrote its whole answer out again (2026-11-20). OtherBench shows every text part of a reply in
 * order, and hides the status call, so the two copies sat back to back. The VS Code extension adds a note like this.
 */
export const OTHERBENCH_PROMPT =
  '# Where your replies are shown\n' +
  'You are running inside OtherBench, a chat app. Every text message you write in a turn stays visible to the user in order, ' +
  'including text written before or between tool calls; tool calls are folded into short rows. Ignore any guidance above that ' +
  'such text may not be shown or that you should end with a recap that stands on its own. Do not repeat in your final message ' +
  'what you already wrote this turn: if nothing changed since your last text, end the turn without more text, or with one short line.';

/** Claude Code's preset prompt with OtherBench's note and then the profile's own prompt, if it has one. */
const presetPrompt = (profilePrompt: string | null): Options['systemPrompt'] => ({
  type: 'preset',
  preset: 'claude_code',
  append: profilePrompt ? `${OTHERBENCH_PROMPT}\n\n${profilePrompt}` : OTHERBENCH_PROMPT,
});

/** Tools a job's (and a guided chat's) Claude Code is never offered, on top of what its policy hides: SendMessage reaches other Claude sessions on this machine. */
const JOB_DISALLOWED_TOOLS: readonly string[] = ['SendMessage'];

/**
 * A job's process (docs/features/jobs.md). Its folder is a
 * clone the job's untrusted instructions can change, so: no settings are
 * loaded from anywhere (not the folder's project or local settings, whose
 * hooks would run on this machine with no card, nor the user's), no MCP
 * config but OtherBench's own server, Claude Code's git instructions off,
 * and every git it runs here kept from the folder's hooks and monitor
 * commands (`hardenedGitEnv`). Throws when the engine was given no empty
 * hooks folder: the turn then fails rather than run without it.
 */
function jobProcessOptions(deps: ClaudeCodeEngineDeps, req: EngineRequest, cwd: string): Options {
  const profile = req.profile;
  const noHooks = deps.jobNoHooksDir?.();
  if (!noHooks) throw new Error("OtherBench can't run a job here: it has no safe folder for git's hooks.");
  // Claude Code starts git (and others) by name in this folder, and Windows looks here before PATH.
  const planted = plantedCommandInFolder(cwd);
  if (planted !== null) throw new Error(plantedCommandReason(planted));
  // Claude Code runs git here at start; a .git sending it to config the sandbox doesn't guard could run a filter.
  const gitProblem = jobGitProblem(cwd);
  if (gitProblem !== null) throw new Error(gitProblem);
  const env = buildChildEnv(deps.baseEnv ?? process.env, profile.connection, profile.apiKey, profile.modelId, req.claudeAccount);
  for (const key of Object.keys(env)) if (UNSAFE_GIT_ENV.test(key)) delete env[key];
  // NoDefaultCurrentDirectoryInExePath: Windows (and libuv) skip the working folder when looking a program up by name.
  Object.assign(env, hardenedGitEnv(noHooks), { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1', NoDefaultCurrentDirectoryInExePath: '1' });
  const base = processSettings(deps);
  return {
    cwd,
    model: profile.modelId,
    env,
    permissionMode: 'default',
    includePartialMessages: true,
    settingSources: [],
    strictMcpConfig: true,
    // No extra deny rules for .git or .claude here: Claude Code applies its own rules before OtherBench's hook,
    // so such a write would be refused unaudited and go uncounted. The job rules refuse it, audited (core permissions/job.ts).
    settings: base,
    disallowedTools: [...agentDisallowedTools(profile.toolPolicy), ...JOB_DISALLOWED_TOOLS],
    systemPrompt: presetPrompt(profile.systemPrompt),
    ...(profile.params.thinkingBudgetTokens ? { thinking: { type: 'enabled', budgetTokens: profile.params.thinkingBudgetTokens } } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
  };
}

/**
 * A guided chat's process (docs/features/guided-chats.md). Its prompt carries content its add-on doesn't vouch for, so:
 * no built-in tool at all (`tools: []`: no shell, files, web, helpers, checklist or questions), no settings from
 * anywhere (no CLAUDE.md, skills, hooks or MCP config), no MCP server but OtherBench's own (which relays only the chat's
 * add-on tools, reply-binding.ts), a plain system prompt rather than Claude Code's coding preset, never Auto, and the
 * chat's empty scratch folder as its working folder.
 */
function guidedProcessOptions(deps: ClaudeCodeEngineDeps, req: EngineRequest, cwd: string): Options {
  const profile = req.profile;
  return {
    cwd,
    model: profile.modelId,
    env: buildChildEnv(deps.baseEnv ?? process.env, profile.connection, profile.apiKey, profile.modelId, req.claudeAccount),
    permissionMode: 'default',
    includePartialMessages: true,
    settingSources: [],
    strictMcpConfig: true,
    settings: processSettings(deps),
    tools: [],
    disallowedTools: [...agentDisallowedTools(profile.toolPolicy), ...JOB_DISALLOWED_TOOLS],
    systemPrompt: profile.systemPrompt ? `${OTHERBENCH_PROMPT}

${profile.systemPrompt}` : OTHERBENCH_PROMPT,
    ...(profile.params.thinkingBudgetTokens ? { thinking: { type: 'enabled', budgetTokens: profile.params.thinkingBudgetTokens } } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
  };
}

/**
 * An app's incognito chat's process (docs/features/incognito-chat.md): Claude Code's coding prompt and tools in the
 * app's folder, with no settings from anywhere. So no CLAUDE.md or rules (the folder's or the user's), skills, plugins,
 * hooks or MCP config, whatever the profile says, none of the skills and plugins synced from claude.ai, and its own memory off. What those settings deny or ask about first still is, and
 * the folders of notes in the chat's folder are left out of its searches.
 */
function incognitoProcessOptions(deps: ClaudeCodeEngineDeps, req: EngineRequest & { incognito: { closedFolders: readonly string[] } }, cwd: string, autoMode: boolean): Options {
  const profile = req.profile;
  const settings = processSettings(deps);
  const { deny, ask } = settingsRules({ configDir: claudeConfigDir(accountEnv(deps, req.claudeAccount)), workspaceRoot: cwd });
  return {
    cwd,
    model: profile.modelId,
    env: { ...buildChildEnv(deps.baseEnv ?? process.env, profile.connection, profile.apiKey, profile.modelId, req.claudeAccount), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    permissionMode: autoMode ? 'auto' : 'default',
    includePartialMessages: true,
    settingSources: [],
    strictMcpConfig: true,
    settings: { ...settings, autoMemoryEnabled: false, autoDreamEnabled: false, syncClaudeAiSkills: false, syncClaudeAiPlugins: false, permissions: { deny: [...(settings.permissions?.deny ?? []), ...deny, ...closedNotesRules(req.incognito.closedFolders, cwd)], ...(ask.length > 0 ? { ask } : {}) } },
    disallowedTools: agentDisallowedTools(profile.toolPolicy),
    systemPrompt: presetPrompt(profile.systemPrompt),
    ...(profile.params.thinkingBudgetTokens ? { thinking: { type: 'enabled', budgetTokens: profile.params.thinkingBudgetTokens } } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
  };
}

const isIncognitoRequest = (req: EngineRequest): req is EngineRequest & { incognito: { closedFolders: readonly string[] } } => req.incognito !== undefined;

/** The options a Claude Code process is started with, minus what each process wires up itself (startProcess). */
export function processOptions(deps: ClaudeCodeEngineDeps, req: EngineRequest, cwd: string, autoMode: boolean, clean: boolean): Options {
  const profile = req.profile;
  // Before anything else: a guided chat is also a clean chat (no folder), and must never get a clean chat's tools.
  if (req.guided !== undefined) return guidedProcessOptions(deps, req, cwd);
  if (clean) {
    // A clean chat (spec 2026-10-11-claude-code-clean-chat-and-mcp-design
    // §1): none of the user's Claude Code settings, CLAUDE.md, skills, hooks
    // or MCP config, no coding-agent prompt, and of the built-in tools only
    // web search and fetch, the checklist and questions. Its MCP tools are OtherBench's own server's.
    return {
      cwd,
      model: profile.modelId,
      env: buildChildEnv(deps.baseEnv ?? process.env, profile.connection, profile.apiKey, profile.modelId, req.claudeAccount),
      permissionMode: autoMode ? 'auto' : 'default',
      includePartialMessages: true,
      settingSources: [],
      strictMcpConfig: true,
      settings: processSettings(deps),
      // Web search and fetch, plus the checklist and questions (spec 2026-10-12-thread-cards-design section 6).
      tools: [...(profile.toolPolicy.agentWeb === false ? [] : ['WebSearch', 'WebFetch']), ...CLEAN_CHAT_AGENT_TOOLS],
      disallowedTools: agentDisallowedTools(profile.toolPolicy),
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      ...(profile.params.thinkingBudgetTokens ? { thinking: { type: 'enabled', budgetTokens: profile.params.thinkingBudgetTokens } } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
    };
  }
  if (req.job === true) return jobProcessOptions(deps, req, cwd);
  if (isIncognitoRequest(req)) return incognitoProcessOptions(deps, req, cwd, autoMode);
  return {
    cwd,
    model: profile.modelId,
    env: buildChildEnv(deps.baseEnv ?? process.env, profile.connection, profile.apiKey, profile.modelId, req.claudeAccount),
    permissionMode: autoMode ? 'auto' : 'default',
    includePartialMessages: true,
    // The folder's own settings; the user's (their CLAUDE.md, skills, plugins, hooks and MCP servers)
    // only when the profile asks, since they cost about 17K tokens a session (test/fixtures/README.md).
    settingSources: profile.toolPolicy.agentUserSettings === true ? ['user', 'project', 'local'] : ['project', 'local'],
    // Flag-settings layer: no skill inline shell (R14), and the secrets' deny rules.
    settings: processSettings(deps),
    disallowedTools: agentDisallowedTools(profile.toolPolicy),
    systemPrompt: presetPrompt(profile.systemPrompt),
    // MCP off: load no MCP config but the servers passed here (only OtherBench's
    // own, for artifacts and recall), so the model isn't offered the user's MCP tools
    // and none of their servers start. The gate still denies MCP calls.
    ...(profile.toolPolicy.agentMcp === false ? { strictMcpConfig: true } : {}),
    ...(profile.params.thinkingBudgetTokens ? { thinking: { type: 'enabled', budgetTokens: profile.params.thinkingBudgetTokens } } : {}),
    // The chat's effort (chosen in the chat window) over the user's Claude Code settings; unset leaves those to decide.
    ...(req.effort ? { effort: req.effort } : {}),
    // The chat's extra folders are deliberately NOT additionalDirectories:
    // Claude Code would load the skills and commands under each one's
    // .claude. It reaches them anyway when the gate allows a call (live
    // probe, test/fixtures/README.md), and the system prompt names them.
  };
}
