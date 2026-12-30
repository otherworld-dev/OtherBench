import { useEffect, useRef, useState, type JSX, type RefCallback } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { useBackCloses } from '../../lib/useBackCloses.js';
import { PHONE_BREAKPOINT, useMediaQuery } from '../../lib/useMediaQuery.js';

interface PhoneForm {
  /** The form's heading, which gets the focus as it opens. Only on a phone. */
  heading: JSX.Element | null;
  /** The question about what isn't saved, while it is asked. */
  question: JSX.Element | null;
  /** For the button that closes the form. */
  leave: () => void;
  leaveLabel: string;
  /** What the form holds is saved now. */
  markSaved: (fields: object) => void;
}

/**
 * The form of a settings panel that has a list with a form beside it. On a phone the form takes the list's place, as a
 * page of its own: Back returns to the list, after a question when `fields` (all the form holds and saves) isn't what
 * was saved, or when `unsavedElsewhere`: a part of the form that saves by itself has changes it hasn't saved.
 * On a wider screen both are there, and none of this happens.
 */
export function usePhoneForm({ title, fields, unsavedElsewhere = false, onClose }: { title: string; fields: object; unsavedElsewhere?: boolean; onClose: () => void }): PhoneForm {
  const phone = useMediaQuery(PHONE_BREAKPOINT);
  const now = JSON.stringify(fields);
  const [saved, setSaved] = useState(now);
  const [askedFrom, setAskedFrom] = useState<{ from: Element | null } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const unsaved = now !== saved || unsavedElsewhere;
  const leave = (): void => {
    if (phone && unsaved) setAskedFrom({ from: document.activeElement });
    else onClose();
  };
  useBackCloses(true, leave);

  return {
    heading: phone ? (
      <h3 ref={heading} tabIndex={-1} className="text-sm font-semibold break-words outline-none">
        {title}
      </h3>
    ) : null,
    question: askedFrom && (
      <ConfirmDialog
        title="Discard changes?"
        message="What you typed will be lost."
        confirmLabel="Discard"
        onCancel={() => {
          setAskedFrom(null);
          setTimeout(() => askedFrom.from instanceof HTMLElement && askedFrom.from.focus(), 0);
        }}
        onConfirm={async () => onClose()}
      />
    ),
    leave,
    leaveLabel: phone && !unsaved ? 'Back to the list' : 'Cancel',
    markSaved: (what) => setSaved(JSON.stringify(what)),
  };
}

/**
 * Puts the focus back in the list once such a form closes on a phone, where the list was hidden behind it: on the row
 * the form was for, or on the button for a new one (`new`). Gives the ref for each of these buttons.
 */
export function useBackToRow(editing: string | null): (key: string) => RefCallback<HTMLButtonElement> {
  const phone = useMediaQuery(PHONE_BREAKPOINT);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const before = useRef(editing);
  useEffect(() => {
    const was = before.current;
    before.current = editing;
    if (phone && was !== null && editing === null) (buttons.current.get(was) ?? buttons.current.get('new'))?.focus();
  }, [phone, editing]);
  return (key) => (button) => {
    if (button) buttons.current.set(key, button);
    else buttons.current.delete(key);
  };
}
