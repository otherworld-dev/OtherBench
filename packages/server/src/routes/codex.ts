import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { CODEX, CodexInstallProblem, type CodexInstaller } from '../codex/install.js';
import { fromTheDesktopApp } from '../computer/desktop-only.js';
import type { Container } from '../container.js';
import { readJsonBody, requireNonEmptyString } from '../validation.js';

const HERE_ONLY = 'Codex can only be seen at this computer.';
const DESKTOP_ONLY = 'Codex can be installed and removed only in the OtherBench desktop app.';

/**
 * Settings: this machine's Codex program.
 *
 *   GET    /api/codex/install   what would be installed, where it is, its state, and whether the caller may change it
 *   POST   /api/codex/install   { folder }: starts the install and answers 202; GET follows its progress
 *   DELETE /api/codex/install   removes it
 *
 * As the skills library (routes/library.ts): installing puts a program on the disk, in a folder of the caller's
 * choice, so it is only for the desktop app's own window at this machine. Never on the peer listener (peer/forward.ts).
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
  const view = (canChange: boolean) => ({
    version: CODEX.version,
    downloadMb: CODEX.downloadMb,
    unpackedMb: CODEX.unpackedMb,
    licence: CODEX.licence,
    folder: installer().folder(),
    install: installer().status(),
    canChange,
  });
  const said = async <T>(act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (err) {
      if (err instanceof CodexInstallProblem) throw new HTTPException(err.status, { message: err.message });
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
    if (installer().status().state === 'installing') return c.json({ error: 'Codex is already being installed.' }, 409);
    void installer()
      .install(folder)
      .catch((err: unknown) => console.error('[otherbench-server] installing Codex failed:', err));
    return c.json(view(true), 202);
  });

  app.delete('/install', async (c) => {
    if (!mayChange(c)) return c.json({ error: DESKTOP_ONLY, kind: 'desktop_app_only' }, 403);
    await said(() => installer().remove());
    return c.json(view(true));
  });

  return app;
}
