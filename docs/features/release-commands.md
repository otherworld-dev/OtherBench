# Release commands: releasing an app for an add-on

An add-on can release one of this machine's apps: check it, build it, sign it, merge and tag it, then push and publish.
OtherBench does the work. The add-on decides when each step may run, and only from commands saved and approved here.

## Release commands

They are set in the app's Edit page, under Release commands: each shows exactly what runs, with Approve as shown. Each app can have release commands: its checks, build, signing and publishing. Each has a name, what it is for
(`check`, `build`, `sign` or `publish`), where it runs, an optional folder inside the app, and a time limit.

- **Where it runs:** `sandbox` is OtherBench's Linux sandbox with no network. `pc` is this machine, as you, with your
  access: your tools, signing keys and logins. A `pc` command runs the app's own code (its build scripts) as you, as it
  would if you ran it by hand.
- **Saved and approved here only.** They are kept in this machine's database (migration 063, `release_command`), never
  synced, and only OtherBench's own routes change them (`/api/release-commands`), only from this machine. Nothing an
  add-on is sent, and nothing a chat writes, can add, change or approve one.
- **An approval is of exactly what you saw.** It is a hash of the command's text, where it runs, its folder, its time
  limit and its purpose (`releaseCommandHash`, core `domain/release-commands.ts`). The approve route takes the hash the
  page showed and refuses it if the command changed since. Changing any of those afterwards drops the approval, even
  back to what it was; renaming it doesn't.
- They can only be seen, as well as changed, at this machine: a command's text may hold something private.
- A command's text can hold no control or invisible character, so what is shown to approve is all that runs.
- **Optional checks** (migration 065). A `check` can be marked optional: when this machine hasn't what it needs to start
  it (no sandbox, its folder missing, or the shell says its first program isn't found), `run` answers `unavailable` and
  the add-on may report it as not run and go on. One that runs and fails, times out or is refused is never unavailable,
  so it still stops the release. Being optional is part of what is approved: turning it on drops the approval. It is in
  the hash only when on, so approvals made before it existed still hold.
- An app's commands go when the app is deleted on this machine.

## What an add-on gets (`host.release`)

`AddonReleaser` (`packages/addon-api`, `server/src/release/releaser.ts`). Every release works in its own copy of the
app, `<add-on data>/releases/<release id>`; the app's own folder, branches and working tree are never touched.

| | |
|---|---|
| `commands(appId)` | The app's commands: id, name, purpose, place, whether optional, and whether approved as they are now. Never their text. |
| `prepare` | Reads the remote: its working branch must be at exactly the approved commit, or nothing is done. Fetches it (and the released branch) into private refs of the app's repository, then copies the app from them. A release id is never prepared twice. |
| `history` | The newest version tag on the working or released branch, the commits since it (subject and body, at most 500), and the paths of the files changed since it (at most 2000, `moreFiles` when there were more): names only, never their contents. |
| `run` | One of the app's commands, in the copy (or its folder in it), only if approved as it is now. `unavailable` when this machine hasn't what it needs to start it. |
| `commit` | Commits only the paths given (files, or output folders); anything else staged refuses. |
| `mergeAndTag` | Merges the working branch into the released one in the copy (never fast-forward) and tags the merge with an annotated version tag (`v1.2.3`). Refuses a tag that already exists, and aborts a merge that conflicts. |
| `push` | Sends the copy's branches and tag to one of the app's remotes in one atomic push. Each branch only from the commit the caller says the remote has, never forced, so only fast-forward; the tag only if the remote has none of that name. It reads the remote first and after; what the remote already has is `already`. |
| `discard` | Removes the copy and its private refs. |

What OtherBench made for each release (its app, its two branches, the commits it made, its tag) is kept beside the
copy, never in it, and every later step goes by that record rather than by the copy's own refs, which a command could
move. So only those two branches go, only the commits OtherBench made, and each only as a fast-forward of what the
remote has. A copy whose `.git` has been made to send git elsewhere (`commondir`, worktree config) is not used again.

Git on the app's repository uses your own credentials, but none of the repository's hooks, monitor or credential
prompts; git on a copy reads nothing of the copy's. So a `pre-push` hook of the app (a gate script, say) does not run
for a release: put what it checks in a `check` command.

## Not built yet

- The add-on's per-app recipe that turns its steps into these calls.
