import { useEffect, useId, useRef } from 'react';
import type { Dispatch, JSX, ReactNode, RefObject, SetStateAction } from 'react';
import type { Connection, Profile } from '@otherbench/core/types/config.js';
import { chatEngineGroup, ENGINE_GROUP_NAMES, ENGINE_GROUPS, engineGroup, engineTraits, type EngineGroup } from '@otherbench/core/domain/engine-traits.js';
import { isGenerationKind } from '@otherbench/core/domain/media.js';

/** True when the profile runs through Claude Code (its own tools and slash commands, needs a workspace). */
export function isClaudeCodeProfile(profile: Profile, connections: Connection[]): boolean {
  const connection = connections.find((c) => c.id === profile.connectionId);
  return !!connection && engineTraits(connection).engine === 'claude_code';
}

/** Why a profile can't be chosen, in words: a paired machine with a newer OtherBench has kinds of connection this one doesn't. Null when it can. */
function whyNot(profile: Profile, connections: Connection[]): string | null {
  const connection = connections.find((c) => c.id === profile.connectionId);
  return connection && !isGenerationKind(connection.kind) && chatEngineGroup(connection) === null ? 'Needs a newer OtherBench' : null;
}

/** Whose tools the profile's replies use. */
function toolsLabel(profile: Profile, connections: Connection[]): string {
  if (isClaudeCodeProfile(profile, connections)) return 'CC tools';
  return connections.find((c) => c.id === profile.connectionId)?.kind === 'codex' ? 'Codex tools' : 'OtherBench tools';
}

/** The profiles by who runs them, in the order given; a group with none is left out. One whose connection is gone is still listed, under Other. */
export function groupProfiles(profiles: Profile[], connections: Connection[]): { group: EngineGroup; profiles: Profile[] }[] {
  const groupOf = new Map(connections.map((c) => [c.id, engineGroup(c)]));
  return ENGINE_GROUPS.map((group) => ({ group, profiles: profiles.filter((p) => (groupOf.get(p.connectionId) ?? 'other') === group) })).filter((g) => g.profiles.length > 0);
}

/** A list's rows under a heading for each group, or just the rows when there is only one. */
function GroupedRows({ profiles, connections, row }: { profiles: Profile[]; connections: Connection[]; row: (profile: Profile) => ReactNode }): JSX.Element {
  const id = useId();
  const groups = groupProfiles(profiles, connections);
  if (groups.length < 2) return <>{profiles.map(row)}</>;
  return (
    <>
      {groups.map(({ group, profiles: members }) => (
        <li key={group} role="group" aria-labelledby={`${id}-${group}`}>
          <div id={`${id}-${group}`} className="label-caps px-3 pt-2 pb-0.5 text-[0.6875rem] text-[var(--text-faint)]">
            {ENGINE_GROUP_NAMES[group]}
          </div>
          <ul role="presentation">{members.map(row)}</ul>
        </li>
      ))}
    </>
  );
}

/** Closes an open list on a press anywhere outside `ref`, which wraps the list and the button that opens it. */
function useCloseOnOutsidePress(open: boolean, setOpen: Dispatch<SetStateAction<boolean>>): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, setOpen]);
  return ref;
}

export interface ProfilePickerProps {
  profiles: Profile[];
  connections: Connection[];
  primaryProfile: Profile | null;
  selectedProfileIds: string[];
  pickerOpen: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  choosePrimaryProfile: (profileId: string) => Promise<void>;
}

/** The composer toolbar's profile chip and its list: which profile the next message goes to. */
export function ProfilePicker({ profiles, connections, primaryProfile, selectedProfileIds, pickerOpen, setPickerOpen, choosePrimaryProfile }: ProfilePickerProps): JSX.Element {
  const rootRef = useCloseOnOutsidePress(pickerOpen, setPickerOpen);
  return (
    /* Laid out at its least and grown back to the full name, so the name is cut before anything wraps. */
    <div ref={rootRef} className="relative min-w-14 max-w-max shrink grow basis-14">
      <button
        type="button"
        onClick={() => setPickerOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={pickerOpen}
        title={primaryProfile ? `${primaryProfile.name} · ${primaryProfile.modelId}` : undefined}
        // line-clamp with break-all, not truncate: it looks the same, but the name can shrink to a letter, so the
        // toolbar wraps by its other controls' widths rather than the full name's.
        className="chip max-w-full line-clamp-1 break-all px-2 py-0.5 font-mono text-[0.6875rem] text-[var(--text)]"
      >
        {primaryProfile ? `${primaryProfile.name} · ${primaryProfile.modelId}` : 'Choose a profile'}
      </button>
      {pickerOpen && (
        <ul role="listbox" aria-label="Profile" className="absolute bottom-full z-10 mb-1 max-h-[60vh] w-56 overflow-y-auto rounded border border-[var(--border)] bg-[var(--bg-raised)] py-1 shadow-lg">
          <GroupedRows
            profiles={profiles}
            connections={connections}
            row={(p) => (
              <li key={p.id}>
                <button
                  type="button"
                  role="option"
                  disabled={whyNot(p, connections) !== null}
                  aria-selected={p.id === selectedProfileIds[0]}
                  onClick={() => void choosePrimaryProfile(p.id)}
                  className="block w-full px-3 py-1.5 text-left text-sm enabled:hover:bg-[var(--bg-sunken)] disabled:cursor-not-allowed disabled:text-[var(--text-muted)]"
                >
                  {p.name} <span className="text-[var(--text-muted)]">· {p.modelId}</span>
                  <span className="label-caps ml-1 text-[0.6875rem] text-[var(--text-faint)]">{whyNot(p, connections) ?? toolsLabel(p, connections)}</span>
                </button>
              </li>
            )}
          />
        </ul>
      )}
    </div>
  );
}

export interface ComparePickerProps {
  profiles: Profile[];
  connections: Connection[];
  comparedProfiles: Profile[];
  selectedProfileIds: string[];
  comparePickerOpen: boolean;
  setComparePickerOpen: Dispatch<SetStateAction<boolean>>;
  togglePickerProfile: (id: string) => void;
}

/** The profiles the next message is compared against, as chips, and the `+` list that picks them. */
export function ComparePicker({ profiles, connections, comparedProfiles, selectedProfileIds, comparePickerOpen, setComparePickerOpen, togglePickerProfile }: ComparePickerProps): JSX.Element {
  const rootRef = useCloseOnOutsidePress(comparePickerOpen, setComparePickerOpen);
  return (
    <>
      {comparedProfiles.map((p) => (
        <span key={p.id} className="chip chip-on shrink-0 px-2 py-0.5 font-mono text-[0.6875rem]">
          + {p.name}
        </span>
      ))}

      <div ref={rootRef} className="relative shrink-0">
        <button
          type="button"
          onClick={() => setComparePickerOpen((o) => !o)}
          aria-haspopup="listbox"
          aria-expanded={comparePickerOpen}
          aria-label="Compare"
          title="Compare against other profiles"
          className="chip chip-add px-2 py-0.5 font-mono text-[0.6875rem]"
        >
          +
        </button>
        {comparePickerOpen && (
          <ul role="listbox" aria-label="Compare profiles" aria-multiselectable="true" className="absolute bottom-full z-10 mb-1 max-h-[60vh] w-56 overflow-y-auto rounded border border-[var(--border)] bg-[var(--bg-raised)] py-1 shadow-lg">
            <GroupedRows
              profiles={profiles.filter((p) => p.id !== selectedProfileIds[0])}
              connections={connections}
              row={(p) => (
                <li key={p.id}>
                  <label className="flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-[var(--bg-sunken)]">
                    <input
                      type="checkbox"
                      checked={selectedProfileIds.includes(p.id)}
                      // One chosen before can still be taken off.
                      disabled={whyNot(p, connections) !== null && !selectedProfileIds.includes(p.id)}
                      onChange={() => togglePickerProfile(p.id)}
                    />
                    {p.name}
                    {whyNot(p, connections) !== null && <span className="text-xs text-[var(--text-muted)]">{whyNot(p, connections)}</span>}
                  </label>
                </li>
              )}
            />
          </ul>
        )}
      </div>
    </>
  );
}
