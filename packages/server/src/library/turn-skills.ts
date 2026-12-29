import type { Skill, SkillLibrary, SkillList } from '@otherbench/core/domain/skills.js';

/** How long a reply waits for the list. */
const WAIT_MS = 3000;
const NOT_READ = "The skills couldn't be read in time, so this reply was written without them.";

/**
 * The skills a reply is offered: the library's as they are now, but those its profile has switched off. A reply never
 * fails or waits long over them. When they can't be read in time it goes ahead with none; the log says why, and
 * `problem` is for the chat.
 */
export function createTurnSkills(library: Pick<SkillLibrary, 'list'>, waitMs = WAIT_MS): (workspaceRoot: string | null, off: readonly string[]) => Promise<{ skills: Skill[]; problem: string | null }> {
  /** Looks that took too long and are still going, so a disk that hangs isn't asked again by every reply. */
  const late = new Map<string | null, Promise<SkillList>>();
  return async (workspaceRoot, off) => {
    const looking = late.get(workspaceRoot) ?? library.list(workspaceRoot);
    let timer: NodeJS.Timeout | undefined;
    try {
      const list = await Promise.race([looking, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), waitMs)))]);
      if (list !== null) return { skills: list.skills.filter((skill) => !off.includes(skill.name)), problem: null };
      console.error(`[otherbench-server] the skills library took over ${waitMs} ms to read, so a reply went ahead without skills.`);
      if (!late.has(workspaceRoot)) {
        late.set(workspaceRoot, looking);
        const done = (): void => void late.delete(workspaceRoot);
        looking.then(done, done);
      }
    } catch (err) {
      console.error('[otherbench-server] could not read the skills library, so a reply went ahead without skills:', err);
    } finally {
      clearTimeout(timer);
    }
    return { skills: [], problem: NOT_READ };
  };
}
