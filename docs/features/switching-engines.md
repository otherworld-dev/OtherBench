# Switching a chat between AIs

Pick another profile in the message bar and the chat carries on with it: Claude Code, [Codex](codex.md), a model API or a model on this machine. The stored messages are the only record. Gemini as an agent of its own is not built yet.

Two words matter here, both from `core/src/domain/engine-traits.ts`:

- An **engine** runs the turns: `claude_code`, `codex` or `api` (`engineTraits`). What the next model is told, and the question about background work, go by the engine.
- A **group** is who runs the model: Claude, Codex, Gemini, OpenAI, Local, Other (`engineGroup`). The picker, the line in the thread and "Carry on with..." go by the group. Image and video generators are always Other. Ollama and LM Studio are Local at any address; any other kind is Local when its address is on this machine or a private network. Claude Code pointed at another service's address is Other.

## What the next AI is told

- **An API engine** gets the full stored messages, as always. Calls to tools it isn't offered become short text notes, so it doesn't copy calls it can't make, and one line in its system prompt says other assistants worked here and to read a file again before editing it (`engine-switch.ts`).
- **Claude Code, first time in the chat**, starts a session with a history block (`history-block.ts`). For replies by another engine the block keeps each changed file's path, each command with how it ended, and the last 1,000 characters of a failed command's output. The limit is 60,000 characters; when something is left out, a stored summary that still matches is included. A line in any reply's text that starts like one of the block's own (`[user]`, `[assistant`, `[tool`, or a question or plan answer) gets a `| ` in front, which makes it harder for a model to pass its own words off as the user's, or as a call it never made. Terminal codes and control characters are taken out of a reply's text first, so the text that is checked is the text that is sent, and unseen characters are looked past. It is still no guarantee: Markdown forms such as `**[user]**` and look-alike letters are not marked.
- **Claude Code, coming back**, resumes the session of its newest reply on the branch, with a block of what it missed before the new message. It does so only when that is safe: every reply the session holds is on the branch, none was retried, and no turn in it went unseen. `engine_session` (migration 069, this machine only) records this. Otherwise it starts fresh with the history block, and nobody sees an error. The rules are in [Claude Code engine](claude-code-engine.md) and `core/src/domain/engine-session.ts`.
- **Codex** follows the same two rules with its threads. One more holds for it: when the reply above doesn't end the thread's record, as after a Stop before Codex had named the thread, it starts a new thread. A thread Codex no longer has is replaced too, with a notice unless the chat is coming back from another engine.

A chat that never changes engine is sent what it was before all this, apart from cuts that no longer split a character and history tags in the text that are now always made harmless. Nor does it read its history more often: a read parses every message, which holds the server up for over 100 ms in a long chat. `runVariant` reads the path once, and what an engine may ask later (`sessionHistory` in `turn-history.ts`) keeps ids and hashes, not messages. The summary is worked out only when a history block has to leave something out. `server/test/turn-reads.test.ts` holds each kind of turn to its number of reads.

## Claude still working in the background

Claude's helpers and commands could edit files, or start a reply, after the chat has moved on. So a send, retry, regenerate or edit on another engine is refused (409 `background-running`, nothing written) and the app asks: "Stop it and send", or Cancel, which keeps the text. Stopping has 10 seconds; if a task is still running then, nothing is sent.

Every new turn is checked in `startTurn`; retry and regenerate are checked in their routes. A scheduled run is recorded as not started, a message from another chat fails with the reason, and messages waiting for a reply go back to the box. Once another engine has replied, a turn Claude starts by itself is declined, when it is reported and again once its profile is ready. That looks only at who wrote the messages (`pathIds` and `originsFrom` in the message store), and a reply whose engine can't be told doesn't count. Code: `server/src/background-switch.ts`, `web/src/components/useSwitchQuestion.tsx`.

## Carry on with...

A reply that stopped on a usage limit, a sign-in problem, service trouble or a refusal has a **Carry on with...** button. It lists one profile for each other group: the one set in Settings, Profiles, or else the group's first. Connections whose last test failed are left out. The one chosen gets a message under the failed reply, which stays as it is, and the chat moves to that profile. Retry and Regenerate are unchanged.

A refusal often ends as a normal finish, so `TurnRunner` marks the reply's note (`refused` on the `notice` part) and the button goes by the mark (`canCarryOn`).

It is refused, with nothing changed, when the reply has already been carried on or anything follows it, for a job or guided chat, a handover summary or a `/compact`, in a chat another machine runs, while messages are waiting or a handover is running, when the folder isn't on this machine, and for a profile that is archived, can't chat or is the same AI. Code: `server/src/carry-on.ts`, `web/src/components/CarryOnWith.tsx`.

## In the app

- **The picker.** The profile list and the compare list have a heading for each group, in the order above (`groupProfiles` in `ProfilePickers.tsx`). With only one group there are no headings. A profile whose connection is gone is under Other.
- **The line.** "Gemini took over from here" ("A local model" for Local, "Another AI" for Other) stands above a reply whose group isn't the one of the reply before it on the branch (`EngineChangeLine.tsx`). It is worked out from the messages each time and never stored, so it is the same live and after a reload. There is none at the first reply, on a compare's tabs, or beside a reply whose connection has been deleted. Once a compare's reply is kept it counts like any other.

## Known gaps

Sessions:

- Which replies a session holds is known only on the machine that ran it. A failed reply retried on a paired machine isn't marked here.
- Text Claude writes between Stop and the end of the turn is in its session but not in the chat, as it was before.
- A turn Claude began by itself that is neither run nor declined yet is remembered in memory only, so a crash at that moment loses it.
- Only the newest stored summary on the branch is tried for the history block. A gap between it and the messages kept isn't marked.

API engines:

- Tool notes are sent as the assistant's own words, so a model could copy the `[tool ...]` form.
- OtherBench's tools called through Claude Code have `mcp__otherbench_` names, so they become notes even when the API profile has the same tool.

Background work:

- If stopping fails part way, the tasks already stopped stay stopped.
- A message that goes in as a waiting note after the question doesn't stop the work. If some still runs when its turn comes, it goes back to the box and the next Send asks again.
- Quick chat empties its box after a confirmed send, so words typed behind the question are lost.
- A paired machine on an older version doesn't ask.

Carry on with...:

- Replies refused before the mark existed have no button.
- A profile edited while the background work is being stopped starts with its old settings.
- If the database fails between writing the message and its reply, the failed reply can't be carried on again.
- After a restart, the Claude account switcher can still continue a reply already carried on here.

The app:

- The line goes by group, so there is none between two services that are both Other, or between Claude Code and an Anthropic API profile.
- Quick chat has no picker and doesn't draw the line.
- Changing a connection's address can move its old replies to another group, and the lines with them.

Not tried live as of 2026-12-28: resuming a real Claude session after a switch, stopping real background tasks from the question, and a real refusal.

## Tests

`core/test/engine-traits.test.ts`, `engine-switch.test.ts`, `history-block.test.ts` and `carry-on.test.ts`; `engine-claude-code/test/session-return.test.ts`; `store-sqlite/test/repos/engine-sessions.test.ts`; `server/test/carry-on.test.ts` and `background-switch.test.ts`; `web/src/components/ProfilePickers.test.tsx`, `EngineChangeLine.test.tsx` and `CarryOnWith.test.tsx`; `web/e2e/switching.spec.ts`. How much history a turn reads: `core/test/turn-engine-of.test.ts` and `server/test/turn-reads.test.ts`.
