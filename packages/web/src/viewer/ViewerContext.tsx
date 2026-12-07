import { createContext, useContext } from 'react';
import { fileManager, isDesktop, openMentionedPath } from '../desktop/bridge.js';
import { toast } from '../lib/toasts.js';
import { api } from '../state/api.js';
import { joinPath } from './paths.js';
import { useViewerStore } from './state.js';

/** What a chat's messages can open (Deck #826): a path or an artifact (Deck #896) in that chat's viewer panel. Websites go to the default browser (MarkdownBody). */
export interface ViewerActions {
  openPath(path: string): void;
  /**
   * A path mentioned in a message. In the desktop app (`openMentioned`) a safe file opens in its default app, any
   * other (or any with `reveal`, a Ctrl+click) is selected in Explorer; in a browser, which can't, it opens in the viewer.
   */
  showPath(path: string, reveal?: boolean): void;
  /** An artifact: its current version on the chat's branch, or the pinned `versionId`. */
  openArtifact(item: { artifactId: string; title: string; versionId?: string }): void;
}

/** Provided by each Thread for its own chat, so a click opens in the right chat's panel; null outside a chat. */
export const ViewerContext = createContext<ViewerActions | null>(null);

export function useViewer(): ViewerActions | null {
  return useContext(ViewerContext);
}

export function viewerActionsFor(chatId: string): ViewerActions {
  const openPath = (path: string): void => useViewerStore.getState().openItem(chatId, { kind: 'file', path });
  return {
    openPath,
    showPath: (path, reveal = false) => (isDesktop() ? void openMentioned(chatId, path, reveal) : openPath(path)),
    openArtifact: (item) => useViewerStore.getState().openItem(chatId, { kind: 'artifact', ...item }),
  };
}

/** A line reference after a file name (`app.ts:42`, `app.ts:42-51`, `app.ts:42:7`): not part of the name. */
const LINE_REF = /:\d+(?:[-:]\d+)?$/;

/** From a root but no drive (`/Admin/x.md`): not a full path on Windows, but maybe one in a location (a Nextcloud path). */
const ROOTED_NO_DRIVE = /^[\\/]/;

/** A drive (`C:\`) or a root (`/`). */
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/])/;

/**
 * Not a plain path on this machine: a share (`\\host\share`, `//host/share`), or a device path (`\\?\`, `\\.\`,
 * `\??\`), which Windows passes on as written and so can reach a share too. No Windows file name holds a `?`.
 */
const NOT_LOCAL = /^[\\/]{2}|\?/;

/**
 * Opens a path mentioned in `chatId`'s messages: in its default app only for a
 * type that can't run anything (desktop/src-tauri/src/mention.rs decides), so
 * an installer named in a reply is shown in Explorer rather than run. A path
 * not there yet (a file the user is asked to save) opens its nearest folder.
 * It may be anywhere on this machine, not only in the chat's folders.
 * A relative path is from the chat's workspace, as the model meant it.
 * A network path is refused: just looking one up makes Windows connect to
 * that server and offer it the user's sign-in, and a message's text can come
 * from anywhere. One that isn't here (another machine's, or gone) gets a toast.
 * A path from a root with no drive (`/Admin/x.md`, a Nextcloud path) opens
 * from a location whose chat prefix it starts with, when the file is there
 * (the server keeps it inside the location's folder).
 */
export async function openMentioned(chatId: string, mentioned: string, reveal = false): Promise<void> {
  const path = mentioned.replace(LINE_REF, '');
  if (NOT_LOCAL.test(path)) {
    toast({ text: `${mentioned} isn't a file on this computer, so it isn't shown from a chat.`, tone: 'error' });
    return;
  }
  let full = path;
  if (ROOTED_NO_DRIVE.test(path)) {
    // A location's chat prefix maps it to the file here (Settings -> Locations); used only when that file is there.
    const mapped = await api.locations.mentioned(path).then(
      (r) => r.path,
      () => null
    );
    if (mapped !== null) full = mapped;
  }
  try {
    if (!ABSOLUTE.test(path)) {
      const workspace = (await api.view.roots(chatId)).roots.find((r) => r.workspace);
      if (!workspace) throw new Error('This chat has no workspace.');
      full = joinPath(workspace.path, path);
    }
    if ((await openMentionedPath(full, reveal)) === 'missing') toast({ text: `${mentioned} isn't there yet, so its folder is open in ${fileManager()}.`, tone: 'ok' });
  } catch {
    const hint = ROOTED_NO_DRIVE.test(path) ? ' If it is in a synced folder, give that location a chat prefix in Settings → Locations.' : '';
    toast({ text: `Couldn't find ${mentioned} on this machine.${hint}`, tone: 'error' });
  }
}
