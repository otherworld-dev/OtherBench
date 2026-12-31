import { randomUUID } from 'node:crypto';
import type { ChatHead } from '../types/overview.js';
import type {
  ChatEngine,
  ConnectionTestResult,
  DiscoveredModel,
  EngineEvent,
  EngineRequest,
} from '../ports/chat-engine.js';
import type { Connection } from '../types/config.js';
import type { EngineId } from '../domain/engine-traits.js';
import type { SecretStore } from '../ports/secret-store.js';
import type {
  ApprovalChoice,
  ApprovalOptions,
  ApprovalOutcome,
  LiveCallOutcome,
  LiveCallStatus,
  LiveRunRequest,
  LiveStatusRequest,
  ToolApprovalEvent,
  ToolContext,
  ToolProvider,
  ToolSpec,
} from '../ports/tool-provider.js';
import { runsShellInSandbox, type ToolPolicy } from '../types/config.js';
import type {
  AppSettings,
  Artifact,
  ArtifactRepo,
  ArtifactVersion,
  Attachment,
  AttachmentRepo,
  AuditEntry,
  AuditRepo,
  Chat,
  ChatRepo,
  ConnectionRepo,
  Grant,
  GrantRepo,
  LocationRepo,
  McpServer,
  McpServerRepo,
  MemoryAuthor,
  MessageOrigin,
  MessageOutline,
  MessageRepo,
  ModelRepo,
  NewChat,
  NewApp,
  NewAppFolder,
  AppFolder,
  AppFolderRepo,
  IssueTick,
  IssueTickRepo,
  NewProject,
  NodeRepo,
  PeerRepo,
  ProfileRepo,
  App,
  AppRepo,
  MediaWorkflowRepo,
  Project,
  ProjectMemory,
  ProjectMemoryRepo,
  AppNotes,
  AppNotesRepo,
  AppNotesVersion,
  ProjectMemoryVersion,
  GlobalMemory,
  GlobalMemoryRepo,
  GlobalMemoryVersion,
  ProjectRepo,
  PushSubscriptionRecord,
  PushSubscriptionRepo,
  ChatSend,
  ChatSendPatch,
  ChatSendRepo,
  JobChatStore,
  GuidedChatStore,
  EngineSession,
  EngineSessionStore,
  SetupChange,
  SetupChangeState,
  SetupChangeStore,
  SetupFile,
  ReleaseCommandStore,
  NewChatSend,
  RemoteSession,
  RemoteSessionRepo,
  SettingsRepo,
  Store,
  UsageRecord,
  UsageRepo,
  NewArtifactVersion,
  ArtifactVersionInfo,
  NewSchedule,
  NewScheduleRun,
  Schedule,
  ScheduleAttachment,
  SchedulePatch,
  SchedulePeerChange,
  ScheduleRepo,
  ScheduleRun,
  ScheduleRunPatch,
} from '../ports/store.js';
import type { Peer } from '../types/peer.js';
import type { Location, LocationPath, NodeInfo } from '../types/workspace.js';
import { searchableTexts } from '../domain/commands.js';
import { asksUser, QUESTION_TAIL } from '../domain/overview.js';
import type { GuidedChat } from '../domain/guided.js';
import { releaseCommandHash, type ReleaseCommand, type ReleaseCommandFields } from '../domain/release-commands.js';
import { ChatLockedError, lockedChangeProblem } from '../domain/chat-lock.js';
import { agentStatusOf } from '../domain/chat-status-tool.js';
import { UserAsks } from '../domain/user-asks.js';
import type { AskAnswerResult, AskInput, AskOutcome, AskReply } from '../types/thread.js';
import { toStoredWorkspace } from '../domain/workspace.js';
import { asksInAutoMode, auditGrantedBy, codexAutoGrant, isDeferrableInAutoMode, PermissionBroker, SETUP_UNATTENDED_REASON, UNATTENDED_REASON } from '../domain/permissions.js';
import type { MediaWorkflow } from '../domain/media-workflows.js';
import { compareApps, compareAppFolders } from '../domain/apps.js';
import { parseAppRemotes } from '../domain/app-remotes.js';
import { descendantIds } from '../domain/tree.js';
import { compareProjects } from '../domain/projects.js';
import { MEMORY_VERSIONS_KEPT } from '../domain/memory.js';
import { APP_NOTES_VERSIONS_KEPT } from '../domain/app-notes.js';
import { DEFAULT_SCHEDULE_TIME_LIMIT_MINUTES, SCHEDULE_RUNS_KEPT } from '../domain/schedule.js';
import { ROUTINE_SCHEDULE_PEER_CHANGES, SCHEDULE_PEER_CHANGE_DAYS_KEPT, SCHEDULE_PEER_ROUTINE_KEPT } from '../domain/schedule-peers.js';
import { laterThrough } from '../domain/sync.js';
import { DEFAULT_APP_SETTINGS } from '../domain/settings.js';
import { SandboxError, type Sandbox, type SandboxRunRequest, type SandboxRunResult, type SandboxStatus, type SandboxVersions } from '../ports/sandbox.js';
import { normaliseWindowsPath, toSandboxPath } from '../domain/sandbox-paths.js';
import type { ModelInfo, Profile } from '../types/config.js';
import type { CanonMessage, EngineMeta, MessageStatus, Part, SerializedError, SubagentStatus } from '../types/messages.js';

// ---------------------------------------------------------------------------
// FakeChatEngine
// ---------------------------------------------------------------------------

/**
 * Either a fixed sequence of events (same for every request), or a function
 * that computes the sequence from the request just received -- so a test
 * can make the "model" behave differently per profile/connection/messages.
 */
export type EngineScript = EngineEvent[] | ((req: EngineRequest) => EngineEvent[]);

/**
 * A scriptable `ChatEngine` test double. Every request it receives is
 * appended to `.requests` (in call order, by reference -- so a test can
 * assert on exactly what was sent to "the model", e.g. that an image part
 * was converted to a text placeholder before reaching here) and then
 * replayed against `script` to decide what to yield.
 *
 * Honours `req.signal`: the abort state is checked immediately before each
 * event would be yielded, so an abort between two `.next()` calls stops the
 * stream from yielding anything further (including one already "queued" in
 * the script) -- and a signal that is already aborted before iteration
 * starts yields nothing at all.
 */
export class FakeChatEngine implements ChatEngine {
  readonly requests: EngineRequest[] = [];

  /** Models `listModels` returns; override per-test as needed. */
  models: DiscoveredModel[] = [];

  /** Result `testConnection` returns; override per-test as needed. */
  connectionTestResult: ConnectionTestResult = { ok: true, message: 'ok', latencyMs: 0 };

  /** Set per test to stand in for the engine's `sendToReply`; unset, the fake doesn't take notes. */
  sendToReply?: ChatEngine['sendToReply'];
  /** Set per test to stand in for the engine's `withdrawNote`. */
  withdrawNote?: ChatEngine['withdrawNote'];
  /** Set per test to stand in for the engine's `knowsNote`. */
  knowsNote?: ChatEngine['knowsNote'];

  constructor(private readonly script: EngineScript) {}

  async *stream(req: EngineRequest): AsyncIterable<EngineEvent> {
    this.requests.push(req);
    const events = typeof this.script === 'function' ? this.script(req) : this.script;
    for (const event of events) {
      if (req.signal.aborted) return;
      yield event;
    }
  }

  async listModels(_conn: Connection, _apiKey: string | null): Promise<DiscoveredModel[]> {
    return this.models;
  }

  async testConnection(_conn: Connection, _apiKey: string | null): Promise<ConnectionTestResult> {
    return this.connectionTestResult;
  }
}

// ---------------------------------------------------------------------------
// FakeSecretStore
// ---------------------------------------------------------------------------

/** A `SecretStore` test double backed by a plain `Map`. No encryption, no I/O. */
export class FakeSecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  async get(ref: string): Promise<string | null> {
    return this.secrets.get(ref) ?? null;
  }

  async set(ref: string, value: string): Promise<void> {
    this.secrets.set(ref, value);
  }

  async delete(ref: string): Promise<void> {
    this.secrets.delete(ref);
  }
}

// ---------------------------------------------------------------------------
// FakeSandbox
// ---------------------------------------------------------------------------

export interface FakeSandboxOptions {
  /** Start ready, as if set up. Default: not set up, like a fresh machine. */
  ready?: boolean;
  /** This machine's name, for the "isn't set up on <machine>" refusal. */
  machine?: () => string;
  /** Hosts every run asks about (through `req.askHost`) before it finishes. */
  askHosts?: { host: string; port?: number }[];
  /** Changes to the result a run returns. */
  result?: (req: SandboxRunRequest) => Partial<SandboxRunResult>;
}

export const FAKE_SANDBOX_VERSIONS: SandboxVersions = { distro: 'Fake Linux 1.0', runtime: '0.0.79', node: 'v24.21.0' };

/** Where a fake run starts: the workspace's sandbox path, or with no folders (fs 'off') the chat's home. */
function fakeSandboxCwd(req: SandboxRunRequest): string {
  const root = req.workspaceRoot;
  if (req.fs === 'off' || root === null) return `/home/otherbench/chats/${req.chatId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  try {
    return toSandboxPath(normaliseWindowsPath(root));
  } catch {
    return root;
  }
}

/**
 * A `Sandbox` test double, and the e2e server's (OTHERBENCH_SANDBOX=fake): records
 * every request, runs nothing, and answers like a sandbox that worked.
 */
export class FakeSandbox implements Sandbox {
  readonly requests: SandboxRunRequest[] = [];
  readonly released: string[] = [];
  readonly asked: { host: string; port: number | undefined; allowed: boolean }[] = [];
  setupCalls = 0;
  closed = false;
  private state: 'not_set_up' | 'ready';
  private packages: string[] = [];
  private readonly machine: () => string;

  constructor(private readonly options: FakeSandboxOptions = {}) {
    this.state = options.ready === true ? 'ready' : 'not_set_up';
    this.machine = options.machine ?? (() => 'This machine');
  }

  async status(): Promise<SandboxStatus> {
    const base = { packages: [...this.packages], machine: this.machine() };
    return this.state === 'ready' ? { state: 'ready', versions: { ...FAKE_SANDBOX_VERSIONS }, ...base } : { state: 'not_set_up', ...base };
  }

  async setup(): Promise<void> {
    this.setupCalls += 1;
    this.state = 'ready';
  }

  async remove(): Promise<void> {
    this.state = 'not_set_up';
  }

  async setPackages(packages: string[]): Promise<void> {
    this.packages = [...packages];
  }

  async run(req: SandboxRunRequest): Promise<SandboxRunResult> {
    this.requests.push(req);
    if (this.state !== 'ready') throw new SandboxError('not_set_up', `The sandbox isn't set up on ${this.machine()}.`);
    for (const { host, port } of this.options.askHosts ?? []) {
      const allowed = await req.askHost(host, port);
      this.asked.push({ host, port, allowed });
    }
    return {
      command: req.command,
      exitCode: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      timeoutMsUsed: req.timeoutMs,
      output: `fake sandbox ran: ${req.command}\n`,
      sandbox: true,
      cwd: fakeSandboxCwd(req),
      ...this.options.result?.(req),
    };
  }

  async release(chatId: string): Promise<void> {
    this.released.push(chatId);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// FakeToolProvider
// ---------------------------------------------------------------------------

function stubTool(name: string, risk: ToolSpec['risk'], source: ToolSpec['source']): ToolSpec {
  return {
    name,
    description: `${name} (fake)`,
    parameters: { type: 'object', properties: {} },
    risk,
    source,
    execute: async () => ({ ok: true }),
  };
}

/** An MCP server the fake should expose, in the same shape the shared contract describes. */
export interface FakeMcpServer {
  id: string;
  name: string;
  tools: { name: string; readOnly?: boolean }[];
}

export interface FakeToolProviderOptions {
  /** Built-in (fs/shell) tools. Defaults to one read fs tool, one mutate fs tool, the host shell tool and the sandboxed one. */
  tools?: ToolSpec[];
  /** MCP servers whose tools are offered when the policy enables their id. */
  mcpServers?: FakeMcpServer[];
  /** The store its `PermissionBroker` reads grants from and writes them to. Defaults to a private `InMemoryStore`. */
  store?: Store;
}

/**
 * A `ToolProvider` test double. It deliberately does NOT re-implement the
 * permission rules: every decision is made by a real `PermissionBroker` over a
 * private `InMemoryStore`, exactly as `OtherBenchToolProvider` does, so the fake
 * cannot drift from the real policy / grant / auto-approve / ask semantics.
 * What it does mirror (and what the shared contract in
 * tool-provider-contract.ts pins) is the provider's own orchestration: policy-
 * filtered listing, `mcp__<server>__<tool>` namespacing with `_2`, `_3`...
 * de-duplication, the gate that turns a denial into a tool-error result, and the
 * approval request -> `resolveApproval` / abort -> resolved lifecycle (including
 * Claude Code auto mode's `deferAsk`). Tool bodies are stubs that return
 * `{ ok: true }` (MCP stubs return a text content array); nothing touches disk.
 */
/** What OtherBenchToolProvider returns when a turn ends before a call is authorised. */
const FAKE_CANCELLED = {
  ok: false as const,
  code: 'cancelled' as const,
  reason: 'The turn was stopped before this tool call was approved, so it did not run. Nobody denied it.',
};

/** What OtherBenchToolProvider returns when an unattended run's call would need a card. */
const FAKE_UNATTENDED = { ok: false as const, code: 'approval_unavailable' as const, reason: UNATTENDED_REASON };

export class FakeToolProvider implements ToolProvider {
  readonly refreshed: string[] = [];
  readonly denials: { toolName: string; reason: string }[] = [];
  shutdownCalls = 0;
  private readonly listeners = new Set<(event: ToolApprovalEvent) => void>();
  private readonly waiters = new Map<string, (choice: ApprovalChoice) => void>();
  private readonly broker: PermissionBroker;
  private readonly tools: ToolSpec[];
  private readonly mcpServers: FakeMcpServer[];
  /** The real ask bookkeeping, so the fake behaves exactly as OtherBenchToolProvider does. */
  private readonly asks = new UserAsks((event) => this.notify(event));

  constructor(options: FakeToolProviderOptions = {}) {
    this.broker = new PermissionBroker(options.store ?? new InMemoryStore());
    this.tools = options.tools ?? [
      stubTool('read_file', 'read', 'fs'),
      stubTool('write_file', 'mutate', 'fs'),
      stubTool('run_command', 'execute', 'shell'),
      stubTool('run_command', 'execute', 'sandbox'),
    ];
    this.mcpServers = options.mcpServers ?? [];
  }

  async listTools(policy: ToolPolicy): Promise<ToolSpec[]> {
    const raw: ToolSpec[] = [];
    if (policy.fs === 'readwrite') raw.push(...this.tools.filter((t) => t.source === 'fs'));
    else if (policy.fs === 'read') raw.push(...this.tools.filter((t) => t.source === 'fs' && t.risk === 'read'));
    if (policy.fs === 'readwrite') raw.push(...this.tools.filter((t) => t.source === 'note'));
    // One run_command, never both: the sandboxed one when the shell runs there.
    if (policy.shell) raw.push(...this.tools.filter((t) => t.source === (runsShellInSandbox(policy) ? 'sandbox' : 'shell')));
    if (policy.artifacts !== false) raw.push(...this.tools.filter((t) => t.source === 'artifact'));
    if (policy.recall !== false) raw.push(...this.tools.filter((t) => t.source === 'recall'));
    raw.push(...this.tools.filter((t) => t.source === 'thread' || t.source === 'skill'));
    if (policy.subagents === true) raw.push(...this.tools.filter((t) => t.source === 'subagent'));
    for (const id of policy.mcpServerIds) {
      const server = this.mcpServers.find((s) => s.id === id);
      if (!server) continue;
      for (const tool of server.tools) {
        raw.push({
          name: `mcp__${server.name}__${tool.name}`,
          description: tool.name,
          parameters: { type: 'object', properties: {} },
          risk: tool.readOnly === true ? 'read' : 'mutate',
          source: 'mcp',
          serverId: server.id,
          execute: async () => [{ type: 'text', text: 'ok' }],
        });
      }
    }
    const seen = new Map<string, number>();
    const unique = raw.map((spec) => {
      const prior = seen.get(spec.name) ?? 0;
      seen.set(spec.name, prior + 1);
      return prior === 0 ? spec : { ...spec, name: `${spec.name}_${prior + 1}` };
    });
    return unique.map((spec) => this.gate(spec, policy));
  }

  gateGuidedTools(tools: ToolSpec[], policy: ToolPolicy): ToolSpec[] {
    return tools.map((spec) => this.gate(spec, policy));
  }

  async refreshMcp(serverId: string): Promise<void> {
    this.refreshed.push(serverId);
  }

  async shutdown(): Promise<void> {
    this.shutdownCalls += 1;
  }

  onApprovalEvent(cb: (event: ToolApprovalEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  resolveApproval(requestId: string, choice: ApprovalChoice): boolean {
    const settle = this.waiters.get(requestId);
    if (!settle) return false;
    settle(choice);
    return true;
  }

  async requestApproval(tool: ToolSpec, args: unknown, policy: ToolPolicy, ctx: ToolContext, opts: ApprovalOptions = {}): Promise<ApprovalOutcome> {
    const decision = this.broker.decide(tool, args, policy, ctx);
    if (decision.kind === 'ask' && opts.deferAsk === true && !asksInAutoMode(decision.request) && (ctx.unattended !== true || ctx.unattendedAuto === true)) {
      this.broker.discard(decision.request.id);
      return isDeferrableInAutoMode(tool, args) ? { deferred: true } : { allowed: true, grantedBy: 'auto' };
    }
    const auth = this.byCodexAuto(decision, ctx) ?? (await this.settle(decision, ctx));
    return auth.ok ? { allowed: true, grantedBy: auth.grantedBy } : { allowed: false, reason: auth.reason };
  }

  recordAgentDenial(_ctx: ToolContext, toolName: string, _args: unknown, reason: string): void {
    this.denials.push({ toolName, reason });
  }

  askUser(ctx: ToolContext, input: AskInput): Promise<AskOutcome> {
    return this.asks.ask(ctx, input);
  }

  answerAsk(askId: string, reply: AskReply): AskAnswerResult {
    return this.asks.answer(askId, reply);
  }

  /** The fake runs no live calls (spec 2026-10-12-live-artifacts): every call is unavailable. */
  liveStatus(req: LiveStatusRequest): LiveCallStatus[] {
    return req.calls.map(({ call }): LiveCallStatus => ({ callId: call.id, tool: call.tool, serverName: '', toolName: '', description: '', state: 'unavailable', reason: 'The fake tool provider runs no live calls.' }));
  }

  allowLive(req: LiveStatusRequest): LiveCallStatus[] {
    return this.liveStatus(req);
  }

  revokeLive(): number {
    return 0;
  }

  async runLiveCall(_req: LiveRunRequest): Promise<LiveCallOutcome> {
    return { ok: false, code: 'not_available', message: 'The fake tool provider runs no live calls.' };
  }

  private gate(tool: ToolSpec, policy: ToolPolicy): ToolSpec {
    return {
      ...tool,
      execute: async (args: unknown, ctx: ToolContext): Promise<unknown> => {
        // Mirrors OtherBenchToolProvider: a call that arrives after its turn ended
        // never runs, even when a grant or policy would allow it.
        const decision = ctx.signal.aborted ? null : this.broker.decide(tool, args, policy, ctx);
        const auth = decision === null ? FAKE_CANCELLED : (this.byCodexAuto(decision, ctx) ?? (await this.settle(decision, ctx)));
        if (!auth.ok) return { error: true, code: auth.code, message: auth.reason };
        return tool.execute(args, ctx);
      },
    };
  }

  private byCodexAuto(decision: ReturnType<PermissionBroker['decide']>, ctx: ToolContext): { ok: true; grantedBy: string } | null {
    const grantedBy = decision.kind === 'ask' ? codexAutoGrant(decision.request, ctx) : null;
    if (decision.kind !== 'ask' || grantedBy === null) return null;
    this.broker.discard(decision.request.id);
    return { ok: true, grantedBy };
  }

  private async settle(
    decision: ReturnType<PermissionBroker['decide']>,
    ctx: ToolContext
  ): Promise<{ ok: true; grantedBy: string } | { ok: false; code: 'permission_denied' | 'approval_denied' | 'cancelled' | 'approval_unavailable'; reason: string }> {
    if (decision.kind === 'deny') return { ok: false, code: 'permission_denied', reason: decision.reason };
    if (decision.kind === 'allow') return { ok: true, grantedBy: auditGrantedBy(decision) };

    const { request } = decision;
    // The turn already ended: nobody can answer, so drop the request and raise no card.
    if (ctx.signal.aborted) {
      this.broker.discard(request.id);
      return FAKE_CANCELLED;
    }
    // Nobody can answer this run's cards: drop the request, raise none.
    if (ctx.unattended === true) {
      this.broker.discard(request.id);
      return request.onceOnly === true ? { ...FAKE_UNATTENDED, reason: SETUP_UNATTENDED_REASON } : FAKE_UNATTENDED;
    }
    // Waiter registered BEFORE notifying so a listener may answer synchronously.
    const pending = new Promise<{ choice: ApprovalChoice; cancelled: boolean }>((resolve) => {
      let done = false;
      const settleChoice = (answer: ApprovalChoice, cancelled = false): void => {
        if (done) return;
        done = true;
        const choice: ApprovalChoice = request.onceOnly === true && answer.choice !== 'deny' ? { choice: 'once' } : answer;
        ctx.signal.removeEventListener('abort', onAbort);
        this.waiters.delete(request.id);
        this.broker.resolve(request.id, choice);
        resolve({ choice, cancelled });
      };
      const onAbort = (): void => settleChoice({ choice: 'deny' }, true);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(request.id, (choice: ApprovalChoice) => settleChoice(choice));
    });
    this.notify({ type: 'request', request });
    const { choice, cancelled } = await pending;
    this.notify({ type: 'resolved', requestId: request.id, messageId: request.messageId, choice: choice.choice });
    if (cancelled) return FAKE_CANCELLED;
    if (choice.choice === 'deny') return { ok: false, code: 'approval_denied', reason: 'The user denied this tool call.' };
    return { ok: true, grantedBy: `ask:${choice.choice}` };
  }

  private notify(event: ToolApprovalEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(event);
      } catch {
        /* a listener throwing must not break the gate */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// InMemoryStore
// ---------------------------------------------------------------------------
//
// Behavioural policy shared by every repo below, chosen so it is equally
// natural for a real SQL adapter (Task 9) to replicate -- the point of the
// shared contract suite in store-contract.ts is that this fake and the real
// adapter are held to the identical suite, so drift here would be drift
// there too:
//
//   - create(): throws on a duplicate id (mirrors a PRIMARY KEY / UNIQUE
//     constraint violation on INSERT).
//   - get() / list() / children() / roots(): return null / [] for an
//     unknown id rather than throwing (mirrors a SELECT that simply
//     matches zero rows).
//   - update() / updateParts() / updateStatus(): throw if the id doesn't
//     exist (mirrors checking the affected-row count after an UPDATE and
//     raising if it was zero -- the return type is a non-nullable entity,
//     so silently no-op-ing would have nothing valid to return).
//   - delete(): a no-op if the id doesn't exist (mirrors a DELETE ... WHERE
///    id = ? that simply affects zero rows; idempotent by construction).
//   - pathToRoot(): returns [] for an unknown id (mirrors a recursive CTE
//     whose anchor member matches no rows).

/** Generic in-memory CRUD storage shared by the simple (non-tree) repos below. */
class InMemoryCrudRepo<T extends { id: string }> {
  private readonly rows = new Map<string, T>();

  create(item: T): T {
    if (this.rows.has(item.id)) {
      throw new Error(`Duplicate id: ${item.id}`);
    }
    this.rows.set(item.id, structuredClone(item));
    return structuredClone(item);
  }

  get(id: string): T | null {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }

  list(): T[] {
    return [...this.rows.values()].map((row) => structuredClone(row));
  }

  update(id: string, patch: Partial<Omit<T, 'id'>>): T {
    const current = this.rows.get(id);
    if (!current) {
      throw new Error(`Not found: ${id}`);
    }
    const updated = { ...current, ...patch };
    this.rows.set(id, structuredClone(updated));
    return structuredClone(updated);
  }

  delete(id: string): void {
    this.rows.delete(id);
  }
}

class InMemoryConnectionRepo implements ConnectionRepo {
  private readonly repo = new InMemoryCrudRepo<Connection>();
  create(c: Connection): Connection {
    return this.repo.create(c);
  }
  get(id: string): Connection | null {
    return this.repo.get(id);
  }
  list(): Connection[] {
    return this.repo.list();
  }
  update(id: string, patch: Partial<Omit<Connection, 'id'>>): Connection {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

class InMemoryModelRepo implements ModelRepo {
  private readonly repo = new InMemoryCrudRepo<ModelInfo>();
  create(m: ModelInfo): ModelInfo {
    return this.repo.create(m);
  }
  get(id: string): ModelInfo | null {
    return this.repo.get(id);
  }
  list(connectionId?: string): ModelInfo[] {
    const all = this.repo.list();
    return connectionId ? all.filter((m) => m.connectionId === connectionId) : all;
  }
  update(id: string, patch: Partial<Omit<ModelInfo, 'id'>>): ModelInfo {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

class InMemoryProfileRepo implements ProfileRepo {
  private readonly repo = new InMemoryCrudRepo<Profile>();
  constructor(
    private readonly projects: ProjectRepo,
    private readonly apps: AppRepo,
    private readonly onDelete: (profileId: string) => void = () => {}
  ) {}
  create(p: Profile): Profile {
    return this.repo.create({ ...p, useGlobalMemory: p.useGlobalMemory ?? true, browserAllowedSites: p.browserAllowedSites ?? [], skillsOff: p.skillsOff ?? [] });
  }
  get(id: string): Profile | null {
    return this.repo.get(id);
  }
  list(): Profile[] {
    return this.repo.list();
  }
  update(id: string, patch: Partial<Omit<Profile, 'id'>>): Profile {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    // Mirrors project.default_profile_id's ON DELETE SET NULL (migration 007).
    for (const project of this.projects.list()) {
      if (project.defaultProfileId === id) this.projects.update(project.id, { defaultProfileId: null });
    }
    // Mirrors app.default_profile_id's ON DELETE SET NULL (migration 029).
    for (const app of this.apps.list()) {
      if (app.defaultProfileId === id) this.apps.update(app.id, { defaultProfileId: null });
    }
    this.repo.delete(id);
    this.onDelete(id);
  }
}

class InMemoryNodeRepo implements NodeRepo {
  private node: NodeInfo;
  constructor(id: string) {
    this.node = { id, name: 'This machine' };
  }
  self(): NodeInfo {
    return { ...this.node };
  }
  rename(name: string): NodeInfo {
    this.node = { ...this.node, name };
    return { ...this.node };
  }
}

class InMemoryLocationRepo implements LocationRepo {
  private readonly repo = new InMemoryCrudRepo<Location>();
  private pathRows: LocationPath[] = [];
  constructor(private readonly onDelete: (locationId: string) => void) {}
  list(): Location[] {
    return this.repo.list().sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  }
  get(id: string): Location | null {
    return this.repo.get(id);
  }
  create(l: Location): Location {
    return this.repo.create(l);
  }
  update(id: string, patch: { name?: string; chatPrefix?: string | null }): Location {
    const { chatPrefix, ...rest } = patch;
    const updated = this.repo.update(id, rest);
    if (chatPrefix === undefined) return updated;
    const { chatPrefix: _old, ...without } = updated;
    void _old;
    const next: Location = chatPrefix === null ? without : { ...without, chatPrefix };
    this.repo.delete(id);
    return this.repo.create(next);
  }
  delete(id: string): void {
    this.repo.delete(id);
    this.pathRows = this.pathRows.filter((p) => p.locationId !== id);
    this.onDelete(id);
  }
  allPaths(): LocationPath[] {
    return this.pathRows.map((p) => ({ ...p }));
  }
  paths(locationId: string): LocationPath[] {
    return this.pathRows.filter((p) => p.locationId === locationId).map((p) => ({ ...p }));
  }
  pathsForNode(nodeId: string): LocationPath[] {
    return this.pathRows.filter((p) => p.nodeId === nodeId).map((p) => ({ ...p }));
  }
  /** Nothing syncs into the in-memory store, so every path in it was set here. */
  pathsSetHere(nodeId: string): LocationPath[] {
    return this.pathsForNode(nodeId);
  }
  setPath(p: LocationPath): LocationPath {
    if (!this.repo.get(p.locationId)) throw new Error(`location: not found: ${p.locationId}`);
    this.pathRows = [...this.pathRows.filter((r) => !(r.locationId === p.locationId && r.nodeId === p.nodeId)), { ...p }];
    return { ...p };
  }
  deletePath(locationId: string, nodeId: string): void {
    this.pathRows = this.pathRows.filter((r) => !(r.locationId === locationId && r.nodeId === nodeId));
  }
}

class InMemoryPeerRepo implements PeerRepo {
  private readonly byId = new Map<string, Peer>();
  list(): Peer[] {
    return [...this.byId.values()].sort((a, b) => a.pairedAt - b.pairedAt || (a.nodeId < b.nodeId ? -1 : 1)).map((p) => structuredClone(p));
  }
  get(nodeId: string): Peer | null {
    const p = this.byId.get(nodeId);
    return p ? structuredClone(p) : null;
  }
  getByFingerprint(fingerprint: string): Peer | null {
    const p = [...this.byId.values()].find((x) => x.fingerprint === fingerprint);
    return p ? structuredClone(p) : null;
  }
  create(p: Peer): Peer {
    if (this.byId.has(p.nodeId)) throw new Error(`peer: duplicate node id: ${p.nodeId}`);
    if (this.getByFingerprint(p.fingerprint)) throw new Error(`peer: duplicate fingerprint: ${p.fingerprint}`);
    this.byId.set(p.nodeId, structuredClone(p));
    return structuredClone(p);
  }
  update(nodeId: string, patch: Partial<Omit<Peer, 'nodeId'>>): Peer {
    const current = this.byId.get(nodeId);
    if (!current) throw new Error(`peer: not found: ${nodeId}`);
    const next = { ...current, ...structuredClone(patch), nodeId };
    this.byId.set(nodeId, next);
    return structuredClone(next);
  }
  delete(nodeId: string): void {
    this.byId.delete(nodeId);
  }
}

class InMemoryChatRepo implements ChatRepo {
  private readonly repo = new InMemoryCrudRepo<Chat>();
  constructor(
    private readonly selfNodeId: string,
    private readonly onDelete: (chatId: string) => void = () => {}
  ) {}
  /** A deleted location takes its chats' folders with it (the SQL schema's ON DELETE SET NULL). */
  clearLocation(locationId: string): void {
    for (const chat of this.repo.list()) {
      if (chat.workspace?.kind === 'location' && chat.workspace.locationId === locationId) this.repo.update(chat.id, { workspace: null });
    }
  }
  create(c: NewChat): Chat {
    const now = Date.now();
    const fields = toStoredWorkspace(c, this.selfNodeId);
    const full: Chat = {
      ...fields,
      workspace: fields.workspace ?? null,
      runsOn: c.runsOn ?? this.selfNodeId,
      autoMode: c.autoMode ?? false,
      planMode: c.planMode ?? false,
      claudeAccount: c.claudeAccount ?? null,
      accountAutoSwitch: c.accountAutoSwitch ?? false,
      contextTokens: c.contextTokens ?? null,
      handoverAskAt: c.handoverAskAt ?? null,
      handoverSuggest: c.handoverSuggest ?? true,
      projectId: c.projectId ?? null,
      appId: c.appId ?? null,
      memoryCursor: c.memoryCursor ?? null,
      memoryExcluded: c.memoryExcluded ?? false,
      notes: c.notes ?? null,
      projectPinned: c.projectPinned ?? false,
      unread: c.unread ?? false,
      globalMemoryCursor: c.globalMemoryCursor ?? null,
      sortOrder: c.sortOrder ?? c.createdAt ?? now,
      locked: c.locked ?? null,
      createdAt: c.createdAt ?? now,
      updatedAt: c.updatedAt ?? now,
    };
    return this.repo.create(full);
  }
  get(id: string): Chat | null {
    return this.repo.get(id);
  }
  list(): Chat[] {
    return this.repo.list();
  }
  update(id: string, patch: Partial<Omit<Chat, 'id'>>): Chat {
    // A chat that changes project starts over in the new project's memory (ChatRepo.update's doc).
    const current = this.repo.get(id);
    const stored = toStoredWorkspace(patch, this.selfNodeId) as Partial<Omit<Chat, 'id'>>;
    if (current !== null) {
      // As SqliteChatRepo: a locked chat takes no change that would move or widen it, and its lock never changes.
      const problem = lockedChangeProblem(current, stored);
      if (problem !== null) throw new ChatLockedError(problem);
      stored.locked = current.locked ?? null;
    }
    const moved = current !== null && stored.projectId !== undefined && stored.projectId !== current.projectId;
    return this.repo.update(id, moved ? { ...stored, memoryCursor: null, projectPinned: stored.projectPinned ?? false } : stored);
  }
  delete(id: string): void {
    this.repo.delete(id);
    this.onDelete(id);
  }
}

class InMemoryProjectRepo implements ProjectRepo {
  private readonly repo = new InMemoryCrudRepo<Project>();
  constructor(
    private readonly chats: ChatRepo,
    private readonly onDelete: (projectId: string) => void,
    private readonly selfNodeId: string
  ) {}
  create(p: NewProject): Project {
    const now = Date.now();
    const fields = toStoredWorkspace(p, this.selfNodeId);
    return this.repo.create({
      ...fields,
      workspace: fields.workspace ?? null,
      description: p.description ?? '',
      instructions: p.instructions ?? '',
      parentId: p.parentId ?? null,
      sortOrder: p.sortOrder ?? 0,
      createdAt: p.createdAt ?? now,
      updatedAt: p.updatedAt ?? now,
    });
  }
  /** A deleted location takes its projects' folders with it, as for chats. */
  clearLocation(locationId: string): void {
    for (const p of this.repo.list()) {
      if (p.workspace?.kind === 'location' && p.workspace.locationId === locationId) this.repo.update(p.id, { workspace: null });
    }
  }
  get(id: string): Project | null {
    return this.repo.get(id);
  }
  list(): Project[] {
    return this.repo.list().sort(compareProjects);
  }
  update(id: string, patch: Partial<Omit<Project, 'id'>>): Project {
    return this.repo.update(id, toStoredWorkspace(patch, this.selfNodeId));
  }
  delete(id: string): void {
    // Mirrors chat.project_id's ON DELETE SET NULL (migration 007); the chat
    // repo's update also resets each chat's memory cursor.
    for (const chat of this.chats.list()) {
      if (chat.projectId === id) this.chats.update(chat.id, { projectId: null });
    }
    // Mirrors project_memory's and project_memory_version's ON DELETE CASCADE (migration 008).
    this.onDelete(id);
    // Its sub-projects become top level, as SqliteProjectRepo.delete does (parent_id has no foreign key).
    for (const p of this.repo.list()) {
      if (p.parentId === id) this.repo.update(p.id, { parentId: null });
    }
    this.repo.delete(id);
  }
}

class InMemoryIssueTickRepo implements IssueTickRepo {
  private readonly ticks = new Map<string, IssueTick>();
  list(): IssueTick[] {
    return [...this.ticks.values()].map((t) => ({ ...t }));
  }
  set(appId: string, number: number, through: string): IssueTick {
    const key = `${appId}#${number}`;
    const current = this.ticks.get(key);
    if (current && laterThrough(current.through, through) === current.through) return { ...current };
    const tick = { appId, number, through, updatedAt: Date.now() };
    this.ticks.set(key, tick);
    return { ...tick };
  }
  deleteForApp(appId: string): void {
    for (const [key, t] of this.ticks) if (t.appId === appId) this.ticks.delete(key);
  }
}

class InMemoryRemoteSessionRepo implements RemoteSessionRepo {
  private readonly rows = new Map<string, RemoteSession>();
  /** Runs after a row is deleted, as SQLite's ON DELETE CASCADE does for push subscriptions. */
  onDelete: (id: string) => void = () => {};
  insert(session: RemoteSession): void {
    // Like the table's PRIMARY KEY and its UNIQUE token_hash: a second row with either is refused.
    if (this.rows.has(session.id)) throw new Error(`Duplicate id: ${session.id}`);
    for (const s of this.rows.values()) if (s.tokenHash === session.tokenHash) throw new Error('UNIQUE constraint failed: remote_session.token_hash');
    this.rows.set(session.id, { ...session });
  }
  byTokenHash(tokenHash: string): RemoteSession | null {
    for (const s of this.rows.values()) if (s.tokenHash === tokenHash) return { ...s };
    return null;
  }
  get(id: string): RemoteSession | null {
    const s = this.rows.get(id);
    return s ? { ...s } : null;
  }
  list(): RemoteSession[] {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt).map((s) => ({ ...s }));
  }
  count(): number {
    return this.rows.size;
  }
  touch(id: string, lastSeenAt: number): void {
    const s = this.rows.get(id);
    if (s) s.lastSeenAt = lastSeenAt;
  }
  delete(id: string): boolean {
    const had = this.rows.delete(id);
    if (had) this.onDelete(id);
    return had;
  }
}

class InMemoryPushSubscriptionRepo implements PushSubscriptionRepo {
  private readonly rows = new Map<string, PushSubscriptionRecord>();
  constructor(private readonly sessionExists: (id: string) => boolean) {}
  put(sub: PushSubscriptionRecord): void {
    // Like the table's foreign key: a subscription needs a live session.
    if (!this.sessionExists(sub.sessionId)) throw new Error('FOREIGN KEY constraint failed');
    for (const [id, row] of this.rows) if (row.endpoint === sub.endpoint && id !== sub.sessionId) this.rows.delete(id);
    // A session's second subscription replaces the first but keeps when it first subscribed, as SQLite's upsert does.
    const createdAt = this.rows.get(sub.sessionId)?.createdAt ?? sub.createdAt;
    // Re-set rather than updated in place, but an existing key keeps its place in the map: `list` breaks ties by it.
    this.rows.set(sub.sessionId, { ...sub, createdAt, prefs: { ...sub.prefs } });
  }
  bySession(sessionId: string): PushSubscriptionRecord | null {
    const row = this.rows.get(sessionId);
    return row ? { ...row, prefs: { ...row.prefs } } : null;
  }
  list(): PushSubscriptionRecord[] {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt).map((row) => ({ ...row, prefs: { ...row.prefs } }));
  }
  deleteBySession(sessionId: string): boolean {
    return this.rows.delete(sessionId);
  }
  deleteByEndpoint(endpoint: string): boolean {
    for (const [id, row] of this.rows) {
      if (row.endpoint === endpoint) {
        this.rows.delete(id);
        return true;
      }
    }
    return false;
  }
}

/** Job chats (migration 051), in memory. */
class InMemoryReleaseCommandStore implements ReleaseCommandStore {
  private readonly rows = new Map<string, ReleaseCommand>();
  list(appId?: string): ReleaseCommand[] {
    return [...this.rows.values()].filter((r) => appId === undefined || r.appId === appId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map((r) => structuredClone(r));
  }
  get(id: string): ReleaseCommand | null {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }
  create(id: string, f: ReleaseCommandFields): ReleaseCommand {
    const at = Date.now();
    this.rows.set(id, { id, ...f, optional: f.optional === true, avd: f.avd ?? '', approvedHash: null, approvedAt: null, createdAt: at, updatedAt: at });
    return this.get(id)!;
  }
  update(id: string, f: Partial<Omit<ReleaseCommandFields, 'appId'>>): ReleaseCommand {
    const cur = this.rows.get(id);
    if (!cur) throw new Error(`There is no release command "${id}".`);
    const next = { ...cur, ...f, updatedAt: Date.now() };
    const keep = cur.approvedHash !== null && cur.approvedHash === releaseCommandHash(next);
    this.rows.set(id, { ...next, approvedHash: keep ? cur.approvedHash : null, approvedAt: keep ? cur.approvedAt : null });
    return this.get(id)!;
  }
  approve(id: string, hash: string): ReleaseCommand | null {
    const cur = this.rows.get(id);
    if (!cur || hash !== releaseCommandHash(cur)) return null;
    this.rows.set(id, { ...cur, approvedHash: hash, approvedAt: Date.now() });
    return this.get(id);
  }
  delete(id: string): void {
    this.rows.delete(id);
  }
  deleteForApp(appId: string): void {
    for (const r of [...this.rows.values()]) if (r.appId === appId) this.rows.delete(r.id);
  }
}

class InMemoryGuidedChatStore implements GuidedChatStore {
  private readonly rows = new Map<string, GuidedChat>();
  add(row: Omit<GuidedChat, 'endedReason' | 'createdAt' | 'unattended'> & { createdAt?: number; unattended?: boolean }): void {
    this.rows.set(row.chatId, structuredClone({ ...row, unattended: row.unattended === true, createdAt: row.createdAt ?? Date.now(), endedReason: null }));
  }
  get(chatId: string): GuidedChat | null {
    const row = this.rows.get(chatId);
    return row ? structuredClone(row) : null;
  }
  listForAddon(addonId: string): GuidedChat[] {
    return [...this.rows.values()].filter((r) => r.addonId === addonId).sort((a, b) => a.createdAt - b.createdAt).map((r) => structuredClone(r));
  }
  end(chatId: string, reason: string): void {
    const row = this.rows.get(chatId);
    if (row && row.endedReason === null) row.endedReason = reason;
  }
}

class InMemoryJobChatStore implements JobChatStore {
  private readonly rows = new Map<string, { folder: string; appContext: boolean }>();
  add(chatId: string, folder: string, options: { appContext?: boolean } = {}): void {
    this.rows.set(chatId, { folder, appContext: options.appContext === true });
  }
  folderFor(chatId: string): string | null {
    return this.rows.get(chatId)?.folder ?? null;
  }
  appContextFor(chatId: string): boolean {
    return this.rows.get(chatId)?.appContext ?? false;
  }
  remove(chatId: string): void {
    this.rows.delete(chatId);
  }
}

class InMemoryEngineSessionStore implements EngineSessionStore {
  private readonly rows = new Map<string, EngineSession>();
  constructor(private readonly chatExists: (chatId: string) => boolean) {}
  private key(engine: EngineId, sessionId: string): string {
    return JSON.stringify([engine, sessionId]);
  }
  get(engine: EngineId, sessionId: string): EngineSession | null {
    const row = this.rows.get(this.key(engine, sessionId));
    return row ? structuredClone(row) : null;
  }
  hold({ chatId, engine, sessionId, messageId, caughtUp }: { chatId: string; engine: EngineId; sessionId: string; messageId: string; caughtUp?: boolean }): void {
    const key = this.key(engine, sessionId);
    let row = this.rows.get(key);
    if (!row) {
      // Like the table's foreign key: a session needs its chat.
      if (!this.chatExists(chatId)) throw new Error('FOREIGN KEY constraint failed');
      row = { chatId, engine, sessionId, messageIds: [], unsafe: false, caughtUp: false };
      this.rows.set(key, row);
    }
    if (caughtUp) row.caughtUp = true;
    if (row.messageIds.at(-1) !== messageId) row.messageIds.push(messageId);
  }
  markUnsafe(engine: EngineId, sessionId: string): void {
    const row = this.rows.get(this.key(engine, sessionId));
    if (row) row.unsafe = true;
  }
  markUnsafeHolding(messageId: string): void {
    for (const row of this.rows.values()) if (row.messageIds.includes(messageId)) row.unsafe = true;
  }
  /** Mirrors engine_session.chat_id's ON DELETE CASCADE. */
  chatDeleted(chatId: string): void {
    for (const [key, row] of this.rows) if (row.chatId === chatId) this.rows.delete(key);
  }
}

class InMemorySetupChangeStore implements SetupChangeStore {
  private readonly rows = new Map<string, SetupChange>();
  create(change: Omit<SetupChange, 'state' | 'rest'>): void {
    this.rows.set(change.id, structuredClone({ ...change, state: 'open', rest: [] }));
  }
  get(id: string): SetupChange | null {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }
  list(states: readonly SetupChangeState[]): Omit<SetupChange, 'files' | 'rest'>[] {
    return [...this.rows.values()].filter((r) => states.includes(r.state)).map(({ files: _files, rest: _rest, ...row }) => ({ ...row }));
  }
  setBefore(id: string, file: Omit<SetupFile, 'afterHash'>): void {
    const row = this.rows.get(id);
    if (!row) return;
    const list = row.state === 'waiting' ? 'rest' : 'files';
    for (const each of ['files', 'rest'] as const) row[each] = row[each].filter((f) => f.path !== file.path);
    if (file.beforeHash !== null) row[list].push(structuredClone({ ...file, afterHash: list === 'rest' ? file.beforeHash : null }));
  }
  finish(id: string, result: { files: SetupFile[]; rest: SetupFile[]; checked: SetupChange['checked'] }): void {
    const row = this.rows.get(id);
    if (row) Object.assign(row, structuredClone({ files: result.files, rest: result.rest, checked: result.checked }), { state: 'waiting' });
  }
  answer(id: string, state: 'kept' | 'undone'): void {
    const row = this.rows.get(id);
    if (row) Object.assign(row, { state, files: [], rest: [] });
  }
  remove(id: string): void {
    this.rows.delete(id);
  }
  clearAnswered(): void {
    for (const [id, row] of this.rows) if (row.state === 'kept' || row.state === 'undone') this.rows.delete(id);
  }
}

class InMemoryChatSendRepo implements ChatSendRepo {
  private readonly rows = new Map<string, ChatSend>();
  private order = 0;
  private readonly seq = new Map<string, number>();
  create(s: NewChatSend): ChatSend {
    const { createdAt, ...rest } = s;
    const row: ChatSend = {
      ...rest,
      toNode: rest.toNode ?? null,
      fromNode: rest.fromNode ?? null,
      toAppId: rest.toAppId ?? null,
      fromTitle: rest.fromTitle ?? null,
      handedAt: rest.handedAt ?? null,
      reportedAt: rest.reportedAt ?? null,
      stopPending: rest.stopPending ?? null,
      heldReason: rest.heldReason ?? null,
      heldSeen: rest.heldSeen ?? false,
      chainBase: rest.chainBase ?? 0,
      handoverTried: rest.handoverTried ?? false,
      createdAt: createdAt ?? Date.now(),
      finishedAt: null,
    };
    this.rows.set(row.id, row);
    this.seq.set(row.id, this.order++);
    return { ...row };
  }
  get(id: string): ChatSend | null {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }
  update(id: string, patch: ChatSendPatch): ChatSend {
    const row = this.rows.get(id);
    if (!row) throw new Error(`No chat send ${id}.`);
    const next: ChatSend = { ...row };
    for (const [key, value] of Object.entries(patch) as [keyof ChatSendPatch, unknown][]) if (value !== undefined) Object.assign(next, { [key]: value });
    this.rows.set(id, next);
    return { ...next };
  }
  private where(pred: (s: ChatSend) => boolean): ChatSend[] {
    return [...this.rows.values()]
      .filter(pred)
      .sort((a, b) => a.createdAt - b.createdAt || (this.seq.get(a.id) ?? 0) - (this.seq.get(b.id) ?? 0))
      .map((s) => ({ ...s }));
  }
  byFromMessage(messageId: string): ChatSend[] {
    return this.where((s) => s.fromMessageId === messageId);
  }
  byToReply(replyId: string): ChatSend[] {
    return this.where((s) => s.toReplyId === replyId);
  }
  byResumedAs(replyId: string): ChatSend[] {
    return this.where((s) => s.resumedAs === replyId);
  }
  byChain(chainId: string): ChatSend[] {
    return this.where((s) => s.chainId === chainId);
  }
  byFromChat(chatId: string): ChatSend[] {
    return this.where((s) => s.fromChatId === chatId);
  }
  byToChat(chatId: string): ChatSend[] {
    return this.where((s) => s.toChatId === chatId);
  }
  unsettled(): ChatSend[] {
    return this.where((s) => s.status === 'queued' || s.status === 'running');
  }
  unresumed(): ChatSend[] {
    return this.where((s) => s.resumedAs === null && s.status !== 'queued' && s.status !== 'running');
  }
  remoteWork(): ChatSend[] {
    const settled = (s: ChatSend): boolean => s.status !== 'queued' && s.status !== 'running';
    return this.where((s) => (s.toNode !== null && s.status === 'queued') || s.stopPending !== null || (s.fromNode !== null && settled(s) && s.reportedAt === null));
  }
}

class InMemoryAppRepo implements AppRepo {
  private readonly repo = new InMemoryCrudRepo<App>();
  constructor(
    private readonly chats: ChatRepo,
    private readonly issueTicks: IssueTickRepo,
    private readonly selfNodeId: string,
    private readonly onDelete: (appId: string) => void = () => {}
  ) {}
  create(a: NewApp): App {
    const now = Date.now();
    const fields = toStoredWorkspace(a, this.selfNodeId);
    return this.repo.create({
      ...fields,
      workspace: fields.workspace ?? null,
      githubRepo: a.githubRepo ?? null,
      remotes: parseAppRemotes(a.remotes ?? []),
      cloneRemote: a.cloneRemote ?? null,
      linkedProjectId: a.linkedProjectId ?? null,
      defaultProfileId: a.defaultProfileId ?? null,
      deckBoardId: a.deckBoardId ?? null,
      wikiCollective: a.wikiCollective ?? null,
      wikiPagePath: a.wikiPagePath ?? null,
      bookmarkTag: a.bookmarkTag ?? null,
      folderId: a.folderId ?? null,
      open: a.open ?? true,
      sortOrder: a.sortOrder ?? 0,
      createdAt: a.createdAt ?? now,
      updatedAt: a.updatedAt ?? now,
    });
  }
  /** A deleted location takes its apps' folders with it, as for projects. */
  clearLocation(locationId: string): void {
    for (const a of this.repo.list()) {
      if (a.workspace?.kind === 'location' && a.workspace.locationId === locationId) this.repo.update(a.id, { workspace: null });
    }
  }
  get(id: string): App | null {
    return this.repo.get(id);
  }
  list(): App[] {
    return this.repo.list().sort(compareApps);
  }
  update(id: string, patch: Partial<Omit<App, 'id'>>): App {
    return this.repo.update(id, toStoredWorkspace(patch, this.selfNodeId));
  }
  delete(id: string): void {
    // chat.app_id has no foreign key (migration 029): its chats are cleared here, through the chat repo, as SqliteAppRepo does.
    for (const chat of this.chats.list()) {
      if (chat.appId === id) this.chats.update(chat.id, { appId: null });
    }
    this.issueTicks.deleteForApp(id);
    this.onDelete(id);
    this.repo.delete(id);
  }
}

class InMemoryAppFolderRepo implements AppFolderRepo {
  private readonly repo = new InMemoryCrudRepo<AppFolder>();
  constructor(private readonly apps: AppRepo) {}
  create(f: NewAppFolder): AppFolder {
    const now = Date.now();
    return this.repo.create({ id: f.id, name: f.name, sortOrder: f.sortOrder ?? 0, createdAt: now, updatedAt: now });
  }
  get(id: string): AppFolder | null {
    return this.repo.get(id);
  }
  list(): AppFolder[] {
    return this.repo.list().sort(compareAppFolders);
  }
  update(id: string, patch: Partial<Pick<AppFolder, 'name' | 'sortOrder'>>): AppFolder {
    return this.repo.update(id, { ...patch, updatedAt: Date.now() });
  }
  delete(id: string): void {
    // app.folder_id has no foreign key (migration 032): its apps are cleared here, through the app repo, as SqliteAppFolderRepo does.
    for (const app of this.apps.list()) {
      if (app.folderId === id) this.apps.update(app.id, { folderId: null });
    }
    this.repo.delete(id);
  }
}

class InMemoryMediaWorkflowRepo implements MediaWorkflowRepo {
  private readonly repo = new InMemoryCrudRepo<MediaWorkflow>();
  list(): MediaWorkflow[] {
    return this.repo.list();
  }
  get(id: string): MediaWorkflow | null {
    return this.repo.get(id);
  }
  create(wf: MediaWorkflow): MediaWorkflow {
    return this.repo.create({ ...wf, builtin: false });
  }
  update(id: string, patch: Partial<Omit<MediaWorkflow, 'id' | 'builtin'>>): MediaWorkflow {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

/** Versions newest first; ties on `createdAt` break by save order (SQLite: rowid). */
function newestFirst<T extends { createdAt: number }>(versions: T[]): T[] {
  return versions
    .map((v, order) => ({ v, order }))
    .sort((a, b) => b.v.createdAt - a.v.createdAt || b.order - a.order)
    .map(({ v }) => v);
}

class InMemoryAppNotesRepo implements AppNotesRepo {
  private readonly notes = new Map<string, AppNotes>();
  /** Every app's versions, oldest save first. */
  private all: AppNotesVersion[] = [];

  constructor(private readonly appExists: (appId: string) => boolean) {}

  get(appId: string): AppNotes | null {
    const note = this.notes.get(appId);
    return note ? structuredClone(note) : null;
  }

  list(): AppNotes[] {
    return [...this.notes.values()].map((n) => structuredClone(n));
  }

  save(appId: string, body: string, sourceChatId: string | null, at: number = Date.now()): AppNotes {
    // Mirrors app_notes.app_id's foreign key.
    if (!this.appExists(appId)) throw new Error(`app_notes: no app ${appId}`);
    const note: AppNotes = { appId, body, updatedAt: at, sourceChatId, mirroredAt: this.notes.get(appId)?.mirroredAt ?? null };
    this.notes.set(appId, note);
    this.all.push({ id: randomUUID(), appId, body, createdAt: at, sourceChatId });
    const keep = new Set(newestFirst(this.all.filter((v) => v.appId === appId)).slice(0, APP_NOTES_VERSIONS_KEPT).map((v) => v.id));
    this.all = this.all.filter((v) => v.appId !== appId || keep.has(v.id));
    return structuredClone(note);
  }

  markMirrored(appId: string, at: number): void {
    const note = this.notes.get(appId);
    if (note) note.mirroredAt = at;
  }

  versions(appId: string): AppNotesVersion[] {
    return newestFirst(this.all.filter((v) => v.appId === appId)).map((v) => structuredClone(v));
  }

  version(id: string): AppNotesVersion | null {
    const found = this.all.find((v) => v.id === id);
    return found ? structuredClone(found) : null;
  }

  /** Called by `InMemoryAppRepo.delete`. */
  removeApp(appId: string): void {
    this.notes.delete(appId);
    this.all = this.all.filter((v) => v.appId !== appId);
  }
}

class InMemoryProjectMemoryRepo implements ProjectMemoryRepo {
  private readonly notes = new Map<string, ProjectMemory>();
  /** Every project's versions, oldest save first. */
  private all: ProjectMemoryVersion[] = [];

  constructor(private readonly projectExists: (projectId: string) => boolean) {}

  get(projectId: string): ProjectMemory | null {
    const note = this.notes.get(projectId);
    return note ? structuredClone(note) : null;
  }

  save(projectId: string, body: string, by: MemoryAuthor, sourceChatId: string | null, at: number = Date.now()): ProjectMemory {
    // Mirrors project_memory.project_id's foreign key.
    if (!this.projectExists(projectId)) throw new Error(`project_memory: no project ${projectId}`);
    const note: ProjectMemory = { projectId, body, updatedAt: at, updatedBy: by, sourceChatId };
    this.notes.set(projectId, note);
    this.all.push({ id: randomUUID(), projectId, body, createdAt: at, createdBy: by, sourceChatId });
    const keep = new Set(newestFirst(this.all.filter((v) => v.projectId === projectId)).slice(0, MEMORY_VERSIONS_KEPT).map((v) => v.id));
    this.all = this.all.filter((v) => v.projectId !== projectId || keep.has(v.id));
    return structuredClone(note);
  }

  versions(projectId: string): ProjectMemoryVersion[] {
    return newestFirst(this.all.filter((v) => v.projectId === projectId)).map((v) => structuredClone(v));
  }

  version(id: string): ProjectMemoryVersion | null {
    const found = this.all.find((v) => v.id === id);
    return found ? structuredClone(found) : null;
  }

  /** Called by `InMemoryProjectRepo.delete`. */
  removeProject(projectId: string): void {
    this.notes.delete(projectId);
    this.all = this.all.filter((v) => v.projectId !== projectId);
  }
}

/** Mirrors SqliteGlobalMemoryRepo: About you and the note are kept apart; only the note has versions. */
class InMemoryGlobalMemoryRepo implements GlobalMemoryRepo {
  private value: GlobalMemory = { about: '', aboutUpdatedAt: 0, note: '', noteUpdatedAt: 0, noteUpdatedBy: 'user', noteSourceChatId: null };
  /** Oldest save first. */
  private all: GlobalMemoryVersion[] = [];

  get(): GlobalMemory {
    return structuredClone(this.value);
  }

  saveAbout(about: string, at: number = Date.now()): GlobalMemory {
    this.value = { ...this.value, about, aboutUpdatedAt: at };
    return this.get();
  }

  saveNote(body: string, by: MemoryAuthor, sourceChatId: string | null, at: number = Date.now()): GlobalMemory {
    this.value = { ...this.value, note: body, noteUpdatedAt: at, noteUpdatedBy: by, noteSourceChatId: sourceChatId };
    this.all.push({ id: randomUUID(), body, createdAt: at, createdBy: by, sourceChatId });
    const keep = new Set(newestFirst(this.all).slice(0, MEMORY_VERSIONS_KEPT).map((v) => v.id));
    this.all = this.all.filter((v) => keep.has(v.id));
    return this.get();
  }

  versions(): GlobalMemoryVersion[] {
    return newestFirst(this.all).map((v) => structuredClone(v));
  }

  version(id: string): GlobalMemoryVersion | null {
    const found = this.all.find((v) => v.id === id);
    return found ? structuredClone(found) : null;
  }
}

class InMemorySettingsRepo implements SettingsRepo {
  private value: AppSettings = { ...DEFAULT_APP_SETTINGS };
  /** JSON text, so a caller can't change a stored value through the object it passed in. */
  private readonly values = new Map<string, string>();
  get(): AppSettings {
    return { ...this.value };
  }
  update(patch: Partial<AppSettings>): AppSettings {
    for (const [key, value] of Object.entries(patch) as [keyof AppSettings, AppSettings[keyof AppSettings] | undefined][]) {
      if (value !== undefined) this.value = { ...this.value, [key]: value };
    }
    return this.get();
  }
  getValue(key: string): unknown {
    const text = this.values.get(key);
    return text === undefined ? null : (JSON.parse(text) as unknown);
  }
  setValue(key: string, value: unknown): void {
    if (Object.hasOwn(DEFAULT_APP_SETTINGS, key)) throw new Error(`"${key}" is a settings key: change it with update().`);
    if (value === null || value === undefined) this.values.delete(key);
    else this.values.set(key, JSON.stringify(value));
  }
}

class InMemoryAttachmentRepo implements AttachmentRepo {
  private readonly repo = new InMemoryCrudRepo<Attachment>();
  /** When each row was last written, for `abandoned` (every row here is this machine's). */
  private readonly writtenAt = new Map<string, number>();
  /** `scheduleShas` gives the blobs schedules' files hold, which count as referenced (as `schedule_attachment` does in store-sqlite). */
  constructor(private readonly scheduleShas: () => Set<string> = () => new Set()) {}
  create(a: Attachment): Attachment {
    const created = this.repo.create(a);
    this.writtenAt.set(a.id, Date.now());
    return created;
  }
  get(id: string): Attachment | null {
    return this.repo.get(id);
  }
  list(chatId: string): Attachment[] {
    return this.repo.list().filter((a) => a.chatId === chatId);
  }
  update(id: string, patch: Partial<Omit<Attachment, 'id'>>): Attachment {
    // As in store-sqlite: the message an attachment was sent with is set once.
    const current = this.repo.get(id);
    if (current && patch.messageId !== undefined && patch.messageId !== current.messageId && current.messageId !== null) {
      throw new Error(`Attachment "${id}" was already sent with message "${current.messageId}".`);
    }
    const updated = this.repo.update(id, patch);
    this.writtenAt.set(id, Date.now());
    return updated;
  }
  delete(id: string): void {
    this.repo.delete(id);
    this.writtenAt.delete(id);
  }
  isReferenced(sha256: string): boolean {
    return this.repo.list().some((a) => a.sha256 === sha256) || this.scheduleShas().has(sha256);
  }
  referencedShas(): Set<string> {
    return new Set([...this.repo.list().map((a) => a.sha256), ...this.scheduleShas()]);
  }
  abandoned(writtenBefore: number): Attachment[] {
    return this.repo.list().filter((a) => a.messageId === null && (this.writtenAt.get(a.id) ?? Infinity) < writtenBefore);
  }
}

class InMemoryUsageRepo implements UsageRepo {
  private readonly repo = new InMemoryCrudRepo<UsageRecord>();
  create(u: UsageRecord): UsageRecord {
    return this.repo.create(u);
  }
  get(id: string): UsageRecord | null {
    return this.repo.get(id);
  }
  list(chatId: string): UsageRecord[] {
    return this.repo.list().filter((u) => u.chatId === chatId);
  }
  update(id: string, patch: Partial<Omit<UsageRecord, 'id'>>): UsageRecord {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

class InMemoryMcpServerRepo implements McpServerRepo {
  private readonly repo = new InMemoryCrudRepo<McpServer>();
  create(s: McpServer): McpServer {
    return this.repo.create(s);
  }
  get(id: string): McpServer | null {
    return this.repo.get(id);
  }
  list(): McpServer[] {
    return this.repo.list();
  }
  update(id: string, patch: Partial<Omit<McpServer, 'id'>>): McpServer {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

class InMemoryGrantRepo implements GrantRepo {
  private readonly repo = new InMemoryCrudRepo<Grant>();
  create(g: Grant): Grant {
    return this.repo.create(g);
  }
  get(id: string): Grant | null {
    return this.repo.get(id);
  }
  list(chatId?: string): Grant[] {
    const all = this.repo.list();
    return chatId ? all.filter((g) => g.chatId === chatId) : all;
  }
  update(id: string, patch: Partial<Omit<Grant, 'id'>>): Grant {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

class InMemoryAuditRepo implements AuditRepo {
  private readonly repo = new InMemoryCrudRepo<AuditEntry>();
  constructor(private readonly selfNodeId: string) {}
  create(a: Omit<AuditEntry, 'createdAt'> & { createdAt?: number }): AuditEntry {
    const full: AuditEntry = { ...a, decidedOnNode: a.decidedOnNode ?? this.selfNodeId, createdAt: a.createdAt ?? Date.now() };
    return this.repo.create(full);
  }
  get(id: string): AuditEntry | null {
    return this.repo.get(id);
  }
  list(chatId: string): AuditEntry[] {
    return this.repo.list().filter((a) => a.chatId === chatId);
  }
  update(id: string, patch: Partial<Omit<AuditEntry, 'id'>>): AuditEntry {
    return this.repo.update(id, patch);
  }
  delete(id: string): void {
    this.repo.delete(id);
  }
}

/**
 * Messages form a tree (one user turn can have several assistant replies),
 * so this repo is not a thin wrapper over `InMemoryCrudRepo` like the others
 * -- it needs parent/child traversal, not just id lookup.
 */
/**
 * Hard cap on how many ancestor hops `pathToRoot` will follow -- kept in
 * step with `MAX_PATH_DEPTH` in packages/store-sqlite/src/repos/messages.ts
 * (see that constant's comment for the full reasoning). `create()` below
 * rejects the one cycle vector it can prevent (`parentId === id`), but nothing
 * stops a caller from mutating `byId` directly (tests do this deliberately
 * to exercise the cap) to build a longer cycle, and this fake's `pathToRoot`
 * used to walk parent links with an unbounded `while`, exactly like the
 * unbounded recursive CTE this mirrors -- so it needs the same backstop or
 * the fake and the real adapter diverge on the fix.
 */
const MAX_PATH_DEPTH = 10_000;

class InMemoryMessageRepo implements MessageRepo {
  private readonly byId = new Map<string, CanonMessage>();
  /** When each message stopped being written (`ChatHead.finishedAt`): store-only, not part of CanonMessage. */
  private readonly finishedAt = new Map<string, number>();
  constructor(private readonly selfNodeId: string, private readonly chats: ChatRepo) {}

  heads(chatId?: string): ChatHead[] {
    const children = new Map<string, CanonMessage[]>();
    for (const m of this.byId.values()) {
      if (m.parentId === null) continue;
      const siblings = children.get(m.parentId);
      if (siblings) siblings.push(m);
      else children.set(m.parentId, [m]);
    }
    const heads: ChatHead[] = [];
    for (const c of this.chats.list()) {
      if (chatId !== undefined && c.id !== chatId) continue;
      const head = c.archivedAt === null && c.headMessageId ? this.byId.get(c.headMessageId) : undefined;
      if (!head) continue;
      // The tip: the newest message at or below the head; of two with one time, one with nothing under it, then the largest id.
      let tip = head;
      const seen = new Set<string>([head.id]);
      const stack = [head];
      for (let m = stack.pop(); m; m = stack.pop()) {
        const leaf = (x: CanonMessage): boolean => (children.get(x.id) ?? []).length === 0;
        if (m.createdAt > tip.createdAt || (m.createdAt === tip.createdAt && (leaf(m) !== leaf(tip) ? leaf(m) : m.id > tip.id))) tip = m;
        for (const k of children.get(m.id) ?? []) {
          if (!seen.has(k.id)) { seen.add(k.id); stack.push(k); }
        }
      }
      const text = tip.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
      const asks = tip.role === 'assistant' && tip.status === 'complete' && asksUser(text.slice(-QUESTION_TAIL));
      const finishedAt = this.finishedAt.get(tip.id);
      const agentStatus = tip.role === 'assistant' && tip.status === 'complete' ? agentStatusOf(tip.parts) : null;
      heads.push({
        chatId: c.id, role: tip.role, status: tip.status, createdAt: tip.createdAt,
        ...(finishedAt !== undefined ? { finishedAt } : {}), ...(asks ? { asks } : {}), ...(agentStatus ? { agentStatus } : {}),
      });
    }
    return heads;
  }

  create(m: Omit<CanonMessage, 'createdAt'> & { createdAt?: number }): CanonMessage {
    if (this.byId.has(m.id)) {
      throw new Error(`Duplicate id: ${m.id}`);
    }
    if (m.parentId === m.id) {
      throw new Error(`message: parentId cannot equal id (self-referencing message): ${m.id}`);
    }
    const full: CanonMessage = { ...m, originNode: m.originNode ?? this.selfNodeId, createdAt: m.createdAt ?? Date.now() };
    this.byId.set(full.id, structuredClone(full));
    return structuredClone(full);
  }

  get(id: string): CanonMessage | null {
    const m = this.byId.get(id);
    return m ? structuredClone(m) : null;
  }

  // `id` breaks ties so that messages sharing a createdAt (same-millisecond
  // inserts, which a compare turn produces routinely) still come back in a
  // stable, deterministic order rather than whichever order they happen to
  // sit in `byId` -- this mirrors SqliteMessageRepo's `ORDER BY created_at
  // ASC, id ASC` (packages/store-sqlite/src/repos/messages.ts).
  children(parentId: string): CanonMessage[] {
    return [...this.byId.values()]
      .filter((m) => m.parentId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => structuredClone(m));
  }

  roots(chatId: string): CanonMessage[] {
    return [...this.byId.values()]
      .filter((m) => m.chatId === chatId && m.parentId === null)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => structuredClone(m));
  }

  pathToRoot(messageId: string): CanonMessage[] {
    const path: CanonMessage[] = [];
    let current = this.byId.get(messageId);
    let depth = 0;
    while (current && depth <= MAX_PATH_DEPTH) {
      path.push(structuredClone(current));
      current = current.parentId === null ? undefined : this.byId.get(current.parentId);
      depth++;
    }
    return path.reverse();
  }

  pathIds(messageId: string): string[] {
    const path: string[] = [];
    for (let m = this.byId.get(messageId); m && path.length <= MAX_PATH_DEPTH; m = m.parentId === null ? undefined : this.byId.get(m.parentId)) path.push(m.id);
    return path.reverse();
  }

  updateParts(id: string, parts: Part[]): void {
    const m = this.byId.get(id);
    if (!m) {
      throw new Error(`Not found: ${id}`);
    }
    m.parts = structuredClone(parts);
  }

  // Nothing here is synced, so this is updateParts: SqliteMessageRepo's also stamps the change.
  reviseParts(id: string, parts: Part[]): void {
    this.updateParts(id, parts);
  }

  updateStatus(id: string, status: MessageStatus, error: SerializedError | null = null): void {
    const m = this.byId.get(id);
    if (!m) {
      throw new Error(`Not found: ${id}`);
    }
    m.status = status;
    m.error = error ? structuredClone(error) : null;
    if (status === 'streaming') this.finishedAt.delete(id);
    else this.finishedAt.set(id, Date.now());
  }

  listByStatus(status: MessageStatus): CanonMessage[] {
    return [...this.byId.values()].filter((m) => m.status === status).map((m) => structuredClone(m));
  }

  listStreaming(chatId: string): CanonMessage[] {
    return [...this.byId.values()]
      .filter((m) => m.chatId === chatId && m.status === 'streaming')
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => structuredClone(m));
  }

  listWithSubagentStatus(status: SubagentStatus): CanonMessage[] {
    return [...this.byId.values()]
      .filter((m) => m.parts.some((p) => p.type === 'subagent' && p.status === status))
      .map((m) => structuredClone(m));
  }

  updateEngineMeta(id: string, meta: EngineMeta): void {
    const m = this.byId.get(id);
    if (!m) {
      throw new Error(`Not found: ${id}`);
    }
    m.engineMeta = structuredClone(meta);
  }

  markKept(id: string, at: number): void {
    const m = this.byId.get(id);
    if (!m) {
      throw new Error(`Not found: ${id}`);
    }
    m.keptAt = at;
  }

  latestBySession(chatId: string, sessionId: string): CanonMessage | null {
    const matches = [...this.byId.values()]
      .filter((m) => m.chatId === chatId && m.engineMeta?.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  latestId(chatId: string): string | null {
    const newest = [...this.byId.values()]
      .filter((m) => m.chatId === chatId)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
    return newest?.id ?? null;
  }

  outline(chatId: string): MessageOutline[] {
    return [...this.byId.values()]
      .filter((m) => m.chatId === chatId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => ({ id: m.id, parentId: m.parentId, role: m.role }));
  }

  originsFrom(messageId: string): MessageOrigin[] {
    const all = [...this.byId.values()];
    const below = new Set(this.byId.has(messageId) ? [messageId, ...descendantIds(all, messageId)] : []);
    return all
      .filter((m) => below.has(m.id))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => ({
        id: m.id,
        parentId: m.parentId,
        role: m.role,
        producedBy: structuredClone(m.producedBy),
        createdAt: m.createdAt,
        ...(m.keptAt !== undefined ? { keptAt: m.keptAt } : {}),
        ...(m.engineMeta ? { engineMeta: { engine: m.engineMeta.engine } } : {}),
      }));
  }

  chatTree(chatId: string): CanonMessage[] {
    return [...this.byId.values()]
      .filter((m) => m.chatId === chatId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m) => structuredClone(m));
  }

  searchText(query: string, limit: number, offset = 0): { messageId: string; chatId: string; snippet: string }[] {
    // Every word must appear, like the SQLite store's FTS match.
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];

    const results: { messageId: string; chatId: string; snippet: string }[] = [];
    for (const m of this.byId.values()) {
      const text = searchableTexts(m.parts).join(' ');
      const lower = text.toLowerCase();
      if (!words.every((w) => lower.includes(w))) continue;

      const idx = lower.indexOf(words[0]!);
      const start = Math.max(0, idx - 20);
      const end = Math.min(text.length, idx + words[0]!.length + 20);
      results.push({ messageId: m.id, chatId: m.chatId, snippet: text.slice(start, end) });
      if (results.length >= offset + limit) break;
    }
    return results.slice(offset);
  }

  searchChats(query: string, limit: number): string[] {
    const chatIds = new Set<string>();
    for (const r of this.searchText(query, Number.MAX_SAFE_INTEGER)) {
      chatIds.add(r.chatId);
      if (chatIds.size >= limit) break;
    }
    return [...chatIds];
  }
}

class InMemoryArtifactRepo implements ArtifactRepo {
  private readonly artifacts = new Map<string, Artifact>();
  private readonly versionsById = new Map<string, ArtifactVersion>();

  constructor(private readonly chatExists: (chatId: string) => boolean = () => true) {}

  /** Mirrors artifact.chat_id's ON DELETE CASCADE, and artifact_version.artifact_id's after it. */
  chatDeleted(chatId: string): void {
    for (const [id, a] of this.artifacts) {
      if (a.chatId !== chatId) continue;
      this.artifacts.delete(id);
      for (const [versionId, v] of this.versionsById) if (v.artifactId === id) this.versionsById.delete(versionId);
    }
  }

  create(a: Artifact): Artifact {
    if (this.artifacts.has(a.id)) throw new Error(`Artifact "${a.id}" already exists.`);
    // Like the table's foreign key: an artifact needs its chat.
    if (!this.chatExists(a.chatId)) throw new Error('FOREIGN KEY constraint failed');
    this.artifacts.set(a.id, { ...a });
    return { ...a };
  }
  get(id: string): Artifact | null {
    const a = this.artifacts.get(id);
    return a ? { ...a } : null;
  }
  bySlug(chatId: string, slug: string): Artifact | null {
    for (const a of this.artifacts.values()) if (a.chatId === chatId && a.slug === slug) return { ...a };
    return null;
  }
  listByChat(chatId: string): Artifact[] {
    return [...this.artifacts.values()].filter((a) => a.chatId === chatId).sort((x, y) => x.createdAt - y.createdAt || x.id.localeCompare(y.id)).map((a) => ({ ...a }));
  }
  addVersion(v: NewArtifactVersion): ArtifactVersion {
    const artifact = this.artifacts.get(v.artifactId);
    if (!artifact) throw new Error(`Artifact "${v.artifactId}" not found.`);
    if (this.versionsById.has(v.id)) throw new Error(`Duplicate id: ${v.id}`);
    const number = Math.max(0, ...this.versions(v.artifactId).map((x) => x.number)) + 1;
    const full: ArtifactVersion = { ...v, kind: v.kind ?? artifact.kind, language: v.language !== undefined ? v.language : artifact.language, live: v.live ?? null, sourceAttachmentId: v.sourceAttachmentId ?? null, number };
    this.versionsById.set(v.id, full);
    return { ...full };
  }
  versionInfos(artifactId: string): ArtifactVersionInfo[] {
    // Not through versions(), so a test can tell which of the two a caller used.
    return [...this.versionsById.values()].filter((v) => v.artifactId === artifactId).sort((x, y) => x.number - y.number).map(({ content: _content, ...info }) => info);
  }
  getVersion(id: string): ArtifactVersion | null {
    const v = this.versionsById.get(id);
    return v ? { ...v } : null;
  }
  versions(artifactId: string): ArtifactVersion[] {
    return [...this.versionsById.values()].filter((v) => v.artifactId === artifactId).sort((x, y) => x.number - y.number).map((v) => ({ ...v }));
  }
}

/** Mirrors SqliteScheduleRepo, including the foreign keys' cascades (called by the chat, project and profile repos). */
class InMemoryScheduleRepo implements ScheduleRepo {
  private readonly rows = new Map<string, Schedule>();
  /** Every run with the order it was added, for ties on `startedAt` (SQLite: rowid). */
  private runRows: { run: ScheduleRun; seq: number }[] = [];
  /** Schedules' files, with the order added for ties on `createdAt` (SQLite: rowid). */
  private attachmentRows: { attachment: ScheduleAttachment; seq: number }[] = [];
  private seq = 0;
  /** Not tied to a schedule (no foreign key in SQLite): a deleted schedule's record stays. */
  private peerChangeRows: { change: SchedulePeerChange; seq: number }[] = [];

  create(s: NewSchedule): Schedule {
    if (this.rows.has(s.id)) throw new Error(`Duplicate id: ${s.id}`);
    const now = Date.now();
    const full: Schedule = {
      ...structuredClone(s),
      autoMode: s.autoMode ?? false,
      timeLimitMinutes: s.timeLimitMinutes === undefined ? DEFAULT_SCHEDULE_TIME_LIMIT_MINUTES : s.timeLimitMinutes,
      createdAt: s.createdAt ?? now,
      updatedAt: s.updatedAt ?? now,
    };
    this.rows.set(full.id, full);
    return structuredClone(full);
  }

  get(id: string): Schedule | null {
    const s = this.rows.get(id);
    return s ? structuredClone(s) : null;
  }

  list(): Schedule[] {
    return [...this.rows.values()]
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) => structuredClone(s));
  }

  update(id: string, patch: SchedulePatch): Schedule {
    const current = this.rows.get(id);
    if (!current) throw new Error(`schedule: not found: ${id}`);
    const next: Schedule = { ...current, ...structuredClone(patch) };
    this.rows.set(id, next);
    return structuredClone(next);
  }

  delete(id: string): void {
    this.rows.delete(id);
    this.runRows = this.runRows.filter((r) => r.run.scheduleId !== id);
    this.attachmentRows = this.attachmentRows.filter((x) => x.attachment.scheduleId !== id);
  }

  addAttachment(a: ScheduleAttachment): ScheduleAttachment {
    // Mirrors schedule_attachment.schedule_id's foreign key and its primary key.
    if (!this.rows.has(a.scheduleId)) throw new Error(`schedule_attachment: no schedule ${a.scheduleId}`);
    if (this.attachmentRows.some((x) => x.attachment.id === a.id)) throw new Error(`Duplicate id: ${a.id}`);
    this.attachmentRows.push({ attachment: structuredClone(a), seq: this.seq++ });
    return structuredClone(a);
  }

  getAttachment(id: string): ScheduleAttachment | null {
    const row = this.attachmentRows.find((x) => x.attachment.id === id);
    return row ? structuredClone(row.attachment) : null;
  }

  attachments(scheduleId: string): ScheduleAttachment[] {
    return this.attachmentRows
      .filter((x) => x.attachment.scheduleId === scheduleId)
      .sort((a, b) => a.attachment.createdAt - b.attachment.createdAt || a.seq - b.seq)
      .map((x) => structuredClone(x.attachment));
  }

  deleteAttachment(id: string): void {
    this.attachmentRows = this.attachmentRows.filter((x) => x.attachment.id !== id);
  }

  /** The blobs schedules' files hold, for the attachment repo's GC checks. */
  attachmentShas(): Set<string> {
    return new Set(this.attachmentRows.map((x) => x.attachment.sha256));
  }

  due(now: number): Schedule[] {
    return this.list()
      .filter((s) => s.enabled && s.nextRunAt !== null && s.nextRunAt <= now)
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  addRun(r: NewScheduleRun): ScheduleRun {
    // Mirrors schedule_run.schedule_id's foreign key and its primary key.
    if (!this.rows.has(r.scheduleId)) throw new Error(`schedule_run: no schedule ${r.scheduleId}`);
    if (this.runRows.some((x) => x.run.id === r.id)) throw new Error(`Duplicate id: ${r.id}`);
    const full: ScheduleRun = {
      finishedAt: null,
      detail: null,
      chatId: null,
      createdChat: false,
      userMessageId: null,
      messageId: null,
      refusedCalls: 0,
      ...structuredClone(r),
    };
    this.runRows.push({ run: full, seq: this.seq++ });
    const keep = new Set(this.newestFirst(r.scheduleId).slice(0, SCHEDULE_RUNS_KEPT).map((x) => x.id));
    this.runRows = this.runRows.filter((x) => x.run.scheduleId !== r.scheduleId || keep.has(x.run.id));
    return structuredClone(full);
  }

  updateRun(id: string, patch: ScheduleRunPatch): ScheduleRun | null {
    const row = this.runRows.find((x) => x.run.id === id);
    if (!row) return null;
    row.run = { ...row.run, ...structuredClone(patch) };
    return structuredClone(row.run);
  }

  runs(scheduleId: string): ScheduleRun[] {
    return this.newestFirst(scheduleId).map((r) => structuredClone(r));
  }

  lastRun(scheduleId: string): ScheduleRun | null {
    return this.runs(scheduleId)[0] ?? null;
  }

  lastCompleted(scheduleId: string): ScheduleRun | null {
    return this.runs(scheduleId).find((r) => r.status === 'complete') ?? null;
  }

  runningRuns(): ScheduleRun[] {
    return this.runRows.filter((x) => x.run.status === 'running').map((x) => structuredClone(x.run));
  }

  madeChat(chatId: string): boolean {
    return this.runRows.some((x) => x.run.chatId === chatId && x.run.createdChat);
  }

  retarget(id: string, chatId: string): void {
    const current = this.rows.get(id);
    if (!current) throw new Error(`schedule: not found: ${id}`);
    if (current.target.kind !== 'chat') throw new Error(`schedule: ${id} runs in a project, not a chat`);
    this.rows.set(id, { ...current, target: { kind: 'chat', chatId }, updatedAt: Date.now() });
  }

  recordPeerChange(c: Omit<SchedulePeerChange, 'at'> & { at?: number }): SchedulePeerChange {
    const full: SchedulePeerChange = { ...c, at: c.at ?? Date.now() };
    this.peerChangeRows.push({ change: full, seq: this.seq++ });
    const cutoff = full.at - SCHEDULE_PEER_CHANGE_DAYS_KEPT * 86_400_000;
    const sorted = this.sortedPeerChanges().filter((x) => x.change.at >= cutoff);
    const routine = sorted.filter((x) => x.change.scheduleId === full.scheduleId && ROUTINE_SCHEDULE_PEER_CHANGES.includes(x.change.action));
    const keep = new Set(routine.slice(0, SCHEDULE_PEER_ROUTINE_KEPT));
    for (const action of ROUTINE_SCHEDULE_PEER_CHANGES) {
      const newest = routine.find((x) => x.change.action === action);
      if (newest) keep.add(newest);
    }
    this.peerChangeRows = sorted.filter((x) => !routine.includes(x) || keep.has(x));
    return { ...full };
  }

  peerChanges(scheduleId?: string): SchedulePeerChange[] {
    return this.sortedPeerChanges()
      .filter((x) => scheduleId === undefined || x.change.scheduleId === scheduleId)
      .map((x) => ({ ...x.change }));
  }

  private sortedPeerChanges(): { change: SchedulePeerChange; seq: number }[] {
    return [...this.peerChangeRows].sort((a, b) => b.change.at - a.change.at || b.seq - a.seq);
  }

  /** Mirrors schedule.chat_id's ON DELETE CASCADE and schedule_run.chat_id's ON DELETE SET NULL. */
  chatDeleted(chatId: string): void {
    for (const s of [...this.rows.values()]) if (s.target.kind === 'chat' && s.target.chatId === chatId) this.delete(s.id);
    for (const x of this.runRows) if (x.run.chatId === chatId) x.run = { ...x.run, chatId: null };
  }

  /** Mirrors schedule.project_id's ON DELETE CASCADE. */
  projectDeleted(projectId: string): void {
    for (const s of [...this.rows.values()]) if (s.target.kind === 'project' && s.target.projectId === projectId) this.delete(s.id);
  }

  /** Mirrors schedule.profile_id's ON DELETE CASCADE. */
  profileDeleted(profileId: string): void {
    for (const s of [...this.rows.values()]) if (s.profileId === profileId) this.delete(s.id);
  }

  private newestFirst(scheduleId: string): ScheduleRun[] {
    return this.runRows
      .filter((x) => x.run.scheduleId === scheduleId)
      .sort((a, b) => b.run.startedAt - a.run.startedAt || b.seq - a.seq)
      .map((x) => x.run);
  }
}

/** The stores running a transaction now (kept off the store, which `snapshotOf` walks). */
const inTransaction = new WeakSet<object>();

/** Rows and other plain data, as opposed to a repo (a class instance) that holds some. */
function isPlainData(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Copies everything the store's repos hold and returns a function that puts
 * it back. It walks from the store through every repo it can reach (repos
 * refer to each other, and wrap an `InMemoryCrudRepo`): a `Map` or `Set` is
 * refilled in place, since closures elsewhere hold on to it, and any other
 * field (a counter, a list of rows, the settings object) is assigned back.
 * Functions (the cascade callbacks, a test's spies) are left as they are.
 */
function snapshotOf(store: object): () => void {
  const restores: (() => void)[] = [];
  const seen = new Set<object>();
  const visit = (owner: object): void => {
    if (seen.has(owner)) return;
    seen.add(owner);
    const fields = owner as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      const value = fields[key];
      if (typeof value === 'function') continue;
      if (value instanceof Map) {
        const copy = structuredClone(value) as Map<unknown, unknown>;
        restores.push(() => {
          value.clear();
          for (const [k, v] of copy) value.set(k, v);
        });
      } else if (value instanceof Set) {
        const copy = structuredClone(value) as Set<unknown>;
        restores.push(() => {
          value.clear();
          for (const v of copy) value.add(v);
        });
      } else if (typeof value === 'object' && value !== null && !isPlainData(value)) {
        visit(value);
      } else {
        const copy = structuredClone(value);
        restores.push(() => {
          fields[key] = copy;
        });
      }
    }
  };
  visit(store);
  return () => {
    for (const restore of restores) restore();
  };
}

/** A `Store` test double backed entirely by in-memory `Map`s. No SQL, no I/O. */
export class InMemoryStore implements Store {
  readonly nodes: NodeRepo;
  readonly locations: LocationRepo;
  readonly peers: PeerRepo = new InMemoryPeerRepo();
  readonly connections: ConnectionRepo = new InMemoryConnectionRepo();
  readonly models: ModelRepo = new InMemoryModelRepo();
  readonly chats: ChatRepo;
  readonly projectMemory: ProjectMemoryRepo;
  readonly globalMemory: GlobalMemoryRepo = new InMemoryGlobalMemoryRepo();
  readonly projects: ProjectRepo;
  readonly apps: AppRepo;
  readonly appFolders: AppFolderRepo;
  readonly appNotes: AppNotesRepo;
  readonly issueTicks: IssueTickRepo = new InMemoryIssueTickRepo();
  readonly mediaWorkflows: MediaWorkflowRepo = new InMemoryMediaWorkflowRepo();
  readonly profiles: ProfileRepo;
  readonly settings: SettingsRepo = new InMemorySettingsRepo();
  readonly messages: MessageRepo;
  // Lazy: `schedules` is set in the constructor, after the field initialisers run.
  readonly attachments: AttachmentRepo = new InMemoryAttachmentRepo(() => (this.schedules as InMemoryScheduleRepo).attachmentShas());
  readonly usage: UsageRepo = new InMemoryUsageRepo();
  readonly mcpServers: McpServerRepo = new InMemoryMcpServerRepo();
  readonly grants: GrantRepo = new InMemoryGrantRepo();
  readonly artifacts: ArtifactRepo;
  readonly audit: AuditRepo;
  readonly schedules: ScheduleRepo;
  readonly remoteSessions: RemoteSessionRepo;
  readonly pushSubscriptions: PushSubscriptionRepo;
  readonly chatSends: ChatSendRepo = new InMemoryChatSendRepo();
  readonly jobChats: JobChatStore = new InMemoryJobChatStore();
  readonly guidedChats: GuidedChatStore = new InMemoryGuidedChatStore();
  readonly releaseCommands: ReleaseCommandStore = new InMemoryReleaseCommandStore();
  readonly engineSessions: EngineSessionStore;
  readonly setupChanges: SetupChangeStore = new InMemorySetupChangeStore();

  /** `selfNodeId` is this store's machine; two stores with different ids stand in for two machines. */
  constructor(selfNodeId = 'node-self') {
    this.nodes = new InMemoryNodeRepo(selfNodeId);
    const sessions = new InMemoryRemoteSessionRepo();
    const pushSubscriptions = new InMemoryPushSubscriptionRepo((id) => sessions.get(id) !== null);
    sessions.onDelete = (id) => pushSubscriptions.deleteBySession(id);
    this.remoteSessions = sessions;
    this.pushSubscriptions = pushSubscriptions;
    const schedules = new InMemoryScheduleRepo();
    this.schedules = schedules;
    const artifacts = new InMemoryArtifactRepo((id) => this.chats.get(id) !== null);
    this.artifacts = artifacts;
    const engineSessions = new InMemoryEngineSessionStore((id) => this.chats.get(id) !== null);
    this.engineSessions = engineSessions;
    const chats = new InMemoryChatRepo(selfNodeId, (id) => {
      engineSessions.chatDeleted(id);
      schedules.chatDeleted(id);
      artifacts.chatDeleted(id);
    });
    this.chats = chats;
    this.messages = new InMemoryMessageRepo(selfNodeId, chats);
    this.audit = new InMemoryAuditRepo(selfNodeId);
    // The project and memory repos refer to each other lazily (existence check, cascade on delete).
    const memoryRepo = new InMemoryProjectMemoryRepo((id) => this.projects.get(id) !== null);
    this.projectMemory = memoryRepo;
    const projects = new InMemoryProjectRepo(
      this.chats,
      (id) => {
        memoryRepo.removeProject(id);
        schedules.projectDeleted(id);
      },
      selfNodeId
    );
    this.projects = projects;
    const appNotes = new InMemoryAppNotesRepo((id) => this.apps.get(id) !== null);
    this.appNotes = appNotes;
    const apps = new InMemoryAppRepo(this.chats, this.issueTicks, selfNodeId, (id) => (appNotes.removeApp(id), this.releaseCommands.deleteForApp(id)));
    this.apps = apps;
    this.appFolders = new InMemoryAppFolderRepo(apps);
    this.locations = new InMemoryLocationRepo((id) => {
      chats.clearLocation(id);
      projects.clearLocation(id);
      apps.clearLocation(id);
    });
    this.profiles = new InMemoryProfileRepo(this.projects, this.apps, (id) => schedules.profileDeleted(id));
  }

  /**
   * Runs `fn`, and if it throws puts every repo back as it was before, as
   * SQLite's ROLLBACK does: callers write several rows in one and count on
   * none of them staying when a later one fails (an import's chat and its
   * messages, a schedule's timetable and its run). A nested one just runs,
   * inside the outer one's all-or-nothing, as in `SqliteStore`.
   */
  transaction<T>(fn: () => T): T {
    if (inTransaction.has(this)) return fn();
    const rollBack = snapshotOf(this);
    inTransaction.add(this);
    try {
      return fn();
    } catch (err) {
      rollBack();
      throw err;
    } finally {
      inTransaction.delete(this);
    }
  }

  close(): void {
    // Nothing to release -- no file handle, no connection pool.
  }
}
