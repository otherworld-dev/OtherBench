import { basename, dirname, join } from 'node:path';
import type { ReplySkills, ToolSpec } from '../ports/tool-provider.js';
import type { ResolvedFolder } from '../types/workspace.js';
import { containPath, containPathIn } from './paths.js';

/**
 * One reply's use of the skills library: which skills it may load, and the folders of those it has loaded. A new one
 * per reply, so a folder is readable only in the reply that loaded its skill. `folders` are the chat's own.
 */
export function createReplySkills(i: { names: readonly string[]; projectNames: readonly string[]; off: readonly string[]; tools: readonly Pick<ToolSpec, 'name' | 'source'>[]; workspaceRoot: string | null; folders: readonly ResolvedFolder[]; codexShell?: boolean }): ReplySkills {
  /** Each folder's root, and where it really was when its skill was loaded. */
  const opened = new Map<string, string>();
  return {
    names: i.names,
    projectNames: new Set(i.projectNames),
    off: new Set(i.off),
    tools: i.tools,
    codexShell: i.codexShell === true,
    open(folder) {
      if (i.workspaceRoot === null) return 'closed';
      try {
        containPathIn(i.workspaceRoot, i.folders, folder);
        return 'own';
      } catch {
        // In none of the chat's folders.
      }
      // A link put in the folder's place since the library checked it would lead reads somewhere else.
      const real = containPath(folder, '.');
      if (real !== join(containPath(dirname(folder), '.'), basename(folder))) return 'closed';
      opened.set(folder, real);
      return 'added';
    },
    folders: () => [...opened].filter(([root, real]) => isStill(root, real)).map(([root]) => ({ root, access: 'read', skill: true })),
  };
}

function isStill(root: string, real: string): boolean {
  try {
    return containPath(root, '.') === real;
  } catch {
    return false;
  }
}
