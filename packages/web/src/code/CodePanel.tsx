import { useId, useRef, type JSX } from 'react';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import type { Profile } from '@otherbench/core/types/config.js';
import { AgendaView } from '../components/AgendaView.js';
import { Inspector } from '../panes/Inspector.js';
import { RowResizer } from '../panes/RowResizer.js';
import { clampShare, DEFAULT_CODE_PANEL_LAYOUT, pickTab, resolveHalves, SHARE_MAX, SHARE_MIN } from '../state/codePanelLayout.js';
import { useFeatures } from '../state/features.js';
import { isNextcloudPart, NEXTCLOUD_PARTS, useOtherBenchStore, type CodePanelTab, type NextcloudPart } from '../state/store.js';
import { FilesTab } from './FilesTab.js';
import { GitTab } from './GitTab.js';
import { useGitTab } from './git/gitTabState.js';
import { IssuesTab } from './IssuesTab.js';
import { NextcloudTab } from './NextcloudTab.js';
import { NotesTab } from './NotesTab.js';
import { panelApp, viewOwner } from './panelOwner.js';
import { PanelTabStrip, type PanelTabDef } from './PanelTabStrip.js';
import { useTerminalStatus } from './terminal/status.js';
import { TerminalTab } from './terminal/TerminalTab.js';

/**
 * A tab in the strip: a panel tab, except that Deck, Wiki and Links share the one Nextcloud tab (spec
 * 2026-12-08-nextcloud-tab-design), which `codePanelTab` (or the bottom half's tab) holds as the part that's open.
 */
type StripTab = Exclude<CodePanelTab, NextcloudPart> | 'nextcloud';
const stripOf = (tab: CodePanelTab): StripTab => (isNextcloudPart(tab) ? 'nextcloud' : tab);

const BASE_TABS: PanelTabDef<StripTab>[] = [
  { id: 'issues', label: 'Issues' },
  { id: 'nextcloud', label: 'Nextcloud' },
  { id: 'notes', label: 'Notes' },
  { id: 'files', label: 'Files' },
  { id: 'chat', label: 'Chat' },
];
/** Only where this server has terminals (spec 2026-10-21-code-terminal-design): a local server with a PTY. Terminal sits before Chat. */
const WITH_TERMINAL: PanelTabDef<StripTab>[] = [...BASE_TABS.slice(0, -1), { id: 'terminal', label: 'Terminal' }, ...BASE_TABS.slice(-1)];
/** The tabs that use GitHub, left out while it is turned off (Settings, Features). */
const GITHUB_TABS: ReadonlySet<StripTab> = new Set(['issues']);
/** The chat agenda (spec 2026-12-07-chat-agenda-design): first in the strip, so it never falls into More tabs; only while Settings has it on. */
const AGENDA_TAB: PanelTabDef<StripTab> = { id: 'agenda', label: 'Agenda' };
/** The Git tab (spec 2026-12-08-git-tab-design): in the place of Issues, which becomes one of its views; only while Settings has it on. */
const GIT_TAB: PanelTabDef<StripTab> = { id: 'git', label: 'Git' };
/** How far one arrow-key press on the drag bar moves the split. */
const SHARE_STEP = 0.05;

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
 *
 * It can split into two halves (spec 2026-12-08-terminal-placement-design), each with its own strip and any tab,
 * never the same one twice (`codePanelLayout`, state/codePanelLayout.ts). ⬓ shows or hides the bottom half. While
 * the terminal lives under the chat (TerminalDock), Terminal is in neither strip.
 */
export function CodePanel({ collapsed, onToggleCollapsed }: { collapsed: boolean; onToggleCollapsed: () => void }): JSX.Element {
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const chats = useOtherBenchStore((s) => s.chats);
  const apps = useOtherBenchStore((s) => s.apps);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const savedTab = useOtherBenchStore((s) => s.codePanelTab);
  const layout = useOtherBenchStore((s) => s.codePanelLayout);
  const setHalves = useOtherBenchStore((s) => s.setCodePanelHalves);
  const setLayout = useOtherBenchStore((s) => s.setCodePanelLayout);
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
    .filter((t) => (github || !GITHUB_TABS.has(t.id)) && (t.id !== 'nextcloud' || parts.length > 0) && !(t.id === 'terminal' && layout.terminal === 'chat'));
  // Only something that asked for Issues (the Overview) opens the Git tab on its Issues view: `issuesRequested`, which the tab clears once it has.
  const issuesRequested = useGitTab((s) => s.issuesRequested);
  const clearIssuesRequest = useGitTab((s) => s.clearIssuesRequest);
  // What a strip tab opens: the Nextcloud tab goes back to its last part, or the first one that's on.
  const target = (id: StripTab): CodePanelTab => (id === 'nextcloud' ? (parts.includes(lastPart) ? lastPart : (parts[0] ?? 'files')) : id);
  // A saved tab as this panel has it now: Issues is the Git tab while that is on, and a Git tab turned off is Issues; a
  // saved part that's turned off shows the first part on (with none on, the tab is gone and the fallbacks apply).
  const normal = (t: CodePanelTab): CodePanelTab =>
    gitTab && t === 'issues' ? 'git' : !gitTab && t === 'git' ? 'issues' : isNextcloudPart(t) && !parts.includes(t) ? (parts[0] ?? t) : t;
  const available = TABS.map((t) => target(t.id));
  // A saved Terminal tab on a server without terminals (or before that's known) shows the first tab; any other tab turned off shows Files.
  const halves = (split: boolean): { top: CodePanelTab; bottom: CodePanelTab | null } => resolveHalves(available, normal(savedTab), { ...layout, split, lower: normal(layout.lower) });
  const { top, bottom } = halves(layout.split);
  const baseId = useId();
  const halvesRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef({ share: layout.share, height: 1 });

  const { chat, appId, app } = panelApp(activeChatId, chats, apps);
  const profile = chat ? (profiles.find((p) => p.id === chat.profileId) ?? null) : null;

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapsed}
        aria-label="Expand code panel"
        aria-expanded={false}
        className="flex h-full w-9 flex-col items-center justify-center gap-2 border-l border-[var(--border)] bg-[var(--bg-raised)] text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        <span className="[writing-mode:vertical-rl] text-xs tracking-wide">{TABS.find((t) => t.id === stripOf(top))?.label ?? 'Files'}</span>
      </button>
    );
  }

  const pick = (half: 'top' | 'bottom', tab: CodePanelTab): void => {
    const next = pickTab(half, tab, { top, bottom });
    setHalves(next.top, next.bottom);
  };
  const topPanelId = `${baseId}-body`;
  const bottomPanelId = `${baseId}-lower-body`;
  const bodyProps = { chat, profile, app, appId, parts, issuesRequested, clearIssuesRequest, onToggleCollapsed };

  return (
    <aside aria-label="Code panel" data-testid="code-panel" className="flex h-full w-full min-w-0 flex-col border-l border-[var(--border)] bg-[var(--bg-raised)]">
      <PanelTabStrip tabs={TABS} selected={stripOf(top)} onPick={(id) => pick('top', target(id))} label="Panel" idBase={baseId} panelId={topPanelId} testIdPrefix="code-panel-tab">
        {/* At most a quarter of the header, so a long name can't push the tabs into More tabs; the full name is its title. */}
        {app && (
          <span data-testid="code-panel-app-name" className="mb-1 min-w-0 max-w-[25%] truncate text-xs text-[var(--text-muted)]" title={app.name}>
            {app.name}
          </span>
        )}
        <button
          type="button"
          // Opening writes the tab the bottom half will show, so a saved one the same as the top's never lingers.
          onClick={() =>
            setLayout(
              layout.split
                ? { split: false }
                : {
                    split: true,
                    lower: halves(true).bottom ?? layout.lower,
                  }
            )
          }
          aria-label={layout.split ? 'Hide bottom half' : 'Show bottom half'}
          aria-pressed={layout.split}
          title={layout.split ? 'Hide bottom half' : 'Show bottom half'}
          className={`mb-1 shrink-0 text-sm leading-none hover:text-[var(--text)] ${layout.split ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}`}
        >
          ⬓
        </button>
        <button type="button" onClick={onToggleCollapsed} aria-label="Collapse code panel" aria-expanded={true} className="mb-1 shrink-0 text-[var(--text-muted)] hover:text-[var(--text)]">
          ✕
        </button>
      </PanelTabStrip>
      <div ref={halvesRef} className="flex min-h-0 flex-1 flex-col">
        <div
          id={topPanelId}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${stripOf(top)}`}
          className={bottom ? 'min-h-0 shrink-0 grow-0' : 'min-h-0 flex-1'}
          style={bottom ? { flexBasis: `${layout.share * 100}%` } : undefined}
        >
          <PanelBody tab={top} half="top" onPart={(p) => setHalves(p, bottom)} {...bodyProps} />
        </div>
        {bottom && (
          <>
            <RowResizer
              label="Resize panel halves"
              valueNow={layout.share}
              min={SHARE_MIN}
              max={SHARE_MAX}
              onDragStart={() => {
                dragStart.current = { share: layout.share, height: halvesRef.current?.clientHeight || 1 };
              }}
              onDrag={(dy) => setLayout({ share: clampShare(dragStart.current.share + dy / dragStart.current.height) })}
              onStep={(dir) => setLayout({ share: clampShare(layout.share + dir * SHARE_STEP) })}
              onReset={() => setLayout({ share: DEFAULT_CODE_PANEL_LAYOUT.share })}
            />
            <div data-testid="code-panel-lower" className="flex min-h-0 flex-1 flex-col">
              <PanelTabStrip tabs={TABS} selected={stripOf(bottom)} onPick={(id) => pick('bottom', target(id))} label="Bottom half" idBase={`${baseId}-lower`} panelId={bottomPanelId} testIdPrefix="code-panel-lower-tab">
                <button type="button" onClick={() => setLayout({ split: false })} aria-label="Hide bottom half" title="Hide bottom half" className="mb-1 shrink-0 text-[var(--text-muted)] hover:text-[var(--text)]">
                  ✕
                </button>
              </PanelTabStrip>
              <div id={bottomPanelId} role="tabpanel" aria-labelledby={`${baseId}-lower-tab-${stripOf(bottom)}`} className="min-h-0 flex-1">
                <PanelBody tab={bottom} half="bottom" onPart={(p) => setHalves(top, p)} {...bodyProps} />
              </div>
            </div>
          </>
        )}
      </div>
    </aside>
  );
}

/** One half's tab. */
function PanelBody({
  tab,
  half,
  chat,
  profile,
  app,
  appId,
  parts,
  onPart,
  issuesRequested,
  clearIssuesRequest,
  onToggleCollapsed,
}: {
  tab: CodePanelTab;
  half: 'top' | 'bottom';
  chat: Chat | null;
  profile: Profile | null;
  app: App | null;
  appId: string | null;
  /** The Nextcloud tab's parts turned on, and its switcher: the part picked in this half. */
  parts: readonly NextcloudPart[];
  onPart: (part: NextcloudPart) => void;
  /** The Git tab opens on its Issues view when asked (`useGitTab`). */
  issuesRequested: boolean;
  clearIssuesRequest: () => void;
  onToggleCollapsed: () => void;
}): JSX.Element {
  if (tab === 'agenda') {
    // The focused chat's, like the Chat tab; an app home has no chat, and AgendaView says so.
    return (
      <div className="h-full min-h-0 overflow-y-auto p-3">
        <AgendaView key={chat?.id ?? 'none'} chatId={chat?.id ?? null} />
      </div>
    );
  }
  // The Inspector brings its own header; its ✕ collapses this whole panel, as it collapses itself in Chat mode.
  if (tab === 'chat') return <Inspector chat={chat} profile={profile} collapsed={false} onToggleCollapsed={onToggleCollapsed} />;
  if (!app) {
    return (
      <p data-testid="code-panel-empty" className="p-4 text-sm text-[var(--text-faint)]">
        {appId !== null ? "This chat's app isn't loaded." : 'Pick an app or a chat'}
      </p>
    );
  }
  // Its own layout: the strip and a screen that fills the half. Keyed by app, so each app's tab starts fresh.
  if (tab === 'terminal') return <TerminalTab key={app.id} app={app} place={half} />;
  if (tab === 'git') {
    // Its own layout: a scrolling body over an action bar fixed at the foot. Each chat keeps its own view, as for Issues.
    const owner = viewOwner(app, chat);
    return <GitTab key={owner} app={app} owner={owner} chat={chat?.appId === app.id ? chat : null} showIssues={issuesRequested} onShownIssues={clearIssuesRequest} />;
  }
  // Its own layout: the switcher, then the part, which scrolls. Deck and Wiki keep a view per chat, as Issues does.
  if (isNextcloudPart(tab)) return <NextcloudTab app={app} owner={viewOwner(app, chat)} parts={parts} part={tab} onPick={onPart} />;
  // Each chat keeps its own Issues view (an issue open while it's worked on); an app home has one too.
  const issuesOwner = viewOwner(app, chat);
  return (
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
