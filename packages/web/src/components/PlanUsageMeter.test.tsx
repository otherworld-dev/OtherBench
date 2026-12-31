import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsage } from '@otherbench/core/types/usage.js';

vi.mock('../state/api.js', () => ({ api: { claude: { planUsage: vi.fn(), accounts: { list: vi.fn() } }, codex: { usage: vi.fn() } } }));

import { api } from '../state/api.js';
import { useClaudeAccounts } from '../state/claudeAccounts.js';
import { CodexUsageMeter, formatReset, PLAN_USAGE_POLL_MS, PlanUsageMeter, usageDetails } from './PlanUsageMeter.js';

const planUsage = vi.mocked(api.claude.planUsage);
const codexUsage = vi.mocked(api.codex.usage);
const at = (h: number, m: number, dayOffset = 0) => new Date(2026, 9, 7 + dayOffset, h, m).getTime();
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function reading(five: number, week: number, fable = 0): PlanUsage {
  return {
    fetchedAt: at(13, 30),
    windows: [
      { id: 'five_hour', label: '5-hour', percent: five, resetsAt: at(15, 10) },
      { id: 'seven_day', label: 'Weekly', percent: week, resetsAt: at(16, 0, 2) },
      { id: 'model:Fable', label: 'Fable weekly', percent: fable, resetsAt: null },
    ],
  };
}

/** Lets the meter's pending fetch settle. */
const settle = () => act(async () => {});

describe('PlanUsageMeter', () => {
  beforeEach(() => {
    planUsage.mockReset().mockResolvedValue({ usage: reading(7, 80) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the 5-hour, weekly and Fable weekly use, amber from 80% and red from 95%, with every window and reset time in its details', async () => {
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    const meter = screen.getByTestId('plan-usage');
    expect(meter).toHaveTextContent('5h 7% · week 80% · fable 0%');
    expect(screen.getByText('7%').className).toContain('text-muted');
    expect(screen.getByText('80%').className).toContain('--warn');
    expect(meter.title).toBe(usageDetails(reading(7, 80), Date.now()));
    expect(meter.title).toContain('Fable weekly: 0% used');
    expect(meter).toHaveAccessibleName(expect.stringContaining('Claude plan usage. 5-hour: 7% used'));

    planUsage.mockResolvedValue({ usage: reading(96, 50) });
    cleanup();
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByText('96%').className).toContain('--danger');
  });

  it("drops the 5h / week labels in a narrow composer, leaving the percentages (the tooltip still has every window)", async () => {
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    const label = screen.getByText('5h', { exact: false, selector: 'span span span' });
    expect(label).toHaveClass('@max-lg:hidden');
    // In a very narrow composer there's no room for it at all.
    expect(screen.getByTestId('plan-usage')).toHaveClass('@max-md:hidden');
  });

  it("shows a model's weekly use in its own colour, and leaves it out for a plan without one", async () => {
    planUsage.mockResolvedValue({ usage: reading(7, 20, 96) });
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByTestId('plan-usage')).toHaveTextContent('5h 7% · week 20% · fable 96%');
    expect(screen.getByText('96%').className).toContain('--danger');

    const plain = reading(7, 20);
    planUsage.mockResolvedValue({ usage: { ...plain, windows: plain.windows.filter((w) => w.id !== 'model:Fable') } });
    cleanup();
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByTestId('plan-usage').textContent).toBe('5h 7% · week 20%');
  });

  it('shows nothing when the login has no plan', async () => {
    planUsage.mockResolvedValue({ usage: null });
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.queryByTestId('plan-usage')).not.toBeInTheDocument();
  });

  it('reads again every 5 minutes, and asks for a fresh reading when a reply finishes', async () => {
    vi.useFakeTimers();
    const { rerender } = render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(planUsage).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLAN_USAGE_POLL_MS);
    });
    expect(planUsage).toHaveBeenCalledTimes(2);
    expect(planUsage).toHaveBeenLastCalledWith(false, undefined);

    rerender(<PlanUsageMeter busy account={null} />);
    await settle();
    expect(planUsage).toHaveBeenCalledTimes(2);
    planUsage.mockResolvedValue({ usage: reading(9, 81) });
    rerender(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(planUsage).toHaveBeenLastCalledWith(true, undefined);
    expect(screen.getByTestId('plan-usage')).toHaveTextContent('5h 9% · week 81%');
  });

  it('keeps the last reading when a later read fails', async () => {
    const { rerender } = render(<PlanUsageMeter busy account={null} />);
    await settle();
    planUsage.mockRejectedValue(new Error('offline'));
    rerender(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByTestId('plan-usage')).toHaveTextContent('5h 7% · week 80%');
  });
});

describe('PlanUsageMeter account', () => {
  const view = (slug: string, name: string, colour: string | null) => ({ slug, name, colour, configDir: null, main: slug === 'main', default: slug === 'main', limitedUntil: null, signedIn: true, email: null, subscriptionType: null, signingIn: false });
  beforeEach(() => {
    planUsage.mockReset().mockResolvedValue({ usage: reading(7, 80) });
    useClaudeAccounts.setState({ accounts: [view('main', 'Main', null), view('vh', 'VH', '#e0a030')] });
  });
  afterEach(cleanup);

  it('reads the chosen account and names it first in the tooltip', async () => {
    render(<PlanUsageMeter busy={false} account="vh" />);
    await settle();
    expect(planUsage).toHaveBeenCalledWith(false, 'vh');
    expect(screen.getByTestId('plan-usage').title.split('\n')[0]).toBe('VH');
  });

  it("names Main in the tooltip for a Default chat (no account), which runs on main", async () => {
    render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByTestId('plan-usage').title.split('\n')[0]).toBe('Main');
  });

  it('drops the previous reading on a switch, even when the next read fails', async () => {
    const { rerender } = render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(screen.getByTestId('plan-usage')).toBeInTheDocument();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    planUsage.mockRejectedValue(new Error('offline'));
    rerender(<PlanUsageMeter busy={false} account="vh" />);
    await settle();
    expect(screen.queryByTestId('plan-usage')).toBeNull();
  });

  it('reads again when the account changes', async () => {
    const { rerender } = render(<PlanUsageMeter busy={false} account={null} />);
    await settle();
    expect(planUsage).toHaveBeenLastCalledWith(false, undefined);
    rerender(<PlanUsageMeter busy={false} account="vh" />);
    await settle();
    expect(planUsage).toHaveBeenLastCalledWith(false, 'vh');
  });
});

describe('formatReset', () => {
  it('gives a time for today and a weekday and time for another day', () => {
    const now = at(13, 30);
    expect(formatReset(at(15, 10), now)).toBe(time(at(15, 10)));
    expect(formatReset(at(16, 0, 2), now)).toBe(`${new Date(at(16, 0, 2)).toLocaleDateString([], { weekday: 'short' })} ${time(at(16, 0, 2))}`);
  });
});

describe('CodexUsageMeter', () => {
  const seeAt = 'https://chatgpt.com/settings/usage';
  beforeEach(() => {
    codexUsage.mockReset().mockResolvedValue({ usage: null, seeAt });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("with none (always so on the plan route), the meter links to ChatGPT's usage page and shows no number", async () => {
    render(<CodexUsageMeter busy={false} connectionId="cx" />);
    await settle();
    expect(codexUsage).toHaveBeenCalledWith('cx');
    const link = screen.getByRole('link', { name: 'Plan usage' });
    expect(link).toHaveAttribute('href', seeAt);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.textContent).not.toMatch(/\d/);
    expect(screen.queryByTestId('plan-usage')).toBeNull();
  });

  it('shows the figures when Codex gives them, read again as a reply ends', async () => {
    const { rerender } = render(<CodexUsageMeter busy connectionId="cx" />);
    await settle();
    codexUsage.mockResolvedValue({ usage: { ...reading(7, 80), windows: reading(7, 80).windows.slice(0, 2) }, seeAt });
    rerender(<CodexUsageMeter busy={false} connectionId="cx" />);
    await settle();
    expect(screen.getByTestId('plan-usage')).toHaveTextContent('5h 7% · week 80%');
    expect(screen.getByTestId('plan-usage')).toHaveAccessibleName(expect.stringContaining('ChatGPT plan usage. 5-hour: 7% used'));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows nothing on an API key, or when it can not be read', async () => {
    codexUsage.mockResolvedValue({ usage: null, seeAt: null });
    const { container } = render(<CodexUsageMeter busy={false} connectionId="cx" />);
    await settle();
    expect(container).toBeEmptyDOMElement();
    codexUsage.mockRejectedValue(new Error('no'));
    cleanup();
    const failed = render(<CodexUsageMeter busy={false} connectionId="cx" />);
    await settle();
    expect(failed.container).toBeEmptyDOMElement();
  });
});
