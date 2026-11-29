import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { createApp } from '../../src/app.js';
import { createContainer, type Container } from '../../src/container.js';

/**
 * Working on the PC's locked chats from the laptop (docs/features/guided-chats.md, "From another machine"): two real
 * servers, paired. The laptop types into a guided chat and a job chat the PC made; each turn runs on the PC, where the
 * chat's row is (and the add-on's tools run there); the laptop still can't take either over or widen it.
 */

interface Machine {
  id: string;
  container: Container;
  api: (method: string, path: string, body?: unknown) => Promise<Response>;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function machine(name: string): Promise<Machine> {
  const dir = mkdtempSync(join(tmpdir(), `otherbench-remote-locked-${name}-`));
  const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json'), peerPort: 0, peerHosts: ['127.0.0.1'] });
  container.store.nodes.rename(name);
  const app = createApp(container);
  cleanup.push(async () => {
    for (const m of container.store.messages.listByStatus('streaming')) container.turnRunner.cancel(m.id);
    const deadline = Date.now() + 3000;
    while (container.store.messages.listByStatus('streaming').length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    container.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    id: container.store.nodes.self().id,
    container,
    api: async (method, path, body) => app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  };
}

async function waitFor<T>(read: () => T | null | undefined, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function setup() {
  const pc = await machine('PC');
  const laptop = await machine('Laptop');
  const view = await pc.container.peers!.startPairing();
  await laptop.container.peers!.pairWith(view.addresses[0]!, view.code);

  const connection = (await (await pc.api('POST', '/api/connections', { name: 'Mock', kind: 'mock', availability: 'anywhere' })).json()) as { id: string };
  pc.container.store.models.create({
    id: 'mock-model', connectionId: connection.id, modelId: 'mock', displayName: 'Mock', source: 'manual', supportsVision: false, supportsTools: true,
    supportsReasoning: false, contextWindow: null, maxOutput: null, priceInPer1m: null, priceOutPer1m: null, priceCachedPer1m: null, currency: 'USD',
  });
  const profile = (await (await pc.api('POST', '/api/profiles', { name: 'Worker', connectionId: connection.id, modelId: 'mock', toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'always_ask' } })).json()) as { id: string };

  // The add-on on the PC: a guided chat with one tool, whose handler records where it ran.
  const calls: { chatId: string; machine: string }[] = [];
  const guided = pc.container.guided!.forAddon({ id: 'helper', name: 'Helper' });
  guided.handle({ mark_step: async (_args, call) => (calls.push({ chatId: call.chatId, machine: pc.container.store.nodes.self().name }), { marked: true }) });
  const { chatId: guidedId } = guided.createChat({
    title: 'VAT fixes', profileId: profile.id, instructions: 'Take them through it.', data: [{ label: 'Steps', text: '1. Fix line 6.' }],
    tools: [{ name: 'mark_step', description: 'Mark a step done.', parameters: { type: 'object', properties: {} } }],
  });

  // A job chat on the PC, in a job folder of its own.
  const jobFolder = mkdtempSync(join(tmpdir(), 'otherbench-remote-job-'));
  mkdirSync(join(jobFolder, '.git'));
  cleanup.push(() => rmSync(jobFolder, { recursive: true, force: true }));
  const { chatId: jobId } = pc.container.jobs!.createChat({ title: 'Job', folder: jobFolder, profileId: profile.id });

  await laptop.container.peers!.syncerOrNull()!.pullFrom(pc.id);
  return { pc, laptop, guidedId, jobId, profileId: profile.id, calls };
}

describe("a locked chat from another machine, typed into from there", () => {
  it('runs a guided turn on the machine that made it, with its add-on tool run there; the laptop still cannot take it over', async () => {
    const { pc, laptop, guidedId, profileId, calls } = await setup();
    const here = laptop.container.store.chats.get(guidedId)!;
    expect(here).toMatchObject({ runsOn: pc.id, locked: 'guided:helper' });
    expect(laptop.container.store.guidedChats.get(guidedId)).toBeNull();
    const shown = (await (await laptop.api('GET', `/api/chats/${guidedId}`)).json()) as Chat;
    expect(shown.guided).toMatchObject({ addonId: 'helper', here: false });

    const res = await laptop.api('POST', `/api/chats/${guidedId}/turns`, { parentId: null, parts: [{ type: 'text', text: 'Step 1 is done #call:mark_step' }], profileIds: [profileId] });
    expect(res.status).toBe(202);
    const replyId = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;

    // The PC ran it, as a guided turn: its add-on's handler was called there, for this chat.
    const reply = await waitFor(() => {
      const m = pc.container.store.messages.get(replyId);
      return m && m.status !== 'streaming' ? m : null;
    });
    expect(reply.status).toBe('complete');
    expect(calls).toEqual([{ chatId: guidedId, machine: 'PC' }]);
    expect(JSON.stringify(reply.parts)).toContain('Called mark_step: {\\"marked\\":true}');
    expect(pc.container.store.audit.list(guidedId).map((a) => a.grantedBy)).toContain('guided');

    // And the laptop has the reply.
    await laptop.container.peers!.syncerOrNull()!.pullFrom(pc.id);
    await waitFor(() => (laptop.container.store.messages.get(replyId)?.status === 'complete' ? true : null));

    // The laptop gained nothing: it still can't take the chat over, give it a folder or Auto.
    for (const body of [{ runsOn: laptop.id }, { autoMode: true }, { planMode: true }]) {
      expect((await laptop.api('PATCH', `/api/chats/${guidedId}`, body)).status, JSON.stringify(body)).toBe(409);
    }
    expect(laptop.container.store.chats.get(guidedId)!.runsOn).toBe(pc.id);
  }, 30_000);

  it('runs a job chat turn on the machine that made it, in its job folder; the laptop still cannot take it over', async () => {
    const { pc, laptop, jobId, profileId } = await setup();
    expect(laptop.container.store.chats.get(jobId)).toMatchObject({ runsOn: pc.id, locked: 'job' });
    const res = await laptop.api('POST', `/api/chats/${jobId}/turns`, { parentId: null, parts: [{ type: 'text', text: 'hello' }], profileIds: [profileId] });
    expect(res.status).toBe(202);
    const replyId = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;
    const reply = await waitFor(() => {
      const m = pc.container.store.messages.get(replyId);
      return m && m.status !== 'streaming' ? m : null;
    });
    expect(reply.status).toBe('complete');
    expect((await laptop.api('PATCH', `/api/chats/${jobId}`, { runsOn: laptop.id })).status).toBe(409);
  }, 30_000);
});
