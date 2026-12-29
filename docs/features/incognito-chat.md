# Incognito chats

A chat that starts blank and leaves nothing behind, for asking a question without what OtherBench already knows steering
the answer. Chat mode only. Design: `docs/superpowers/specs/2026-12-16-incognito-chat-design.md` (local, not committed).

- **Starting one.** The "Incognito" button at the right of the "Needs you / working" row under the Chat mode search
  box (`ChatFilters`; the footer had no room left at the default sidebar width). It uses the default profile and
  always lands in No project. `POST /api/chats` with
  `incognito: true`; asking for a project, an app or a folder with it is a 400.
- **The marker.** A chat lock (`core/domain/chat-lock.ts`), `chat.locked = 'incognito'`, written once when the chat is
  made, synced with it, never changed (the store, a trigger and sync all keep it). The chat is also made with
  `memoryExcluded` set. Unlike a job or guided chat it needs no local row, so it runs on any machine whose build knows
  the marker; an older build reads it as unknown and refuses to run it.
- **Nothing goes in.** `TurnPromptBuilder.withGlobalMemory` adds nothing for it (no About you, learned note or project
  list); `listedOnly` is true for it, so no project instructions, project memory, app notes or extra folders either.
  The turn's profile has `recall` and `chatMessages` switched off, so neither the recall tool nor `message_chats` is
  offered, by OtherBench's own tool list, Claude Code's OtherBench server or the relay; its sub-agents get no recall
  (`noRecall`). It is offered no [skills](skills-and-commands.md) and no
  `propose_command`. This machine's own `/` commands do work, as you type those yourself. The profile's own system prompt and other tools (MCP, web, artifacts) stay. With no folder, a Claude
  Code profile runs it as a clean chat: no setting sources, so no CLAUDE.md, skills or Claude Code memory folder.
  `TurnRunner` refuses to run one that somehow has a folder.
- **Nothing comes out.** Both memory summarisers skip every locked chat (and `memoryExcluded` ones). Recall neither
  finds nor reads it, checked on the lock as well as `memoryExcluded`. Chat-to-chat lists it to no one and refuses to
  send it work. The handover service refuses it (`incognito_chat`), since its fresh chat would be an ordinary one.
- **What can't change.** `lockedChangeProblem` refuses a folder, extra folders, an app, a project, or
  `memoryExcluded: false` (409 from `PATCH /api/chats/:id`, `ChatLockedError` from the store, and sync drops those
  fields from a paired machine). Sync also blanks them on the first copy that arrives (`applyChat`), whatever the
  sending machine says. It can be renamed, pinned, archived, moved to another machine, and use Auto or Plan
  mode.
- **UI.** A mask mark on its row (in place of the not-added-to-memory mark), a banner at the top of the chat
  ("Incognito: no memory goes in or comes out."), no Move to project, Move to app or memory switch in its menu, and the
  Inspector's folder section says it never has one and its profile section shows global memory off. The fresh chat
  card never shows in it.
- **Gaps.** It is still kept in the chat list, the database, search and exports, and syncs to paired machines like any
  chat: incognito is about what the model sees, not about hiding the chat. An MCP server on the profile (Nextcloud,
  say) can still read whatever that server reaches, if the model calls it. There is no way to turn an ordinary chat
  incognito, or back. Dragging one onto a project or app heading is refused by the server with an error, not stopped
  at the drop. A Claude Code clean chat works in its own new scratch folder and has no file tools, so Claude Code's
  per-folder memory there starts empty and can't be written to.
