import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Profile } from '@otherbench/core/types/config.js';
import type { ImportableSkill, LibrarySkill, SkillLibraryView } from '@otherbench/core/types/skill-library.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return {
    ...actual,
    api: {
      library: { skills: vi.fn(), check: vi.fn(), view: vi.fn(), preview: vi.fn(), import: vi.fn(), remove: vi.fn(), useLibraryCopy: vi.fn() },
      profiles: { patch: vi.fn() },
    },
  };
});

import { ApiError, api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { claudeLines, leftOutText, SkillsPanel } from './SkillsPanel.js';
import { ProfileSkills } from './SkillSwitch.js';

const library = vi.mocked(api.library);

const connection = (id: string, kind: Connection['kind']): Connection => ({ id, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
const profile = (id: string, over: Partial<Profile> = {}): Profile => ({
  ...{ id, name: `Profile ${id}`, description: null, colour: null, connectionId: 'api', modelId: 'm', systemPrompt: null, params: {} },
  ...{ toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null },
  ...over,
});
const skill = (name: string, over: Partial<LibrarySkill> = {}): LibrarySkill => ({ name, description: `About ${name}.`, licence: 'MIT', hash: 'h', folder: `/lib/${name}`, imported: null, claude: [{ folder: '/claude/skills', state: 'copied', why: null }], newer: null, ...over });
const view = (...skills: LibrarySkill[]): SkillLibraryView => ({ skills, problems: [], replacedFolder: '/data/library/replaced' });
const importable = (name: string, over: Partial<ImportableSkill> = {}): ImportableSkill => ({
  ...{ name, description: `About ${name}.`, license: null, level: 'machine', folder: `/from/${name}`, hash: `hash-${name}`, files: 2, bytes: 2048, paths: ['SKILL.md', 'run.sh'] },
  ...{ text: `Text of ${name}`, textCut: false, licenceText: null, tied: false, leftOut: [], exists: false, existing: null },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  library.check.mockRejectedValue(new ApiError(403, 'not here'));
  library.skills.mockResolvedValue(view(skill('a'), skill('b')));
  vi.mocked(api.profiles.patch).mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().profiles.find((p) => p.id === id)!, ...(body as Partial<Profile>) }));
  useOtherBenchStore.setState({ connections: [connection('api', 'mock'), connection('claude', 'claude_code')], profiles: [profile('1', { isDefault: true }), profile('2', { skillsOff: ['b'] }), profile('3', { connectionId: 'claude' })] });
});
afterEach(cleanup);

describe('the list', () => {
  it('shows each skill with its licence and what Claude has of it', async () => {
    library.skills.mockResolvedValue(view(skill('a'), skill('b', { licence: null, imported: { from: '/x', edited: true }, claude: [{ folder: '/claude/skills', state: 'off', why: "Claude's skills folder is a link, so OtherBench leaves it alone." }] })));
    render(<SkillsPanel />);
    const a = await screen.findByTestId('skill-a');
    expect(a).toHaveTextContent('About a.');
    expect(a).toHaveTextContent('This computer · Licence: MIT');
    expect(a).toHaveTextContent('Claude uses this.');
    expect(within(a).queryByRole('button', { name: /library's copy/ })).toBeNull();
    const b = screen.getByTestId('skill-b');
    expect(b).toHaveTextContent('No licence found · Changed since it was imported');
    expect(b).toHaveTextContent("Claude doesn't have this. Claude's skills folder is a link");
  });

  it('shows the later look, once Claude’s folders were checked', async () => {
    library.check.mockResolvedValue(view(skill('a', { claude: [{ folder: '/claude/skills', state: 'from-plugin', why: null }] })));
    render(<SkillsPanel />);
    expect(await screen.findByText('Claude has this from a plugin.')).toBeInTheDocument();
  });

  it('says so when it may not be seen here', async () => {
    library.skills.mockRejectedValue(new ApiError(403, 'Skills can only be seen at this computer.'));
    render(<SkillsPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Skills can only be seen at this computer.');
    expect(screen.queryByRole('button', { name: 'Import from a folder' })).toBeNull();
  });

  it('names the folder only when several of Claude’s differ', () => {
    const one = { folder: '/a', state: 'copied', why: null } as const;
    expect(claudeLines([one, { ...one, folder: '/b' }])).toEqual(['Claude uses this.']);
    expect(claudeLines([one, { folder: '/b', state: 'edited', why: null }])).toEqual(['/a: Claude uses this.', '/b: Claude uses a copy you changed.']);
    expect(claudeLines([])).toEqual([]);
  });

  it('shows a skill as plain text, markup and comments too', async () => {
    library.view.mockResolvedValue({ name: 'a', description: 'd', licence: null, licenceText: null, text: '<img src=x> <!-- hidden --> **bold**', textCut: false, paths: ['SKILL.md'] });
    render(<SkillsPanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'View a' }));
    expect(await screen.findByRole('region', { name: 'The text of a' })).toHaveTextContent('<img src=x> <!-- hidden --> **bold**');
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('on or off for a profile', () => {
  it('switches a skill for the chosen profile, and the profile form shows the same', async () => {
    render(
      <>
        <SkillsPanel />
        <ProfileSkillsOf id="2" />
      </>
    );
    await screen.findByTestId('skill-a');
    const form = await screen.findByTestId('profile-skills');
    await within(form).findByRole('checkbox', { name: 'Use a in Profile 2' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Profile' }), '2');
    const page = within(screen.getByTestId('skills-list'));
    expect(page.getByRole('checkbox', { name: 'Use b in Profile 2' })).not.toBeChecked();
    await userEvent.click(page.getByRole('checkbox', { name: 'Use a in Profile 2' }));
    expect(api.profiles.patch).toHaveBeenCalledWith('2', { skillsOff: ['b', 'a'] });
    await waitFor(() => expect(within(form).getByRole('checkbox', { name: 'Use a in Profile 2' })).not.toBeChecked());
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Use b in Profile 2' }));
    await waitFor(() => expect(page.getByRole('checkbox', { name: 'Use b in Profile 2' })).toBeChecked());
    expect(api.profiles.patch).toHaveBeenLastCalledWith('2', { skillsOff: ['a'] });
  });

  it('loses none of two changes made at once', async () => {
    render(<SkillsPanel />);
    const a = await screen.findByRole('checkbox', { name: 'Use a in Profile 1' });
    await Promise.all([userEvent.click(a), userEvent.click(screen.getByRole('checkbox', { name: 'Use b in Profile 1' }))]);
    await waitFor(() => expect(useOtherBenchStore.getState().profiles[0]!.skillsOff).toEqual(['a', 'b']));
  });

  it('has nothing to switch for a profile on Claude Code', async () => {
    render(<SkillsPanel />);
    await screen.findByTestId('skill-a');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Profile' }), '3');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(/runs on Claude Code/)).toBeInTheDocument();
  });

  function ProfileSkillsOf({ id }: { id: string }) {
    const found = useOtherBenchStore((s) => s.profiles.find((p) => p.id === id));
    return found ? <ProfileSkills profile={found} /> : null;
  }
});

describe('importing', () => {
  async function look(...skills: ImportableSkill[]): Promise<void> {
    library.preview.mockResolvedValue({ folder: '/real/from', skills, problems: [] });
    render(<SkillsPanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Import from a folder' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Folder' }), '/link{Enter}');
    if (skills[0]) await screen.findByTestId(`import-skill-${skills[0].name}`);
  }

  it('shows what is in the folder, and imports what is ticked as it was shown', async () => {
    library.import.mockResolvedValue({ imported: ['c'], replaced: [], failed: [] });
    await look(importable('c', { leftOut: [{ path: '.env', why: 'secret' }] }), importable('d'), importable('docx', { tied: true, license: 'Proprietary' }));
    expect(screen.getByText('A skill is instructions your AIs will follow. Import only what you trust.')).toBeInTheDocument();
    expect(screen.getByTestId('import-skill-c')).toHaveTextContent('No licence found · 2 files, 2 KB');
    expect(screen.getByTestId('import-skill-c')).toHaveTextContent('1 left out: .env (may hold secrets).');
    expect(screen.getByRole('checkbox', { name: 'Import docx' })).toBeDisabled();
    expect(screen.getByTestId('import-skill-docx')).toHaveTextContent("only allows its use with Anthropic’s services");
    await userEvent.click(screen.getByRole('checkbox', { name: 'Import d' }));
    await userEvent.click(screen.getByRole('button', { name: 'Import 1 skill' }));
    expect(library.import).toHaveBeenCalledWith('/real/from', [{ name: 'c', hash: 'hash-c' }]);
    expect(await screen.findByTestId('skills-said')).toHaveTextContent('Imported c.');
    expect(screen.queryByTestId('skills-import')).toBeNull();
  });

  it('asks before replacing one the user has changed', async () => {
    library.import.mockResolvedValue({ imported: ['c'], replaced: [{ name: 'c', to: '/data/library/replaced/c' }], failed: [] });
    await look(importable('c', { exists: true, existing: { version: 'v1', is: 'edited' } }));
    expect(screen.getByRole('checkbox', { name: 'Import c' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Import 0 skills' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Import c' }));
    await userEvent.click(screen.getByRole('button', { name: 'Import 1 skill' }));
    const question = screen.getByRole('alertdialog');
    expect(question).toHaveTextContent('You have changed c since importing it. What is there now goes to /data/library/replaced.');
    expect(library.import).not.toHaveBeenCalled();
    await userEvent.click(within(question).getByRole('button', { name: 'Replace' }));
    expect(library.import).toHaveBeenCalledWith('/real/from', [{ name: 'c', hash: 'hash-c', replace: 'v1' }]);
    expect(await screen.findByTestId('skills-said')).toHaveTextContent('The old c is now in /data/library/replaced/c');
  });

  it('says why a folder was refused, and drops what was shown when the folder is edited', async () => {
    await look(importable('c'));
    await userEvent.type(screen.getByRole('textbox', { name: 'Folder' }), 'x');
    expect(screen.queryByTestId('import-skill-c')).toBeNull();
    library.preview.mockRejectedValue(new ApiError(400, 'That folder is on another computer.'));
    await userEvent.click(screen.getByRole('button', { name: 'Look in this folder' }));
    expect(await screen.findByTestId('skills-import-error')).toHaveTextContent('another computer');
  });

  it('shows an update before it is made', async () => {
    library.skills.mockResolvedValue(view(skill('a', { newer: { name: 'a', from: '/cache/2.0.0/skills/a', version: '2.0.0' } })));
    library.preview.mockResolvedValue({ folder: '/cache/2.0.0/skills/a', skills: [importable('a', { exists: true, existing: { version: 'v1', is: 'as-imported' } })], problems: [] });
    library.import.mockResolvedValue({ imported: ['a'], replaced: [], failed: [] });
    render(<SkillsPanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Update a to 2.0.0' }));
    await screen.findByTestId('import-skill-a');
    expect(library.preview).toHaveBeenCalledExactlyOnceWith('/cache/2.0.0/skills/a');
    await userEvent.click(screen.getByRole('button', { name: 'Update' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Replace' }));
    expect(library.import).toHaveBeenCalledWith('/cache/2.0.0/skills/a', [{ name: 'a', hash: 'hash-a', replace: 'v1' }]);
  });

  it('says what was left out, and why', () => {
    expect(leftOutText([])).toBeNull();
    expect(leftOutText([{ path: '.env', why: 'secret' }, { path: 'a/node_modules', why: 'node_modules' }, { path: 'k.pem', why: 'secret' }])).toBe('3 left out: .env, k.pem (may hold secrets); a/node_modules (packages that can be installed again).');
  });
});

describe('removing, and Claude’s own copy', () => {
  it('asks, and says where it went', async () => {
    library.remove.mockResolvedValue({ to: '/data/library/replaced/a-2026-12-29' });
    render(<SkillsPanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove a' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('/data/library/replaced');
    expect(library.remove).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByTestId('skills-said')).toHaveTextContent('It is now in /data/library/replaced/a-2026-12-29'));
  });

  it.each(['own-copy', 'edited'] as const)('puts the library’s copy in place of one that is %s, after asking', async (state) => {
    library.skills.mockResolvedValue(view(skill('a', { claude: [{ folder: '/claude/skills', state, why: null }] })));
    library.useLibraryCopy.mockResolvedValue(view(skill('a')));
    render(<SkillsPanel />);
    await userEvent.click(await screen.findByRole('button', { name: "Use the library's copy of a" }));
    const question = screen.getByRole('alertdialog');
    expect(question).toHaveTextContent('The one there now goes to /data/library/replaced.');
    await userEvent.click(within(question).getByRole('button', { name: "Use the library's copy" }));
    expect(library.useLibraryCopy).toHaveBeenCalledWith('a');
    expect(await screen.findByText('Claude uses this.')).toBeInTheDocument();
  });
});
