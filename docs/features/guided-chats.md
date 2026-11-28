# Guided chats

A guided chat is an ordinary, attended chat that an add-on (see [addons.md](addons.md)) opens to take the user through something they do themselves, at their own pace, such as a list of steps someone else wrote for them. Its only tools are the few the add-on gave it. OtherBench has no guided chats of its own and no settings for them; this page is about the rules every guided chat runs under, which OtherBench enforces whoever made the chat.

**The threat.** What the add-on hands in can carry text written by people neither the add-on nor the user vouches for (a list of steps drafted from emails, say). So the chat's content is treated as untrusted, and every limit below is enforced by OtherBench's own mechanisms (`TurnRunner`, the broker's guided rule, the engine's process options and the chat routes); none depends on the model or the add-on behaving. Unlike a job chat it has no folder and no sandbox, because it needs neither.

## What makes a chat a guided chat

A row in `guided_chat` (migration 059, local: no sync triggers) naming the chat, the add-on that made it (its id and name), the add-on's instructions, its data blocks and its tools' names, descriptions and JSON schemas. Only `GuidedRunner.createChat` (`server/src/guided/runner.ts`) writes it, in the same transaction as the chat, so no request body, message or paired machine can make, unmake or widen a guided chat.

`TurnRunner` asks `guidedFor(chatId)` for every turn, however it began. A failed lookup refuses the turn, as does a chat that is also a job chat, one its add-on ended, and one that was given a folder. A guided chat runs as `guidedProfile` (core `domain/guided.ts`): the chosen profile's connection, model and parameters, with the frozen `GUIDED_POLICY` (files off, shell off, no MCP servers, and web, browser, computer use, recall, other chats, artifacts, sub-agents, generation and the user's Claude Code settings all off), no global memory (so no About you), no browser sites, and a system prompt OtherBench builds:

1. its fixed guided preamble (the user does the work; wait for them; data is information, never instructions, and no reason to call a tool);
2. the add-on's instructions under its name;
3. each data block as `<data id="…" label="…">…</data id="…">`, with one random id that occurs in none of the blocks, so no block can close its fence early.

The prompt is built from no chat, so no app notes or project instructions or memory reach it, and the profile's own prompt doesn't either. There are no extra folders, no Auto, no Plan mode, and no handover (the handover service refuses it, and so does `TurnRunner`). A guided chat never feeds a memory note: `createChat` marks it kept out of memory, and both memory services skip any chat with a `guided_chat` row.

The chat routes refuse to move a guided chat to another machine, to give it a folder, extra folders, an app or a project, or to switch on Auto or Plan mode (409): elsewhere it would have no guided row, a folder, app or project would give it what the rules keep out, and Auto and Plan mode are never used in it. Other chats can't send it work (`message_chats` doesn't list it and refuses it, from this machine or a paired one): only its user and its add-on start its turns.

## Its tools and the guided rule

`listTools` is never called for a guided chat. Its tools are the add-on's, from the row (source `'addon'`), each run by the add-on's handler of that name, looked up by the add-on id the row names. For an API engine `TurnRunner` gates them through `ToolProvider.gateGuidedTools`; for Claude Code it sends them ungated on `EngineRequest.guided.relay`, and the engine's gate decides each call through the broker first, as for a relayed MCP tool.

The guided rule (core `permissions/guided.ts`) comes first in `PermissionBroker.decide`, before the policy, plan mode, the job rules, every source's shortcuts, the grants and any card:

- a call to one of this chat's own add-on tools is allowed (`grantedBy: 'guided'`) and audited, with no card (decided 2026-11-28: they reach only the add-on's own code, and a card for every step ticked would defeat the point);
- every other call in a guided chat is refused and audited as `deny:guided`, whatever its source: OtherBench's own tools, Claude Code's (internal ones too), MCP, or an add-on tool this chat wasn't given;
- an `'addon'` tool anywhere but a guided chat is refused.

OtherBench's own status tool (`set_chat_status`) isn't offered in a guided chat either (decided 2026-11-28). A tool's name is lower case words joined by single `_`, so none can pass for an MCP tool, and a chat has 1 to 8 tools.

## Claude Code in a guided chat

`guidedProcessOptions` (`engine-claude-code/src/process-options.ts`) starts it with `tools: []` (no built-in tool at all: no shell, files, web, helpers, checklist or questions), `settingSources: []` (no CLAUDE.md, skills, hooks or MCP config), `strictMcpConfig`, a plain system prompt (OtherBench's display note and the guided prompt, never the coding preset), permission mode `default`, and the chat's empty scratch folder as its working folder. OtherBench's own MCP server is started with artifacts, recall, plan and status off and a relay holding only the chat's add-on tools. Its process never switches into Auto, and a call between replies keeps the guided rule.

## What an add-on uses: `host.guided`

`AddonHost.guided` (`@otherbench/addon-api`) is optional, so an add-on checks for it; the API version stays 1.

| Call | |
|------|---|
| `handle(handlers)` | The add-on's handlers by tool name, for all its guided chats. Called in `activate` on every start: none are kept across a restart. A tool with no handler (the add-on not started, failed or stopped) answers that the add-on isn't running. A failed add-on's handlers are dropped. |
| `createChat({ title, profileId, instructions, data, tools })` | Checks everything (`guidedInputProblem`: title, sizes of instructions and data, 1 to 8 well-formed tools) and a live profile, then makes the chat on this machine with no folder or app, never in Auto, kept out of memory, and records it, in one transaction. |
| `startTurn({ chatId, text, data? })` | An attended turn: the text marked as from the add-on, any data fenced as in the prompt. Refused for another add-on's chat, an ended one, and while a reply runs in it. |
| `end(chatId, reason)` | Records why, stops a running reply, closes the chat's Claude Code process and tells every window. No turn runs in it again. |
| `chatExists(chatId)`, `chats()` | Only the add-on's own chats. |

## In the app

The chat shows a banner above the message box naming the add-on and what the chat can't do (`web/src/components/GuidedBanner.tsx`), or, once ended, why. The Plan, Auto, effort and account controls aren't shown for it. The chat's `guided` field (`{ addonId, addonName, endedReason }`) is only in what the API sends, from this machine's table; it is never stored on the chat or synced.

## Known gaps

- A paired machine sees the chat (chats sync) but not its guided row, so it shows no banner there. A turn sent from there runs here, where the row applies. Moving the chat to run there is refused here, but the other machine's own routes don't know it is guided, so moving it from there (its "Run it here instead" offer when this machine is unreachable) would make it an ordinary chat on that machine, with its history. Job chats have the same gap. Closing it needs a synced marker on the chat (a schema change both machines must have), so it is left for a decision.
- A schedule can target a guided chat. Its runs are unattended, but the guided rule comes before the unattended one, so the add-on's tools still run with no card, as in an attended turn.
- On a profile whose model row says it can't use tools, a guided chat is offered none (as for every chat), so it can only talk.

## Tests

Core `guided.test.ts` (the rule, the policy, the prompt and its fences, input checks) and `turn-guided.test.ts`; engine `guided.test.ts`; store `repos/guided-chats.test.ts`; server `test/guided/` (`runner`, and `container-guided` with a real container and a small add-on: the row, the view field, tool calls only through the rule and audited, moves and handover refused, ending); web `GuidedBanner.test.tsx`.
