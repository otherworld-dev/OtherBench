import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { defaultAvailability } from '@otherbench/core/domain/availability.js';
import { hasUserinfo, isGenerationKind, withoutUserinfo } from '@otherbench/core/domain/media.js';
import { CHECKPOINT_LOADERS, mediaCheckpointLoader, type CheckpointLoader } from '@otherbench/core/domain/media-workflows.js';
import { connectionSecretRef } from '@otherbench/core/domain/sync.js';
import type { ConnectionTestResult, DiscoveredModel } from '@otherbench/core/ports/chat-engine.js';
import type { MediaConnection } from '@otherbench/core/ports/media.js';
import type { Connection, ConnectionKind, ModelInfo } from '@otherbench/core/types/config.js';
import { classifyProviderError } from '@otherbench/core/types/errors.js';
import type { ErrorKind } from '@otherbench/core/types/messages.js';
import { sweepOrphanedBlobs } from '@otherbench/store-sqlite/blob-gc.js';
import { comfyCheckpoints, comfySystemSummary } from '@otherbench/tools/media/comfyui.js';
import { findComfyUI, recentWorkflows, textTemplates } from '../comfy-library.js';
import type { Container } from '../container.js';
import { backendOf, mediaConnectionOf } from '../media.js';
import { optionalNullableString, optionalStringHeadersRecord, requireNonEmptyString, readJsonBody } from '../validation.js';
import { movesEngine } from './profiles.js';

const CONNECTION_KINDS: readonly ConnectionKind[] = ['anthropic', 'openai', 'openai_compatible', 'google', 'ollama', 'lmstudio', 'claude_code', 'codex', 'mock', 'comfyui', 'a1111', 'openai_images'];

interface ConnectionBody {
  name?: unknown;
  kind?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  extraHeaders?: unknown;
  availability?: unknown;
  syncSecret?: unknown;
}

/** 'anywhere' or a known machine: this one or a paired one. */
function parseAvailability(container: Container, value: unknown): string {
  if (value === 'anywhere') return value;
  const self = container.store.nodes.self().id;
  if (typeof value === 'string' && (value === self || container.store.peers.get(value))) return value;
  throw new HTTPException(400, { message: '"availability" must be "anywhere" or the id of this or a paired machine.' });
}

function parseSyncSecret(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new HTTPException(400, { message: '"syncSecret" must be true or false.' });
  return value;
}

function parseKind(value: unknown): ConnectionKind {
  if (typeof value !== 'string' || !CONNECTION_KINDS.includes(value as ConnectionKind)) {
    throw new HTTPException(400, { message: `"kind" must be one of: ${CONNECTION_KINDS.join(', ')}.` });
  }
  return value as ConnectionKind;
}

function getConnectionOrThrow(container: Container, id: string): Connection {
  const conn = container.store.connections.get(id);
  if (!conn) throw new HTTPException(404, { message: `Connection "${id}" not found.` });
  return conn;
}

/**
 * `openai_compatible` (unlike `ollama`, which falls back to a default local
 * URL) has no default host to talk to -- `buildProvider`
 * (packages/engine-aisdk/src/registry.ts) always throws `ConfigError` for
 * one with no `baseUrl`, which made every `/test`, `/discover-models`, and
 * real turn against such a connection fail. Rejected at creation so a new
 * connection can't be saved into a state that can only ever fail; existing
 * rows saved before this check existed are untouched (validation only ever
 * runs against a write) and are still handled gracefully -- `testConnection`
 * now classifies that same `ConfigError` into `{ok: false, message}` instead
 * of throwing (see `AiSdkChatEngine.testConnection`).
 */
function requireBaseUrlIfOpenaiCompatible(kind: ConnectionKind, baseUrl: string | null | undefined): void {
  // Generation connections have no default host either, and nothing to auto-detect.
  if (isGenerationKind(kind) && !baseUrl) {
    throw new HTTPException(400, { message: `"baseUrl" is required for a "${kind}" connection: it has no default host to talk to.` });
  }
  // fetch refuses such a URL, and every message naming it would show the password.
  if (isGenerationKind(kind) && baseUrl && hasUserinfo(baseUrl)) {
    throw new HTTPException(400, {
      message: '"baseUrl" can\'t hold a user name or password. Put "user:pass" in the API key field instead: an A1111 started with --api-auth takes it from there.',
    });
  }
  if (kind === 'openai_compatible' && !baseUrl) {
    throw new HTTPException(400, {
      message: '"baseUrl" is required for an "openai_compatible" connection: it has no default host to talk to.',
    });
  }
}

/**
 * Maps a `classifyProviderError` kind to an HTTP status a client can act on,
 * mirroring `/test` (which already turns the same underlying failure into a
 * helpful `{ok: false, message}` instead of letting it throw). `auth` is a
 * 400: the POST itself was fine, but this connection's *stored* credential
 * is wrong, retrying it verbatim will never succeed, and the client's actual
 * next step is to rotate the key via `PATCH .../:id` -- not retry, so 401/403
 * (which would read as *this* API's own bearer-token auth failing, per
 * app.ts's gate) would be misleading. `rate_limit` passes the provider's own
 * 429 straight through since it is the one kind worth a client
 * retry-with-backoff. Everything else (network failures, upstream 5xxs, and
 * kinds that don't really apply to a bare "list models" call --
 * content_filter/context_overflow/capability are turn-completion concepts --
 * but are still handled defensively) is reported as 502: OtherBench is acting as
 * a gateway to the provider here, and it is the provider's response that
 * failed, not this request.
 */
function statusForClassifiedError(kind: ErrorKind): 400 | 429 | 502 {
  if (kind === 'auth') return 400;
  if (kind === 'rate_limit') return 429;
  return 502;
}

/**
 * Reconciles freshly `DiscoveredModel[]` results against what is already
 * stored for this connection: a model id never seen before is inserted as
 * `source: 'discovered'`; one already stored with `source: 'discovered'` is
 * refreshed in place (same row, same id) rather than duplicated; one a user
 * added by hand OR has ever edited and saved via the Models panel
 * (`source: 'manual'` -- see the promotion in routes/models.ts's PATCH
 * handler) is left completely untouched, so re-running discovery can never
 * clobber a manual edit. This matters beyond the "added by hand" case: for
 * a connection kind whose discovery reports real values (currently only
 * Ollama, via `AiSdkChatEngine.seedOllamaCapabilities`), a `discovered` row
 * left unedited keeps tracking the provider on every re-run -- only an
 * edited row opts out. Every model one run inserts gets the same
 * `firstSeenAt`, which the Models page uses to tag what the latest run added.
 */
function upsertDiscoveredModels(container: Container, connectionId: string, discovered: DiscoveredModel[]): ModelInfo[] {
  const existingByModelId = new Map(container.store.models.list(connectionId).map((m) => [m.modelId, m]));
  const result: ModelInfo[] = [];
  const now = Date.now();

  for (const d of discovered) {
    const current = existingByModelId.get(d.modelId);
    if (!current) {
      result.push(
        container.store.models.create({
          id: randomUUID(),
          connectionId,
          modelId: d.modelId,
          displayName: d.displayName,
          source: 'discovered',
          supportsVision: d.supportsVision ?? false,
          supportsTools: d.supportsTools ?? false,
          supportsReasoning: false,
          contextWindow: d.contextWindow,
          maxOutput: null,
          priceInPer1m: null,
          priceOutPer1m: null,
          priceCachedPer1m: null,
          currency: 'USD',
          firstSeenAt: now,
        })
      );
    } else if (current.source === 'discovered') {
      result.push(
        container.store.models.update(current.id, {
          displayName: d.displayName,
          supportsVision: d.supportsVision ?? current.supportsVision,
          supportsTools: d.supportsTools ?? current.supportsTools,
          contextWindow: d.contextWindow ?? current.contextWindow,
        })
      );
    } else {
      result.push(current);
    }
  }

  return result;
}

/** How long a generation connection's Test or model listing may take. */
const MEDIA_TIMEOUT_MS = 15_000;

/** The request's signal with the time limit added, and the words for a failure under it. */
function mediaCall(conn: Connection, request: AbortSignal): { signal: AbortSignal; failure: (err: unknown) => string } {
  const timeout = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
  return {
    signal: AbortSignal.any([request, timeout]),
    failure: (err) =>
      timeout.aborted ? `${conn.baseUrl ? withoutUserinfo(conn.baseUrl) : conn.name} didn't answer within ${MEDIA_TIMEOUT_MS / 1000} seconds.` : (err instanceof Error ? err.message : String(err)).slice(0, 500),
  };
}

/** `ComfyUI 0.8.2 · NVIDIA GeForce RTX 3090, 24 GB`, leaving out what `/system_stats` didn't say. */
function comfyTestMessage(summary: { version: string; gpu: string | null; vramGb: number | null }): string {
  const card = summary.gpu === null ? null : summary.vramGb === null ? summary.gpu : `${summary.gpu}, ${summary.vramGb} GB`;
  return [`ComfyUI${summary.version ? ` ${summary.version}` : ''}`, card].filter((t) => t !== null).join(' · ');
}

/** A generation connection's Test: its backend's own check, reported as a chat test's is. ComfyUI also says its version and card. */
async function testGeneration(container: Container, conn: Connection, request: AbortSignal): Promise<ConnectionTestResult> {
  const startedAt = Date.now();
  const { signal, failure } = mediaCall(conn, request);
  let mc: MediaConnection;
  try {
    mc = await mediaConnectionOf(container, conn);
    await backendOf(container.store, mc).test(signal);
  } catch (err) {
    return { ok: false, message: failure(err), latencyMs: Date.now() - startedAt };
  }
  let message = 'Connected.';
  if (mc.kind === 'comfyui') {
    // It answered like ComfyUI; the details are extra, so missing ones don't fail the test.
    message = await comfySystemSummary(mc, signal).then(comfyTestMessage, () => message);
  }
  return { ok: true, message, latencyMs: Date.now() - startedAt };
}

/** A ComfyUI connection as the adapters take it, for a ComfyUI-only route. */
async function comfyConnectionOf(container: Container, conn: Connection, what: string): Promise<MediaConnection> {
  if (conn.kind !== 'comfyui') throw new HTTPException(400, { message: `Only a ComfyUI connection has ${what}.` });
  try {
    return await mediaConnectionOf(container, conn);
  } catch (err) {
    throw new HTTPException(400, { message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Its ChatGPT sign-in goes with a connection, and is revoked; what runs on it ends, and its folder goes. One that couldn't
 * be removed is tried again when OtherBench next starts.
 */
async function dropCodexSignIn(container: Container, connectionId: string): Promise<void> {
  void container.codex?.tidy();
  await container.codexSignIn?.connectionGone(connectionId).catch((err: unknown) => console.error(`[otherbench-server] couldn't remove the Codex sign-in of connection ${connectionId}:`, err));
}

/** Whether a connection's key goes to paired machines when nobody said. What signs in to Codex stays on this machine. */
function syncsSecretByDefault(kind: ConnectionKind): boolean {
  return kind !== 'codex';
}

export function connectionsRoutes(container: Container): Hono {
  const app = new Hono();

  app.get('/', (c) => c.json(container.store.connections.list()));

  app.post('/', async (c) => {
    const body = (await readJsonBody(c)) as ConnectionBody;
    const name = requireNonEmptyString(body.name, 'name');
    const kind = parseKind(body.kind);
    const baseUrl = optionalNullableString(body.baseUrl, 'baseUrl');
    const extraHeaders = optionalStringHeadersRecord(body.extraHeaders, 'extraHeaders');
    requireBaseUrlIfOpenaiCompatible(kind, baseUrl);

    const id = randomUUID();
    let secretRef: string | null = null;
    if (typeof body.apiKey === 'string' && body.apiKey.length > 0) {
      secretRef = connectionSecretRef(id);
      await container.secrets.set(secretRef, body.apiKey);
    } else if (body.apiKey !== undefined && body.apiKey !== null) {
      throw new HTTPException(400, { message: '"apiKey" must be a non-empty string, null, or omitted.' });
    }

    const created = container.store.connections.create({
      id,
      name,
      kind,
      baseUrl: baseUrl ?? null,
      secretRef,
      extraHeaders,
      status: 'unknown',
      statusMessage: null,
      checkedAt: null,
      // A loopback address is only reachable on this machine (v2 spec §5), unless the caller says otherwise.
      availability: body.availability !== undefined ? parseAvailability(container, body.availability) : defaultAvailability(kind, baseUrl ?? null, container.store.nodes.self().id),
      syncSecret: body.syncSecret !== undefined ? parseSyncSecret(body.syncSecret) : syncsSecretByDefault(kind),
    });
    return c.json(created, 201);
  });

  // Find ComfyUI: only when the user clicks, only the two fixed loopback addresses, and nothing is created.
  app.post('/find-comfyui', async (c) => {
    const found = await findComfyUI(c.req.raw.signal);
    return c.json(found ?? { found: false });
  });

  app.get('/:id', (c) => c.json(getConnectionOrThrow(container, c.req.param('id'))));

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = getConnectionOrThrow(container, id);
    const body = (await readJsonBody(c)) as ConnectionBody;

    const patch: Partial<Omit<Connection, 'id'>> = {};
    if (body.name !== undefined) patch.name = requireNonEmptyString(body.name, 'name');
    if (body.kind !== undefined) patch.kind = parseKind(body.kind);
    // Profiles and media choices point at a connection for what it is: one that makes images can't become a chat model, nor the other way.
    if (patch.kind !== undefined && isGenerationKind(patch.kind) !== isGenerationKind(existing.kind)) {
      throw new HTTPException(400, {
        message: isGenerationKind(existing.kind)
          ? "A generation connection can't become a chat connection. Add a new connection instead."
          : "A chat connection can't become a generation connection. Add a new connection instead.",
      });
    }
    if (body.baseUrl !== undefined) patch.baseUrl = optionalNullableString(body.baseUrl, 'baseUrl') ?? null;
    if (body.extraHeaders !== undefined) patch.extraHeaders = optionalStringHeadersRecord(body.extraHeaders, 'extraHeaders');

    // Only re-validated when the patch actually touches `kind` or `baseUrl`
    // -- a row already saved with kind: openai_compatible and no baseUrl
    // (from before this check existed, or restored from an older backup)
    // must stay editable for its other fields rather than being locked out
    // until the caller also supplies a baseUrl it didn't ask to change.
    if (patch.kind !== undefined || patch.baseUrl !== undefined) {
      requireBaseUrlIfOpenaiCompatible(patch.kind ?? existing.kind, patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl);
    }
    if (body.availability !== undefined) {
      patch.availability = parseAvailability(container, body.availability);
    } else if (patch.baseUrl !== undefined || patch.kind !== undefined) {
      // Re-pointed: where it can be used follows the new address.
      patch.availability = defaultAvailability(patch.kind ?? existing.kind, patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl, container.store.nodes.self().id);
    }
    if (body.syncSecret !== undefined) patch.syncSecret = parseSyncSecret(body.syncSecret);
    // Of another kind it follows that kind's default, but is never turned on by it: the user may have kept this key here.
    else if (patch.kind !== undefined && patch.kind !== existing.kind && !syncsSecretByDefault(patch.kind)) patch.syncSecret = false;

    if ('apiKey' in body) {
      if (body.apiKey === null) {
        if (existing.secretRef) await container.secrets.delete(existing.secretRef);
        patch.secretRef = null;
      } else if (typeof body.apiKey === 'string' && body.apiKey.length > 0) {
        const ref = existing.secretRef ?? connectionSecretRef(id);
        await container.secrets.set(ref, body.apiKey);
        patch.secretRef = ref;
      } else {
        throw new HTTPException(400, { message: '"apiKey" must be a non-empty string or null.' });
      }
    }

    const updated = container.store.transaction(() => {
      const before = getConnectionOrThrow(container, id);
      const saved = container.store.connections.update(id, patch);
      // As when a profile moves to another connection (routes/profiles.ts): the yes to the user's own settings was for the other engine.
      if (movesEngine(before, saved)) {
        for (const { id: profileId, connectionId, toolPolicy } of container.store.profiles.list()) {
          if (connectionId === id && toolPolicy.agentUserSettings === true) container.store.profiles.update(profileId, { toolPolicy: { ...toolPolicy, agentUserSettings: false } });
        }
      }
      return saved;
    });
    if (existing.kind === 'codex' && updated.kind !== 'codex') await dropCodexSignIn(container, id);
    // Taking its key away is signing out: Codex could go on with the key it was given for a few minutes.
    else if (existing.kind === 'codex' && existing.secretRef !== null && updated.secretRef === null) await container.codex?.endConnection(id);
    return c.json(updated);
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = getConnectionOrThrow(container, id);
    if (existing.secretRef) await container.secrets.delete(existing.secretRef);
    // Its profiles' chats go with it (ON DELETE CASCADE): so do their sandboxes.
    const profileIds = new Set(container.store.profiles.list().filter((p) => p.connectionId === id).map((p) => p.id));
    const chatIds = container.store.chats.list().filter((chat) => profileIds.has(chat.profileId)).map((chat) => chat.id);
    container.store.connections.delete(id);
    if (existing.kind === 'codex') await dropCodexSignIn(container, id);
    // Best effort, and before the sweep below, which can fail the request on purpose.
    for (const chatId of chatIds) {
      await container.sandbox?.release(chatId).catch((err: unknown) => console.error(`[otherbench-server] couldn't release the sandbox of chat ${chatId}:`, err));
    }
    // Its profiles and their chats went with it, inside the database. One of those chats may be in
    // control of the computer: its session ends and its reply is cancelled (spec 2026-10-12-computer-use-design section 1).
    await container.computer?.endIfChatGone();
    // Nor do their Claude Code processes and background helpers keep running.
    const goneChats = new Set(chatIds);
    container.engine.closeChats?.((chatId) => goneChats.has(chatId));
    void container.codex?.tidy();
    // Deleting a connection cascades away its models/profiles/chats and, in
    // turn, THEIR attachment rows (ON DELETE CASCADE) -- sweep for any blob
    // orphaned as a result. Filesystem-level failures are swallowed (see
    // sweepOrphanedBlobs's own doc) and can't turn this into a failed
    // request; a programming/wiring error is NOT swallowed and surfaces as
    // a 500 on purpose.
    await sweepOrphanedBlobs(container.store, container.blobStore);
    return c.body(null, 204);
  });

  app.post('/:id/test', async (c) => {
    const id = c.req.param('id');
    const conn = getConnectionOrThrow(container, id);
    // A generation connection is tested by its backend, never a chat engine.
    let result: ConnectionTestResult;
    if (isGenerationKind(conn.kind)) {
      result = await testGeneration(container, conn, c.req.raw.signal);
    } else {
      const apiKey = conn.secretRef ? await container.secrets.get(conn.secretRef) : null;
      result = await container.engine.testConnection(conn, apiKey);
    }
    container.store.connections.update(id, {
      status: result.ok ? 'ok' : 'error',
      statusMessage: result.message,
      checkedAt: Date.now(),
    });
    return c.json(result);
  });

  // The generation pickers: a generation connection's models or workflows, and for ComfyUI the model files it has.
  app.get('/:id/media-models', async (c) => {
    const conn = getConnectionOrThrow(container, c.req.param('id'));
    if (!isGenerationKind(conn.kind)) throw new HTTPException(400, { message: 'Only a generation connection has generation models.' });
    const media = c.req.query('media');
    if (media !== 'image' && media !== 'video') throw new HTTPException(400, { message: '"media" must be "image" or "video".' });
    // The loader the workflow's model file is on (`checkpointLoaderOf`), else the media's usual one.
    const asked = c.req.query('loader');
    if (asked !== undefined && !Object.hasOwn(CHECKPOINT_LOADERS, asked)) {
      throw new HTTPException(400, { message: `"loader" must be one of: ${Object.keys(CHECKPOINT_LOADERS).join(', ')}.` });
    }
    const loader: CheckpointLoader = (asked as CheckpointLoader | undefined) ?? mediaCheckpointLoader(media);
    const { signal, failure } = mediaCall(conn, c.req.raw.signal);
    let models: { id: string; label: string }[];
    let mc: MediaConnection;
    try {
      mc = await mediaConnectionOf(container, conn);
      models = await backendOf(container.store, mc).listModels(media, signal);
    } catch (err) {
      throw new HTTPException(502, { message: failure(err) });
    }
    if (mc.kind !== 'comfyui') return c.json({ models, checkpoints: [] });
    // The workflows are OtherBench's own: they are listed even when ComfyUI can't say which files it has.
    try {
      return c.json({ models, checkpoints: await comfyCheckpoints(mc, signal, loader) });
    } catch (err) {
      return c.json({ models, checkpoints: [], checkpointsError: failure(err) });
    }
  });

  // What ComfyUI already has: the workflows run from its own page, and its text-only templates. Read-only.
  app.get('/:id/comfy/recent', async (c) => {
    const conn = getConnectionOrThrow(container, c.req.param('id'));
    const mc = await comfyConnectionOf(container, conn, 'recently run workflows');
    const { signal, failure } = mediaCall(conn, c.req.raw.signal);
    try {
      return c.json(await recentWorkflows(mc, container.store.mediaWorkflows.list(), signal));
    } catch (err) {
      throw new HTTPException(502, { message: failure(err) });
    }
  });

  app.get('/:id/comfy/templates', async (c) => {
    const conn = getConnectionOrThrow(container, c.req.param('id'));
    const mc = await comfyConnectionOf(container, conn, 'templates');
    const { signal, failure } = mediaCall(conn, c.req.raw.signal);
    try {
      const templates = await textTemplates(mc, signal);
      return c.json(templates === 'unsupported' ? { unsupported: true } : { templates });
    } catch (err) {
      throw new HTTPException(502, { message: failure(err) });
    }
  });

  app.post('/:id/discover-models', async (c) => {
    const id = c.req.param('id');
    const conn = getConnectionOrThrow(container, id);
    if (isGenerationKind(conn.kind)) throw new HTTPException(400, { message: 'A generation connection has no chat models to discover.' });
    const apiKey = conn.secretRef ? await container.secrets.get(conn.secretRef) : null;

    let discovered: DiscoveredModel[];
    try {
      discovered = await container.engine.listModels(conn, apiKey);
    } catch (err) {
      // AiSdkChatEngine.listRealModels throws (APICallError on any non-2xx
      // response, a raw network error on a connection failure) rather than
      // returning a result object -- unlike testConnection, which already
      // catches and reports {ok: false, message}. Without this, a bad API
      // key or unreachable host surfaced here as an opaque 500 with a stack
      // trace to stderr (app.ts's onError catch-all), instead of a response
      // the client could act on.
      const classified = classifyProviderError(err);
      return c.json(classified, statusForClassifiedError(classified.kind));
    }

    const saved = upsertDiscoveredModels(container, id, discovered);
    return c.json(saved);
  });

  return app;
}
