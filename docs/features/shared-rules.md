# Shared rules and notes

A project's rules are in one file, `AGENTS.md`, and its notes in one folder, `.agents/memory`, for every AI. `CLAUDE.md` becomes one line that points there. A project that still has only a `CLAUDE.md` works as before.

- **Which files an AI gets.**

  | | Rules | Notes |
  |---|---|---|
  | Claude Code | Reads the folder itself: `CLAUDE.md`, so `AGENTS.md` through the pointer. OtherBench adds nothing. | Reads and writes the folder `autoMemoryDirectory` names |
  | Every other profile | OtherBench puts them in the prompt | OtherBench puts the index in the prompt; `save_note` writes |

  A chat with no folder, a job, a guided chat and an incognito chat get neither from OtherBench.
- **Order.** The first of `AGENTS.md`, `CLAUDE.md` and `.claude/CLAUDE.md` with any text is the project's rules, then `CLAUDE.local.md`. Each is followed by the files it imports with `@path`, up to 5 deep. A `CLAUDE.md` that only points to `AGENTS.md` (`isRulesPointer`) is never taken for the rules. The same text is included once. The files are read again for every reply (`core/domain/project-rules.ts`, `server/src/shared/rules-loader.ts`).
- **Limits.** 100,000 characters of rules in all, 1 MB read of one file and 8 MB in one load, 500 imports looked up, 25,000 characters of the notes index. When the model's context window is known, the rules and notes together also keep to a quarter of it, at three characters a token (6,144 characters for an 8k model, 24,576 for 32k): the notes are cut first, then left out, and only then the rules. The notice names the limit used. What was cut or left out is named under the reply: a secret, a link out of the folder, a hard link, a file that isn't UTF-8 text, an import outside the folder. Set a local model's context window in Settings, Models if it isn't known there: without it only the usual limits hold, and long rules can fill a small model.
- **Your global file.** "Your own CLAUDE.md" on a profile that isn't Claude Code adds the `CLAUDE.md` in your Claude settings folder, before the project's rules. Off by default, since it sends that file to the profile's provider, and moving a profile between Claude Code and another kind turns it off. Migration 070 turned it off on every profile that wasn't on Claude Code, where it could be on from before without being shown. Its imports aren't followed. If that file is a link, it is refused and named as left out when it leads outside the settings folder: that folder also holds the Claude login, so nothing in it may lead a read elsewhere. Put the real file there.
- **Notes.** `notesHome` finds the folder: `.agents/memory`, then `autoMemoryDirectory` in `.claude/settings.local.json` and in your own settings, then Claude Code's own folder for the project. In a project's `.claude/settings.json` the setting has no effect: Claude Code ignores it there, and so does OtherBench. A leading `~/` is your home folder. A project's own setting counts only inside the project, and one that names a network path (`\\host\share`) is refused by its text: on Windows only looking at it signs in to that machine. Your own setting may be anywhere, a network path included. `save_note` writes one `.md` file and its line in `MEMORY.md`, asking first; the model never chooses the folder. A note that appeared after its card said Save isn't replaced: the next call asks with a Replace card. A notes folder outside the chat's folders can be read by the file tools, but the sandbox isn't given it unless you added that folder yourself.
- **Secrets and setup files.** No AI's file tool reads or writes a `.env`, a `.env.*` or `.claude/certificates` (see [Claude Code engine](claude-code-engine.md)). A write to `AGENTS.md`, `CLAUDE.md`, `.claude`, `.codex` or `.agents` always asks, whichever AI makes it; notes directly in `.agents/memory` don't count. What a command changed there is shown with Keep and Undo (see [Setup files a command changed](setup-changes.md)). The commit and push rules are in [Git safety rules](git-rules.md).
- **An app's Nextcloud links.** "Fill from AGENTS.md or CLAUDE.md" takes the "Project links" from the first of `AGENTS.md`, `.claude/CLAUDE.md` and `CLAUDE.md` that has any.

## Moving a project

```sh
otherbench move-rules <folder> [--keep-notes] [--write]
```

Without `--write` it only prints the steps and the problems (exit code 1 when there are any). With a problem nothing is written. `--keep-notes` moves only the rules. A later run without it moves only the notes, since `CLAUDE.md` is the pointer by then. When all is moved it says there is nothing to do (exit code 0). The code is `server/src/shared/move-to-agents.ts`.

- **What it does, in order.**
  1. The ignore lines, each checked with `git check-ignore` before anything it hides is written. For the notes that is every note by its name and one made-up name, asked again before the copy and before the rename.
  2. The notes: copied to `.agents/memory` and compared byte for byte, then `autoMemoryDirectory` is pointed there, then the old folder gets a `moved-` name if the two still hold the same. A folder outside the project, such as Claude Code's own, stays as it is.
  3. `AGENTS.md` with the same bytes, then the old file becomes `@AGENTS.md` (`@../AGENTS.md` in `.claude`).
- **Private stays private.** If git ignored the old file, `/AGENTS.md` always goes in `.git/info/exclude`, which holds on every branch, even when something ignores it already. When the project's `.gitignore` named the old file (not a wider pattern, and with no uncommitted changes), it gets the line too, for you to commit; until you have, each run says so. A file git neither tracks nor ignores is treated as private. If the old file was tracked, there is no ignore line. `/.agents/memory/` and the `moved-` folder always get their line in `.git/info/exclude`, whatever pattern covers some of the notes already. If git tracks files in `.agents/memory`, that one gets no line, and private notes aren't moved there: that is a problem. A `!` rule in a `.gitignore` that would show any of it is a problem too.
- **It never commits, stages, pushes or fetches.** What a partial clone lacks stays lacking, and the move is refused. The steps say what is left for you to add.
- **The setting** is always changed in `.claude/settings.local.json`, which is made if it isn't there. Only that value changes, the rest of the text stays. A value in `.claude/settings.json` is left alone, and the steps say it has no effect. Your own settings in `~/.claude` are never edited.
- **When it stops halfway** it says what was and wasn't done. After any step the project still works, and running it again finishes, also after a run with `--keep-notes` in between. If the old and the new notes differ by then, it names the files and leaves the renaming to you. New files are made ready in `.git/otherbench-move` and renamed into place.
- **What it refuses:** both a `CLAUDE.md` and a `.claude/CLAUDE.md`; a pointer to an `AGENTS.md` that isn't there; one that is empty, a link, a hard link, not UTF-8 or has uncommitted changes; an `AGENTS.md` with other text, or one git tracks; a relative import in `.claude/CLAUDE.md` that would name another file from the top folder; a folder that isn't the top of a repository, or is a worktree; settings that aren't plain JSON; notes with links or secrets in them; a notes folder on another machine, your own setting's too, which it never looks at; other notes already in `.agents/memory`.
- **Limits.**
  - A `!` rule for `AGENTS.md` or the notes in another branch's `.gitignore` isn't seen, and beats `.git/info/exclude` there.
  - If you back up only `.claude`, `AGENTS.md` and `.agents/memory` are outside that backup.
  - OtherBench looks only in the chat's own folder, so a worktree gets neither the main folder's ignored `AGENTS.md` nor its notes.
  - A note Claude Code writes in the old folder between the copy and the rename stops the rename, or stays in the `moved-` folder, so don't run it while a chat is working in the project.
- **Tests.** `server/test/shared/move-to-agents.test.ts` (temporary repositories only), `network-paths.test.ts`, `rules-loader.test.ts` and `notes-home.test.ts` beside it, `core/test/project-rules.test.ts`.
