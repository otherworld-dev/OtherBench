import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { CodexInstallView, CodexSignedOut, CodexSignInStarted, CodexSignInView, CodexUsageView } from '@otherbench/core/types/codex.js';
import { USAGE_URL } from '@otherbench/engine-codex/errors.js';
import { CODEX, CodexInstallProblem, type CodexInstaller } from '../codex/install.js';
import { fromTheDesktopApp } from '../computer/desktop-only.js';
import { CodexSignInProblem, type CodexSignIn } from '../codex/sign-in.js';
import type { CodexTokens } from '../codex/tokens.js';
import type { Container } from '../container.js';
import { readJsonBody, requireNonEmptyString } from '../validation.js';

const HERE_ONLY = 'Codex can only be seen at this computer.';
const DESKTOP_ONLY = 'Codex can be installed and removed only in the OtherBench desktop app.';
const SIGN_IN_DESKTOP_ONLY = 'Signing in to Codex and out of it is done only in the OtherBench desktop app, at this computer.';

/**
 * Settings: this machine's Codex program, and each Codex connection's ChatGPT sign-in.
 *
 *   GET    /api/codex/install   what would be installed, where it is, its state, and whether the caller may change it
 *   POST   /api/codex/install   { folder }: starts the install and answers 202; GET follows its progress
 *   DELETE /api/codex/install   removes it
 *
 *   GET    /api/codex/sign-in/:connectionId    how the connection is signed in, and how a sign-in under way is going
 *   POST   /api/codex/sign-in/:connectionId    starts one: { url } to open in the system's browser; GET follows it
 *   DELETE /api/codex/sign-in/:connectionId    gives it up
 *   POST   /api/codex/sign-out/:connectionId   { revoked }: whether OpenAI confirmed it
 *
 *   GET    /api/codex/usage/:connectionId      { usage, seeAt } for the composer's meter; starts nothing, and is answered anywhere the chats are
 *
 * As the skills library (routes/library.ts): installing puts a program on the disk, in a folder of the caller's
 * choice, so it is only for the desktop app's own window at this machine. Never on the peer listener (peer/forward.ts).
 * Signing in is the same: the browser it needs, and the tokens it ends with, are this machine's. No token is ever answered.
 */
export function codexRoutes(container: Container, desktopOrigins: readonly string[] = []): Hono {
  const app = new Hono();

  const here = (c: Context): void => {
    const origin = c.req.header('Origin');
    if (!(container.atThisMachine?.(c) ?? false) || (origin !== undefined && !fromTheDesktopApp(origin, desktopOrigins))) throw new HTTPException(403, { message: HERE_ONLY });
  };
  const mayChange = (c: Context): boolean => (container.atThisMachine?.(c) ?? false) && fromTheDesktopApp(c.req.header('Origin'), desktopOrigins);
  const installer = (): CodexInstaller => {
    if (!container.codexInstaller) throw new HTTPException(503, { message: 'This OtherBench cannot install Codex.' });
    return container.codexInstaller;
  };
  const view = (canChange: boolean): CodexInstallView => ({
    version: CODEX.version,
    downloadMb: CODEX.downloadMb,
    unpackedMb: CODEX.unpackedMb,
    licence: CODEX.licence,
    folder: installer().folder(),
    triedFolder: installer().triedFolder(),
    install: installer().status(),
    lastFailure: installer().lastFailure(),
    canChange,
  });
  const said = async <T>(act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (err) {
      if (err instanceof CodexInstallProblem || err instanceof CodexSignInProblem) throw new HTTPException(err.status, { message: err.message });
      throw err;
    }
  };

  app.get('/install', (c) => {
    here(c);
    return c.json(view(mayChange(c)));
  });

  app.post('/install', async (c) => {
    if (!mayChange(c)) return c.json({ error: DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    const folder = requireNonEmptyString((await readJsonBody(c))['folder'], 'folder');
    // A refusal is answered now; how the download goes is in the state.
    await said(() => installer().check(folder));
    // Nothing is awaited between this and the install, so the answer can't be 202 for one that is refused.
    const busy = installer().busy();
    if (busy) return c.json({ error: busy === 'installing' ? 'Codex is already being installed.' : 'Codex is being removed. Wait for that to finish.' }, 409);
    void installer()
      .install(folder)
      .catch((err: unknown) => console.error('[otherbench-server] installing Codex failed:', err));
    return c.json(view(true), 202);
  });

  app.delete('/install', async (c) => {
    if (!mayChange(c)) return c.json({ error: DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    await said(async () => {
      await container.codex?.endForRemoval();
      await installer().remove();
    });
    return c.json(view(true));
  });

  const signing = (): { signIn: CodexSignIn; tokens: CodexTokens } => {
    const { codexSignIn: signIn, codexTokens: tokens } = container;
    if (!signIn || !tokens) throw new HTTPException(503, { message: 'This OtherBench cannot sign in to Codex.' });
    return { signIn, tokens };
  };
  const connectionOf = (c: Context): string => {
    const id = c.req.param('connectionId') ?? '';
    const connection = container.store.connections.get(id);
    if (!connection) throw new HTTPException(404, { message: `Connection "${id}" not found.` });
    if (connection.kind !== 'codex') throw new HTTPException(400, { message: 'Only a Codex connection signs in with ChatGPT.' });
    return id;
  };

  app.get('/sign-in/:connectionId', async (c) => {
    here(c);
    const { signIn, tokens } = signing();
    const id = connectionOf(c);
    const account = await tokens.state(id);
    return c.json<CodexSignInView>({ account, ...signIn.progress(id), canChange: mayChange(c) });
  });

  app.get('/usage/:connectionId', async (c) => {
    const id = connectionOf(c);
    const connection = container.store.connections.get(id)!;
    const [usage, account] = await Promise.all([container.engine.planUsage?.(connection) ?? null, signing().tokens.state(id)]);
    return c.json<CodexUsageView>({ usage, seeAt: account.via === 'plan' ? USAGE_URL : null });
  });

  app.post('/sign-in/:connectionId', async (c) => {
    if (!mayChange(c)) return c.json({ error: SIGN_IN_DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    const id = connectionOf(c);
    return c.json<CodexSignInStarted>(await said(() => signing().signIn.start(id)));
  });

  app.delete('/sign-in/:connectionId', (c) => {
    if (!mayChange(c)) return c.json({ error: SIGN_IN_DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    signing().signIn.cancel(connectionOf(c));
    return c.body(null, 204);
  });

  app.post('/sign-out/:connectionId', async (c) => {
    if (!mayChange(c)) return c.json({ error: SIGN_IN_DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    const id = connectionOf(c);
    const ended = container.codex?.endConnection(id);
    try {
      return c.json<CodexSignedOut>(await signing().signIn.signOut(id));
    } finally {
      // Again for one that had looked at its sign-in before, and started since.
      await Promise.all([ended, container.codex?.endConnection(id)]);
    }
  });

  return app;
}
