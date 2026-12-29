import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { WaitingCommands, WaitingSkills } from '@otherbench/core/types/skill-library.js';

vi.mock('../state/api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../state/api.js')>()), api: { library: { waiting: vi.fn(), allow: vi.fn(), waitingCommands: vi.fn(), allowCommands: vi.fn() } } }));

import { ApiError, api } from '../state/api.js';
import { emitAppEvent } from '../state/appEventListeners.js';
import { ProjectSkillsLine } from './ProjectSkillsLine.js';

const library = vi.mocked(api.library);
const chat = (over: Partial<Chat> = {}): Chat => ({ id: 'c1', workspaceRoot: '/project', headMessageId: 'm1', ...over }) as Chat;
const waiting = (hash: string, ...names: string[]): WaitingSkills => ({
  folder: '/project/.agents/skills',
  hash,
  skills: names.map((name) => ({ name, description: `About ${name}.`, licence: null, licenceText: null, text: `Text of ${name}`, textCut: false, paths: ['SKILL.md'] })),
});

const commands = (hash: string, ...names: string[]): WaitingCommands => ({
  folder: '/project/.agents/commands',
  hash,
  commands: names.map((name) => ({ name, description: `About ${name}.`, argumentHint: '[version]', text: `Text of ${name}` })),
  others: ['run.sh'],
  broken: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  library.waitingCommands.mockResolvedValue({ waiting: null });
});
afterEach(cleanup);

it('is one line, and shows the folder, the skills and their text before allowing what was shown', async () => {
  library.waiting.mockResolvedValue({ waiting: waiting('h1', 'a', 'b') });
  library.allow.mockResolvedValue(undefined);
  render(<ProjectSkillsLine chat={chat()} />);
  expect(await screen.findByTestId('project-skills-line')).toHaveTextContent('This project has 2 skills that wait for you to allow them.');
  await userEvent.click(screen.getByRole('button', { name: 'Look at them' }));
  const dialog = screen.getByRole('dialog', { name: "This project's skills" });
  expect(dialog).toHaveTextContent('/project/.agents/skills');
  expect(dialog).toHaveTextContent('About b.');
  await userEvent.click(within(dialog).getByRole('button', { name: 'View a' }));
  expect(within(dialog).getByRole('region', { name: 'The text of a' })).toHaveTextContent('Text of a');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Allow these 2 skills' }));
  expect(library.allow).toHaveBeenCalledWith('c1', 'h1');
  await waitFor(() => expect(screen.queryByTestId('project-skills-line')).toBeNull());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it("says what Claude's copy goes without, with nothing to open first", async () => {
  const found = waiting('h1', 'a', 'b');
  found.skills[0]!.leftOutForClaude = ['hooks', 'allowed-tools'];
  library.waiting.mockResolvedValue({ waiting: found });
  render(<ProjectSkillsLine chat={chat()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Look at them' }));
  expect(screen.getByTestId('waiting-skill-a')).toHaveTextContent("Left out of Claude's copy: hooks, allowed-tools.");
  expect(screen.getByTestId('waiting-skill-b')).not.toHaveTextContent('Left out');
});

it('goes from every pane on the project once allowed in one', async () => {
  library.waiting.mockResolvedValue({ waiting: waiting('h1', 'a') });
  render(
    <>
      <ProjectSkillsLine chat={chat()} />
      <ProjectSkillsLine chat={chat({ id: 'c2' })} />
    </>
  );
  await waitFor(() => expect(screen.getAllByTestId('project-skills-line')).toHaveLength(2));
  library.waiting.mockResolvedValue({ waiting: null });
  // As the server says, to this window and the others.
  emitAppEvent({ type: 'project-skills-changed' });
  await waitFor(() => expect(screen.queryAllByTestId('project-skills-line')).toHaveLength(0));
  expect(library.waiting).toHaveBeenLastCalledWith('c2');
});

it('keeps showing what was opened when they change meanwhile, and the refusal leads to a new look', async () => {
  library.waiting.mockResolvedValue({ waiting: waiting('h2', 'a') });
  const { rerender } = render(<ProjectSkillsLine chat={chat()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Look at it' }));
  library.waiting.mockResolvedValue({ waiting: waiting('h3', 'a', 'planted') });
  rerender(<ProjectSkillsLine chat={chat({ headMessageId: 'm2' })} />);
  await waitFor(() => expect(library.waiting).toHaveBeenCalledTimes(2));
  library.allow.mockRejectedValue(new ApiError(409, "The project's skills changed since they were shown."));
  await userEvent.click(screen.getByRole('button', { name: 'Allow this skill' }));
  expect(library.allow).toHaveBeenCalledWith('c1', 'h2');
  expect(await screen.findByRole('alert')).toHaveTextContent('changed since');
  await userEvent.click(screen.getByRole('button', { name: 'Look again' }));
  expect(await screen.findByTestId('waiting-skill-planted')).toBeInTheDocument();
});

it('goes away with Not now, and comes back when the skills change', async () => {
  library.waiting.mockResolvedValue({ waiting: waiting('h4', 'a') });
  const { rerender } = render(<ProjectSkillsLine chat={chat()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Look at it' }));
  await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
  expect(screen.queryByTestId('project-skills-line')).toBeNull();
  library.waiting.mockResolvedValue({ waiting: waiting('h5', 'a') });
  rerender(<ProjectSkillsLine chat={chat({ headMessageId: 'm2' })} />);
  expect(await screen.findByTestId('project-skills-line')).toBeInTheDocument();
});

it('shows nothing with no folder, with none waiting, or where it may not ask', async () => {
  const { rerender } = render(<ProjectSkillsLine chat={chat({ workspaceRoot: null })} />);
  expect(library.waiting).not.toHaveBeenCalled();
  library.waiting.mockResolvedValue({ waiting: null });
  rerender(<ProjectSkillsLine chat={chat()} />);
  await waitFor(() => expect(library.waiting).toHaveBeenCalledTimes(1));
  library.waiting.mockRejectedValue(new ApiError(403, 'no'));
  rerender(<ProjectSkillsLine chat={chat({ headMessageId: 'm3' })} />);
  await waitFor(() => expect(library.waiting).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId('project-skills-line')).toBeNull();
});

it('counts skills and commands on the one line, and allows each apart', async () => {
  library.waiting.mockResolvedValue({ waiting: waiting('h6', 'a', 'b') });
  library.waitingCommands.mockResolvedValue({ waiting: commands('k6', 'release') });
  library.allow.mockResolvedValue(undefined);
  library.allowCommands.mockResolvedValue(undefined);
  render(<ProjectSkillsLine chat={chat()} />);
  expect(await screen.findByTestId('project-skills-line')).toHaveTextContent('This project has 2 skills and 1 command that wait for you to allow them.');
  await userEvent.click(screen.getByRole('button', { name: 'Look at them' }));
  const dialog = screen.getByRole('dialog', { name: "This project's skills and commands" });
  expect(dialog).toHaveTextContent('/project/.agents/commands');
  expect(dialog).toHaveTextContent('Also in this folder, and not a command: run.sh');
  expect(within(dialog).getByTestId('waiting-command-release')).toHaveTextContent('/release[version]');
  await userEvent.click(within(dialog).getByRole('button', { name: 'View /release' }));
  expect(within(dialog).getByRole('region', { name: 'The text of /release' })).toHaveTextContent('Text of release');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Allow this command' }));
  expect(library.allowCommands).toHaveBeenCalledWith('c1', 'k6');
  expect(library.allow).not.toHaveBeenCalled();
  await waitFor(() => expect(within(dialog).queryByTestId('waiting-command-release')).toBeNull());
  // The skills still wait, there and on the line.
  expect(screen.getByTestId('project-skills-line')).toHaveTextContent('This project has 2 skills that wait');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Allow these 2 skills' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByTestId('project-skills-line')).toBeNull();
});

it('says a command where only one waits, and a failure to read the skills does not hide it', async () => {
  library.waiting.mockRejectedValue(new ApiError(500, 'no'));
  library.waitingCommands.mockResolvedValue({ waiting: commands('k7', 'release') });
  render(<ProjectSkillsLine chat={chat()} />);
  expect(await screen.findByTestId('project-skills-line')).toHaveTextContent('This project has a command that waits for you to allow it.');
  await userEvent.click(screen.getByRole('button', { name: 'Look at it' }));
  await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
  expect(screen.queryByTestId('project-skills-line')).toBeNull();
});

it("says so when a command file can't be used, and shows why with nothing to allow", async () => {
  library.waiting.mockResolvedValue({ waiting: null });
  library.waitingCommands.mockResolvedValue({ waiting: { ...commands('k8'), broken: [{ name: 'start.md', problem: 'It has no header.' }] } });
  render(<ProjectSkillsLine chat={chat()} />);
  expect(await screen.findByTestId('project-skills-line')).toHaveTextContent("This project has a command file that can't be used.");
  await userEvent.click(screen.getByRole('button', { name: 'Look at it' }));
  const dialog = screen.getByRole('dialog', { name: "This project's commands" });
  expect(dialog).toHaveTextContent("start.md can't be used. It has no header.");
  expect(within(dialog).queryByRole('button', { name: /^Allow/ })).toBeNull();
});
