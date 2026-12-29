import type { JSX } from 'react';
import type { SkillView } from '@otherbench/core/types/skill-library.js';

const BOX = 'max-h-96 overflow-auto rounded-sm border border-[var(--border)] bg-[var(--bg-sunken)] px-2 py-1.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]';

/** What Claude's copy of a skill goes without, in one line; nothing when that is nothing. */
export function LeftOutForClaude({ names }: { names: readonly string[] | undefined }): JSX.Element | null {
  if (names === undefined || names.length === 0) return null;
  const more = names.length - 5;
  return (
    <p className="text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
      Left out of Claude's copy: {names.slice(0, 5).join(', ')}
      {more > 0 && ` and ${more} more`}.
    </p>
  );
}

/**
 * A skill as its files have it. Plain text on purpose: shown as Markdown, a comment in it would be hidden from the
 * person deciding whether to trust it.
 */
export function SkillText({ skill }: { skill: Pick<SkillView, 'name' | 'text' | 'textCut' | 'paths' | 'licenceText'> }): JSX.Element {
  const others = skill.paths.filter((path) => path !== 'SKILL.md');
  return (
    <div data-testid={`skill-text-${skill.name}`} className="space-y-2">
      {/* Focusable, so it can be scrolled with the keyboard. */}
      <pre tabIndex={0} role="region" aria-label={`The text of ${skill.name}`} className={BOX}>
        {skill.text}
      </pre>
      {skill.textCut && <p className="text-xs text-[var(--warn)]">This is only the start. Open its SKILL.md to read the rest.</p>}
      {others.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--text-muted)]">
            {others.length} other {others.length === 1 ? 'file' : 'files'}
          </summary>
          <ul className="mt-1 max-h-60 overflow-auto pl-4 font-mono">
            {others.map((path) => (
              <li key={path} className="[overflow-wrap:anywhere]">
                {path}
              </li>
            ))}
          </ul>
        </details>
      )}
      {skill.licenceText !== null && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--text-muted)]">Licence</summary>
          <pre tabIndex={0} role="region" aria-label={`The licence of ${skill.name}`} className={`mt-1 ${BOX}`}>
            {skill.licenceText}
          </pre>
        </details>
      )}
    </div>
  );
}
