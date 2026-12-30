# Skills and commands

One library for every AI. A **skill** is a folder with a `SKILL.md`: instructions for one kind of task, which an AI loads when it needs them. A **command** is a Markdown file whose text is sent when you type its name after a slash, such as `/release`. Both work on Claude Code, a model API and a model on this machine. They are kept in Settings, Skills and Settings, Commands. Project rules and notes are in [Shared rules and notes](shared-rules.md).

| | This machine | A project |
|---|---|---|
| Skills | `<data folder>/library/skills/<name>/SKILL.md` | `.agents/skills/<name>/SKILL.md` |
| Commands | `<data folder>/library/commands/<name>.md` | `.agents/commands/<name>.md` |

The data folder is the one with the database (`~/.otherbench` as a rule). Nothing here syncs between machines but which skills a profile has switched off (`Profile.skillsOff`, migration 071). A chat that runs on a paired machine uses that machine's library. Where a project and this machine have the same name, the project's is used, once it is allowed.

## Skills

- **The form.** The open Agent Skills one: a header with `name` and `description`, and maybe `license`, then the instructions. The name is lower case letters, digits and hyphens, 64 at most, and the folder has the same name. `core/domain/skills.ts` reads the header, `server/src/library/skills.ts` the folders.
- **Claude Code** has skills of its own, so it gets a copy of each (below) and is offered nothing by OtherBench.
- **Every other profile** gets a list of names and descriptions in its prompt, and a tool, `load_skill`, that gives one skill's instructions. The list is made for every reply. It holds 12,000 characters at most, project skills first, and takes what the rules and notes leave of a quarter of the model's context window. What didn't fit is said in the chat, and `load_skill` still loads it by name. When no skill fits there is no `load_skill` either.
- **What a loaded skill may do.** Nothing by itself: it is text. Loading asks for nothing, as it only reads what you keep or have allowed. The text says which of the chat's own tools to use in place of the ones a skill names for another AI. A command written as `` !`...` `` in it is never run, and its scripts run only as ordinary commands, with the usual approval. Its folder can be read by the file tools until that reply ends, and only that folder: never `library` itself, nor the data folder. The sandbox isn't given it, and neither are [Codex's own commands](codex.md).
- **Who gets none.** Jobs, guided chats, incognito chats and sub-agents, and a model that can't use tools. A chat with no folder gets this machine's skills, but can't open a skill's other files.
- **Switching one off.** Settings, Skills has a switch for each skill and profile, and so has the profile's own form. It counts from the next reply. Profiles on Claude Code have no switches: Claude Code decides itself which skills it uses.

## A project's own

A project may be somebody else's, and its skills are instructions your AIs would follow. So they wait until you allow them.

- **The line.** A chat in such a project has a line above the message box: "This project has 2 skills and 1 command that wait for you to allow them." It holds nothing up. The view behind it gives the folder, the whole text of each `SKILL.md` and command, and a skill's other files by name only. Look at those in the folder before you allow them. Skills and commands are allowed apart. "Not now" hides the line until OtherBench is next opened or something changes.
- **What an allow covers.** The folder exactly as it was shown (`server/src/library/trust.ts`, a hash of everything in it). When anything in it changes, a loose file too, it waits again. It is for this machine only. A folder that can't all be looked through can't be allowed.
- **Taking it back.** "Projects you have allowed", at the foot of both pages. It counts from the next reply, and Claude's copies go too.
- **Where.** Only in the desktop app's own window. A browser, a phone or a paired machine doesn't show the line. Jobs, guided chats and incognito chats never use a project's own.
- An AI writing in `.agents` always has to ask, except for notes. See [Shared rules and notes](shared-rules.md).

## Claude Code's copies

Claude Code finds skills only in its own folders, so OtherBench keeps copies there: in the `skills` folder of each Claude account it uses, and in `.claude/skills` of a project whose skills are allowed. They are brought up to date when OtherBench starts, after a change to the library, and when the Skills page is opened. A project's wait until no reply is running there, so no [setup card](setup-changes.md) blames a reply for them. In an account's folder a new copy is made at once, but one that is there is changed or taken away only when no Claude reply is running on this machine, on any account, nor a command one left running. Until then Claude has the older text.

**What a copy leaves out** (`core/domain/claude-skill.ts`). A skill's header can make Claude Code run commands with no card (`hooks`) or skip its cards (`allowed-tools`). So the copy's header is written afresh with only `name`, `description`, `license`, `argument-hint`, `disable-model-invocation` and `user-invocable`, where each is one plain value. The instructions stay as they are. Files that would make the folder a Claude plugin, or bring settings or servers of its own (`.claude-plugin`, `hooks/hooks.json`, `.mcp.json` and the like), aren't copied. The Skills page, an import and a project's allow view say what is left out.

A copy in an account's own folder is also used by Claude Code outside OtherBench, in a terminal or an editor. There a command written as `` !`...` `` in a skill can run, under Claude Code's own rules.

Each copy has a marker file, `.otherbench-copy.json`, with the id of the OtherBench that made it. The id is in `<data folder>/library/install-id`, made once. A server run on a copy of the database alone gets another id, so it leaves the real one's copies be; one run on a copy of the whole data folder has the same id and doesn't. If the file can't be read or made, no copy is made or taken away, and the page says so. If you delete it, the copies already there count as your own. OtherBench only ever changes or removes a copy that has its own marker and is unedited. The page says what Claude has:

| The page says | It means |
|---|---|
| Claude uses this | The library's copy is there |
| Claude uses your own copy | A skill of that name was there already, and is left alone |
| Claude uses a copy you changed | The copy was edited since, and is left alone |
| Claude has this from a plugin | An installed Claude plugin has it, so no copy is made |
| Claude doesn't have this | No copy is made. The reason is given where there is one |

**There are no copies**

- when Claude's folder, its `skills` folder, or anything on the way below that, is a link. (A link further up is fine, unless it leads to another computer.) OtherBench doesn't write through a link, as it may lead to a folder shared with other machines. Claude Code still uses what is in that folder, but a skill that is only in the library isn't in your Claude chats. This is so on any machine whose `~/.claude/skills` is linked to a synced folder;
- when the Claude account has no folder yet;
- in a project where git would show them (`.claude/skills` isn't ignored), that isn't a git repository, that has no `.claude` folder, or that is on another computer.

"Use the library's copy" moves your own copy in an account's folder to `library/replaced` and puts the library's there. It isn't offered for a project's folder.

## Importing

Settings, Skills, **Import from a folder** takes a skill's own folder, or one that holds several. It shows each skill's text, files, size and licence first, and imports exactly what it showed. A skill that changed meanwhile is refused.

- **Left out:** `.git`, `node_modules`, and files that may hold secrets, each named (`.env`, `.env.*`, a `certificates` folder, keys and certificates, `credentials.json` and other login files; `isSecretSkillPath`). A skill with a link in it isn't imported.
- **Licences.** The licence is read from the header, a licence file in the skill, or its plugin. One that only allows use with Anthropic's services can't be imported, such as Anthropic's Word, PDF, PowerPoint and Excel skills. That is told from the wording (`core/domain/skill-licence.ts`), so read the licence yourself when it matters. "No licence found" doesn't stop an import.
- **Replacing** asks first. The old one goes to `library/replaced`, and so does one you remove. Nothing is deleted, so clear that folder yourself.
- **Updates.** A skill imported from a Claude plugin gets an Update button when a newer version of the plugin is on this machine. Nothing is downloaded, and the new version is shown before it goes in.
- An import that was cut off is put right at the next start. If that can't be done safely, the page says where the old skill is.

## Commands

```
---
description: Write release notes
argument-hint: "[version]"
---
Write release notes for $ARGUMENTS.
```

The description is needed, the hint isn't. The file's name is the command's. `$ARGUMENTS` is replaced by what you type after the name, wherever it stands; without it, that text goes at the end. Other header lines, such as Claude Code's `allowed-tools`, have no effect.

- **A command only adds text.** It approves nothing and runs nothing. What the AI then does is checked as ever.
- **Using one.** Type `/` for the menu: `/clear` and `/compact` where Claude Code holds the conversation, then a project's commands, this machine's, and Claude Code's own. The thread shows what you typed, with "What was sent" folded under it. The title, outline, export and Edit use what was typed, and search finds both. An edited message is filled in again, from the command as it is then.
- **Who gets which.** Every ordinary chat, on every AI. An incognito chat has this machine's only. Jobs and guided chats have none. In a compare each profile is sent the same text. Schedules, jobs, add-ons and messages from other chats don't fill commands in.
- **The same name.** Yours is used in place of one of Claude Code's own, and the page says so. `/clear`, `/reset`, `/new`, `/compact`, `/login` and `/logout` can't be used as names. A project's command that isn't allowed yet never stands in the way: this machine's of that name runs, or else Claude Code's. In a Claude chat with no reply since OtherBench started, Claude Code can't say which it has, so the text goes to it as typed. Otherwise you are told it isn't allowed yet, and the text stays in the box.
- **While a reply runs** a command can't be sent. Wait for the reply or stop it.
- **Changing them.** Settings, Commands adds, edits and deletes, with a preview of what is sent. You can also edit the files. If a file changed since the page was read, the page shows what is there before it is saved over or deleted. A deleted one goes to `library/replaced`. A `README.md` in the folder is ignored.

## A command an AI proposes

Ask for a command and the AI can propose one (`propose_command`). A card shows all of it, or a diff when it takes the place of one. Only your click on **Save** saves it: no grant, policy or Auto can. It goes to this machine's library, never a project's, on the computer the chat runs on, and the card says so. That click may come from a phone or a paired machine that can answer the chat's cards.

The old one goes to `library/replaced`. Its argument hint is kept. Other header lines aren't, and the card says that. If the file changed while the card was open nothing is saved, and the chat says why. It isn't offered in incognito chats, and is refused in jobs, guided chats, sub-agents, runs with nobody there, and while a plan waits for approval.

## Who may change the library

Only the desktop app's own window on this machine, and the card above for a command. A browser on `otherbench serve` can look. A signed-in phone and a paired machine can't open the library, and no model has a tool made to write to it. A file tool, or Claude's own Write or Edit, that is led there always asks, as for an AI's setup files: no grant covers it, and a job is refused (`core/domain/permissions/library-place.ts`). In Auto Claude's edits there go to its own check, as those to `.claude` do. The folder is known by which one it is, so a link or another spelling makes no difference. The routes are in `server/src/routes/library.ts`.

## Limits

- **Skills:** 1,000 files and folders, 8 folders deep, 1 MB a file and 20 MB in all for one skill; 5,000 and 100 MB for a library. A description is cut at 1,024 characters. `load_skill` gives 60,000 characters of the instructions and says where to read on.
- **Commands:** 100 KB a file, and 200,000 characters once filled in.
- **Links** in the library aren't followed, and neither is a file with a second name (a hard link).
- **If the skills can't be read** within 3 seconds, the reply goes ahead without them and says so.

## What isn't covered

- A skill's files read after it was loaded are read as they then are. The allow was for the files as they were when it was loaded.
- A command run on this computer, not in the sandbox, can read or change the library like any other file of yours, with its usual approval. The [watch on setup files](setup-changes.md) doesn't cover the library, so there is no card afterwards: what you save and import there yourself would be blamed on the reply.
- A Claude profile without "Your own Claude Code settings" loads only the project's settings, so it probably doesn't see the copies in the account's folder. This hasn't been tried live.
- Skills from plugins that come with the Claude account itself aren't known to OtherBench, so Claude may have such a skill twice.
- Claude Code reads a project's `.claude/skills` and `.claude/commands` by itself, allowed or not. Allowing is about `.agents`.
- Only the chat's own folder is looked in, not its extra folders. A worktree has the project's skills only if they are committed.
- Whether an AI loads the right skill is up to the model. A small one may need telling.

## Tests

`core/test/skills.test.ts`, `claude-skill.test.ts`, `skills-prompt.test.ts`, `skill-licence.test.ts`, `commands.test.ts`, `command-draft.test.ts` and `permissions-skill.test.ts`; `tools/test/skill-tool.test.ts` and `propose-command-tool.test.ts`; writes into the library in `tools/test/provider.test.ts` and `engine-claude-code/test/approval.test.ts`; `server/test/library/`, and `library.test.ts` and `turn-commands.test.ts` in `server/test/routes/`. In `web/e2e/`: `library.spec.ts` (from the pages to what a model is given), `skills.spec.ts`, `commands.spec.ts` and `command-library.spec.ts`. No test touches the real Claude folders.
