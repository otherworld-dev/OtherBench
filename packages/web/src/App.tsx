import { useEffect, useState, type JSX } from 'react';
import { CodePanel } from './code/CodePanel.js';
import { showsCodePanel } from './code/panelOwner.js';
import { QuickFind } from './code/QuickFind.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { Toaster } from './components/Toaster.js';
import { ChartIcon, ClockIcon, DockIcon, GearIcon, MenuIcon, SignOutIcon } from './components/icons.js';
import { dock, isIndicatorView, isQuickView } from './desktop/bridge.js';
import { toast } from './lib/toasts.js';
import { useDocks } from './desktop/useDocks.js';
import { useChanged } from './lib/useChanged.js';
import { NARROW_BREAKPOINT, PHONE_BREAKPOINT, useMediaQuery } from './lib/useMediaQuery.js';
import { ChatList } from './panes/ChatList.js';
import { Inspector } from './panes/Inspector.js';
import { PaneGrid } from './panes/PaneGrid.js';
import { SidebarResizer } from './panes/sidebar/SidebarResizer.js';
import { SidebarStrip } from './panes/sidebar/SidebarStrip.js';
import { PanelResizer } from './panes/PanelResizer.js';
import { CODE_PANEL_CSS_WIDTH, codePanelWidth } from './state/codePanelWidth.js';
import { TerminalDock } from './code/terminal/TerminalDock.js';
import { useTerminalShortcuts } from './code/terminal/useTerminalShortcuts.js';
import { TabBar } from './panes/TabBar.js';
import { api } from './state/api.js';
import { useAuthStore } from './state/auth.js';
import { selectOverviewTotal, useOtherBenchStore, WINDOW_ROLE } from './state/store.js';
import { useTextSizeShortcuts } from './state/textSize.js';
import { useDesktopShell } from './desktop/useDesktopShell.js';
import { useOpenArgs } from './desktop/useOpenArgs.js';
import { useTrayStatus } from './desktop/useTrayStatus.js';
import { useUpdateActivity } from './desktop/useUpdateActivity.js';
import { useUpdateHint } from './desktop/useUpdateHint.js';
import { useAppEvents } from './state/useAppEvents.js';
import { OverviewView } from './overview/OverviewView.js';
import { useOverview } from './overview/useOverview.js';
import { useMarkRead } from './state/useMarkRead.js';
import { usePush } from './state/usePush.js';
import { usePaneShortcuts } from './state/usePaneShortcuts.js';
import { AppView } from './views/AppView.js';
import { IndicatorView } from './views/IndicatorView.js';
import { QuickChat } from './views/QuickChat.js';
import { ProjectView } from './views/ProjectView.js';
import { SettingsView } from './views/SettingsView.js';
import { useAddonLoadNotice } from './state/addons.js';
import { SchedulesView } from './views/SchedulesView.js';
import { UsageView } from './views/UsageView.js';

/**
 * The quick-chat window gets its own small view (`?view=quick`), and so do
 * the computer-use indicator bar (`?view=indicator`) and an undocked Overview
 * (`?view=overview`); everything else is the main app, an undocked Code
 * window included (locked to Code mode by the store).
 */
export function App(): JSX.Element {
  if (isIndicatorView()) return <IndicatorView />;
  if (isQuickView()) return <QuickChat />;
  return WINDOW_ROLE === 'overview' ? <OverviewWindow /> : <MainApp />;
}

/**
 * Initial reference-data + chat-list load. Individual failures are logged,
 * not thrown -- a transient failure here shouldn't blank the whole shell;
 * panes render their own empty states off whatever did load. But if ALL
 * of them fail, that's not "nothing configured yet", it's "can't reach the
 * server at all", and `unreachable` says so for the banner instead of
 * silently rendering the fresh-install empty state. `loaded` is set once the
 * load has settled, so launch arguments act with the profiles loaded.
 */
function useInitialLoad(): { unreachable: boolean; loaded: boolean } {
  const setConnections = useOtherBenchStore((s) => s.setConnections);
  const setModels = useOtherBenchStore((s) => s.setModels);
  const setProfiles = useOtherBenchStore((s) => s.setProfiles);
  const setChats = useOtherBenchStore((s) => s.setChats);
  const setProjects = useOtherBenchStore((s) => s.setProjects);
  const setApps = useOtherBenchStore((s) => s.setApps);
  const setAppFolders = useOtherBenchStore((s) => s.setAppFolders);

  // A single failed fetch alongside others that succeeded is left alone
  // (console.error only) since that's a partial/transient hiccup, not "there
  // is no server to talk to" -- see task 19/20 brief.
  const [unreachable, setUnreachable] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void Promise.allSettled([
      api.connections.list().then(setConnections),
      api.models.list().then(setModels),
      api.profiles.list().then(setProfiles),
      api.chats.list().then(setChats),
      api.projects.list().then(setProjects),
      api.apps.list().then(setApps),
      api.appFolders.list().then(setAppFolders),
    ]).then((results) => {
      if (cancelled) return;
      const labels = ['connections', 'models', 'profiles', 'chats', 'projects', 'apps', 'app folders'] as const;
      results.forEach((r, i) => {
        if (r.status === 'rejected') console.error(`[otherbench-web] failed to load ${labels[i]}:`, r.reason);
      });
      setUnreachable(results.every((r) => r.status === 'rejected'));
      setLoaded(true);
    });

    return () => {
      cancelled = true;
    };
  }, [setConnections, setModels, setProfiles, setChats, setProjects, setApps, setAppFolders]);

  return { unreachable, loaded };
}

/**
 * The Overview in a window of its own (desktop/windows.ts): just the Overview, kept current from the
 * event stream like the main window's. What it opens goes to the window that holds it.
 */
function OverviewWindow(): JSX.Element {
  useInitialLoad();
  useAppEvents();
  useOverview();
  useDocks();
  useTextSizeShortcuts();
  useUpdateActivity();
  return (
    <div className="h-screen overflow-hidden">
      <Toaster />
      <OverviewView
        action={
          <button
            type="button"
            data-testid="dock-toggle"
            onClick={() =>
              void dock('overview').catch((err: unknown) => {
                console.error('[otherbench-web] failed to dock the Overview:', err);
                toast({ text: "Couldn't put the Overview back in the main window.", tone: 'error' });
              })
            }
            aria-label="Put the Overview back in the main window"
            title="Put the Overview back in the main window"
            className="btn px-1.5 py-0.5"
          >
            <DockIcon />
          </button>
        }
      />
    </div>
  );
}

function MainApp(): JSX.Element {
  // An add-on on this machine that didn't load gets a desktop notification, once per start (docs/features/addons.md).
  useAddonLoadNotice();
  const chats = useOtherBenchStore((s) => s.chats);
  // With several panes each draws its own strip of tabs (spec 2026-12-10-pane-tabs-design); one pane, or a narrow window, has one strip over it.
  const paneStrips = useOtherBenchStore((s) => s.paneState.panes.length > 1);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const mode = useOtherBenchStore((s) => s.mode);
  const inspectorCollapsed = useOtherBenchStore((s) => s.inspectorCollapsed);
  const setInspectorCollapsed = useOtherBenchStore((s) => s.setInspectorCollapsed);
  const sidebarCollapsed = useOtherBenchStore((s) => s.sidebarCollapsed);
  const projectPage = useOtherBenchStore((s) => s.projectPage);
  const closeProjectPage = useOtherBenchStore((s) => s.closeProjectPage);
  const appPage = useOtherBenchStore((s) => s.appPage);
  const closeAppPage = useOtherBenchStore((s) => s.closeAppPage);
  const schedulesPage = useOtherBenchStore((s) => s.schedulesPage);
  const openSchedules = useOtherBenchStore((s) => s.openSchedules);
  const closeSchedules = useOtherBenchStore((s) => s.closeSchedules);

  const codePanel = useOtherBenchStore(showsCodePanel);
  const overviewOpen = useOtherBenchStore((s) => s.overviewOpen);

  // Sign-in mode only (spec 2026-10-12-remote-access §5); never in the desktop app.
  const signedInRemotely = useAuthStore((s) => s.mode === 'login');
  const signOut = useAuthStore((s) => s.signOut);

  const isNarrow = useMediaQuery(NARROW_BREAKPOINT);
  // A phone held upright: the sidebar is a drawer over the chat, opened from the bar at the top (PhoneBar).
  const isPhone = useMediaQuery(PHONE_BREAKPOINT);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // On a phone the Back button (Android's, in the app too) closes the open drawer rather than leaving the page: the
  // drawer adds a history entry while it is open, and takes it away again when it is closed some other way.
  useEffect(() => {
    if (!isPhone || !drawerOpen) return;
    window.history.pushState({ otherbenchDrawer: true }, '');
    const onPop = (): void => setDrawerOpen(false);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if ((window.history.state as { otherbenchDrawer?: boolean } | null)?.otherbenchDrawer) window.history.back();
    };
  }, [isPhone, drawerOpen]);
  // Separate from `inspectorCollapsed` (the docked-mode show/hide
  // preference): whether the narrow-mode overlay is currently open. In the
  // store so each pane's header can open it; ephemeral, and starts closed
  // regardless of the docked preference, or the inspector would pop over the
  // thread the instant the window narrows.
  const narrowOverlayOpen = useOtherBenchStore((s) => s.inspectorOverlayOpen);
  const setNarrowOverlayOpen = useOtherBenchStore((s) => s.setInspectorOverlayOpen);
  // Task 28: the global usage/pricing settings view -- a full-screen
  // overlay, ephemeral like the narrow inspector overlay above (there is no
  // "docked" mode for it, and no reason to remember it across reloads).
  const [usageViewOpen, setUsageViewOpen] = useState(false);
  // Connections/models/profiles settings -- same ephemeral full-screen
  // overlay pattern as usageViewOpen above (see SettingsView's doc comment).
  const [settingsViewOpen, setSettingsViewOpen] = useState(false);

  const { unreachable, loaded } = useInitialLoad();

  useAppEvents();
  useOverview();
  useDocks();
  useTrayStatus();
  useUpdateActivity();
  useUpdateHint();
  useOpenArgs(loaded);
  useDesktopShell();
  useTextSizeShortcuts();
  usePaneShortcuts(isNarrow);
  useTerminalShortcuts();
  useMarkRead(isNarrow);
  usePush(loaded, signedInRemotely);

  // The drawer gets out of the way once something is chosen in it: a chat, the Overview, or a page of its own.
  // Not when it was Chat, Code or Sets that was chosen on the switch: that changes what the drawer lists (and may
  // change the chat showing behind it), and the list is what was asked for.
  const placeChanged = useChanged([mode]);
  const chosen = useChanged([activeChatId, overviewOpen, projectPage, appPage, schedulesPage, settingsViewOpen, usageViewOpen, isPhone]);
  if (chosen && !placeChanged) setDrawerOpen(false);

  const activeChat = chats.find((c) => c.id === activeChatId) ?? null;
  const activeProfile = activeChat ? (profiles.find((p) => p.id === activeChat.profileId) ?? null) : null;
  // Folded to its slim strip (SidebarStrip). A phone ignores it: there the sidebar is a drawer.
  const stripOnly = sidebarCollapsed && !isPhone;

  // Settings and Usage are app-level overlays, so App owns them; they render in the sidebar's footer, or down the strip.
  const sidebarFooter = (
    <>
      <button type="button" onClick={() => setSettingsViewOpen(true)} aria-label="Settings" title="Settings" className="btn px-2 py-1.5">
        <GearIcon />
        <span className="phone-label hidden">Settings</span>
      </button>
      <button type="button" onClick={() => setUsageViewOpen(true)} aria-label="Usage" title="Usage" className="btn px-2 py-1.5">
        <ChartIcon />
        <span className="phone-label hidden">Usage</span>
      </button>
      <button type="button" onClick={() => openSchedules()} aria-label="Scheduled tasks" title="Scheduled tasks" className="btn px-2 py-1.5">
        <ClockIcon />
        <span className="phone-label hidden">Schedules</span>
      </button>
      {signedInRemotely && (
        <button type="button" onClick={() => void signOut()} aria-label="Sign out" title="Sign out" className="btn px-2 py-1.5">
          <SignOutIcon />
          <span className="phone-label hidden">Sign out</span>
        </button>
      )}
    </>
  );

  return (
    <div
      className="grid h-screen grid-rows-[auto_minmax(0,1fr)] overflow-hidden"
      // --sidebar-w comes from state/sidebarWidth.ts; never more than 40% of the window (SIDEBAR_WIDTH_MAX_SHARE),
      // whatever was saved on a bigger screen.
      style={{
        gridTemplateColumns: isPhone ? 'minmax(0, 1fr)' : stripOnly ? 'auto minmax(0, 1fr)' : 'min(var(--sidebar-w, 16.25rem), 40vw) minmax(0, 1fr)',
      }}
      data-narrow={isNarrow || undefined}
      data-phone={isPhone || undefined}
    >
      <Toaster />
      <QuickFind />
      {unreachable && (
        <div
          role="alert"
          data-testid="server-unreachable-banner"
          className="col-span-2 row-start-1 flex items-center justify-between gap-3 border-b border-[var(--danger)] bg-[var(--bg-raised)] px-3 py-2 text-sm text-[var(--danger)]"
        >
          <span>
            Can&rsquo;t reach the OtherBench server. It may not be running -- start <code>otherbench serve</code> and reload this page.
          </span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn btn-danger shrink-0 px-2 py-1"
          >
            Retry
          </button>
        </div>
      )}

      {/* On a phone the sidebar is a drawer: out of the grid, over the chat, behind a backdrop that closes it. */}
      {isPhone && drawerOpen && (
        <button type="button" aria-label="Close the sidebar" data-testid="drawer-backdrop" onClick={() => setDrawerOpen(false)} className="fixed inset-0 z-20 bg-black/40" />
      )}
      <div
        className={
          isPhone
            ? `fixed inset-0 z-20 flex flex-col bg-[var(--bg-raised)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] ${drawerOpen ? '' : 'hidden'}`
            : 'relative row-start-2 h-full min-h-0 min-w-0'
        }
        data-testid={isPhone ? 'sidebar-drawer' : undefined}
        role={isPhone ? 'dialog' : undefined}
        aria-label={isPhone ? 'Chats' : undefined}
        // Tapping a chat closes the drawer, the open one included (its id doesn't change then).
        onClick={isPhone ? (e) => (e.target as Element).closest('[data-row-main]') && setDrawerOpen(false) : undefined}
      >
        {/* A phone's drawer is the whole screen, with a bar of its own: what it is, and the way back to the chat. */}
        {isPhone && (
          <div data-testid="drawer-bar" className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-3 py-1">
            <span className="min-w-0 flex-1 truncate text-base font-medium">Chats</span>
            <button type="button" onClick={() => setDrawerOpen(false)} aria-label="Close" className="btn flex size-11 shrink-0 items-center justify-center text-xl leading-none">
              <span aria-hidden="true">×</span>
            </button>
          </div>
        )}
        <ErrorBoundary what="the sidebar">
          {stripOnly && <SidebarStrip footer={sidebarFooter} />}
          {/* Folded, the list stays mounted but unseen: it also draws a tab's right-click menu and answers the tray's
              New chat. Its menus and dialogs are fixed and marked visible, so they still show. */}
          <div className={stripOnly ? 'invisible absolute h-0 w-0 overflow-hidden' : isPhone ? 'min-h-0 flex-1' : 'h-full'} data-testid={stripOnly ? 'sidebar-list-folded' : undefined}>
            <ChatList wrapFooter={signedInRemotely} footer={stripOnly ? undefined : sidebarFooter} />
          </div>
        </ErrorBoundary>
        {!isPhone && !stripOnly && <SidebarResizer />}
      </div>

      <div className="relative row-start-2 grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)]">
        <div className="flex h-full min-h-0 min-w-0 flex-col">
          {/* The Overview has no tabs, so there the bar is a line of its own; with tabs, the button sits on their line. */}
          {isPhone && overviewOpen && <PhoneBar onOpenDrawer={() => setDrawerOpen(true)} />}
          {overviewOpen ? (
            <ErrorBoundary what="the Overview">
              <OverviewView />
            </ErrorBoundary>
          ) : (
            <>
              {(isNarrow || !paneStrips) && (
                <TabBar
                  narrow={isNarrow}
                  {...(isPhone ? { leading: <PhoneMenuButton onOpenDrawer={() => setDrawerOpen(true)} />, trailing: <PhoneNeedsYou onOpenDrawer={() => setDrawerOpen(true)} /> } : {})}
                />
              )}
              <PaneGrid narrow={isNarrow} />
              {/* The terminal under the chat, while it lives there (spec 2026-12-08-terminal-placement-design). */}
              <ErrorBoundary what="the terminal">
                <TerminalDock />
              </ErrorBoundary>
            </>
          )}
        </div>

        {/* Code mode's right column is the Code panel (spec 2026-10-20-code-tab-design): Issues and Files
            follow the focused pane's app, so it is useful with no chat open (an app home), and its Chat tab
            holds this same Inspector. It shares the Inspector's collapsed preference: one right column. */}
        {!isNarrow && !overviewOpen && codePanel && (
          // Its width is the user's (spec 2026-10-21-code-terminal-design): dragged on its left edge, at most 70% of the
          // window, and never squeezing the chat panes below CHAT_AREA_MIN_REM beside the sidebar (CODE_PANEL_CSS_WIDTH).
          <div className="relative h-full min-h-0 min-w-0" style={{ width: inspectorCollapsed ? undefined : CODE_PANEL_CSS_WIDTH }}>
            {!inspectorCollapsed && <PanelResizer width={codePanelWidth} edge="left" label="Resize code panel" />}
            <ErrorBoundary what="the Code panel">
              <CodePanel collapsed={inspectorCollapsed} onToggleCollapsed={() => setInspectorCollapsed(!inspectorCollapsed)} />
            </ErrorBoundary>
          </div>
        )}

        {/* Wide layout: the inspector is a genuine third column, collapsible to a slim strip. */}
        {!isNarrow && !overviewOpen && !codePanel && (
          <div className="h-full min-h-0 min-w-0" style={{ width: inspectorCollapsed || !activeChat ? undefined : '20rem' }}>
            {/* With no chat there is nothing to inspect: the slim strip, whatever the saved choice. */}
            <ErrorBoundary what="the inspector" resetKey={activeChatId}>
              <Inspector
                chat={activeChat}
                profile={activeProfile}
                collapsed={inspectorCollapsed || !activeChat}
                disabled={!activeChat}
                onToggleCollapsed={() => setInspectorCollapsed(!inspectorCollapsed)}
              />
            </ErrorBoundary>
          </div>
        )}

        {/* Narrow layout (<1100px, task 19 brief): two panes -- the inspector is
            reachable via the header toggle as an overlay, never a docked column,
            but never simply omitted either (it holds facts that cause harm when
            hidden -- see Inspector's doc comment). */}
        {isNarrow && !overviewOpen && narrowOverlayOpen && (
          <>
            <button
              type="button"
              aria-label="Close inspector overlay"
              onClick={() => setNarrowOverlayOpen(false)}
              className="absolute inset-0 z-10 bg-[#1e2124]/40"
            />
            <div className={`absolute inset-y-0 right-0 z-20 shadow-lg ${codePanel ? 'w-96 max-w-full' : 'w-80'}`}>
              <ErrorBoundary what={codePanel ? 'the Code panel' : 'the inspector'} resetKey={activeChatId} onClose={() => setNarrowOverlayOpen(false)}>
                {codePanel ? (
                  <CodePanel collapsed={false} onToggleCollapsed={() => setNarrowOverlayOpen(false)} />
                ) : (
                  <Inspector chat={activeChat} profile={activeProfile} collapsed={false} onToggleCollapsed={() => setNarrowOverlayOpen(false)} />
                )}
              </ErrorBoundary>
            </div>
          </>
        )}
      </div>

      {/* Each full-screen view fails by itself, with a Close in place of the one in its own header. */}
      {usageViewOpen && (
        <ErrorBoundary what="Usage" variant="overlay" onClose={() => setUsageViewOpen(false)}>
          <UsageView onClose={() => setUsageViewOpen(false)} />
        </ErrorBoundary>
      )}
      {settingsViewOpen && (
        <ErrorBoundary what="Settings" variant="overlay" onClose={() => setSettingsViewOpen(false)}>
          <SettingsView onClose={() => setSettingsViewOpen(false)} />
        </ErrorBoundary>
      )}
      {schedulesPage && (
        <ErrorBoundary what="Scheduled tasks" variant="overlay" onClose={closeSchedules}>
          <SchedulesView
            key={schedulesPage.prefill ? `${schedulesPage.prefill.kind}:${schedulesPage.prefill.kind === 'chat' ? schedulesPage.prefill.chatId : schedulesPage.prefill.projectId}` : 'list'}
            {...(schedulesPage.prefill ? { prefill: schedulesPage.prefill } : {})}
            onClose={closeSchedules}
          />
        </ErrorBoundary>
      )}
      {projectPage && (
        <ErrorBoundary what="this project's page" variant="overlay" onClose={closeProjectPage}>
          <ProjectView key={projectPage.mode === 'edit' ? projectPage.projectId : 'new'} page={projectPage} onClose={closeProjectPage} />
        </ErrorBoundary>
      )}
      {appPage && (
        <ErrorBoundary what="this app's page" variant="overlay" onClose={closeAppPage}>
          <AppView key={appPage.mode === 'edit' ? appPage.appId : 'new'} page={appPage} onClose={closeAppPage} />
        </ErrorBoundary>
      )}
    </div>
  );
}

/**
 * The top of the Overview on a phone (elsewhere the tab strip is the top line and carries these): the button that opens the sidebar drawer, what is showing, and how many things
 * need the user (the Overview's count, as on the mode switch), which opens the drawer too, where those chats carry
 * their status words.
 */
function PhoneBar({ onOpenDrawer }: { onOpenDrawer: () => void }): JSX.Element {
  return (
    <div data-testid="phone-bar" className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1 pt-[max(0.25rem,env(safe-area-inset-top))]">
      <PhoneMenuButton onOpenDrawer={onOpenDrawer} />
      <span className="min-w-0 flex-1 truncate text-sm font-medium">Overview</span>
      <PhoneNeedsYou onOpenDrawer={onOpenDrawer} />
    </div>
  );
}

/** A phone's menu button: opens the Chats screen. On the tabs' own line (TabBar's `leading`), or in the Overview's bar. */
function PhoneMenuButton({ onOpenDrawer }: { onOpenDrawer: () => void }): JSX.Element {
  return (
    <button type="button" onClick={onOpenDrawer} aria-label="Open the sidebar" title="Chats" data-testid="phone-menu" className="btn flex size-11 shrink-0 items-center justify-center">
      <MenuIcon className="size-5" />
    </button>
  );
}

/** How many things wait for the user, at the end of that line; it opens the Chats screen too. Nothing when none do. */
function PhoneNeedsYou({ onOpenDrawer }: { onOpenDrawer: () => void }): JSX.Element | null {
  const needsYou = useOtherBenchStore(selectOverviewTotal);
  if (needsYou === 0) return null;
  return (
    <button type="button" onClick={onOpenDrawer} data-testid="phone-needs-you" aria-label={`${needsYou} waiting for you`} className="flex h-11 shrink-0 items-center rounded-full px-2">
      <span className="rounded-full bg-[var(--accent)] px-2 text-xs tabular-nums text-[var(--bg)]">{needsYou}</span>
    </button>
  );
}
