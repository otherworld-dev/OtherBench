/**
 * Machines and portable folders (v2 spec §6). Every OtherBench install is a node
 * with its own id. A chat's folder is either location-relative -- a named
 * place that each machine maps to its own path, plus a subfolder -- or bound
 * to one machine's absolute path.
 */

/** A chat's folder, as stored (and synced). */
export type Workspace =
  /** Resolves on any machine that has a path for the location. `subpath` uses `/`, and is '' for the location itself. */
  | { kind: 'location'; locationId: string; subpath: string }
  /** An absolute path that only means something on `nodeId`. */
  | { kind: 'machine'; nodeId: string; root: string };

/** What the model may do in an extra folder, always within the profile's own file policy. */
export type FolderAccess = 'read' | 'readwrite';

/**
 * A folder a chat may use besides its workspace (spec 2026-10-07-extra-folders),
 * stored and synced portably like the workspace itself.
 */
export interface ExtraFolder {
  workspace: Workspace;
  access: FolderAccess;
}

/** An extra folder resolved on the machine running a turn: what its tools may reach. */
export interface ResolvedFolder {
  root: string;
  access: FolderAccess;
  /** The project's notes folder, added for the file tools (`withNotesFolder`) and not by the user: the sandbox isn't given it. */
  notes?: true;
  /** A loaded skill's folder, added for the file tools until the reply ends (`ReplySkills`): the sandbox isn't given it either. */
  skill?: true;
}

/** API only: an extra folder as it is on the machine that runs the chat. */
export interface FolderView extends ExtraFolder {
  /** Its path there, or where it's expected (null when unknown). */
  root: string | null;
  status: WorkspaceStatus;
}

/** A named place, e.g. "Nextcloud", that each machine keeps at its own path. */
export interface Location {
  id: string;
  name: string;
  /**
   * Paths in chats that start with this open from this machine's folder for the location when clicked, e.g. `/`
   * for a Nextcloud whose paths (`/Admin/x.md`) are written from its root. Absent when not set.
   */
  chatPrefix?: string;
}

/** Where `locationId` is on `nodeId`. Each machine writes only its own rows. */
export interface LocationPath {
  locationId: string;
  nodeId: string;
  path: string;
}

/** One of a machine's locations as its folder browser shows it: the location and that machine's path for it. */
export interface PeerFolderLocation {
  id: string;
  name: string;
  root: string;
}

/**
 * One folder of a paired machine, for choosing a folder for a chat that runs there (`GET /api/peers/:id/dirs`,
 * answered there by `GET /api/locations/dirs` on its peer listener). Only inside that machine's own locations, and
 * only sub-folder names and their paths as that machine writes them: never a file, never anything read inside one.
 */
export interface PeerFolderListing {
  /** The folder listed; null for the list of its locations, where browsing starts. */
  path: string | null;
  /** The folder above it while that is still in the location; null at the location's root and for the list. */
  parent: string | null;
  /** The location the folder is in; null for the list. */
  location: PeerFolderLocation | null;
  dirs: { name: string; path: string }[];
  /** More sub-folders than were listed. */
  truncated: boolean;
  /** That machine's locations with a path there. */
  locations: PeerFolderLocation[];
}

/** One OtherBench install. */
export interface NodeInfo {
  id: string;
  name: string;
}

/**
 * Whether a chat's folder is usable on this machine, and if not, why:
 * - `no-location-path`: the location has no path here yet ("Where is Nextcloud on this machine?").
 * - `other-machine`: the folder is bound to another machine's absolute path.
 * - `missing`: it resolves here, but the folder doesn't exist (moved or renamed).
 * `hint` says where it is elsewhere (or where it was expected here), for the prompt.
 */
export type WorkspaceStatus =
  | { status: 'none' }
  | { status: 'ok'; root: string }
  | { status: 'unresolved'; reason: 'no-location-path' | 'other-machine' | 'missing'; hint?: { nodeId: string; path: string } };
