import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '@otherbench/core/domain/settings.js';
import { useFeatures } from '../../state/features.js';
import { useOtherBenchStore } from '../../state/store.js';

vi.mock('../../state/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../state/api.js')>()),
  api: { settings: { get: vi.fn(), patch: vi.fn() } },
}));

import { api, ApiError } from '../../state/api.js';
import { EngineDefaultsSection } from './EngineDefaultsSection.js';

const patch = vi.mocked(api.settings.patch);

beforeEach(() => {
  patch.mockReset().mockImplementation(async (body) => ({ ...DEFAULT_APP_SETTINGS, ...body }));
  useFeatures.setState({ engineDefaults: {} });
  useOtherBenchStore.setState({
    machines: { self: { id: 'here', name: 'PC' }, peers: [] } as never,
    connections: [{ id: 'k-cc', kind: 'claude_code' }, { id: 'k-g', kind: 'google' }, { id: 'k-i', kind: 'comfyui' }] as never,
    profiles: [
      { id: 'cc', name: 'CC', connectionId: 'k-cc', archivedAt: null },
      { id: 'flash', name: 'Flash', connectionId: 'k-g', archivedAt: null },
      { id: 'pro', name: 'Pro', connectionId: 'k-g', archivedAt: null },
      { id: 'old', name: 'Old', connectionId: 'k-g', archivedAt: 3 },
      { id: 'img', name: 'Img', connectionId: 'k-i', archivedAt: null },
    ] as never,
  });
});
afterEach(cleanup);

describe('EngineDefaultsSection', () => {
  it('has a choice for each AI that has a profile, and saves the one made', async () => {
    render(<EngineDefaultsSection />);
    expect(screen.getAllByRole('combobox').map((s) => s.getAttribute('aria-label'))).toEqual(['Claude profile to carry on with', 'Gemini profile to carry on with']);
    const gemini = screen.getByLabelText('Gemini profile to carry on with');
    expect(within(gemini).getAllByRole('option').map((o) => o.textContent)).toEqual(['First one (Flash)', 'Flash', 'Pro']);
    await userEvent.selectOptions(gemini, 'pro');
    expect(patch).toHaveBeenCalledWith({ engineDefaults: { gemini: 'pro' } });
    await waitFor(() => expect(gemini).toHaveValue('pro'));
    expect(useFeatures.getState().engineDefaults).toEqual({ gemini: 'pro' });
    await userEvent.selectOptions(gemini, '');
    expect(patch).toHaveBeenLastCalledWith({ engineDefaults: {} });
  });

  it('shows a default that is gone as none, and drops it at the next save', async () => {
    useFeatures.setState({ engineDefaults: { gemini: 'deleted', codex: 'gone-too' } });
    render(<EngineDefaultsSection />);
    expect(screen.getByLabelText('Gemini profile to carry on with')).toHaveValue('');
    await userEvent.selectOptions(screen.getByLabelText('Claude profile to carry on with'), 'cc');
    expect(patch).toHaveBeenCalledWith({ engineDefaults: { claude: 'cc' } });
  });

  it('says why a save failed and keeps the old choice', async () => {
    patch.mockRejectedValue(new ApiError(400, 'No such profile.'));
    render(<EngineDefaultsSection />);
    await userEvent.selectOptions(screen.getByLabelText('Gemini profile to carry on with'), 'pro');
    expect(await screen.findByRole('alert')).toHaveTextContent('No such profile.');
    expect(screen.getByLabelText('Gemini profile to carry on with')).toHaveValue('');
  });

  it('shows nothing with no chat profile', () => {
    useOtherBenchStore.setState({ profiles: [] });
    const { container } = render(<EngineDefaultsSection />);
    expect(container).toBeEmptyDOMElement();
  });
});
