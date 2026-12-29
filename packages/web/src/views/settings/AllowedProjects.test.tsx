import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AllowedProject } from '@otherbench/core/types/skill-library.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { library: { allowed: vi.fn(), takeBack: vi.fn() } } };
});

import { ApiError, api } from '../../state/api.js';
import { AllowedProjects } from './AllowedProjects.js';

const library = vi.mocked(api.library);
const one = (project: string, over: Partial<AllowedProject> = {}): AllowedProject => ({ project, folder: `${project}/.agents/skills`, kind: 'skills', state: 'there', ...over });
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

it('lists the projects of its own kind, says what became of a folder, and takes one back', async () => {
  library.allowed.mockResolvedValue({ projects: [one('/app'), one('/gone', { state: 'gone' }), one('//pc/share', { state: 'elsewhere' }), one('/cmds', { kind: 'commands' })] });
  render(<AllowedProjects kind="skills" canChange />);
  const user = userEvent.setup();
  const button = await screen.findByRole('button', { name: 'Take back /app' });
  expect(screen.getByRole('heading', { name: 'Projects you have allowed' })).toBeInTheDocument();
  expect(screen.queryByText('/cmds')).toBeNull();
  expect(screen.getByText(/isn't there any more/)).toBeInTheDocument();
  expect(screen.getByText(/another computer/)).toBeInTheDocument();
  library.takeBack.mockResolvedValue({ projects: [one('/gone', { state: 'gone' })] });
  await user.click(button);
  expect(library.takeBack).toHaveBeenCalledWith('/app/.agents/skills');
  await waitFor(() => expect(screen.queryByText('/app')).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('/app');
  expect(screen.getByRole('button', { name: 'Take back /gone' })).toHaveFocus();
  library.takeBack.mockResolvedValue({ projects: [] });
  await user.click(screen.getByRole('button', { name: 'Take back /gone' }));
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  expect(screen.getByRole('heading', { name: 'Projects you have allowed' })).toHaveFocus();
});

it('shows nothing when there is none, and no button where it may not be changed', async () => {
  library.allowed.mockResolvedValue({ projects: [] });
  const { container, rerender } = render(<AllowedProjects kind="commands" canChange />);
  await waitFor(() => expect(library.allowed).toHaveBeenCalled());
  expect(container.querySelector('h3')).toBeNull();
  library.allowed.mockResolvedValue({ projects: [one('/app')] });
  rerender(<AllowedProjects key="2" kind="skills" canChange={false} />);
  expect(await screen.findByText('/app')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});

it('looks again, and says why, when it could not be taken back', async () => {
  library.allowed.mockResolvedValueOnce({ projects: [one('/app')] }).mockResolvedValue({ projects: [] });
  library.takeBack.mockRejectedValue(new ApiError(403, 'Skills can be changed only in the OtherBench desktop app.'));
  render(<AllowedProjects kind="skills" canChange />);
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Take back /app' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('only in the OtherBench desktop app');
  await waitFor(() => expect(screen.queryByText('/app')).toBeNull());
  expect(screen.getByRole('heading', { name: 'Projects you have allowed' })).toHaveFocus();
});
