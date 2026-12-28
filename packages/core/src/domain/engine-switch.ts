import type { ResolvedProfile } from '../types/config.js';
import type { CanonMessage, Part } from '../types/messages.js';
import type { EngineId } from './engine-traits.js';
import { OTHERS_WORKED_HERE, fenced, toolLine, type ToolOutcome } from './history-block.js';

/**
 * What a model API is told about the replies other engines wrote. It is sent
 * the real messages, not a history block, so only what it can't use is changed:
 * calls to tools it isn't offered become text. Both functions work on the
 * request's copy and never change their input. An engine that keeps sessions
 * gets neither (history-block.ts). No Node imports.
 */

type EngineOf = (m: CanonMessage) => EngineId | null;
type TextPart = Extract<Part, { type: 'text' }>;

/** Stands in for a message that held nothing but the result of a call noted further up: providers refuse an empty one. */
const RESULT_ABOVE = '[tool result, noted with its call above]';

function fromAnother(m: CanonMessage, reader: EngineId, engineOf: EngineOf): boolean {
  const engine = engineOf(m);
  return engine !== null && engine !== reader;
}

/**
 * Puts the line breaks a note needs into the notes themselves: some APIs
 * (OpenAI-compatible, Ollama, LM Studio) join a turn's text parts with nothing
 * between, and a note's lines mark where its untrusted output is. Parts that
 * are never sent as words are looked past; a user's note ends the turn. Only
 * the notes, which are new objects, are written to.
 */
function onOwnLines(parts: Part[], notes: ReadonlySet<Part>): void {
  let before: Part | null = null;
  for (const p of parts) {
    if (p.type === 'user-note') before = null;
    // An image or a file can reach the model as a line of text in its place.
    if (!(p.type === 'image' || p.type === 'file' || (p.type === 'text' && p.text !== ''))) continue;
    const broken = (before?.type === 'text' && before.text.endsWith('\n')) || (p.type === 'text' && p.text.startsWith('\n'));
    if (before && !broken) {
      if (notes.has(p)) (p as TextPart).text = `\n${(p as TextPart).text}`;
      else if (notes.has(before)) (before as TextPart).text += '\n';
    }
    before = p;
  }
}

/**
 * Calls another engine made to tools this one isn't offered, as short text;
 * pairs are replaced together, wherever the result is. An offered tool's call
 * stays real only while its result follows it in the same turn (no result, or a
 * user's note between the two, is a pair providers refuse). The same array when
 * there is nothing to replace.
 */
export function foreignToolsAsNotes(messages: CanonMessage[], offered: ReadonlySet<string>, reader: EngineId, engineOf: EngineOf): CanonMessage[] {
  interface SeenCall {
    part: Extract<Part, { type: 'tool-call' }>;
    foreign: boolean;
    turn: number;
    outcome?: ToolOutcome;
    /** Its results, all removed when the call becomes a note. */
    results: Part[];
    paired: boolean;
  }
  const calls: SeenCall[] = [];
  // The latest call with each id: engines may reuse one.
  const byId = new Map<string, SeenCall>();
  /** What each replaced part becomes; null removes it. */
  const replaced = new Map<Part, string | null>();
  let turn = 0;
  for (const m of messages) {
    turn++;
    const foreign = fromAnother(m, reader, engineOf);
    for (const p of m.parts) {
      if (p.type === 'user-note') turn++;
      else if (p.type === 'tool-call') {
        const seen: SeenCall = { part: p, foreign, turn, results: [], paired: false };
        calls.push(seen);
        byId.set(p.id, seen);
      } else if (p.type === 'tool-result') {
        const seen = byId.get(p.id);
        if (seen) {
          seen.outcome ??= p;
          seen.results.push(p);
          if (seen.turn === turn) seen.paired = true;
        } else if (foreign && !offered.has(p.name)) {
          replaced.set(p, fenced(toolLine({ name: p.name, args: undefined }, p, true)));
        }
      }
    }
  }
  for (const c of calls) {
    if (!c.foreign || (offered.has(c.part.name) && c.paired)) continue;
    replaced.set(c.part, fenced(toolLine(c.part, c.outcome, true)));
    for (const r of c.results) replaced.set(r, null);
  }
  if (replaced.size === 0) return messages;

  return messages.map((m) => {
    if (!m.parts.some((p) => replaced.has(p))) return m;
    const notes = new Set<Part>();
    const parts = m.parts.flatMap((p): Part[] => {
      const note = replaced.get(p);
      if (note === undefined) return [p];
      if (note === null) return [];
      const part: TextPart = { type: 'text', text: note };
      notes.add(part);
      return [part];
    });
    onOwnLines(parts, notes);
    return { ...m, parts: parts.length > 0 ? parts : [{ type: 'text', text: RESULT_ABOVE }] };
  });
}

/** The profile with the line about other engines at the end of its system prompt, once one of them has replied; the same object until then. */
export function withOthersWorkedHere(profile: ResolvedProfile, messages: CanonMessage[], reader: EngineId, engineOf: EngineOf): ResolvedProfile {
  if (!messages.some((m) => fromAnother(m, reader, engineOf))) return profile;
  return { ...profile, systemPrompt: profile.systemPrompt ? `${profile.systemPrompt}\n\n${OTHERS_WORKED_HERE}` : OTHERS_WORKED_HERE };
}
