import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AllowedProject, CommandLibraryView, SkillLibraryView, SkillPick, WaitingCommands, WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { checkCommandDraft } from '@otherbench/core/domain/commands.js';
import { readableText } from '@otherbench/core/domain/card-text.js';
import { SKILL_NAME } from '@otherbench/core/domain/skills.js';
import { fromTheDesktopApp } from '../computer/desktop-only.js';
import type { Container, SkillsService } from '../container.js';
import { CopyProblem } from '../library/claude-copies.js';
import type { LibraryCommands } from '../library/command-shelf.js';
import type { CommandLibrary } from '../library/commands.js';
import { SkillProblem, viewSkillIn } from '../library/import.js';
import { localPath } from '../library/local-path.js';
import { readJsonBody, requireNonEmptyString } from '../validation.js';
import { workspaceResolver } from '../workspace-view.js';

const HERE_ONLY = 'Skills can only be seen at this computer.';
const DESKTOP_ONLY = 'Skills can be changed only in the OtherBench desktop app.';
const COMMANDS_DESKTOP_ONLY = 'Commands can be changed only in the OtherBench desktop app.';
const CHANGED = "The project's skills changed since they were shown. Look at them again.";
const COMMANDS_CHANGED = "The project's commands changed since they were shown. Look at them again.";
const MAX_PICKS = 1000;

/**
 * The skills library (Settings, Skills) and a project's own skills that wait to be allowed:
 *
 *   GET    /api/library/skills                         this machine's skills, what Claude Code has of each, and whether the caller may change them
 *   POST   /api/library/skills/check                   the same, after bringing Claude Code's copies up to date
 *   GET    /api/library/skills/:name                   one, as text
 *   POST   /api/library/skills/import/preview          { folder }
 *   POST   /api/library/skills/import                  { folder, skills: [{ name, hash, replace? }] }
 *   POST   /api/library/skills/:name/remove
 *   POST   /api/library/skills/:name/use-library-copy  in place of the user's own copy in Claude's folder
 *   GET    /api/library/project-skills?chatId=         what waits in a chat's project, or null: also for who may not allow it
 *   POST   /api/library/project-skills/allow           { chatId, hash }: exactly what was shown, or 409; fine when that is allowed already
 *   GET    /api/library/project-commands?chatId=       the same two for a project's commands, which are allowed apart
 *   POST   /api/library/project-commands/allow         { chatId, hash }
 *   GET    /api/library/commands                       this machine's commands, whole, and whether the caller may change them
 *   PUT    /api/library/commands/:name                 { description, argumentHint, instructions, version }: null makes a new one; else what was shown, or 409
 *   DELETE /api/library/commands/:name?version=        moved to library/replaced, and where
 *   GET    /api/library/allowed                        the projects whose own skills or commands were allowed
 *   POST   /api/library/allowed/take-back              { folder }
 *
 * A skill is instructions every AI follows, so what changes one, or reads a folder of the caller's choice, is only for
 * the desktop app's own window at this machine (as switching on remote access is): not a browser tab, a signed-in
 * phone, an add-on's page or a model. Never on the peer listener (peer/forward.ts). An update is an import of the
 * folder `newer.from` names, so it is previewed like any other. Commands are kept to the same; an AI's proposal is saved
 * by its card (`propose_command`), not here.
 */
export function libraryRoutes(container: Container, desktopOrigins: readonly string[] = []): Hono {
  const app = new Hono();

  const here = (c: Context): void => {
    const origin = c.req.header('Origin');
    if (!(container.atThisMachine?.(c) ?? false) || (origin !== undefined && !fromTheDesktopApp(origin, desktopOrigins))) throw new HTTPException(403, { message: HERE_ONLY });
  };
  const mayChange = (c: Context): boolean => (container.atThisMachine?.(c) ?? false) && fromTheDesktopApp(c.req.header('Origin'), desktopOrigins);
  const change = (c: Context, why = DESKTOP_ONLY): Response | null => (mayChange(c) ? null : c.json({ error: why, kind: 'desktop_app_only' }, 403));
  const service = (): SkillsService => {
    if (!container.skills) throw new HTTPException(503, { message: 'The skills library is not available.' });
    return container.skills;
  };
  /** A refusal in words as it is; anything else is a real failure. */
  const said = async <T>(act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (err) {
      if (err instanceof SkillProblem) throw new HTTPException(err.status, { message: err.message });
      if (err instanceof CopyProblem) throw new HTTPException(409, { message: err.message });
      throw err;
    }
  };

  const view = async (canChange: boolean): Promise<SkillLibraryView> => {
    const { library, imports, dataDir } = service();
    // Before the list, as it may put a skill back.
    const cutOff = await imports.settle();
    const [{ skills, problems }, newer] = await Promise.all([library.list(null), imports.newerVersions()]);
    const sources = imports.sources();
    const folders = await Promise.all(
      (container.claudeCopies?.states() ?? []).filter((one) => one.project === null).map(async (one) => ({ ...one, missing: one.problems.length === 0 && !(await isFolder(dirname(one.folder))) }))
    );
    return {
      skills: await Promise.all(
        skills.map(async (skill) => {
          const source = sources.get(skill.name);
          return {
            ...{ name: skill.name, description: skill.description, hash: skill.hash, folder: skill.folder },
            ...(skill.leftOutForClaude ? { leftOutForClaude: skill.leftOutForClaude } : {}),
            licence: await imports.licenceOf(skill.name, skill.license),
            imported: source ? { from: source.folder, edited: source.hash !== skill.hash } : null,
            claude: folders.map(({ folder, states, problems: why, missing }) => {
              const state = states.get(skill.name) ?? 'off';
              const known = (why.find((p) => p.name === skill.name) ?? why.find((p) => p.name === null))?.problem ?? null;
              return { folder, state, why: known ?? (state !== 'off' ? null : missing ? "Claude Code hasn't been used with that folder yet." : 'OtherBench adds it once no reply is running there.') };
            }),
            newer: newer.find((one) => one.name === skill.name) ?? null,
          };
        })
      ),
      canChange,
      problems: [...problems, ...cutOff.map(({ at, problem }) => ({ folder: at, problem }))],
      replacedFolder: join(dataDir, 'library', 'replaced'),
    };
  };
  const changed = async (): Promise<void> => {
    await container.claudeCopies?.sync();
  };

  app.get('/skills', async (c) => {
    here(c);
    return c.json(await view(mayChange(c)));
  });

  app.post('/skills/check', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    await changed();
    return c.json(await view(true));
  });

  app.get('/skills/:name', async (c) => {
    here(c);
    const skill = await service().imports.view(c.req.param('name'));
    if (!skill) throw new HTTPException(404, { message: "That skill isn't in the library any more, or can't be read." });
    return c.json(skill);
  });

  app.post('/skills/import/preview', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const folder = requireNonEmptyString((await readJsonBody(c))['folder'], 'folder');
    return c.json(await said(() => service().imports.previewImport(folder)));
  });

  app.post('/skills/import', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const body = await readJsonBody(c);
    const folder = requireNonEmptyString(body['folder'], 'folder');
    const picks = parsePicks(body['skills']);
    const result = await said(() => service().imports.importSkills(folder, picks));
    await changed();
    return c.json(result);
  });

  app.post('/skills/:name/remove', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const to = await said(() => service().imports.removeSkill(c.req.param('name')));
    await changed();
    return c.json({ to });
  });

  app.post('/skills/:name/use-library-copy', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const copies = container.claudeCopies;
    if (!copies) throw new HTTPException(503, { message: 'This OtherBench keeps no copies for Claude Code.' });
    await said(() => copies.replaceOwnCopy(c.req.param('name')));
    return c.json(await view(true));
  });

  /** The folder on this machine of a chat that is offered a project's skills, or null: a job, a guided and an incognito chat get none. */
  const projectOf = (chatId: string): string | null => {
    const chat = container.store.chats.get(chatId);
    if (!chat) throw new HTTPException(404, { message: `Chat "${chatId}" not found.` });
    if (chat.runsOn !== container.store.nodes.self().id || (chat.locked ?? null) !== null || container.store.jobChats.folderFor(chatId) !== null) return null;
    const workspace = workspaceResolver(container)(chat.workspace);
    return workspace.status === 'ok' ? workspace.root : null;
  };

  app.get('/project-skills', async (c) => {
    here(c);
    const root = projectOf(requireNonEmptyString(c.req.query('chatId'), 'chatId'));
    // Nobody is asked where the answer would be refused.
    if (root === null || !mayChange(c)) return c.json({ waiting: null });
    const { library } = service();
    const { notAllowed } = await library.list(root);
    if (notAllowed === null) return c.json({ waiting: null });
    const skills = [];
    for (const name of notAllowed.names) {
      const skill = await viewSkillIn(root, ['.agents', 'skills', name]);
      if (skill) skills.push(skill);
    }
    // What was read must be what the hash is of.
    if (skills.length !== notAllowed.names.length || (await library.list(root)).notAllowed?.hash !== notAllowed.hash) throw new HTTPException(409, { message: CHANGED });
    const waiting: WaitingSkills = { folder: notAllowed.folder, hash: notAllowed.hash, skills: skills.map(({ hash: _hash, ...skill }) => skill) };
    return c.json({ waiting });
  });

  app.post('/project-skills/allow', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const body = await readJsonBody(c);
    const root = projectOf(requireNonEmptyString(body['chatId'], 'chatId'));
    const hash = requireNonEmptyString(body['hash'], 'hash');
    const { library, trust } = service();
    if (root === null) throw new HTTPException(409, { message: CHANGED });
    const { notAllowed, skills } = await library.list(root);
    // Allowed already, in another pane or window, and still the same: what was asked for is so.
    const already = notAllowed === null && skills.some((skill) => skill.level === 'project') && trust.allowed(join(root, '.agents', 'skills'), hash);
    if (!already) {
      if (notAllowed === null || notAllowed.hash !== hash) throw new HTTPException(409, { message: CHANGED });
      trust.allow(notAllowed.folder, hash);
    }
    container.events?.emit({ type: 'project-skills-changed' });
    await container.claudeCopies?.sync(root);
    return c.body(null, 204);
  });

  const commands = (): CommandLibrary => {
    if (!container.commands) throw new HTTPException(503, { message: 'The commands library is not available.' });
    return container.commands;
  };

  app.get('/project-commands', async (c) => {
    here(c);
    const root = projectOf(requireNonEmptyString(c.req.query('chatId'), 'chatId'));
    if (root === null || !mayChange(c)) return c.json({ waiting: null });
    const { notAllowed } = await commands().list(root);
    const waiting: WaitingCommands | null = notAllowed && {
      ...notAllowed,
      commands: notAllowed.commands.map(({ name, description, argumentHint, instructions }) => ({ name, description, argumentHint, text: readableText(instructions) })),
    };
    return c.json({ waiting });
  });

  app.post('/project-commands/allow', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const body = await readJsonBody(c);
    const root = projectOf(requireNonEmptyString(body['chatId'], 'chatId'));
    const hash = requireNonEmptyString(body['hash'], 'hash');
    const { trust } = service();
    if (root === null) throw new HTTPException(409, { message: COMMANDS_CHANGED });
    const { notAllowed, commands: usable } = await commands().list(root);
    const already = notAllowed === null && usable.some((command) => command.level === 'project') && trust.allowed(join(root, '.agents', 'commands'), hash);
    if (!already) {
      if (notAllowed === null || notAllowed.hash !== hash) throw new HTTPException(409, { message: COMMANDS_CHANGED });
      trust.allow(notAllowed.folder, hash);
    }
    container.events?.emit({ type: 'project-skills-changed' });
    return c.body(null, 204);
  });

  const shelf = (): LibraryCommands => {
    if (!container.commandShelf) throw new HTTPException(503, { message: 'The commands library is not available.' });
    return container.commandShelf;
  };

  app.get('/commands', async (c) => {
    here(c);
    const found: CommandLibraryView = { ...(await shelf().view()), canChange: mayChange(c) };
    return c.json(found);
  });

  app.put('/commands/:name', async (c) => {
    const refused = change(c, COMMANDS_DESKTOP_ONLY);
    if (refused) return refused;
    const { description, argumentHint, instructions, version } = await readJsonBody(c);
    if (version !== null && typeof version !== 'string') throw new HTTPException(400, { message: '"version" must be what was shown, or null for a new command.' });
    const draft = checkCommandDraft({ name: c.req.param('name'), description, argumentHint, instructions });
    if ('problem' in draft) throw new HTTPException(400, { message: draft.problem });
    await said(() => shelf().save(draft, version));
    return c.json({ ...(await shelf().view()), canChange: true } satisfies CommandLibraryView);
  });

  app.delete('/commands/:name', async (c) => {
    const refused = change(c, COMMANDS_DESKTOP_ONLY);
    if (refused) return refused;
    const version = requireNonEmptyString(c.req.query('version'), 'version');
    return c.json({ to: await said(() => shelf().remove(c.req.param('name'), version)) });
  });

  const allowedProjects = async (): Promise<{ projects: AllowedProject[] }> => ({
    projects: await Promise.all(
      service().trust.allowedFolders().map(async (folder) => {
        const project = dirname(dirname(folder));
        // Only its text, and where links in it say they go: one on another computer isn't looked at.
        const real = await localPath(project);
        return { folder, project, kind: basename(folder) === 'commands' ? ('commands' as const) : ('skills' as const), state: real === null ? ('elsewhere' as const) : (await isFolder(real)) ? ('there' as const) : ('gone' as const) };
      })
    ),
  });

  app.get('/allowed', async (c) => {
    here(c);
    return c.json(await allowedProjects());
  });

  app.post('/allowed/take-back', async (c) => {
    const refused = change(c);
    if (refused) return refused;
    const folder = requireNonEmptyString((await readJsonBody(c))['folder'], 'folder');
    service().trust.takeBack(folder);
    container.events?.emit({ type: 'project-skills-changed' });
    // Claude Code's copies of the project's skills go with it.
    await changed();
    return c.json(await allowedProjects());
  });

  return app;
}

function parsePicks(value: unknown): SkillPick[] {
  const wrong = new HTTPException(400, { message: `"skills" must be a list of 1 to ${MAX_PICKS} skills, each with a "name" and the "hash" that was shown.` });
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PICKS) throw wrong;
  const names = new Set<string>();
  return value.map((one: unknown) => {
    const { name, hash, replace } = (typeof one === 'object' && one !== null ? one : {}) as Record<string, unknown>;
    if (typeof name !== 'string' || !SKILL_NAME.test(name) || names.has(name) || typeof hash !== 'string' || (replace !== undefined && typeof replace !== 'string')) throw wrong;
    names.add(name);
    return { name, hash, ...(replace !== undefined ? { replace } : {}) };
  });
}

const isFolder = (path: string): Promise<boolean> => lstat(path).then((stat) => stat.isDirectory() || stat.isSymbolicLink(), () => false);
