import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Container } from './container.js';
import { CodeRouteError } from './code/route-errors.js';
import { refuseCrossSiteWrites } from './cross-site.js';
import { corsAllowlist, hostCheck } from './desktop.js';
import { addonPageRoutes, addonsRoutes } from './addons/routes.js';
import { authGate, authRoutes, tokenMatches } from './remote/auth.js';
import type { RemoteAccess } from './remote/index.js';
import type { PushService } from './push/service.js';
import { pushRoutes } from './routes/push.js';
import { appNextcloudRoutes } from './routes/app-nextcloud.js';
import { appRepoRoutes } from './routes/app-repo.js';
import { appGiteaRoutes, giteaRoutes } from './routes/gitea.js';
import { appNotesRoutes } from './routes/app-notes.js';
import { appFoldersRoutes } from './routes/app-folders.js';
import { appsRoutes } from './routes/apps.js';
import { desktopRoutes } from './routes/desktop.js';
import { PeerVersionError } from './peer/version.js';
import { ChatLockedError } from '@otherbench/core/domain/chat-lock.js';
import { overviewRoutes } from './routes/overview.js';
import { attachmentsRoutes } from './routes/attachments.js';
import { browserRoutes } from './routes/browser.js';
import { computerRoutes } from './routes/computer.js';
import { chatsRoutes, searchRoutes } from './routes/chats.js';
import { commandsRoutes } from './routes/commands.js';
import { eventsRoutes } from './routes/events.js';
import { fsRoutes } from './routes/fs.js';
import { connectionsRoutes } from './routes/connections.js';
import { mediaRoutes } from './routes/media.js';
import { healthRoutes } from './routes/health.js';
import { importRoutes } from './routes/import.js';
import { locationsRoutes, nodeRoutes } from './routes/locations.js';
import { forwardingRoutes } from './peer/forward.js';
import { changesOnlyFromTheDesktopApp } from './computer/desktop-only.js';
import { peersRoutes } from './routes/peers.js';
import { modelsRoutes } from './routes/models.js';
import { nextcloudRoutes } from './routes/nextcloud.js';
import { profilesRoutes } from './routes/profiles.js';
import { memoryRoutes } from './routes/memory.js';
import { projectsRoutes } from './routes/projects.js';
import { sandboxRoutes } from './routes/sandbox.js';
import { schedulesRoutes } from './routes/schedules.js';
import { releaseCommandsRoutes } from './routes/release-commands.js';
import { remoteAccessRoutes } from './routes/remote-access.js';
import { settingsRoutes } from './routes/settings.js';
import { mcpSignInRoutes, oauthRedirectUri } from './routes/mcp-sign-in.js';
import { oauthCallbackRoutes } from './routes/oauth-callback.js';
import { terminalsRoutes, terminalStatusRoutes } from './routes/terminals.js';
import { toolsRoutes } from './routes/tools.js';
import { turnsRoutes } from './routes/turns.js';
import { notesRoutes } from './routes/notes.js';
import { chatSendsRoutes } from './routes/chat-sends.js';
import { libraryRoutes } from './routes/library.js';
import { codexRoutes } from './routes/codex.js';
import { setupChangesRoutes } from './routes/setup-changes.js';
import { usageRoutes } from './routes/usage.js';
import { artifactsRoutes } from './routes/artifacts.js';
import { liveArtifactsRoutes } from './routes/live-artifacts.js';
import { claudeRoutes } from './routes/claude.js';
import { viewRoutes } from './routes/view.js';
import { viewServeRoutes } from './routes/view-serve.js';
import { mountStatic } from './static.js';
import { ViewLinks } from './view/links.js';
import { linkStillAllowed } from './view/roots.js';

export interface AppOptions {
  /**
   * When set, every `/api/*` route EXCEPT `/api/health` requires
   * `Authorization: Bearer <token>` (see routes/health.ts for why health is
   * exempt). Unset means no auth is enforced at all -- safe only when
   * `otherbench serve` is bound to loopback, which `cli.ts`'s security gate
   * enforces before this app is ever constructed for a non-loopback host.
   */
  token?: string | null;
  /**
   * Absolute path to the built `@otherbench/web` bundle's directory. When set,
   * every non-`/api` path serves that app (or a placeholder if it hasn't
   * been built yet -- see static.ts). Unset (the default in tests) mounts
   * no static handling at all, so `/` is a plain 404 -- tests that only
   * exercise `/api/*` are unaffected either way.
   */
  webDistDir?: string;
  /**
   * Exact origins allowed to call `/api/*` cross-origin -- the desktop
   * shell's webview, which loads the bundled UI from its own origin rather
   * than from this server. Empty or unset mounts no CORS handling at all.
   */
  corsOrigins?: string[];
  /**
   * When set, every request must carry a loopback `Host` for this port (see
   * desktop.ts's `hostCheck`). `cli.ts` sets it whenever the bind host is
   * loopback; unset (tests, non-loopback binds) checks nothing.
   */
  hostCheckPort?: () => number;
  /**
   * Sign-in mode (`--public-url`, spec 2026-10-12-remote-access): the
   * password, sessions, limiter and public URLs. When set, `/api` also takes
   * the session cookie, the Host check also accepts the public hosts, and
   * `/view/` links only work from the address that made them. Unset (null)
   * in open and token modes, which behave exactly as before.
   */
  remote?: RemoteAccess | null;
  /**
   * The port the server actually bound, for MCP sign-in's redirect address
   * `http://127.0.0.1:<port>/oauth/callback` (spec 2026-10-12-mcp-oauth-design §5).
   * Unset (most tests): sign-in answers 503. In sign-in mode the redirect is
   * the first public origin instead, and this port is not used.
   */
  oauthCallbackPort?: () => number;
  /**
   * Whether this server offers the Code tab's terminals (spec 2026-10-21-code-terminal-design): `cli.ts` sets it
   * only in open or token mode on a loopback bind, never in sign-in mode or on a non-loopback host. Unset (most
   * tests) mounts no terminal routes; `GET /api/terminal/status` then says `not-local`.
   */
  terminals?: boolean;
  /**
   * Web Push for signed-in devices (sign-in mode only): `cli.ts` makes one beside `remote`. Unset, `GET /api/push`
   * says push isn't available here and its writes are refused.
   */
  push?: PushService | null;
  /**
   * This app is the one behind the desktop app's remote access listener (`DesktopDoor`,
   * docs/features/remote-access-desktop.md), a second app over the same container as the desktop app's own. Its
   * requests are never "at this machine", and it leaves the container's own check as the first app set it.
   */
  viaDoor?: boolean;
}

/**
 * Requests that came in through the remote access listener: which listener is the one thing a request can't forge.
 * Marked twice, since either mark alone can be lost: on the Hono context (a route may replace `c.req.raw`, as the
 * attachment upload does), and by the `Request` itself (a copy forwarded to an add-on has a context of its own, so
 * the copy is marked too).
 */
const doorRequests = new WeakSet<Request>();
const DOOR_MARK = 'otherbench.viaDoor';
const cameThroughTheDoor = (c: Context): boolean => doorRequests.has(c.req.raw) || (c.get as (key: string) => unknown)(DOOR_MARK) === true;

export function createApp(container: Container, options: AppOptions = {}): Hono {
  const app = new Hono();

  const remote = options.remote ?? null;
  const token = options.token ?? null;
  const viaDoor = options.viaDoor === true;
  if (viaDoor) {
    app.use('*', async (c, next) => {
      doorRequests.add(c.req.raw);
      (c.set as (key: string, value: unknown) => void)(DOOR_MARK, true);
      await next();
    });
  }

  if (options.hostCheckPort) {
    app.use('*', hostCheck(options.hostCheckPort, remote?.publicHosts ?? [], (options.corsOrigins?.length ?? 0) > 0));
  }
  if (options.corsOrigins && options.corsOrigins.length > 0) {
    app.use('/api/*', corsAllowlist(options.corsOrigins));
  }
  // Every mode (Deck #897): browser mode has no token to stop another site's form.
  app.use('/api/*', refuseCrossSiteWrites([...(options.corsOrigins ?? []), ...(remote?.publicOrigins ?? [])]));

  app.route('/api', healthRoutes());
  // Sign-in, sign-out and what mode this is (every mode); before the gated routes.
  app.route('/api/auth', authRoutes({ token, remote }));

  // One store of viewer links per server (Deck #826): the authed route makes them, the open /view route serves them.
  const viewLinks = new ViewLinks();
  // Sign-in mode: a /view/ link only works from the address that made it.
  const clientOf = remote ? (c: Context): string => remote.clientAddress(c) ?? 'unknown' : undefined;

  const authed = new Hono();
  // Open mode (no token, no sign-in) mounts no gate, as before.
  if (token || remote) authed.use('*', authGate({ token, remote }));
  // Through the remote access listener the model's browser can be watched and closed, not driven: on the desktop it is
  // a real Chrome with the person's saved sign-ins, and typing into it, showing it or wiping its profile is for the
  // computer it runs on.
  if (viaDoor) {
    authed.use('*', async (c, next) => {
      if (c.req.method !== 'GET' && /^\/api\/(chats\/[^/]+\/browser\/(input|show)|browser\/profile)$/.test(c.req.path)) {
        return c.json({ error: "The model's browser can only be driven at the computer it runs on.", kind: 'desktop_app_only' }, 403);
      }
      await next();
    });
  }
  // While computer use may be in control of this machine, changes come only from the desktop app's own window
  // (its --cors-origin), never from a browser tab of OtherBench that a model with a browser grant could be using.
  authed.use('*', changesOnlyFromTheDesktopApp(container.computer, options.corsOrigins ?? []));
  authed.route('/connections', connectionsRoutes(container));
  authed.route('/media', mediaRoutes(container));
  authed.route('/models', modelsRoutes(container));
  authed.route('/profiles', profilesRoutes(container));
  authed.route('/chats', chatsRoutes(container));
  authed.route('/projects', projectsRoutes(container));
  // The Code tab's apps, and their git, issues and files (spec 2026-10-20-code-tab-design). User actions, not model
  // tools, so they never pass the PermissionBroker -- and for the same reason they are never on the peer listener
  // (peer/forward.ts): a paired machine must not be able to commit, push or comment from here.
  // An app's Deck, wiki and links: same prefix, other paths; mounted first, authed only like the rest.
  authed.route('/desktop', desktopRoutes(container));
  authed.route('/apps', appNextcloudRoutes(container));
  // App repos and the Git tab (spec 2026-12-08-git-tab-design): the same rule, never on the peer listener.
  authed.route('/apps', appRepoRoutes(container));
  // Gitea issues and pull requests, and the token each host needs: this machine's own, never on the peer listener.
  authed.route('/apps', appGiteaRoutes(container));
  authed.route('/gitea', giteaRoutes(container));
  authed.route('/apps', appNotesRoutes(container));
  authed.route('/apps', appsRoutes(container));
  authed.route('/app-folders', appFoldersRoutes(container));
  // What needs the user across every app: this machine's own, never on the peer listener (forwardedApi).
  authed.route('/overview', overviewRoutes(container));
  // The Code tab's terminals (spec 2026-10-21-code-terminal-design): a shell with no approval card, so only on a local
  // server, and like the app routes never on the peer listener. Full paths under /apps/:id/terminals; appsRoutes owns
  // nothing there. The status route is always there so the web can say why there's no Terminal tab.
  authed.route('/', terminalStatusRoutes(container, options.terminals === true));
  if (options.terminals === true) authed.route('/', terminalsRoutes(container));
  authed.route('/settings', settingsRoutes(container, options.corsOrigins ?? []));
  // Release commands (docs/features/release-commands.md): saved and approved at this machine; changed only from here.
  authed.route('/release-commands', releaseCommandsRoutes(container));
  // The skills library: changed only in the desktop app's own window, and never on the peer listener.
  authed.route('/library', libraryRoutes(container, options.corsOrigins ?? []));
  // This machine's Codex program: the same rule as the skills library.
  authed.route('/codex', codexRoutes(container, options.corsOrigins ?? []));
  // Add-ons installed on this machine (docs/features/addons.md): the list, and each loaded one's own routes. An add-on's
  // settings change only at this machine (the desktop app's token, or a server that takes no sign-ins).
  if (!viaDoor) container.atThisMachine = (c) => !cameThroughTheDoor(c) && (remote === null || (token !== null && tokenMatches(c.req.header('Authorization'), token)));
  // The desktop app's switch for remote access; a device that came in through it can only read it and turn it off.
  authed.route('/remote-access', remoteAccessRoutes(container, viaDoor, options.corsOrigins ?? []));
  const addons = (): NonNullable<Container['addons']> => container.addons ?? [];
  authed.route('/addons', addonsRoutes(addons));
  // Forwarded by fetch, not mounted: an add-on brings its own copy of Hono, built against whatever version it likes.
  for (const addon of addons()) {
    const routes = addon.status === 'loaded' ? addon.routes : null;
    if (!routes) continue;
    const prefix = `/api/addons/${addon.id}`;
    const forward = (c: Context): Response | Promise<Response> => {
      const url = new URL(c.req.url);
      url.pathname = url.pathname.slice(prefix.length) || '/';
      const forwarded = new Request(url, c.req.raw);
      // The add-on asks "at this machine?" about this copy, so the copy carries the door's mark.
      if (viaDoor || cameThroughTheDoor(c)) doorRequests.add(forwarded);
      return routes.fetch(forwarded);
    };
    authed.all(`/addons/${addon.id}`, forward);
    authed.all(`/addons/${addon.id}/*`, forward);
  }
  // This machine's Nextcloud (Deck, Wiki and Links tabs): never on the peer listener (forwardedApi).
  authed.route('/nextcloud', nextcloudRoutes(container));
  authed.route('/locations', locationsRoutes(container));
  authed.route('/node', nodeRoutes(container));
  authed.route('/peers', peersRoutes(container));
  // turnsRoutes defines full paths under both /chats/... and /messages/...
  // (a turn spans both namespaces: POST .../turns, GET .../stream, POST
  // .../head live under /chats/:id/..., while POST .../cancel lives under
  // /messages/:id/...) so it mounts at the authed app's own root rather
  // than a single fixed prefix like the routers above. It has no path
  // collisions with chatsRoutes: that owns /chats, /chats/:id,
  // /chats/:id/messages; this owns /chats/:id/turns, /chats/:id/stream,
  // /chats/:id/head, /messages/:id/cancel.
  // A chat that runs on a paired machine is run there (Task 52): these
  // handlers forward its calls, and pass everything else on to the routes below.
  if (container.peers && container.remoteRuns) authed.route('/', forwardingRoutes(container, container.remoteRuns));
  authed.route('/', turnsRoutes(container));
  // Messages sent while a reply runs: after the forwarding handlers, so a chat on a paired machine holds them there.
  authed.route('/', notesRoutes(container));
  authed.route('/', chatSendsRoutes(container));
  authed.route('/', setupChangesRoutes(container));
  // A chat's slash menu: after the forwarding handlers, so a chat on a paired machine is asked there.
  authed.route('/', commandsRoutes(container));
  // memoryRoutes defines full paths under /projects/:id/memory and
  // /chats/:id/memory, so it also mounts at the authed root. No collisions:
  // projectsRoutes owns /projects and /projects/:id only.
  authed.route('/', memoryRoutes(container));
  authed.route('/', searchRoutes(container));
  // Artifacts (Deck #896): full paths under /chats/:id/artifacts; chatsRoutes
  // owns /chats/:id itself and nothing under /artifacts.
  authed.route('/', artifactsRoutes(container));
  // Live artifacts (spec 2026-10-12-live-artifacts): full paths under
  // /chats/:id/artifacts/:artifactId/.../live, none of which artifactsRoutes owns.
  authed.route('/', liveArtifactsRoutes(container));
  // The model's browser (spec 2026-10-12-model-browser-design §5): full paths
  // under /chats/:id/browser; nothing else owns them. Behind the auth gate and
  // the cross-site write check like the rest; never on the peer listener.
  authed.route('/', browserRoutes(container));
  // Computer use (spec 2026-10-12-computer-use-design section 7): POST /chats/:id/computer/stop, the
  // thread banner's Stop, and GET /computer/status, whether the tool can be offered here. Behind the
  // auth gate and the cross-site write check; never on the peer listener.
  authed.route('/', computerRoutes(container));
  authed.route('/usage', usageRoutes(container));
  authed.route('/schedules', schedulesRoutes(container));
  authed.route('/claude', claudeRoutes(container));
  authed.route('/import', importRoutes(container));
  // This machine's sandbox VM (spec 2026-10-12-sandbox-design). Never on the peer listener.
  authed.route('/sandbox', sandboxRoutes(container));
  authed.route('/view', viewRoutes(container, viewLinks, clientOf));
  authed.route('/events', eventsRoutes(container));
  authed.route('/push', pushRoutes(remote ? (options.push ?? null) : null, remote));
  authed.route('/fs', fsRoutes());
  // toolsRoutes, like turnsRoutes, defines full paths under several
  // different prefixes (/mcp-servers, /chats/:id/grants, /grants/:id,
  // /chats/:id/audit, /approvals/:id/resolve) rather than one fixed one, so
  // it also mounts at the authed app's own root. No path collisions with
  // chatsRoutes/turnsRoutes: those own /chats, /chats/:id, /chats/:id/messages,
  // /chats/:id/turns, /chats/:id/stream, /chats/:id/head, /messages/:id/cancel.
  authed.route('/', toolsRoutes(container));
  // MCP sign-in (spec 2026-10-12-mcp-oauth-design §5): full paths under /mcp-servers/:id/sign-in… and /mcp-servers/sign-in/redirect-uri. No collisions with toolsRoutes: GET /mcp-servers/:id matches two segments only.
  // In sign-in mode OtherBench's own port may speak only HTTPS, so the loopback http address wouldn't load: the redirect is the public origin (it passes the Host check, and works behind a trusted proxy).
  const publicOrigin = remote?.publicOrigins[0] ?? null;
  const redirectUri = (): string | null =>
    remote ? (publicOrigin ? `${publicOrigin}/oauth/callback` : null) : oauthRedirectUri(options.oauthCallbackPort?.());
  authed.route('/', mcpSignInRoutes(container, redirectUri));
  // attachmentsRoutes, like turnsRoutes/toolsRoutes, defines full paths under
  // two different prefixes (/chats/:id/attachments, /attachments/:id[/content])
  // rather than one fixed one, so it also mounts at the authed app's own
  // root. No path collisions with chatsRoutes/turnsRoutes/toolsRoutes: none
  // of those own /chats/:id/attachments or /attachments/*.
  authed.route('/', attachmentsRoutes(container));
  app.route('/api', authed);
  // Viewer links (Deck #826): no token, the id is the capability. Before the static UI, which would answer every other path.
  app.route('/view', viewServeRoutes(viewLinks, (link) => linkStillAllowed(container, link), container.store.artifacts, clientOf));

  // MCP sign-in's redirect lands here, in every mode: no token or session (the system browser has none), Host check still applies, its own headers. Before the static UI, which would answer every other path.
  app.route('/oauth', oauthCallbackRoutes(container));
  // Add-ons' settings pages, framed by Settings → Add-ons: their own headers, before the static UI's frame-ancestors 'none'.
  app.route('/addons', addonPageRoutes(addons, options.corsOrigins ?? []));

  // Sign-in with --tls auto: the CA a device installs to trust OtherBench (spec §4). No sign-in needed:
  // it's public, and the device checks its fingerprint against what `otherbench serve` printed.
  const caDer = remote?.tls.mode === 'auto' ? remote.tls.caDer : undefined;
  if (caDer) {
    app.get('/otherbench-ca.crt', (c) =>
      c.body(new Uint8Array(caDer), 200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="otherbench-ca.crt"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      })
    );
  }

  if (options.webDistDir) {
    mountStatic(app, { webDistDir: options.webDistDir });
  }

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      // `err.getResponse()` (Hono's own default) returns the message as a
      // bare `text/plain` body when no `res` override was given -- every
      // validator in validation.ts throws exactly that shape. The web
      // client's `extractErrorMessage` (state/api.ts) only ever looks for a
      // JSON body with an `error` string field, falling back to
      // `res.statusText` (which is `''` for a manually-constructed
      // `Response`, per the fetch spec) when parsing fails -- so every
      // actionable validation message written anywhere in this codebase was
      // silently discarded client-side and replaced with a bare "HTTP 400"
      // before this. Wrapping it in the same `{error}` shape the 500
      // catch-all below already uses is what actually gets it in front of
      // the user.
      // The Code tab's failures add a machine-readable `code` (and git's stderr) beside the message (code/route-errors.ts).
      return c.json({ error: err.message, ...(err instanceof CodeRouteError ? err.extras() : {}) }, err.status);
    }
    // A call to a paired machine refused because it runs another version: said as it is, with which machine to update.
    if (err instanceof PeerVersionError) return c.json(err.body(), err.status);
    // A change a locked chat never takes (core chat-lock.ts), refused by the chat store whichever route asked.
    if (err instanceof ChatLockedError) return c.json({ error: err.message, kind: 'chat_locked' }, 409);
    console.error('[otherbench-server] unhandled error:', err);
    return c.json({ error: 'Internal server error.' }, 500);
  });

  return app;
}
