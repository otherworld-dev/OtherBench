# Incognito chats

A chat that starts blank and leaves nothing behind, for asking a question without what OtherBench already knows steering
the answer. In Chat mode it has no folder; in Code mode it belongs to an app and works in its folder (the last section).
Design: `docs/superpowers/specs/2026-12-16-incognito-chat-design.md` and `2026-12-30-incognito-code-chat-design.md` (local,
not committed).

- **Starting one.** The "Incognito" button at the right of the "Needs you / working" row under the Chat mode search
  box (`ChatFilters`; the footer had no room left at the default sidebar width). It uses the default profile and
  always lands in No project. `POST /api/chats` with
  `incognito: true`; asking for a project or a folder with it is a 400.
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

## In an app

For work on an app's code by a model that knows nothing of it from before: no CLAUDE.md, notes, memory or skills.

- **Starting one.** "Incognito" beside "+ New chat" on the app's home and in its chats pop-out. `POST /api/chats` with
  `appId` and `incognito: true`. It gets the app's folder and default profile, and is listed under the app with the mask.
- **The marker.** `chat.locked = 'incognito-app'`, which counts as incognito everywhere (`isIncognito`), so all of the
  above holds for it but the folder. An older build doesn't know this marker and refuses to run it. It can't leave its app
  or take other folders. When the app's folder changes it goes along, at its next message if that happened on a paired
  machine. `TurnRunner` refuses one without an app's folder. This machine's `/` commands work in it, and so do the app's
  own, as you type those yourself.
- **The folders of notes.** `notesPlaces` (`server/src/shared/notes-home.ts`) names every place notes on the folder may be:
  `.agents/memory`, `.claude/memory`, the folder a notes setting names, and Claude Code's own folder for the project under
  each Claude account, earlier transcripts included. They go to the engine as `EngineRequest.incognito.closedFolders` and
  to each tool call as `ToolContext.closedNotes`; file tools refuse them, and so do sub-agents'. If they can't be worked
  out the reply isn't run. A network folder that the project's own setting names isn't on the list: looking at one would
  sign in to that machine. Nor is a folder on a drive that isn't there.
- **Claude Code.** Its usual prompt and tools, with no setting sources at all, whatever the profile says: no CLAUDE.md,
  rules, skills (synced ones too), plugins, hooks or MCP config, and its own memory off (`incognitoProcessOptions`). The `deny` and `ask`
  permission rules of the user's, the folder's and its local settings are read and passed on (`settings-deny.ts`). A
  settings file that can't be read, or that turns on Claude Code's sandbox, stops the reply with a message naming it.
  `engine-claude-code/scripts/probe-incognito.mjs` checks all this live, with marker words.
- **Its conversation on disk.** Claude Code keeps it with those of the app's other chats, in its `projects/<name>` folder,
  which those may read. So its session is marked with an empty `.otherbench-incognito` file as it starts
  (`incognito-sessions.ts`), and the gate refuses every other chat's file tools that session, and a search of the whole
  folder. The chat itself may read only the long output Claude Code saved for it there.
- **Codex.** Its memories and project files are always off here. The folders of notes above are also closed in its
  sandbox, so a command in it can't read them, and its hook refuses a call that names one. It won't start when its rules
  can't keep one closed, such as a folder of notes deep in the app's writable folder.
- **Gaps.** On Claude Code and API models a shell command can still show what is in a folder of notes; on every engine a
  command or a search of the whole repo can show the text of a CLAUDE.md. The model is told to leave them alone. Hooks in
  Claude Code's settings don't run, so one that blocks a call doesn't block it here. A shell command in another chat, or
  Claude Code used outside OtherBench, can read the conversation on disk; that includes its background memory review
  (`autoDreamEnabled`), where that is on. When the app's folder is a worktree or a folder inside a repository, notes kept
  for the repository's main folder aren't on the list: file tools can't reach them, a command can.
