import type { CanonMessage, Part } from '../../src/types/messages.js';

/** Chats whose history blocks are pinned in history-block.test.ts, as `renderHistory` wrote them before the block moved to core. */

export const msg = (id: string, role: CanonMessage['role'], parts: Part[], producedBy: CanonMessage['producedBy'] = null): CanonMessage => ({
  id,
  chatId: 'c',
  parentId: null,
  role,
  parts,
  status: 'complete',
  error: null,
  producedBy,
  createdAt: 0,
});

export const text = (t: string): Part => ({ type: 'text', text: t });

export const call = (id: string, name: string, args: unknown): Part => ({ type: 'tool-call', id, name, args });

export const result = (id: string, name: string, value: unknown, isError = false): Part => ({ type: 'tool-result', id, name, result: value, isError });

export const CLAUDE = { profileId: 'p', profileName: 'Claude', connectionId: 'cc', modelId: 'opus' };

/** One chat with everything the block renders differently: text, tool calls, a question, a plan, attachments and a note inside a reply. */
export const everything: CanonMessage[] = [
  msg('u1', 'user', [text('fix the bug'), { type: 'file', attachmentId: 'f', mime: 'text/plain', filename: 'log.txt' }]),
  msg(
    'a1',
    'assistant',
    [
      { type: 'reasoning', text: 'secret' },
      text('Looking.'),
      call('t1', 'Edit', { file_path: 'src/a.ts' }),
      result('t1', 'Edit', 'edited'),
      call('t2', 'Bash', { command: 'npm test' }),
      result('t2', 'Bash', 'FAIL output', true),
      call('t3', 'run_command', { command: `echo ${'y'.repeat(200)}` }),
      result('t3', 'run_command', { exitCode: 2, output: 'boom' }),
      call('t4', 'run_command', { command: 'ls' }),
      result('t4', 'run_command', { exitCode: 0, output: 'src' }),
      call('q1', 'AskUserQuestion', { questions: [{ question: 'Which?' }, { question: 'When?' }] }),
      result('q1', 'AskUserQuestion', 'Blue, now'),
      call('p1', 'propose_plan', { plan: '1. Do it' }),
      result('p1', 'propose_plan', 'Approved.\nGo ahead'),
      call('t5', 'computer', { action: 'screenshot' }),
      { type: 'user-note', noteId: 'n', text: 'also the docs', attachments: [{ attachmentId: 'x', mime: 'image/png', filename: 'x.png' }] },
      text('Done.'),
    ],
    CLAUDE
  ),
  msg('a2', 'assistant', [{ type: 'image', attachmentId: 'i', mime: 'image/png' }]),
];

/** Too long for one block: whole older messages are dropped. */
export const manyTurns: CanonMessage[] = Array.from({ length: 100 }, (_, i) => [
  msg(`u${i}`, 'user', [text(`question ${i} ${'q'.repeat(500)}`)]),
  msg(`a${i}`, 'assistant', [text(`answer ${i} ${'a'.repeat(1000)}`)], CLAUDE),
]).flat();

/** The newest message is over the limit by itself: only its end is kept. */
export const oneHuge: CanonMessage[] = [msg('u1', 'user', [text('FIRST')]), msg('a1', 'assistant', [text(`${'z'.repeat(70_000)}END`)], CLAUDE)];
