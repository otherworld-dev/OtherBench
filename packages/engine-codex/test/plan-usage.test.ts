import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import { mergeRateLimits, stillOpen } from '../src/plan-usage.js';
import type { RateLimitSnapshot } from '../src/protocol/v2/RateLimitSnapshot.js';
import { deferred } from '../src/within.js';
import { EngineChat } from './engine-chat.js';
import { windows } from './hook-helpers.js';
import type { Script } from './scripted-codex.js';

const NOW = Date.UTC(2026, 11, 31, 12);
const secs = (hours: number): number => NOW / 1000 + hours * 3600;
const window = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null = null) => ({ usedPercent, windowDurationMins, resetsAt });
const limits = (over: Partial<RateLimitSnapshot>): RateLimitSnapshot =>
  ({ limitId: 'codex', limitName: null, normalModelSlug: null, primary: null, secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null, ...over });

describe('what Codex says of the plan', () => {
  it('rate-limit data fills the meter as 5-hour and weekly', () => {
    expect(mergeRateLimits(null, limits({ primary: window(12, 300, secs(2)), secondary: window(40, 10_080, secs(50)) }), NOW)).toEqual({
      fetchedAt: NOW,
      windows: [
        { id: 'five_hour', label: '5-hour', percent: 12, resetsAt: NOW + 2 * 3_600_000 },
        { id: 'seven_day', label: 'Weekly', percent: 40, resetsAt: NOW + 50 * 3_600_000 },
      ],
    });
  });

  it('goes by how long a window is, not by where it stands, and leaves out one it has no name for', () => {
    expect(mergeRateLimits(null, limits({ primary: window(40, 10_080), secondary: window(12, 299) }), NOW)?.windows.map((w) => [w.id, w.percent])).toEqual([['five_hour', 12], ['seven_day', 40]]);
    expect(mergeRateLimits(null, limits({ primary: window(40, 43_200), secondary: window(12, null) }), NOW)).toBeNull();
  });

  it('keeps a window an update says nothing of, and takes nothing from one with only nulls or about another limit', () => {
    const before = mergeRateLimits(null, limits({ primary: window(12, 300), secondary: window(40, 10_080) }), NOW)!;
    expect(mergeRateLimits(before, limits({ primary: window(15, 300) }), NOW + 1)?.windows.map((w) => w.percent)).toEqual([15, 40]);
    expect(mergeRateLimits(before, limits({}), NOW + 1)).toBe(before);
    expect(mergeRateLimits(before, limits({ limitId: 'codex_other', primary: window(99, 300) }), NOW + 1)).toBe(before);
    expect(mergeRateLimits(null, limits({}), NOW)).toBeNull();
  });

  it('drops a window once it has reset, as nothing says what is used since', () => {
    const usage = mergeRateLimits(null, limits({ primary: window(12, 300, secs(2)), secondary: window(40, 10_080, secs(50)) }), NOW)!;
    expect(stillOpen(usage, NOW + 3 * 3_600_000)?.windows.map((w) => w.id)).toEqual(['seven_day']);
    expect(stillOpen(usage, NOW + 60 * 3_600_000)).toBeNull();
  });
});

describe.runIf(windows)('planUsage', () => {
  let chat: EngineChat;
  let account: string;
  beforeEach(() => {
    account = 'a1';
    chat = new EngineChat({ account: () => account });
  });
  afterEach(() => chat.clean());
  const connection = (): EngineRequest['profile']['connection'] => chat.request().profile.connection;

  it('gives what the last reply was told, for that account only, and starts no Codex for it', async () => {
    expect(await chat.engine.planUsage(connection())).toBeNull();
    expect(chat.codex.servers).toHaveLength(0);
    chat.codex.scripts = [(turn) => { turn.server.say('account/rateLimits/updated', { rateLimits: limits({ primary: window(12, 300) }) }); turn.done(); }];
    await chat.send('x');
    expect((await chat.engine.planUsage(connection()))?.windows).toMatchObject([{ id: 'five_hour', percent: 12 }]);
    expect(await chat.engine.planUsage({ ...connection(), id: 'other' })).toBeNull();
    expect(chat.codex.servers).toHaveLength(1);
    account = 'a2';
    expect(await chat.engine.planUsage(connection())).toBeNull();
  });

  it("keeps the new account's figures when a reply of the old one says more", async () => {
    const says = (percent: number): Script => (turn) => { turn.server.say('account/rateLimits/updated', { rateLimits: limits({ primary: window(percent, 300) }) }); turn.done(); };
    const old = deferred<void>();
    chat.codex.scripts = [async (turn) => { await old.promise; await says(90)(turn); }, says(12)];
    const slow = chat.engine.stream(chat.request({ messages: [chat.message('user', 'x')] }))[Symbol.asyncIterator]();
    const first = slow.next();
    await vi.waitFor(() => expect(chat.codex.asked('turn/start')).toHaveLength(1));
    account = 'a2';
    await chat.send('y', { profileId: 'p2' });
    old.resolve(undefined);
    for (let step = await first; !step.done; step = await slow.next());
    expect((await chat.engine.planUsage(connection()))?.windows).toMatchObject([{ percent: 12 }]);
  });
});
