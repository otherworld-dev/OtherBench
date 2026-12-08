import { useId, useRef, type JSX } from 'react';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import type { Profile } from '@otherbench/core/types/config.js';
import { AgendaView } from '../components/AgendaView.js';
import { Inspector } from '../panes/Inspector.js';
import { RowResizer } from '../panes/RowResizer.js';
import { clampShare, DEFAULT_CODE_PANEL_LAYOUT, pickTab, resolveHalves, SHARE_MAX, SHARE_MIN } from '../state/codePanelLayout.js';
import { useFeatures } from '../state/features.js';
import { useOtherBenchStore, type CodePanelTab } from '../state/store.js';
import { DeckTab } from './DeckTab.js';
import { FilesTab } from './FilesTab.js';
import { IssuesTab } from './IssuesTab.js';
import { LinksTab } from './LinksTab.js';
import { NotesTab } from './NotesTab.js';
import { panelApp, viewOwner } from './panelOwner.js';
import { PanelTabStrip, type PanelTabDef } from './PanelTabStrip.js';
import { useTerminalStatus } from './terminal/status.js';
import { TerminalTab } from './terminal/TerminalTab.js';
import { WikiTab } from './WikiTab.js';

const BASE_TABS: PanelTabDef[] = [
  { id: 'issues', label: 'Issues' },
  { id: 'deck', label: 'Deck' },
  { id: 'wiki', label: 'Wiki' },
  { id: 'links', label: 'Links' },
  { id: 'notes', label: 'Notes' },
  { id: 'files', label: 'Files' },
  { id: 'chat', label: 'Chat' },
];
/** Only where this server has terminals (spec 2026-10-21-code-terminal-design): a local server with a PTY. Terminal sits before Chat. */
const WITH_TERMINAL: PanelTabDef[] = [...BASE_TABS.slice(0, -1), { id: 'terminal', label: 'Terminal' }, ...BASE_TABS.slice(-1)];
/** The tabs that use GitHub or Nextcloud, left out while it is turned off (Settings, Features). */
const GITHUB_TABS: ReadonlySet<CodePanelTab> = new Set(['issues']);
const NEXTCLOUD_TABS: ReadonlySet<CodePanelTab> = new Set(['deck', 'wiki', 'links']);
/** The chat agenda (spec 2026-12-07-chat-agenda-design): first in the strip, so it never falls into More tabs; only while Settings has it on. */
const AGENDA_TAB: PanelTabDef = { id: 'agenda', label: 'Agenda' };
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
  const TABS = [...(agenda ? [AGENDA_TAB] : []), ...(terminals ? WITH_TERMINAL : BASE_TABS)].filter(
    (t) => (github || !GITHUB_TABS.has(t.id)) && (nextcloud || !NEXTCLOUD_TABS.has(t.id)) && !(t.id === 'terminal' && layout.terminal === 'chat')
  );
  const { top, bottom } = resolveHalves(
    TABS.map((t) => t.id),
    savedTab,
    layout
  );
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
        <span className="[writing-mode:vertical-rl] text-xs tracking-wide">{TABS.find((t) => t.id === top)?.label ?? 'Files'}</span>
      </button>
    );
  }

  const pick = (half: 'top' | 'bottom', tab: CodePanelTab): void => {
    const next = pickTab(half, tab, { top, bottom });
    setHalves(next.top, next.bottom);
  };
  const topPanelId = `${baseId}-body`;
  const bottomPanelId = `${baseId}-lower-body`;
  const bodyProps = { chat, profile, app, appId, onToggleCollapsed };

  return (
    <aside aria-label="Code panel" data-testid="code-panel" className="flex h-full w-full min-w-0 flex-col border-l border-[var(--border)] bg-[var(--bg-raised)]">
      <PanelTabStrip tabs={TABS} selected={top} onPick={(t) => pick('top', t)} label="Panel" idBase={baseId} panelId={topPanelId} testIdPrefix="code-panel-tab">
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
                    lower:
                      resolveHalves(
                        TABS.map((t) => t.id),
                        top,
                        { ...layout, split: true }
                      ).bottom ?? layout.lower,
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
          aria-labelledby={`${baseId}-tab-${top}`}
          className={bottom ? 'min-h-0 shrink-0 grow-0' : 'min-h-0 flex-1'}
          style={bottom ? { flexBasis: `${layout.share * 100}%` } : undefined}
        >
          <PanelBody tab={top} half="top" {...bodyProps} />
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
              <PanelTabStrip tabs={TABS} selected={bottom} onPick={(t) => pick('bottom', t)} label="Bottom half" idBase={`${baseId}-lower`} panelId={bottomPanelId} testIdPrefix="code-panel-lower-tab">
                <button type="button" onClick={() => setLayout({ split: false })} aria-label="Hide bottom half" title="Hide bottom half" className="mb-1 shrink-0 text-[var(--text-muted)] hover:text-[var(--text)]">
                  ✕
                </button>
              </PanelTabStrip>
              <div id={bottomPanelId} role="tabpanel" aria-labelledby={`${baseId}-lower-tab-${bottom}`} className="min-h-0 flex-1">
                <PanelBody tab={bottom} half="bottom" {...bodyProps} />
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
  onToggleCollapsed,
}: {
  tab: CodePanelTab;
  half: 'top' | 'bottom';
  chat: Chat | null;
  profile: Profile | null;
  app: App | null;
  appId: string | null;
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
  // Each chat keeps its own Issues view (an issue open while it's worked on); an app home has one too.
  const issuesOwner = viewOwner(app, chat);
  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      {tab === 'issues' ? (
        <IssuesTab key={issuesOwner} app={app} owner={issuesOwner} />
      ) : tab === 'deck' ? (
        <DeckTab key={issuesOwner} app={app} owner={issuesOwner} />
      ) : tab === 'wiki' ? (
        <WikiTab key={issuesOwner} app={app} owner={issuesOwner} />
      ) : tab === 'links' ? (
        <LinksTab key={app.id} app={app} />
      ) : tab === 'notes' ? (
        <NotesTab key={app.id} app={app} />
      ) : (
        <FilesTab key={app.id} app={app} chatId={chat?.appId === app.id && !chat.guided ? chat.id : null} />
      )}
    </div>
  );
}
