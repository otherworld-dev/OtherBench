# Codex engine

A `codex` connection ("ChatGPT (Codex)") runs turns through OpenAI's Codex, as `codex app-server`. Codex owns the agent loop, its shell and its patches, in its own sandbox. OtherBench decides each call, holds what Codex says it ran against that, and keeps the transcript. Windows on x64 only.

## Setting it up

- **Install.** Settings, Connections. OtherBench downloads the one pinned version (0.180.0, Apache-2.0, 173 MB, 492 MB on disk), checks its SHA-512 and unpacks it to `codex-<version>` in a folder you choose. It is per machine. It unpacks with its own tar reader (`server/src/codex/unpack-tar.ts`).
- **ChatGPT plan.** "Continue with ChatGPT" opens OpenAI's sign-in in the system's browser, which comes back to a listener on 127.0.0.1. The tokens stay on this machine and never sync.
- **API key.** Or give the connection an OpenAI key, which is billed by use. A plan sign-in wins over the key. A sign-in that has ended doesn't fall back to it: sign in again, or sign out. The key doesn't sync unless you allow it.
- Installing, removing, signing in and signing out are done only in the desktop app at that machine.
- A plan token or a key only ever goes to `https://api.openai.com/v1`. A base URL or extra headers on the connection are not used. Proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`) are passed on to Codex, and hidden from its commands.

Codex's own folders are in `<database name>.codex` in OtherBench's data folder: `homes`, one for each connection, with its threads, and `scratch`, one for each chat.

## How a reply runs

- **Processes** (`engine-codex/src/engine.ts`, `process-pool.ts`). One per chat and profile. It waits 30 minutes for the next message. Past 3 processes, the longest idle is closed. It is reused only when the folder, permissions, tools and account are unchanged.
- **Threads** (`threads.ts`). The chat carries on its Codex thread when that is safe, else starts a new one with the history ([Switching a chat between AIs](switching-engines.md)). `/compact` and `/clear` work. When OpenAI answers that the plan doesn't take what a thread holds (`subscription_sharing_unsupported_capability`), the next message or retry starts a new thread with the history and says so. A thread that doesn't say it runs with OtherBench's permission profile, approval policy and folder is refused.
- **What Codex is told** (`user-input.ts`). The profile's prompt, the project's rules, notes and skills ([Shared rules and notes](shared-rules.md)). Codex's own reading of them is off. Only images are sent as attachments.
- **OtherBench's tools** (`tools-server.ts`) reach it over an MCP server on 127.0.0.1, with a token. They are the same tools an API model gets, through the same broker, without the host's `run_command` and `subagent`. With Codex's shell on, `list_dir` and `search_files` are left out too, and `read_file` unless the reply can load skills. `toolsForEngine` (`core/src/domain/engine-tools.ts`) decides this once, before the prompt is made, so what Codex is told names exactly the tools it has. Codex is told their full names (`mcp__otherbench_<hex>__read_file`), and of its own shell and patches where it has them (`toolsNote` in `user-input.ts`). The hex is new each time OtherBench starts, so a resumed thread is given its instructions again once.
- **Code mode.** Newer models call their tools from a script (`exec`). `features.code_mode` in `start-config.ts` keeps OtherBench's tools out of it, so the model gets each with its description. It also lets a script wait an hour, as long as the hook does: after Codex's own 30 seconds the model is told the script is still running, and soon ends its reply with the card unanswered.
- **Skills.** `load_skill` gives a skill's instructions. This machine's skills are in OtherBench's data folder, which Codex's commands can't open. So `read_file` reads a loaded skill's other files, and its scripts can't be run from there. A project's own skill is in the project, where commands can read it and run its scripts. For Codex the file tools open nothing else in the data folder, even in a chat whose folder it is in.
- **Turned off in Codex** (`start-config.ts`): plugins, apps, memories, sub-agents, its browser and computer use, image generation and more.
- **Messages while it works** (`notes.ts`, [Messages sent while a reply runs](messages-while-replying.md)). They go into the running turn with `turn/steer`, images as in any message, and show in the reply where Codex read them.
  - Codex leaves the sentence it is in to read one, so a reply can break off there and begin again.
  - It can't be told to drop one it has. So Take back works only until Codex has it, and says so after that.
  - One sent while the turn starts, or between the two turns of [Plan mode](#plan-mode), waits up to 30 seconds for the turn. If none comes, it goes out when the reply ends.
  - One Codex took and never read, as can happen at Stop, goes back to the message box. The thread may hold it all the same, so the next message starts a new thread with the history: the model never sees it twice.
  - None goes into a `/compact`.
- **Checklist.** Codex keeps it with OtherBench's `update_todos`. A model with a plan tool of its own (`turn/plan/updated`) draws the same card, unless the reply used OtherBench's.
- **Compaction.** `/compact` and Codex's own show the same line in the thread. Codex doesn't give the summary's text. A `/compact` that ends with nothing compacted fails and says so.
- **Effort.** The composer's picker, as for Claude Code. OtherBench doesn't know a model's levels before Codex starts, so all five are offered, and one the model doesn't have becomes the nearest lower one, or its lowest (`effortFor` in `models.ts`). "default" is the model's own.
- **Titles, project and global memory, and filing app facts** (`sideCall` in `engine.ts`). A call of their own on a thread that is never written to disk, in an empty folder, with no commands, no OtherBench tools and nobody to ask, so no card can come of it. Any profile can be the Memory model in Settings, a Codex one too. When Codex can't answer (the plan is used up, say), the update fails and says why, as with any other Memory model ([Project memory](project-memory.md)). The notes are never sent to another profile instead. A title falls back to the message's first words.
- **A fresh chat.** A big chat is offered one as on Claude Code ([Fresh chat handover](fresh-chat-handover.md)). Codex sums up on the chat's own thread with every tool refused, its checklist too, and the new chat starts on Codex. A summary that failed or was stopped can be asked for again on the same thread. If another AI replied since Codex did, send a message first, so that Codex hears of it.
- **Plan usage** (`plan-usage.ts`, `GET /api/codex/usage/:connectionId`). On a ChatGPT-plan sign-in Codex gives no figures, so the composer has a "Plan usage" link to ChatGPT's own page instead of a number. If Codex does send some in a reply (`account/rateLimits/updated`), they show as Claude's do, 5-hour and weekly, told apart by the window's length. They are kept in memory only, and no Codex is started to ask. With an API key there is no plan and nothing shows. With a Claude login in the same turn, Claude's meter shows instead.
- **Stop** interrupts the turn and ends its commands. A process that doesn't comply is closed.

## How a call reaches PermissionBroker

1. **The hook.** Codex runs `hook-program.ts` before each call. It asks OtherBench over 127.0.0.1 (`hook-server.ts`), with a secret from a file in the Codex home. `hook-gate.ts` turns the call into a name and arguments and calls `requestApproval`, which decides, raises any card and audits. An unknown tool, a path outside the chat's folders, a secret file or a patch to git's own files is refused with no card.
2. **It fails closed.** Left to itself, Codex lets a call through when its hook fails in any way but exit code 2 or a printed deny. So the program exits 2 for everything but a clear yes, and gives up before Codex's one-hour limit. A program that crashes or isn't there exits 1 instead. What stops the call then is `onFailure: 'block'` in the hook's setting (`start-config.ts`).
3. **Self-test.** Before any Codex starts, OtherBench runs the program with nowhere to ask. It must exit 2 within 10 seconds.
4. **Trust.** Codex skips a hook it doesn't trust, and says nothing. Before every thread start and resume, OtherBench checks that its hook is the only one, is trusted and is on (`hook-trust.ts`).
5. **Item matching** (`call-watch.ts`). Everything Codex reports it ran must have an allowed check. A patch must change exactly the files approved, and one check covers one patch. Otherwise the process is ended, the reply fails and the audit says `deny:unchecked`. This notices a call after it has run; the sandbox is what limits it. Text typed into a running program ends the reply too. Waiting for its output doesn't, nor does Ctrl+C alone, which is how Codex stops a command that hangs.
6. **Leaving the sandbox** (`decideEscalation`). Codex may ask to run a command outside it. The hook must have allowed that very command. It then gets a second card every time: no grant answers it and none is kept from it. It must run in PowerShell, start in a chat folder, and come from a profile with shell and file access. Outside the sandbox it has your own rights. A request for network or extra permissions alone is refused.

### Auto

The chat's Auto switch, on for every new chat, holds for Codex too. It never changes the sandbox and never overrides a refusal. It only answers what would have been a card (`codexAutoGrant` in `core/src/domain/permissions/modes.ts`), and the switch is read as each call is decided, so a change holds from the next call.

| What would ask | With Auto on |
| --- | --- |
| A command, a patch or `view_image` | Runs in Codex's sandbox with no card. The audit says `auto:codex`. |
| OtherBench's file tools, sandboxed `run_command`, artifacts, recall, thread tools, skills and notes | Approved (`auto`) |
| Any other of OtherBench's tools: the browser, computer use, image and video, an add-on's | Still a card, as without Auto |
| An MCP server's tool | Still a card, with "Always" |
| Searching the web, or opening a page by its address | Still a card, with "Always" |
| Leaving the sandbox | Still a card, each time |
| A patch or a file tool's write to an AI's setup files | Still a card, each time |
| A file tool's write into any `.git`, by its name or through a link | Still a card. A patch there is refused. |
| A command that runs outside the chat's folders, or whose text names a place outside them | Still a card |
| A command whose text names an AI's setup file or `.git`, unless all it does is look: the [reads below](#commands-that-need-no-card), in `if`, `foreach` and pipes too (`only-looks.ts`) | Still a card |
| `message_chats` | Still a card, once per chat |

- **Why leaving the sandbox still asks.** Codex has a reviewer of its own for that (`approvalsReviewer: "auto_review"`). Tried live on 2026-12-31, it approved a write outside the folder that only the repository's `AGENTS.md` had asked for. So OtherBench doesn't use it, and `approvalsReviewer` stays `user`.
- **Why the browser, the web, MCP tools and the like still ask.** They act outside the sandbox, and nothing checks them as Claude Code's classifier does.
- **What a command names** is judged by its text (`reachesOut` in `engine-codex/src/command-reach.ts`): `..` that climbs out, a drive, a network path, `~`, `$HOME`, `$env:TEMP`, `file://`, a link. A program started by its full path doesn't count, nor do web addresses or text that is only written to a file (`Set-Content a.ts @'…'@`, `written-text.ts`). A command that changes folder (`cd x`, `git -C x`, `--prefix x`) is judged from there as well, and asks when it goes to a variable or anywhere else that isn't plain (`folder-moves.ts`). When it isn't clear, it asks.
- **An unattended run** goes by its own Auto, never the chat's. What still asks is refused there ([Scheduled runs](#scheduled-runs)).

### Plan mode

The broker holds Codex to a plan as it holds the others: until `propose_plan` is approved, everything that changes something is refused, Auto or not. Of Codex's commands only the [reads below](#commands-that-need-no-card) run, and leaving the sandbox is refused with no card. For Codex the sandbox holds it too, and that belongs to a process. So one reply can take two (`engine-codex/src/plan-switch.ts`, `carryOut` in `engine.ts`):

1. It plans in a process with the profile's limits and nothing writable.
2. Once the plan is approved, Codex is told to end its turn. Nothing more may run in that process, and a card that still waits there ends. If it hasn't ended after 20 seconds, OtherBench ends it.
3. That process is closed before anything else starts. Something unchecked that ran in it until then fails the reply. The same thread is resumed in one with the profile's own limits, and Codex is told to carry the plan out. The chat shows one reply, with the tokens of both turns.

- Asking for changes keeps it read-only, and Codex can propose again. Each new message in Plan mode starts closed.
- A profile that can write nothing carries on in the same turn.
- If the first process can't be ended for certain, or the second can't start, open the thread or begin its turn, the reply fails and says the plan was approved. The next message carries the thread on.

### Scheduled runs

A schedule runs on Codex as on any profile ([Scheduled tasks](scheduled-tasks.md)). Nobody is there, so nothing waits for anybody:

- Whatever would raise a card is refused, and Codex is told what to do instead. That holds for the hook, OtherBench's own tools, the card to leave the sandbox and a host OtherBench's sandbox asks for. The audit says `deny:unattended`.
- With "Use auto mode" on the schedule, what the table under [Auto](#auto) lets by runs. The rest is refused, unless an "Always" covers it. Leaving the sandbox is refused whatever was granted, and so are `message_chats` and a patch or a file tool's write to a setup file. A command with an "Always" can still change a setup file in a subfolder; at the top of the chat's folders the sandbox keeps them read-only.
- `.git` is read-only in the sandbox and a patch there is refused, so a run can't use `git add` or `git commit`.
- `ask_user`, `propose_plan` and Codex's own question (`item/tool/requestUserInput`) are answered at once: nobody is here, use your judgement. In a chat with Plan mode on, the run looks around and ends with its plan, as on Claude Code.
- Not installed, signed out, a sign-in that has ended, no sandbox, a used-up plan: the run fails with the reason a chat would give, and the schedule's history shows it.
- The time limit ends the reply as Stop does, with every command it started. A Codex that never answers while it starts, or opens its thread, is ended and the run fails: after a minute, or three for an earlier thread, as a long one takes longer. So a schedule with no limit doesn't hang on it.
- A paired machine's schedule runs there, on that machine's own Codex and sign-in. A ChatGPT sign-in never leaves the machine it was made on, so sign in there first.

### Web search

The profile's "Web tools" switch, on unless you turn it off. It works only on an API key. In the trial Codex had no web tool on a ChatGPT plan, so OtherBench keeps it off there, and the profile's form says so. Which one holds is part of what a process is started with.

- Codex has two web tools. OpenAI runs the hosted one by itself, and the hook never hears of it. OtherBench turns on the other (`features.standalone_web_search`), which is a call like any other.
- Each call goes through the hook (`webrun`, read in `web-call.ts`) and is judged as `WebSearch`. One that opens a page by its address is `WebFetch`, as an address can carry something out. Both ask, with "This chat" and "Always", and Auto doesn't answer them. They are allowed while planning.
- Its card names all it asks for: the words, how recent, on which sites, the line of a page. An address may only be opened; following a link, searching or looking at a page goes by the id Codex has for it.
- A call that does both, or holds anything OtherBench can't show on a card (weather, finance, sports), is refused.
- A search Codex reports that had no check ends the reply.

A shell grant also keeps to the folder the command ran in, when that isn't the chat's. The [git safety rules](git-rules.md) apply to Codex's commands.

## The sandbox

Codex's Windows sandbox (`mxc`) is the firm limit under the cards. OtherBench asks Codex whether it is ready, and runs nothing if it isn't: Codex would run commands without it. The rules are written in `start-config.ts`.

- **Network:** off.
- **Never readable:** OtherBench's data folder and secrets folder, the Codex home, and in the chat's folders any `.env`, `.env.*` and `.claude/certificates`.
- **Writable:** the chat's read & write folders, when the profile has shell access and may write files.
- **Read-only at the top of each of those:** `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude`, `.codex`, `.agents`, `.mcp.json` and `.git`. Data folders such as `.claude/scratch` stay writable. So `git commit` needs to leave the sandbox, and shows two cards: one for the command, one to leave. With Auto on it shows only the second.
- **Environment:** Codex gets a short list of variables. Its commands don't see the tools token, or names with `KEY`, `TOKEN`, `SECRET` and the like.
- With the profile's shell off, or set to run in the sandbox (OtherBench's WSL one), Codex runs no commands. With files off it gets no folder.
- A chat with a shell can read what you can outside its folders, bar the folders above.

It refuses to start in a whole drive, a folder on another computer, a path with `[`, `]`, `*` or `?`, OtherBench's own folder, or a writable folder OtherBench runs from. See also Known gaps.

## Commands that need no card

Under "Ask on changes", with Codex's shell on. Every path must be in the chat's folders, no secret file may be named, and no program of the same name may lie in the folder the command runs in. The list is `core/src/domain/codex-commands.ts`; anything else gets a card.

| Command | What may go with it |
| --- | --- |
| `git status` | `-s`, `--short`, `-b`, `--branch`, `--porcelain` |
| `git log` | `--oneline`, `--stat`, `--name-only`, `-5`, `-n 5` |
| `git diff` | at least one of `--stat`, `--name-only`, `--name-status`; also `--staged`, `--cached` |
| `git branch` | `-a`, `--all`, `-r`, `--remotes`, `-v`, `-vv`, `--list`, `--show-current` |
| `git rev-parse` | `HEAD`, `--short`, `--abbrev-ref`, `--show-toplevel`, `--git-dir`, `--is-inside-work-tree` |
| `rg` | ordinary search and listing options, `-t ts`, `-g "*.ts"`, `-g "!dist"`. Not `--pre`, `--hostname-bin`, `-z`, `-L`, `-f`, `--hidden`, `--no-ignore`, `-u` |
| `Get-Content`, `cat` | `-Raw`, `-Path`, `-LiteralPath`, `-TotalCount`, `-Head`, `-First`, `-Tail`, `-Last`, `-Encoding` |
| `Get-ChildItem`, `ls` | `-Recurse`, `-File`, `-Directory`, `-Force`, `-Hidden`, `-Name`, `-Filter`, `-Include`, `-Exclude`, `-Depth`, paths |
| `Get-Item`, `Test-Path`, `Resolve-Path`, `Get-Location`, `pwd` | paths and their simple options |
| `Select-String` | `-Pattern`, `-Path`, `-Context`, `-SimpleMatch` and other match switches |
| `Select-Object`, `Sort-Object`, `Measure-Object`, `Format-Table`, `Format-List`, `Out-String`, `Write-Output` | their simple options |

- `--no-pager` may come before any of the git ones.
- **git** only in a repository that is one of the chat's folders, reached through no link, with only known harmless settings of its own, no hook or monitor program that would run, and no other repository in it.
- **rg** only when what it searches holds no `.env` and no certificates folder, has at most 20,000 entries and isn't a `.claude` folder.
- The text must read the same in PowerShell, cmd and bash, since the model picks the shell. So `&`, `<`, `>` and backticks always get a card, as do `$`, brackets, `@` and `#` outside quotes.

## Known gaps

Not built:

- No jobs, guided chats or sub-agents. For the first two, OtherBench can't yet hold Codex to the limits they need.
- A fresh chat is offered by size only, from 300,000 tokens a call unless you change it in Settings. Codex may compact its thread before a chat gets that big, and then the offer never comes. There is no other way to ask for one.
- A message sent into a reply waits for its answer in the message box while Codex starts or changes process, for some seconds.
- A question Codex asks with its own tool gets no card. It is shown in the thread; answer in your next message. In a scheduled run Codex is told that nobody is here.
- No web search on a ChatGPT plan, and no plan usage figures there. Each reply still records its tokens.
- A used-up plan can show as a general rate limit: Codex 0.180.0 drops OpenAI's code from some errors.

The sandbox:

- A nested `sub/.claude/certificates` becomes readable if an approved command renames `sub/.claude`. The rule names both folders, and closing it would take a scan of every folder. The top-level one is safe.
- A `.env` outside the chat's folders can be read by an approved command. The card's check refuses a command that names one; the sandbox doesn't cover it.
- A `.env` more than 64 folders deep is past the sandbox's scan.
- Setup files in subfolders are held by the [setup watch](setup-changes.md), not the sandbox: a rule for a name at any depth can only deny reading.
- A folder is refused when something that must stay closed or read-only is more than one level below a writable folder, since renaming a parent would lose the rule.
- A folder is refused when a setup file there, such as `CLAUDE.md`, is a link: Codex could replace the link.
- A patch run inside an approved command (`apply_patch $p`) has no card of its own. It is part of the command, and stays in the sandbox.

With Auto on:

- Only a command's text is judged. A script it runs, a pattern (`*.md`), or a path put together as it runs (`'.' + './x'`, `os.homedir()`) can read outside the chat's folders with no card. The sandbox still keeps it from writing there, from the network and from the closed folders.
- In the same ways a command can change a setup file or a `.git` in a subfolder with no card. The [setup watch](setup-changes.md) says so afterwards for a setup file. Nothing does for a `.git`, and git run there later could start a program it names.
- Some ordinary commands get a card: a commit message that names `AGENTS.md`, `cd sub; cat ../a.txt`, `cd $dir`, or `../x` in code that is run from the command line.

The commands without a card:

- Names, not contents, behind a junction can show in `git status` and listings.
- `rg` can print hidden files other than `.env` and certificates.
- What `rg` searches is scanned just before it runs; a file added in between is not seen.
- Extra cards: git filters other than git-lfs, git hooks, submodules, a repository setting with a line break, and any setting of its own that isn't on the list.

Elsewhere:

- A phone or a paired machine may delete the connection, change its kind or set its key, as with any connection. Deleting it, or changing its kind, ends the sign-in.
- Deleting a chat leaves its Codex thread files until the connection is deleted.
- A global "Always" for a command covers every project.
- An "Always" for a command is saved under the name `PowerShell`, as Claude Code's are. If the profile later moves to Claude Code, it covers the same command there, where nothing runs in Codex's sandbox. Look through the profile's grants when you change its AI.
- If a sign-in can't be removed from disk, it is back after a restart. The message says to sign out again.
- Tried live on 2026-12-31, on a test copy with a ChatGPT plan (`gpt-6.1-terra`): install, sign-in, the connection test, reading, editing and committing, refused and blocked commands, a read-only profile and one with the shell off, Stop, resume after a restart, changes of effort, switching between Claude and Codex, a comparison, MCP tools, Auto, Plan mode with changes asked for, the approval and Stop during the card, a title, project memory, a handover, a scheduled run with and without Auto, a message sent into a reply, and `/compact`.
- Not tried live: usage figures, an API key and with it web search, a proxy, the installed desktop app, signing out, global memory and app facts.

## When Codex is updated

Much of this rests on how 0.180.0 behaves. Check again:

- **The pin:** `CODEX` in `server/src/codex/install.ts` (version, address, integrity, sizes).
- **The protocol:** `node packages/engine-codex/scripts/generate-protocol.mjs --codex <codex.exe>`, and the notifications listed in `requests.ts`.
- **Item fields and kinds:** `callIn` and `NOT_CALLS` in `call-watch.ts`, `events.ts`.
- **Hook fields and behaviour:** `parseCall` in `hook-server.ts`, `hook-trust.ts`, and that exit code 2 still blocks, and `onFailure: 'block'` any other failure.
- **The sandbox:** `mxc`, the permission profile, every setting and feature name in `start-config.ts`.
- **What is in a request:** the ChatGPT-plan route refuses kinds of input items it doesn't know, and the thread then fails for good. `features.reasoning_effort_override=false` keeps a changed effort out of the history as a `configuration_update` item. Look at the item types in the requests after a resume, a changed effort, a changed model and `/compact`.
- **Messages while it works:** that `clientUserMessageId` still comes back as the `clientId` of a `userMessage` item, and what becomes of one that is unread when its turn ends.
- **Code mode:** that OtherBench's tools are in the request as direct tools, and that a script waits for a card (`features.code_mode`).
- **Plan usage:** whether the plan sign-in gives figures now, and the fields of `account/rateLimits/updated` in `plan-usage.ts`.
- **Web search:** that `features.standalone_web_search` still brings the tool the hook hears of and takes away the hosted one, and the fields in `web-call.ts`.
- **Tool names:** `Bash`, `apply_patch`, `view_image`, `webrun`, `update_plan` and the rest of `MESSAGE_TOOLS` in `reply.ts`, and how MCP tool names are rewritten (`tools-server.ts`).

Tests: `npm test` (`engine-codex/test`, `core/test/codex-*`, `server/test/codex-*`), `npm run bundle:smoke -w @otherbench/server` after `npm run bundle -w @otherbench/server`, and `web/e2e/codex.spec.ts`. All of them use stand-ins that act as 0.180.0 did. None runs the real Codex, so a new version needs a check by hand.
