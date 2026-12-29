import type { ResolvedFolder } from '../types/workspace.js';
import { containPathIn } from './paths.js';

/**
 * A turn's folders with the project's notes folder (`ProjectFiles.notesRoot`)
 * among them, and where `save_note` may write. One outside every folder the
 * chat has is added read-only, so its notes can be opened and only `save_note`
 * writes there, and marked, so the sandbox leaves it out. One already inside the workspace or an extra folder keeps
 * that folder's access: a deeper read-only folder would win there and stop the
 * chat's own writes, and one the user made read-only gets no notes.
 */
export function withNotesFolder(workspaceRoot: string | null, folders: ResolvedFolder[], notesRoot: string | undefined): { folders: ResolvedFolder[]; notesRoot?: string } {
  if (workspaceRoot === null || notesRoot === undefined) return { folders };
  let writable: boolean;
  try {
    writable = containPathIn(workspaceRoot, folders, notesRoot).writable;
  } catch {
    // In none of them.
    return { folders: [...folders, { root: notesRoot, access: 'read', notes: true }], notesRoot };
  }
  return writable ? { folders, notesRoot } : { folders };
}
