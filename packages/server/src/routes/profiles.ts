import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';
import { isGenerationKind } from '@otherbench/core/domain/media.js';
import { normaliseHost } from '@otherbench/core/domain/browser-hosts.js';
import { MAX_BROWSER_ALLOWED_SITES, parseAllowedSites } from '@otherbench/core/domain/browser-sites.js';
import { SKILL_NAME } from '@otherbench/core/domain/skills.js';
import type { Connection, MediaChoice, MediaPolicy, ModelParams, Profile, ToolPolicy } from '@otherbench/core/types/config.js';
import { sweepOrphanedBlobs } from '@otherbench/store-sqlite/blob-gc.js';
import type { Container } from '../container.js';
import { optionalBoolean, optionalNullableString, optionalStringArray, parseSandboxHosts, requireNonEmptyString, readJsonBody } from '../validation.js';
import { clearAppDefaultProfile } from './apps.js';
import { clearProjectDefaultProfile } from './projects.js';
import { clearEngineDefault, clearMemoryProfile } from './settings.js';

const DEFAULT_TOOL_POLICY: ToolPolicy = { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' };

interface ProfileBody {
  name?: unknown;
  description?: unknown;
  colour?: unknown;
  connectionId?: unknown;
  modelId?: unknown;
  systemPrompt?: unknown;
  params?: unknown;
  toolPolicy?: unknown;
  isDefault?: unknown;
  useGlobalMemory?: unknown;
  browserAllowedSites?: unknown;
  skillsOff?: unknown;
  archivedAt?: unknown;
}

/**
 * The browser's site list (Profile.browserAllowedSites): sites its browser
 * may use without a card. Each entry is checked and made canonical by core's
 * `parseAllowedSite`; the first bad one is refused with a 400 naming it as typed.
 */
function parseAllowedSitesBody(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new HTTPException(400, { message: '"browserAllowedSites" must be a list of website names.' });
  }
  if (value.length > MAX_BROWSER_ALLOWED_SITES) {
    throw new HTTPException(400, { message: `"browserAllowedSites" can hold at most ${MAX_BROWSER_ALLOWED_SITES} sites.` });
  }
  const parsed = parseAllowedSites(value as string[]);
  if (!parsed.ok) throw new HTTPException(400, { message: `"${parsed.entry.trim()}" ${parsed.problem}.` });
  return parsed.sites;
}

const MAX_SKILLS_OFF = 1000;

/** The skills switched off (Profile.skillsOff), each once. A name needn't be in the library here: a paired machine may have it. */
function parseSkillsOff(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_SKILLS_OFF || !value.every((v): v is string => typeof v === 'string' && SKILL_NAME.test(v))) {
    throw new HTTPException(400, { message: `"skillsOff" must be a list of at most ${MAX_SKILLS_OFF} skill names.` });
  }
  return [...new Set(value)];
}

function parseParams(value: unknown): ModelParams {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HTTPException(400, { message: '"params" must be an object.' });
  }
  // ModelParams' fields are all optional numbers; trust the shape rather
  // than re-deriving a bespoke schema for four passthrough numeric knobs.
  return value;
}

const MAX_BLOCKED_HOSTS = 200;

/** A hostname: dot-separated labels of letters, digits and hyphens (any script: an IDN is stored as its punycode). */
const LABEL = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?`;
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'u');
/** An IP literal's characters: IPv4 dotted, or IPv6 (with or without brackets, at least one colon). */
const IPV6_LITERAL = /^\[?[0-9a-f]*:[0-9a-f:.]*\]?$/i;

/**
 * The browser's blocked sites (spec 2026-10-12-model-browser-design §3): each
 * entry must be a bare hostname or IP literal, stored in the canonical form the
 * broker and the proxy compare. A leading "*." is dropped (subdomains are
 * blocked anyway); any other `*`, a port, scheme, path, empty label or leading
 * or trailing dot is refused, naming the entry as typed.
 */
function parseBlockedHosts(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new HTTPException(400, { message: '"toolPolicy.browserBlockedHosts" must be a list of website names.' });
  }
  if (value.length > MAX_BLOCKED_HOSTS) {
    throw new HTTPException(400, { message: `"toolPolicy.browserBlockedHosts" can hold at most ${MAX_BLOCKED_HOSTS} sites.` });
  }
  const out: string[] = [];
  for (const raw of value as string[]) {
    const entry = raw.trim().replace(/^\*\./, '');
    const host = HOSTNAME.test(entry) || IPV6_LITERAL.test(entry) ? normaliseHost(entry) : null;
    if (host === null) throw new HTTPException(400, { message: `"${raw}" isn't a website name. Use a name like example.com, one per line.` });
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

/** A profile's chat model can't be a generation connection (they generate images and video, not text). */
function requireChatConnection(container: Container, connectionId: string): void {
  const conn = container.store.connections.get(connectionId);
  if (conn && isGenerationKind(conn.kind)) throw new HTTPException(400, { message: "A generation connection can't be a profile's chat model." });
}

/** The longest model file name a ComfyUI choice may name. */
const MAX_CHECKPOINT = 512;

/** One image or video choice: a generation connection (video: ComfyUI only), a non-empty model and, for ComfyUI, an optional model file. */
function parseMediaChoice(container: Container, value: unknown, key: 'image' | 'video'): MediaChoice {
  const field = `toolPolicy.media.${key}`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HTTPException(400, { message: `"${field}" must be an object.` });
  const v = value as Record<string, unknown>;
  const connectionId = requireNonEmptyString(v['connectionId'], `${field}.connectionId`);
  const model = requireNonEmptyString(v['model'], `${field}.model`);
  const conn = container.store.connections.get(connectionId);
  if (!conn || !isGenerationKind(conn.kind)) {
    throw new HTTPException(400, { message: `"${field}.connectionId" must name a generation connection (ComfyUI, A1111 or an OpenAI images API).` });
  }
  if (key === 'video' && conn.kind !== 'comfyui') throw new HTTPException(400, { message: `"${field}.connectionId" must name a ComfyUI connection: video needs ComfyUI.` });
  const checkpoint = v['checkpoint'];
  if (checkpoint === undefined) return { connectionId, model };
  if (conn.kind !== 'comfyui') throw new HTTPException(400, { message: `"${field}.checkpoint" is only for a ComfyUI connection.` });
  if (typeof checkpoint !== 'string' || checkpoint === '' || checkpoint.length > MAX_CHECKPOINT) {
    throw new HTTPException(400, { message: `"${field}.checkpoint" must be a model file name of 1 to ${MAX_CHECKPOINT} characters.` });
  }
  return { connectionId, model, checkpoint };
}

function parseMediaPolicy(container: Container, value: unknown): MediaPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HTTPException(400, { message: '"toolPolicy.media" must be an object.' });
  const v = value as Record<string, unknown>;
  if (v['confirmPrompts'] !== undefined && typeof v['confirmPrompts'] !== 'boolean') {
    throw new HTTPException(400, { message: '"toolPolicy.media.confirmPrompts" must be a boolean.' });
  }
  if (v['unloadChatModel'] !== undefined && typeof v['unloadChatModel'] !== 'boolean') {
    throw new HTTPException(400, { message: '"toolPolicy.media.unloadChatModel" must be a boolean.' });
  }
  return {
    ...(v['image'] !== undefined ? { image: parseMediaChoice(container, v['image'], 'image') } : {}),
    ...(v['video'] !== undefined ? { video: parseMediaChoice(container, v['video'], 'video') } : {}),
    ...(typeof v['confirmPrompts'] === 'boolean' ? { confirmPrompts: v['confirmPrompts'] } : {}),
    ...(typeof v['unloadChatModel'] === 'boolean' ? { unloadChatModel: v['unloadChatModel'] } : {}),
  };
}

/**
 * Parses a `toolPolicy` body. Omitted fields fall back to `base`: the defaults
 * on POST, the profile's EXISTING policy on PATCH -- so a partial PATCH such as
 * `{"fs":"read"}` cannot silently reset `mcpServerIds` (an access-control list)
 * or any other field it did not mention. Validation is identical either way.
 */
function parseToolPolicy(container: Container, value: unknown, base: ToolPolicy = DEFAULT_TOOL_POLICY): ToolPolicy {
  if (value === undefined) return base;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HTTPException(400, { message: '"toolPolicy" must be an object.' });
  }
  const v = value as Record<string, unknown>;
  const fs = v['fs'];
  if (fs !== undefined && fs !== 'off' && fs !== 'read' && fs !== 'readwrite') {
    throw new HTTPException(400, { message: '"toolPolicy.fs" must be one of: off, read, readwrite.' });
  }
  const approvalMode = v['approvalMode'];
  if (approvalMode !== undefined && approvalMode !== 'always_ask' && approvalMode !== 'ask_on_mutate') {
    throw new HTTPException(400, { message: '"toolPolicy.approvalMode" must be one of: always_ask, ask_on_mutate.' });
  }
  for (const key of ['agentWeb', 'agentMcp', 'agentUserSettings', 'artifacts', 'recall', 'chatMessages', 'subagents', 'browser', 'computer'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'boolean') {
      throw new HTTPException(400, { message: `"toolPolicy.${key}" must be a boolean.` });
    }
  }
  const shellRuns = v['shellRuns'];
  if (shellRuns !== undefined && shellRuns !== 'host' && shellRuns !== 'sandbox') {
    throw new HTTPException(400, { message: '"toolPolicy.shellRuns" must be one of: host, sandbox.' });
  }
  // null = back to the default allowlist (the key is dropped); omitted = keep the base's.
  const sandboxHosts = v['sandboxHosts'] === undefined ? base.sandboxHosts : v['sandboxHosts'] === null ? undefined : parseSandboxHosts(v['sandboxHosts']);
  return {
    fs: (fs as ToolPolicy['fs']) ?? base.fs,
    shell: typeof v['shell'] === 'boolean' ? v['shell'] : base.shell,
    // Every entry must be a string -- a non-string (e.g. `null`) survives
    // the old `Array.isArray` check unchanged and round-trips into storage,
    // where it defeats PermissionBroker's `mcpServerIds.length === 0`
    // fast-deny path (see permissions.ts) without ever matching a real
    // server id. `undefined` (the field omitted) still means "default to
    // the harmless empty policy", same as before.
    mcpServerIds: v['mcpServerIds'] === undefined ? base.mcpServerIds : optionalStringArray(v['mcpServerIds'], 'toolPolicy.mcpServerIds'),
    approvalMode: (approvalMode as ToolPolicy['approvalMode']) ?? base.approvalMode,
    ...(typeof v['agentWeb'] === 'boolean' ? { agentWeb: v['agentWeb'] } : base.agentWeb !== undefined ? { agentWeb: base.agentWeb } : {}),
    ...(typeof v['agentMcp'] === 'boolean' ? { agentMcp: v['agentMcp'] } : base.agentMcp !== undefined ? { agentMcp: base.agentMcp } : {}),
    ...(typeof v['agentUserSettings'] === 'boolean' ? { agentUserSettings: v['agentUserSettings'] } : base.agentUserSettings !== undefined ? { agentUserSettings: base.agentUserSettings } : {}),
    ...(typeof v['artifacts'] === 'boolean' ? { artifacts: v['artifacts'] } : base.artifacts !== undefined ? { artifacts: base.artifacts } : {}),
    ...(typeof v['recall'] === 'boolean' ? { recall: v['recall'] } : base.recall !== undefined ? { recall: base.recall } : {}),
    ...(typeof v['chatMessages'] === 'boolean' ? { chatMessages: v['chatMessages'] } : base.chatMessages !== undefined ? { chatMessages: base.chatMessages } : {}),
    ...(shellRuns !== undefined ? { shellRuns: shellRuns } : base.shellRuns !== undefined ? { shellRuns: base.shellRuns } : {}),
    ...(sandboxHosts !== undefined ? { sandboxHosts } : {}),
    ...(typeof v['subagents'] === 'boolean' ? { subagents: v['subagents'] } : base.subagents !== undefined ? { subagents: base.subagents } : {}),
    ...(typeof v['browser'] === 'boolean' ? { browser: v['browser'] } : base.browser !== undefined ? { browser: base.browser } : {}),
    // Computer use (spec 2026-10-12-computer-use-design): off unless a profile turns it on, so it is only ever stored when it was set.
    ...(typeof v['computer'] === 'boolean' ? { computer: v['computer'] } : base.computer !== undefined ? { computer: base.computer } : {}),
    // Image and video generation: off unless set; an omitted field keeps the base's.
    ...(v['media'] !== undefined ? { media: parseMediaPolicy(container, v['media']) } : base.media !== undefined ? { media: base.media } : {}),
    ...(v['browserBlockedHosts'] !== undefined
      ? { browserBlockedHosts: parseBlockedHosts(v['browserBlockedHosts']) }
      : base.browserBlockedHosts !== undefined
        ? { browserBlockedHosts: base.browserBlockedHosts }
        : {}),
  };
}

/** Whether a move between two connections, or a connection's change of kind, is one between Claude Code and another kind. */
export function movesEngine(from: Connection | null, to: Connection | null): boolean {
  const claudeCode = (conn: Connection | null): boolean => conn !== null && engineTraits(conn).engine === 'claude_code';
  return claudeCode(from) !== claudeCode(to);
}

function getProfileOrThrow(container: Container, id: string): Profile {
  const profile = container.store.profiles.get(id);
  if (!profile) throw new HTTPException(404, { message: `Profile "${id}" not found.` });
  return profile;
}

export function profilesRoutes(container: Container): Hono {
  const app = new Hono();

  app.get('/', (c) => c.json(container.store.profiles.list()));

  app.post('/', async (c) => {
    const body = (await readJsonBody(c)) as ProfileBody;
    requireChatConnection(container, requireNonEmptyString(body.connectionId, 'connectionId'));
    const created = container.store.profiles.create({
      id: randomUUID(),
      name: requireNonEmptyString(body.name, 'name'),
      description: optionalNullableString(body.description, 'description') ?? null,
      colour: optionalNullableString(body.colour, 'colour') ?? null,
      connectionId: requireNonEmptyString(body.connectionId, 'connectionId'),
      modelId: requireNonEmptyString(body.modelId, 'modelId'),
      systemPrompt: optionalNullableString(body.systemPrompt, 'systemPrompt') ?? null,
      params: parseParams(body.params),
      toolPolicy: parseToolPolicy(container, body.toolPolicy),
      isDefault: optionalBoolean(body.isDefault, 'isDefault', false),
      useGlobalMemory: optionalBoolean(body.useGlobalMemory, 'useGlobalMemory', true),
      browserAllowedSites: body.browserAllowedSites === undefined ? [] : parseAllowedSitesBody(body.browserAllowedSites),
      skillsOff: body.skillsOff === undefined ? [] : parseSkillsOff(body.skillsOff),
      archivedAt: null,
    });
    return c.json(created, 201);
  });

  app.get('/:id', (c) => c.json(getProfileOrThrow(container, c.req.param('id'))));

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = getProfileOrThrow(container, id);
    const body = (await readJsonBody(c)) as ProfileBody;

    const patch: Partial<Omit<Profile, 'id'>> = {};
    if (body.name !== undefined) patch.name = requireNonEmptyString(body.name, 'name');
    if (body.description !== undefined) patch.description = optionalNullableString(body.description, 'description') ?? null;
    if (body.colour !== undefined) patch.colour = optionalNullableString(body.colour, 'colour') ?? null;
    if (body.connectionId !== undefined) {
      patch.connectionId = requireNonEmptyString(body.connectionId, 'connectionId');
      requireChatConnection(container, patch.connectionId);
    }
    if (body.modelId !== undefined) patch.modelId = requireNonEmptyString(body.modelId, 'modelId');
    if (body.systemPrompt !== undefined) patch.systemPrompt = optionalNullableString(body.systemPrompt, 'systemPrompt') ?? null;
    if (body.params !== undefined) patch.params = parseParams(body.params);
    if (body.toolPolicy !== undefined) patch.toolPolicy = parseToolPolicy(container, body.toolPolicy, existing.toolPolicy);
    // The user's own settings mean something else on the other side of Claude Code, and may go to
    // another provider: the yes given for one doesn't carry over, unless this request gives it again.
    const named = (body.toolPolicy as { agentUserSettings?: unknown } | undefined)?.agentUserSettings !== undefined;
    const policy = patch.toolPolicy ?? existing.toolPolicy;
    if (patch.connectionId !== undefined && !named && policy.agentUserSettings === true && movesEngine(container.store.connections.get(existing.connectionId), container.store.connections.get(patch.connectionId))) {
      patch.toolPolicy = { ...policy, agentUserSettings: false };
    }
    if (body.isDefault !== undefined) patch.isDefault = optionalBoolean(body.isDefault, 'isDefault', false);
    if (body.useGlobalMemory !== undefined) patch.useGlobalMemory = optionalBoolean(body.useGlobalMemory, 'useGlobalMemory', true);
    if (body.browserAllowedSites !== undefined) patch.browserAllowedSites = parseAllowedSitesBody(body.browserAllowedSites);
    if (body.skillsOff !== undefined) patch.skillsOff = parseSkillsOff(body.skillsOff);
    if (body.archivedAt !== undefined) {
      patch.archivedAt = body.archivedAt === null ? null : Number(body.archivedAt);
    }

    const updated = container.store.profiles.update(id, patch);
    if (patch.skillsOff !== undefined) container.events?.emit({ type: 'profile-changed', profileId: id });
    // Computer use turned off on this profile: the chat on it that holds the computer (in control, or its
    // start dialog up) is stopped as by the banner's Stop. Its session ends and its replies are cancelled,
    // so a reply already running can't carry on with a tool the profile no longer allows.
    if (updated.toolPolicy.computer !== true) {
      const holder = container.computer?.holder() ?? null;
      if (holder !== null && container.store.chats.get(holder)?.profileId === id) await container.computer?.stop(holder);
    }
    // Spec section 5: an archived profile stops being any project's default, or any app's (spec 2026-10-20-code-tab-design).
    if (updated.archivedAt !== null) {
      clearProjectDefaultProfile(container.store, id);
      clearAppDefaultProfile(container.store, id);
      clearMemoryProfile(container.store, id);
      clearEngineDefault(container.store, id);
    }
    return c.json(updated);
  });

  // One skill on or off, `{ name, off }`, in the list as it is now: a window may hold an older one (Profile.skillsOff).
  app.post('/:id/skills', async (c) => {
    const id = c.req.param('id');
    const body = await readJsonBody(c);
    const { name, off } = body;
    if (typeof off !== 'boolean') throw new HTTPException(400, { message: '"off" must be a boolean.' });
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw new HTTPException(400, { message: '"name" must be a skill\'s name.' });
    // Read and written with no wait between, so no other change is lost.
    const others = (getProfileOrThrow(container, id).skillsOff ?? []).filter((one) => one !== name);
    const updated = container.store.profiles.update(id, { skillsOff: parseSkillsOff(off ? [...others, name] : others) });
    container.events?.emit({ type: 'profile-changed', profileId: id });
    return c.json(updated);
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    getProfileOrThrow(container, id);
    // Its chats go with it (ON DELETE CASCADE): so do their sandboxes.
    const chatIds = container.store.chats.list().filter((chat) => chat.profileId === id).map((chat) => chat.id);
    container.store.profiles.delete(id);
    clearMemoryProfile(container.store, id);
    clearEngineDefault(container.store, id);
    // Best effort, and before the sweep below, which can fail the request on purpose.
    for (const chatId of chatIds) {
      await container.sandbox?.release(chatId).catch((err: unknown) => console.error(`[otherbench-server] couldn't release the sandbox of chat ${chatId}:`, err));
    }
    // Its chats went with it, inside the database. One of them may be in control of the computer:
    // its session ends and its reply is cancelled (spec 2026-10-12-computer-use-design section 1).
    await container.computer?.endIfChatGone();
    // Nor do their Claude Code processes and background helpers keep running.
    const goneChats = new Set(chatIds);
    container.engine.closeChats?.((chatId) => goneChats.has(chatId));
    void container.codex?.tidy();
    // Deleting a profile cascades its chats away (ON DELETE CASCADE), which
    // in turn cascades THEIR attachment rows away -- sweep for any blob
    // orphaned as a result. Filesystem-level failures are swallowed (see
    // sweepOrphanedBlobs's own doc) and can't turn this into a failed
    // request; a programming/wiring error is NOT swallowed and surfaces as
    // a 500 on purpose.
    await sweepOrphanedBlobs(container.store, container.blobStore);
    return c.body(null, 204);
  });

  return app;
}
