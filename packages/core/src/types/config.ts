export type ConnectionKind =
  | 'anthropic' | 'openai' | 'openai_compatible' | 'google' | 'ollama' | 'lmstudio' | 'claude_code' | 'codex' | 'mock'
  // Generation connections (images and video): never a chat model, see domain/media.ts.
  | 'comfyui' | 'a1111' | 'openai_images';

/**
 * Kinds whose model discovery reads real per-model capabilities (vision,
 * tools, context) from the server's own API. For every other kind those are
 * declared by hand, so a `false` there means "not set", not "can't".
 */
export function reportsCapabilities(kind: ConnectionKind): boolean {
  return kind === 'ollama' || kind === 'lmstudio';
}

export interface Connection {
  id: string;
  name: string;
  kind: ConnectionKind;
  baseUrl: string | null;
  secretRef: string | null;
  extraHeaders: Record<string, string>;
  status: 'unknown' | 'ok' | 'error';
  statusMessage: string | null;
  checkedAt: number | null;
  /**
   * Where it can be used (v2 spec §5): 'anywhere' (a cloud API), or a node
   * id for a connection only that machine can reach (Ollama on the PC, say).
   * Absent means 'anywhere'.
   */
  availability?: string;
  /** False keeps its API key on this machine when it syncs. Absent means true. */
  syncSecret?: boolean;
}

export interface ModelInfo {
  id: string;
  connectionId: string;
  modelId: string;
  displayName: string;
  source: 'discovered' | 'manual';
  supportsVision: boolean;
  supportsTools: boolean;
  supportsReasoning: boolean;
  contextWindow: number | null;
  maxOutput: number | null;
  priceInPer1m: number | null;
  priceOutPer1m: number | null;
  priceCachedPer1m: number | null;
  currency: string;
  /**
   * When "Discover models" first found it (ms), shared by every model one run
   * added. Null for a model added by hand or found before this was recorded;
   * absent reads as null.
   */
  firstSeenAt?: number | null;
}

export type FsMode = 'off' | 'read' | 'readwrite';

/**
 * Where a tool comes from, and therefore which policy rules and which
 * approval rules apply to it. Lives here, next to `ToolPolicy`, rather than
 * on either port, because BOTH ports need it: `ToolSpec` (ports/tool-provider)
 * declares it and `Grant` (ports/store) records it, and a grant must match on
 * source as well as name -- a tool merely sharing the shell tool's name must
 * not be able to satisfy, or to mint, a grant meant for the real shell.
 * `'agent'` is a tool run by an external agent (Claude Code) whose execution
 * OtherBench only gates, never performs.
 * `'sandbox'` is the sandboxed `run_command` (spec 2026-10-12-sandbox-design)
 * and `'network'` the `sandbox_network` approval a sandboxed command raises
 * for a host that isn't on its allowlist: new sources rather than flags, so
 * nothing but OtherBench's own sandbox tool can claim to be sandboxed.
 * `'thread'` is OtherBench's own checklist, question and plan tools (spec
 * 2026-10-12-thread-cards-design), allowed by policy and audited.
 * `'subagent'` is the API engine's sub-agent tool (spec
 * 2026-10-12-api-subagents-design).
 * `'browser'` is the model's own browser (spec
 * 2026-10-12-model-browser-design).
 * `'computer'` is the desktop shell's computer use (spec
 * 2026-10-12-computer-use-design).
 * `'media'` is image and video generation through a generation connection
 * (ComfyUI, A1111, an OpenAI-style images API).
 * `'chats'` is sending work to other chats (spec 2026-11-06-chat-to-chat-design).
 * `'note'` is `save_note`, which keeps a note in the project's notes folder (`ToolContext.notesRoot`).
 * `'skill'` is `load_skill`, which gives a skill's instructions to an engine without skills of its own (`ToolContext.skills`).
 * `'addon'` is a tool an add-on gave a guided chat it made (docs/features/guided-chats.md): allowed only in
 * that chat, by the broker's guided rule, and refused everywhere else.
 */
export type ToolSource =
  | 'fs'
  | 'shell'
  | 'mcp'
  | 'agent'
  | 'artifact'
  | 'recall'
  | 'sandbox'
  | 'network'
  | 'thread'
  | 'subagent'
  | 'browser'
  | 'computer'
  | 'media'
  | 'chats'
  | 'note'
  | 'skill'
  | 'addon';

/** How much Claude Code thinks before and while it answers (the Agent SDK's `effort`), lowest first. */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export function isClaudeEffort(value: unknown): value is ClaudeEffort {
  return typeof value === 'string' && (CLAUDE_EFFORTS as readonly string[]).includes(value);
}

/** Where a profile's shell commands run (spec 2026-10-12-sandbox-design): on this machine, or in OtherBench's sandbox. */
export type ShellRuns = 'host' | 'sandbox';

export interface ToolPolicy {
  fs: FsMode;
  shell: boolean;
  mcpServerIds: string[];
  approvalMode: 'always_ask' | 'ask_on_mutate';
  /** Claude Code and Codex profiles: their own web tools allowed. Absent = allowed. Codex has one only on an API key. */
  agentWeb?: boolean;
  /** Claude Code profiles only: MCP tools from the user's Claude config allowed. Absent = allowed. */
  agentMcp?: boolean;
  /**
   * Claude Code: a folder chat also loads the user's own Claude
   * Code settings (~/.claude: their CLAUDE.md, skills, plugins, hooks and MCP
   * servers), about 17K tokens a session for a well-used setup. Absent = off:
   * the folder's own project and local settings only. On another engine it adds
   * their CLAUDE.md alone to the project's rules (project-rules.ts).
   */
  agentUserSettings?: boolean;
  /** Artifacts (Deck #896): the `artifact` tool, for both engines. Absent = on. */
  artifacts?: boolean;
  /** Search past chats (spec 2026-10-09-recall-design): the `recall` tool, for both engines. Absent = on. */
  recall?: boolean;
  /** Send work to other chats (spec 2026-11-06-chat-to-chat-design): the `message_chats` tool, for both engines. Absent = on. */
  chatMessages?: boolean;
  /** Where `run_command` runs when `shell` is on (spec 2026-10-12-sandbox-design). Absent = 'host'. */
  shellRuns?: ShellRuns;
  /**
   * Hosts a sandboxed command may reach without asking, as the sandbox
   * runtime takes them (`pypi.org`, `*.example.com`, optional `:port`).
   * Absent = DEFAULT_SANDBOX_HOSTS. Any other host raises a card.
   */
  sandboxHosts?: string[];
  /** Sub-agents (spec 2026-10-12-api-subagents-design): the `subagent` tool, API profiles only. Absent = off. */
  subagents?: boolean;
  /** The model's own browser (spec 2026-10-12-model-browser-design), for both engines. Absent = off. */
  browser?: boolean;
  /** Websites the browser may never use; each entry also blocks its subdomains. Absent = none. */
  browserBlockedHosts?: string[];
  /** Computer use (spec 2026-10-12-computer-use-design): the `computer` tool, desktop app on Windows only. Absent = off. */
  computer?: boolean;
  /** Image and video generation (the `media` tools), for the API engine. Absent = off. */
  media?: MediaPolicy;
}

/**
 * One generation backend and what to run on it. For ComfyUI `model` is a
 * workflow id (`builtin:sdxl-txt2img`, `builtin:wan22-5b-t2v` or an imported
 * workflow's id; the checkpoint is a workflow binding). For A1111 it is the
 * `sd-models` title, for `openai_images` the model id.
 */
export interface MediaChoice {
  connectionId: string;
  model: string;
  /** ComfyUI only: the model file for the workflow's `checkpoint` binding. Absent = the workflow's own. */
  checkpoint?: string;
}

export interface MediaPolicy {
  image?: MediaChoice;
  video?: MediaChoice;
  /** Show the prompt in the ask and refuse unattended runs. Absent = true. */
  confirmPrompts?: boolean;
  /** Free a local Ollama chat model's GPU memory before a generation on this machine. Absent = true. */
  unloadChatModel?: boolean;
}

/**
 * What a sandboxed command may reach when the profile names no hosts of its own (spec 2026-10-12-sandbox-design):
 * package registries only. GitHub is left off on purpose, since a command could push data out to an account it controls;
 * a profile that wants it names it in its own list, and any other host raises a card.
 */
export const DEFAULT_SANDBOX_HOSTS: readonly string[] = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
];

/** Whether this policy's `run_command` is the sandboxed one: shell on and set to run in the sandbox. */
export function runsShellInSandbox(policy: ToolPolicy): boolean {
  return policy.shell && policy.shellRuns === 'sandbox';
}

/** The hosts a sandboxed command may reach without asking, as a fresh array. */
export function sandboxHostsOf(policy: ToolPolicy): string[] {
  return [...(policy.sandboxHosts ?? DEFAULT_SANDBOX_HOSTS)];
}

export interface ModelParams {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  thinkingBudgetTokens?: number;
}

export interface Profile {
  id: string;
  name: string;
  description: string | null;
  colour: string | null;
  connectionId: string;
  modelId: string;
  systemPrompt: string | null;
  params: ModelParams;
  toolPolicy: ToolPolicy;
  isDefault: boolean;
  archivedAt: number | null;
  /** Whether chats on this profile get global memory (spec 2026-10-08-global-memory-design). Absent means on. */
  useGlobalMemory?: boolean;
  /**
   * Websites this profile's browser may use without a card, in chats, scheduled runs and the chat's sub-agents
   * (`example.com` exactly, or `*.example.com` for its subdomains, not the name itself). Canonical, checked by
   * `parseAllowedSite` (browser-sites.ts). A grant source the broker consults; never a way past the proxy. Absent = none.
   */
  browserAllowedSites?: string[];
  /** Names of library skills this profile's chats aren't offered (skills.ts). Absent = none. */
  skillsOff?: string[];
}

export interface ResolvedProfile extends Profile {
  connection: Connection;
  apiKey: string | null;
  model: ModelInfo | null;
}
