import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { useChanged } from '../lib/useChanged.js';
import { Menu } from '../components/Menu.js';
import { tabShellClass } from '../components/tabStyles.js';
import { AgendaView } from '../components/AgendaView.js';
import { Inspector } from '../panes/Inspector.js';
import { useFeatures } from '../state/features.js';
import { isNextcloudPart, NEXTCLOUD_PARTS, useOtherBenchStore, type CodePanelTab, type NextcloudPart } from '../state/store.js';
import { FilesTab } from './FilesTab.js';
import { GitTab } from './GitTab.js';
import { useGitTab } from './git/gitTabState.js';
import { IssuesTab } from './IssuesTab.js';
import { NextcloudTab } from './NextcloudTab.js';
import { NotesTab } from './NotesTab.js';
import { panelApp, viewOwner } from './panelOwner.js';
import { useTerminalStatus } from './terminal/status.js';
import { TerminalTab } from './terminal/TerminalTab.js';
import { visibleTabs } from './visibleTabs.js';

/**
 * A tab in the strip: a panel tab, except that Deck, Wiki and Links share the one Nextcloud tab (spec
 * 2026-12-08-nextcloud-tab-design), which `codePanelTab` holds as the part that's open.
 */
type StripTab = Exclude<CodePanelTab, NextcloudPart> | 'nextcloud';

const BASE_TABS: { id: StripTab; label: string }[] = [
  { id: 'issues', label: 'Issues' },
  { id: 'nextcloud', label: 'Nextcloud' },
  { id: 'notes', label: 'Notes' },
  { id: 'files', label: 'Files' },
  { id: 'chat', label: 'Chat' },
];
/** Only where this server has terminals (spec 2026-10-21-code-terminal-design): a local server with a PTY. Terminal sits before Chat. */
const WITH_TERMINAL: { id: StripTab; label: string }[] = [...BASE_TABS.slice(0, -1), { id: 'terminal', label: 'Terminal' }, ...BASE_TABS.slice(-1)];
/** The tabs that use GitHub or Nextcloud, left out while it is turned off (Settings, Features). */
const GITHUB_TABS: ReadonlySet<StripTab> = new Set(['issues']);
/** The chat agenda (spec 2026-12-07-chat-agenda-design): first in the strip, so it never falls into More tabs; only while Settings has it on. */
const AGENDA_TAB: { id: StripTab; label: string } = { id: 'agenda', label: 'Agenda' };
/** The Git tab (spec 2026-12-08-git-tab-design): in the place of Issues, which becomes one of its views; only while Settings has it on. */
const GIT_TAB: { id: StripTab; label: string } = { id: 'git', label: 'Git' };
/** Width kept for the "»" button, and the gap between tabs, when working out how many tabs fit. */
const OVERFLOW_BUTTON_PX = 32;
const TAB_GAP_PX = 2;

/**
 * Code mode's right column (spec 2026-10-20-code-tab-design, layout A and
 * "Code is a whole-window mode"): Issues, Files, and Chat, which holds the
 * Inspector so nothing it shows is lost ("Calls I made"). It follows the
 * focused pane's app: the app chat's `appId`, or the app tab's id, so with two
 * app chats side by side the focused one wins. With neither (an empty pane)
 * there is no app to show. The Issues tab is the focused chat's own
 * (`IssuesTab`'s `owner`). The tab is remembered per browser
 * (`codePanelTab`). App.tsx renders this in place of the Inspector in Code
 * mode, docked or as the narrow overlay, and it collapses to a strip the same
 * way.
 */
export function CodePanel({ collapsed, onToggleCollapsed }: { collapsed: boolean; onToggleCollapsed: () => void }): JSX.Element {
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const chats = useOtherBenchStore((s) => s.chats);
  const apps = useOtherBenchStore((s) => s.apps);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const savedTab = useOtherBenchStore((s) => s.codePanelTab);
  const setTab = useOtherBenchStore((s) => s.setCodePanelTab);
  const terminals = useTerminalStatus()?.available === true;
  const github = useFeatures((s) => s.github);
  const nextcloud = useFeatures((s) => s.nextcloud);
  const agenda = useFeatures((s) => s.chatAgenda);
  const partsOn: Record<NextcloudPart, boolean> = { deck: useFeatures((s) => s.deck), wiki: useFeatures((s) => s.wiki), links: useFeatures((s) => s.links) };
  const lastPart = useOtherBenchStore((s) => s.nextcloudTab);
  // The Nextcloud tab's parts that are turned on; none while Nextcloud itself is off, and then there's no tab.
  const parts = nextcloud ? NEXTCLOUD_PARTS.filter((p) => partsOn[p]) : [];
  const gitTab = useFeatures((s) => s.gitTab);
  // With the Git tab on it takes Issues' place whether or not GitHub is on: its local views need no GitHub.
  const TABS = [...(agenda ? [AGENDA_TAB] : []), ...(terminals ? WITH_TERMINAL : BASE_TABS)]
    .map((t) => (gitTab && t.id === 'issues' ? GIT_TAB : t))
    .filter((t) => (github || !GITHUB_TABS.has(t.id)) && (t.id !== 'nextcloud' || parts.length > 0));
  // While the Git tab is on, a saved (or default) Issues tab is the Git tab. Only something that asked for Issues
  // (the Overview) opens it on its Issues view: `issuesRequested`, which the tab clears once it has.
  const issuesInGit = gitTab && savedTab === 'issues';
  const issuesRequested = useGitTab((s) => s.issuesRequested);
  const clearIssuesRequest = useGitTab((s) => s.clearIssuesRequest);
  // What a strip tab opens: the Nextcloud tab goes back to its last part, or the first one that's on.
  const target = (id: StripTab): CodePanelTab => (id === 'nextcloud' ? (parts.includes(lastPart) ? lastPart : (parts[0] ?? 'files')) : id);
  // A saved part that's turned off shows the first part on. A saved Terminal tab on a server without terminals (or before
  // that's known) shows the first tab; a Git tab that was turned off shows Issues; any other tab turned off shows Files.
  const tab: CodePanelTab = issuesInGit
    ? 'git'
    : isNextcloudPart(savedTab)
      ? parts.includes(savedTab)
        ? savedTab
        : (parts[0] ?? 'files')
      : TABS.some((t) => t.id === savedTab)
        ? savedTab
        : savedTab === 'terminal' && TABS[0]
          ? target(TABS[0].id)
          : savedTab === 'git' && TABS.some((t) => t.id === 'issues')
            ? 'issues'
            : 'files';
  const stripTab: StripTab = isNextcloudPart(tab) ? 'nextcloud' : tab;
  const tabRefs = useRef(new Map<StripTab, HTMLButtonElement>());
  const baseId = useId();
  const stripRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [fits, setFits] = useState(Number.POSITIVE_INFINITY);
  const [morePos, setMorePos] = useState<{ x: number; y: number } | null>(null);
  const tabKey = TABS.map((t) => t.id).join();

  // How many tabs fit: the strip's width against the tabs' natural widths (an
  // invisible row measures them). Without ResizeObserver (jsdom) all fit.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (collapsed || !strip || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => {
      const widths = Array.from(measureRef.current?.children ?? [], (el) => (el as HTMLElement).offsetWidth);
      if (widths.length === 0 || widths.every((w) => w === 0)) return;
      const total = widths.reduce((a, w) => a + w + TAB_GAP_PX, -TAB_GAP_PX);
      if (total <= strip.clientWidth) return setFits(widths.length);
      let room = strip.clientWidth - OVERFLOW_BUTTON_PX;
      let n = 0;
      for (const w of widths) {
        if (room < w) break;
        room -= w + TAB_GAP_PX;
        n++;
      }
      setFits(Math.max(1, n));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [collapsed, tabKey]);

  // The menu is anchored to the button; close it if the strip changes under it.
  if (useChanged([fits])) setMorePos(null);

  const { chat, appId, app } = panelApp(activeChatId, chats, apps);
  const profile = chat ? (profiles.find((p) => p.id === chat.profileId) ?? null) : null;

  const { shown, overflow } = visibleTabs(TABS, stripTab, fits);

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapsed}
        aria-label="Expand code panel"
        aria-expanded={false}
        className="flex h-full w-9 flex-col items-center justify-center gap-2 border-l border-[var(--border)] bg-[var(--bg-raised)] text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        <span className="[writing-mode:vertical-rl] text-xs tracking-wide">{TABS.find((t) => t.id === stripTab)?.label ?? 'Files'}</span>
      </button>
    );
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const next = e.key === 'ArrowRight' ? shown[(index + 1) % shown.length] : e.key === 'ArrowLeft' ? shown[(index + shown.length - 1) % shown.length] : e.key === 'Home' ? shown[0] : e.key === 'End' ? shown.at(-1) : undefined;
    if (!next) return;
    e.preventDefault();
    setTab(target(next.id));
    tabRefs.current.get(next.id)?.focus();
  }

  let body: JSX.Element;
  if (tab === 'agenda') {
    // The focused chat's, like the Chat tab; an app home has no chat, and AgendaView says so.
    body = (
      <div className="h-full min-h-0 overflow-y-auto p-3">
        <AgendaView key={chat?.id ?? 'none'} chatId={chat?.id ?? null} />
      </div>
    );
  } else if (tab === 'chat') {
    // The Inspector brings its own header; its ✕ collapses this whole panel, as it collapses itself in Chat mode.
    body = <Inspector chat={chat} profile={profile} collapsed={false} onToggleCollapsed={onToggleCollapsed} />;
  } else if (!app) {
    body = (
      <p data-testid="code-panel-empty" className="p-4 text-sm text-[var(--text-faint)]">
        {appId !== null ? "This chat's app isn't loaded." : 'Pick an app or a chat'}
      </p>
    );
  } else if (tab === 'git') {
    // Its own layout: a scrolling body over an action bar fixed at the foot. Each chat keeps its own view, as for Issues.
    const owner = viewOwner(app, chat);
    body = <GitTab key={owner} app={app} owner={owner} chat={chat?.appId === app.id ? chat : null} showIssues={issuesRequested} onShownIssues={clearIssuesRequest} />;
  } else if (tab === 'terminal') {
    // Its own layout: the strip and a screen that fills the panel. Keyed by app, so each app's tab starts fresh.
    body = <TerminalTab key={app.id} app={app} />;
  } else if (isNextcloudPart(tab)) {
    // Its own layout: the switcher, then the part, which scrolls. Deck and Wiki keep a view per chat, as Issues does.
    body = <NextcloudTab app={app} owner={viewOwner(app, chat)} parts={parts} part={tab} onPick={setTab} />;
  } else {
    // Each chat keeps its own Issues view (an issue open while it's worked on); an app home has one too.
    const issuesOwner = viewOwner(app, chat);
    body = (
      <div className="h-full min-h-0 overflow-y-auto p-3">
        {tab === 'issues' ? (
          <IssuesTab key={issuesOwner} app={app} owner={issuesOwner} />
        ) : tab === 'notes' ? (
          <NotesTab key={app.id} app={app} />
        ) : (
          <FilesTab key={app.id} app={app} chatId={chat?.appId === app.id && !chat.guided ? chat.id : null} />
        )}
      </div>
    );
  }

  return (
    <aside aria-label="Code panel" data-testid="code-panel" className="flex h-full w-full min-w-0 flex-col border-l border-[var(--border)] bg-[var(--bg-raised)]">
      <div className="flex items-center gap-2 border-b border-[var(--border)] px-2 pt-1.5">
        {/* overflow-hidden: the invisible measuring row below is as wide as every tab, and must never make the strip scroll. */}
        <div ref={stripRef} className="relative flex min-w-0 flex-1 items-end gap-0.5 overflow-hidden">
          <div ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex gap-0.5 whitespace-nowrap">
            {TABS.map((t) => (
              <span key={t.id} className="border px-2 py-1 text-xs">
                {t.label}
              </span>
            ))}
          </div>
          <div role="tablist" aria-label="Panel" className="flex min-w-0 items-end gap-0.5">
          {shown.map((t, i) => (
            <button
              key={t.id}
              ref={(el) => {
                if (el) tabRefs.current.set(t.id, el);
                else tabRefs.current.delete(t.id);
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${t.id}`}
              data-testid={`code-panel-tab-${t.id}`}
              aria-selected={stripTab === t.id}
              aria-controls={`${baseId}-body`}
              tabIndex={stripTab === t.id ? 0 : -1}
              onClick={() => setTab(target(t.id))}
              onKeyDown={(e) => onKeyDown(e, i)}
              className={`${tabShellClass(stripTab === t.id, false)} px-2 py-1 text-xs ${stripTab === t.id ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'}`}
            >
              {t.label}
            </button>
          ))}
          </div>
          {overflow.length > 0 && (
            <button
              ref={moreRef}
              type="button"
              aria-label="More tabs"
              aria-haspopup="menu"
              aria-expanded={morePos !== null}
              onClick={() => {
                const rect = moreRef.current?.getBoundingClientRect();
                setMorePos(rect ? { x: rect.left, y: rect.bottom } : { x: 0, y: 0 });
              }}
              className="shrink-0 rounded px-2 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-sunken)]"
            >
              »
            </button>
          )}
        </div>
        {/* At most a quarter of the header, so a long name can't push the tabs into More tabs; the full name is its title. */}
        {app && (
          <span data-testid="code-panel-app-name" className="mb-1 min-w-0 max-w-[25%] truncate text-xs text-[var(--text-muted)]" title={app.name}>
            {app.name}
          </span>
        )}
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label="Collapse code panel"
          aria-expanded={true}
          className="mb-1 shrink-0 text-[var(--text-muted)] hover:text-[var(--text)]"
        >
          ✕
        </button>
      </div>
      {morePos && overflow.length > 0 && (
        <Menu
          label="More tabs"
          position={morePos}
          items={overflow.map((t) => ({ id: t.id, label: t.label, onSelect: () => setTab(target(t.id)) }))}
          onClose={(reason) => {
            setMorePos(null);
            if (reason === 'dismiss') moreRef.current?.focus();
          }}
        />
      )}
      <div id={`${baseId}-body`} role="tabpanel" aria-labelledby={`${baseId}-tab-${stripTab}`} className="min-h-0 flex-1">
        {body}
      </div>
    </aside>
  );
}
