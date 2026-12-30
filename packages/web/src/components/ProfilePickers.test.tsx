import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type JSX } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Profile } from '@otherbench/core/types/config.js';
import { ComparePicker, groupProfiles, isClaudeCodeProfile, ProfilePicker } from './ProfilePickers.js';

const conn = (id: string, kind: Connection['kind'], baseUrl: string | null = null): Connection => ({ id, kind, baseUrl }) as Connection;
const prof = (id: string, connectionId: string): Profile => ({ id, name: `Name ${id}`, modelId: `model-${id}`, connectionId, archivedAt: null }) as Profile;

const CONNECTIONS = [conn('mock', 'mock'), conn('oll', 'ollama'), conn('oai', 'openai'), conn('goo', 'google'), conn('cc', 'claude_code')];
const PROFILES = [prof('misc', 'mock'), prof('qwen', 'oll'), prof('gpt', 'oai'), prof('sonnet', 'cc'), prof('flash', 'goo'), prof('opus', 'cc')];
const ORDER = ['Claude', 'Gemini', 'OpenAI', 'Local', 'Other'];

function Pickers({ profiles, choose = vi.fn(async () => {}), toggle = vi.fn(), selected = ['misc'] }: { profiles: Profile[]; choose?: (id: string) => Promise<void>; toggle?: (id: string) => void; selected?: string[] }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  return (
    <>
      <ProfilePicker profiles={profiles} connections={CONNECTIONS} primaryProfile={profiles[0]!} selectedProfileIds={selected} pickerOpen={open} setPickerOpen={setOpen} choosePrimaryProfile={choose} />
      <ComparePicker profiles={profiles} connections={CONNECTIONS} comparedProfiles={[]} selectedProfileIds={selected} comparePickerOpen={compareOpen} setComparePickerOpen={setCompareOpen} togglePickerProfile={toggle} />
    </>
  );
}

const openProfiles = (): Promise<void> => userEvent.click(screen.getByRole('button', { name: /^Name misc/ }));
const openCompare = (): Promise<void> => userEvent.click(screen.getByRole('button', { name: 'Compare' }));
const headings = (list: HTMLElement): string[] => within(list).queryAllByRole('group').map((g) => document.getElementById(g.getAttribute('aria-labelledby')!)!.textContent);

afterEach(cleanup);

describe('a Codex profile', () => {
  const connections = [conn('cx', 'codex'), conn('cc', 'claude_code')];

  it('is not taken for Claude Code, and says whose tools it has', async () => {
    expect(isClaudeCodeProfile(prof('gpt', 'cx'), connections)).toBe(false);
    expect(isClaudeCodeProfile(prof('opus', 'cc'), connections)).toBe(true);
    render(<ProfilePicker profiles={[prof('gpt', 'cx')]} connections={connections} primaryProfile={null} selectedProfileIds={[]} pickerOpen setPickerOpen={vi.fn()} choosePrimaryProfile={vi.fn(async () => {})} />);
    expect(screen.getByRole('option').textContent).toContain('Codex tools');
  });
});

describe('groupProfiles', () => {
  it('groups by who runs the model, in a set order, keeps the order inside a group and leaves empty groups out', () => {
    expect(groupProfiles(PROFILES, CONNECTIONS).map((g) => [g.group, g.profiles.map((p) => p.id)])).toEqual([
      ['claude', ['sonnet', 'opus']],
      ['gemini', ['flash']],
      ['openai', ['gpt']],
      ['local', ['qwen']],
      ['other', ['misc']],
    ]);
  });

  it('goes by where the connection points, and keeps a profile whose connection is gone, under Other', () => {
    const connections = [conn('far', 'claude_code', 'https://api.example.com'), conn('near', 'openai_compatible', 'http://127.0.0.1:8080')];
    expect(groupProfiles([prof('a', 'far'), prof('b', 'near'), prof('c', 'gone')], connections).map((g) => [g.group, g.profiles.map((p) => p.id)])).toEqual([
      ['local', ['b']],
      ['other', ['a', 'c']],
    ]);
  });
});

describe('the profile and compare lists', () => {
  it('head each group in the profile list', async () => {
    render(<Pickers profiles={PROFILES} />);
    await openProfiles();
    const list = screen.getByRole('listbox', { name: 'Profile' });
    expect(headings(list)).toEqual(ORDER);
    expect(within(within(list).getByRole('group', { name: 'Claude' })).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Name sonnet'),
      expect.stringContaining('Name opus'),
    ]);
  });

  it('head each group in the compare list, without one for the profile already chosen', async () => {
    render(<Pickers profiles={PROFILES} />);
    await openCompare();
    const list = screen.getByRole('listbox', { name: 'Compare profiles' });
    expect(headings(list)).toEqual(['Claude', 'Gemini', 'OpenAI', 'Local']);
    expect(within(within(list).getByRole('group', { name: 'Local' })).getByRole('checkbox', { name: 'Name qwen' })).toBeInTheDocument();
  });

  it('show no heading when there is only one group', async () => {
    render(<Pickers profiles={[prof('misc', 'mock'), prof('more', 'mock')]} />);
    await openProfiles();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByText('Other')).toBeNull();
    await openCompare();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('are worked by keyboard: Tab goes from profile to profile past the headings, Enter picks and Space ticks', async () => {
    const choose = vi.fn(async () => {});
    const toggle = vi.fn();
    const user = userEvent.setup();
    render(<Pickers profiles={PROFILES} choose={choose} toggle={toggle} />);
    await user.tab();
    await user.keyboard('{Enter}');
    for (const id of ['sonnet', 'opus', 'flash']) {
      await user.tab();
      expect(screen.getByRole('option', { name: new RegExp(`Name ${id}`) })).toHaveFocus();
    }
    await user.keyboard('{Enter}');
    expect(choose).toHaveBeenCalledExactlyOnceWith('flash');

    screen.getByRole('button', { name: 'Compare' }).focus();
    await user.keyboard('{Enter}');
    await user.tab();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('checkbox', { name: 'Name flash' })).toHaveFocus();
    await user.keyboard(' ');
    expect(toggle).toHaveBeenCalledExactlyOnceWith('flash');
  });
});
