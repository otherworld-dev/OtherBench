import { useSyncExternalStore } from 'react';

/**
 * The link between the tab strip and the sidebar's chat menu: a right-click on a chat's tab asks the sidebar (which
 * owns the menu, its actions and the delete dialog) to open that chat's menu at the pointer, and the menu's Rename
 * comes back here, so the title is edited in the tab itself: the chat's row may not be on show (Code mode's
 * apps-only list, a folded group).
 */
type Position = { x: number; y: number };
type MenuListener = (chatId: string, position: Position) => void;

const menuListeners = new Set<MenuListener>();

/** Asks for `chatId`'s menu at `position` (viewport coordinates). Nothing happens with no sidebar listening. */
export function requestTabMenu(chatId: string, position: Position): void {
  menuListeners.forEach((l) => l(chatId, position));
}

/** The sidebar's side: called for each request until the returned function is. */
export function onTabMenuRequest(listener: MenuListener): () => void {
  menuListeners.add(listener);
  return () => {
    menuListeners.delete(listener);
  };
}

let renaming: string | null = null;
const renameListeners = new Set<() => void>();

function setRenaming(chatId: string | null): void {
  if (renaming === chatId) return;
  renaming = chatId;
  renameListeners.forEach((l) => l());
}

/** Puts `chatId`'s tab into its rename field. */
export function startTabRename(chatId: string): void {
  setRenaming(chatId);
}

export function endTabRename(): void {
  setRenaming(null);
}

function subscribeRename(listener: () => void): () => void {
  renameListeners.add(listener);
  return () => {
    renameListeners.delete(listener);
  };
}

/** The chat whose tab is being renamed, or null. */
export function useTabRename(): string | null {
  return useSyncExternalStore(subscribeRename, () => renaming);
}

/** Test hook. */
export function resetTabMenuForTests(): void {
  renaming = null;
  menuListeners.clear();
  renameListeners.clear();
}
