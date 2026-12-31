import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobPolicy } from '../src/domain/job.js';
import { TurnRunner } from '../src/domain/turn.js';
import type { EngineEvent } from '../src/ports/chat-engine.js';
import { FakeChatEngine, InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

const usage = { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 };
const finish: EngineEvent = { type: 'finish', usage, finishReason: 'stop' };

/** A profile with everything a job may never have switched on. */
function wideProfile(): ResolvedProfile {
  return {
    id: 'profile-1',
    name: 'Wide open',
    description: null,
    colour: null,
    connectionId: 'conn-1',
    modelId: 'model-1',
    systemPrompt: 'Push to GitHub when done.',
    params: {},
    toolPolicy: { fs: 'readwrite', shell: true, shellRuns: 'host', mcpServerIds: ['github'], approvalMode: 'ask_on_mutate', browser: true, computer: true, sandboxHosts: ['github.com'], agentUserSettings: true },
    isDefault: false,
    archivedAt: null,
    useGlobalMemory: true,
    connection: { id: 'conn-1', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
    apiKey: null,
    model: null,
  };
}

let jobDir: string;
let otherDir: string;
beforeEach(() => {
  jobDir = mkdtempSync(join(tmpdir(), 'otherbench-jobturn-'));
  otherDir = mkdtempSync(join(tmpdir(), 'otherbench-jobturn-other-'));
});
afterEach(() => {
  rmSync(jobDir, { recursive: true, force: true });
  rmSync(otherDir, { recursive: true, force: true });
});

function jobChat(store: InMemoryStore, root: string, extra: Record<string, unknown> = {}): void {
  store.chats.create({
    id: 'job-chat',
    title: 'Job',
    profileId: 'profile-1',
    headMessageId: null,
    workspace: { kind: 'machine', nodeId: store.nodes.self().id, root },
    pinned: false,
    archivedAt: null,
    autoMode: true,
    planMode: true,
    ...extra,
  } as never);
}

describe('TurnRunner in a job chat', () => {
  it('runs every turn under the job policy and marks the request, whatever profile it was sent with', async () => {
    const store = new InMemoryStore();
    jobChat(store, jobDir, { folders: [{ workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: otherDir }, access: 'readwrite' }] });
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: (id) => (id === 'job-chat' ? jobDir : null) });

    // Sent as attended, with the chat's Auto and Plan mode on, on a profile with everything allowed.
    await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const req = engine.requests[0]!;
    expect(req.job).toBe(true);
    expect(req.profile.toolPolicy).toEqual(jobPolicy());
    expect(req.profile.useGlobalMemory).toBe(false);
    expect(req.autoMode).toBe(false);
    expect(req.plan).toBeUndefined();
    expect(req.folders).toBeUndefined();
    expect(req.workspaceRoot).toBe(jobDir);
  });

  it("keeps a scheduled-style auto flag from turning on in a job", async () => {
    const store = new InMemoryStore();
    jobChat(store, jobDir);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => jobDir });
    await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()], unattended: true, unattendedAuto: true });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    expect(engine.requests[0]!.autoMode).toBe(false);
    expect(engine.requests[0]!.unattended).toBe(true);
  });

  it("refuses to run once the chat's folder is no longer its job folder", async () => {
    const store = new InMemoryStore();
    jobChat(store, otherDir);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => jobDir });
    const { assistantMessageIds } = await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    expect(store.messages.get(assistantMessageIds[0]!)!.error?.message).toMatch(/isn't its job folder/);
  });

  it("refuses a Codex profile, which can't run jobs yet", async () => {
    const store = new InMemoryStore();
    jobChat(store, jobDir);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => jobDir });
    const codex = wideProfile();
    codex.connection = { ...codex.connection, kind: 'codex' };
    const { assistantMessageIds } = await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [codex] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    expect(store.messages.get(assistantMessageIds[0]!)!.error?.message).toBe("Codex can't run jobs yet. Choose another profile.");
  });

  it('fails closed when the job lookup throws', async () => {
    const store = new InMemoryStore();
    jobChat(store, jobDir);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, {
      jobFolderFor: () => {
        throw new Error('database is locked');
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { assistantMessageIds } = await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    errors.mockRestore();
  });

  it("keeps the app's notes and its linked project's instructions and memory out of a job chat in an app", async () => {
    const store = new InMemoryStore();
    store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
    store.projectMemory.save('proj', 'PROJECT-MEMORY', 'user', null);
    store.apps.create({ id: 'app-1', name: 'Shop', linkedProjectId: 'proj' });
    store.appNotes.save('app-1', '## Gotchas\n- APP-NOTE', null, 1);
    jobChat(store, jobDir, { appId: 'app-1', projectId: null });
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => jobDir });
    await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const req = engine.requests[0]!;
    const sent = JSON.stringify([req.profile.systemPrompt, req.messages]);
    for (const secret of ['APP-NOTE', 'PROJECT-INSTRUCTIONS', 'PROJECT-MEMORY']) expect(sent).not.toContain(secret);
  });

  /** A job chat in an app with notes and a linked project, and a global note and About you. */
  function knowingStore(): InMemoryStore {
    const store = new InMemoryStore();
    store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
    store.projectMemory.save('proj', 'PROJECT-MEMORY', 'user', null);
    store.apps.create({ id: 'app-1', name: 'Shop', linkedProjectId: 'proj' });
    store.appNotes.save('app-1', '## Gotchas\n- APP-NOTE', null, 1);
    store.globalMemory.saveNote('GLOBAL-NOTE', 'user', null);
    store.globalMemory.saveAbout('ABOUT-YOU');
    jobChat(store, jobDir, { appId: 'app-1', projectId: null });
    return store;
  }

  async function sentBy(store: InMemoryStore, jobAppContextFor: (chatId: string) => boolean, asJob = true): Promise<string> {
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => (asJob ? jobDir : null), jobAppContextFor });
    await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const req = engine.requests[0]!;
    if (asJob) {
      // Still a job in every other way.
      expect(req.job).toBe(true);
      expect(req.profile.toolPolicy).toEqual(jobPolicy());
    }
    return JSON.stringify([req.profile.systemPrompt, req.messages]);
  }

  it('would give the same chat global memory and About you if it were not a job (so the checks below can fail)', async () => {
    const sent = await sentBy(knowingStore(), () => false, false);
    for (const known of ['GLOBAL-NOTE', 'ABOUT-YOU']) expect(sent).toContain(known);
  });

  it("gives a job chat made with its app's knowledge the app's notes and linked project, never global memory, About you or the profile's prompt", async () => {
    const sent = await sentBy(knowingStore(), () => true);
    for (const known of ['APP-NOTE', 'PROJECT-INSTRUCTIONS', 'PROJECT-MEMORY']) expect(sent).toContain(known);
    for (const kept of ['GLOBAL-NOTE', 'ABOUT-YOU', 'Push to GitHub when done.']) expect(sent).not.toContain(kept);
  });

  it("gives a job chat nothing of its app's when the lookup says no, or fails", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const lookup of [() => false, () => { throw new Error('database is locked'); }]) {
      const sent = await sentBy(knowingStore(), lookup);
      for (const known of ['APP-NOTE', 'PROJECT-INSTRUCTIONS', 'PROJECT-MEMORY', 'GLOBAL-NOTE', 'ABOUT-YOU']) expect(sent).not.toContain(known);
    }
    errors.mockRestore();
  });

  it('leaves every other chat alone', async () => {
    const store = new InMemoryStore();
    jobChat(store, jobDir);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { jobFolderFor: () => null });
    await runner.run({ chatId: 'job-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    expect(engine.requests[0]!.job).toBeUndefined();
    expect(engine.requests[0]!.profile.toolPolicy.mcpServerIds).toEqual(['github']);
    expect(engine.requests[0]!.autoMode).toBe(true);
  });
});
