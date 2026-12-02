import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Store } from '@otherbench/core/ports/store.js';
import { SqliteStore } from '../../src/store.js';
import { freshDb } from '../helpers.js';

const row = (chatId: string, addonId = 'helper', createdAt = 1) => ({
  chatId,
  addonId,
  addonName: 'Helper',
  instructions: 'Take them through it.',
  data: [{ label: 'Steps', text: '1. Do it.' }],
  tools: [{ name: 'mark_step', description: 'Mark a step.', parameters: { type: 'object', properties: { n: { type: 'number' } } } }],
  createdAt,
});

describe.each([
  ['SqliteStore', (): Store => new SqliteStore(freshDb())],
  ['InMemoryStore', (): Store => new InMemoryStore()],
])('guidedChats (%s)', (_name, make) => {
  it('keeps what a guided chat was given, open until ended', () => {
    const store = make();
    store.guidedChats.add(row('chat-1'));
    expect(store.guidedChats.get('chat-1')).toEqual({ ...row('chat-1'), unattended: false, endedReason: null });
  });

  it('keeps that its add-on works in it with nobody there', () => {
    const store = make();
    store.guidedChats.add({ ...row('chat-1'), unattended: true });
    expect(store.guidedChats.get('chat-1')!.unattended).toBe(true);
  });

  it('gives null for any other chat', () => {
    expect(make().guidedChats.get('nope')).toBeNull();
  });

  it("lists one add-on's chats, oldest first, and nobody else's", () => {
    const store = make();
    store.guidedChats.add(row('later', 'helper', 5));
    store.guidedChats.add(row('other', 'someone-else', 2));
    store.guidedChats.add(row('first', 'helper', 3));
    expect(store.guidedChats.listForAddon('helper').map((r) => r.chatId)).toEqual(['first', 'later']);
  });

  it('ends a chat once, keeping the first reason', () => {
    const store = make();
    store.guidedChats.add(row('chat-1'));
    store.guidedChats.end('chat-1', 'it was taken back.');
    store.guidedChats.end('chat-1', 'again');
    expect(store.guidedChats.get('chat-1')!.endedReason).toBe('it was taken back.');
  });

  it('rolls back with the transaction it was added in', () => {
    const store = make();
    expect(() =>
      store.transaction(() => {
        store.guidedChats.add(row('chat-1'));
        throw new Error('half way');
      })
    ).toThrow('half way');
    expect(store.guidedChats.get('chat-1')).toBeNull();
  });
});
