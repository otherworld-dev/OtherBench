# When the server dies

The desktop app runs its server as a child process. Until 2026-12-27 it was started once and never looked at again:
a server that ran out of memory overnight left the window open with nothing behind it, and every message failed with
"Couldn't send the message" until the app was quit and reopened.

## Restart

- `desktop/src-tauri/src/supervise.rs` looks at the server twice a second. One that exits without being asked to is
  started again on the same port, or another if that has been taken meanwhile, and always with a new token: while no
  server is up, another program could listen on the port and be sent the old token by a window reconnecting. The
  windows ask the shell for both.
- Up to 5 restarts an hour: the first at once, then after 2, 10, 30 and 60 seconds. After that it is left off and the
  windows say so. A first start that fails is shown as before and not retried.
- Quitting, and an update about to install, set `quitting` before they stop the server, so it isn't started again.
- The shell emits `server-status` (`restarting`, `running`, `stopped`) to every window, never with the token.
  `web/src/desktop/serverStatus.ts` shows the notice, asks `bootstrap` again and reconnects the streams at once; each
  stream's `hello` re-reads what it shows.
- Replies being written when it died are cut off. A message in the box stays there.
- `otherbench serve` in a terminal has no supervisor.

## Logs

In `%LOCALAPPDATA%\dev.otherworld.otherbench\logs`: `server.log` is this run; `server.prev.log`, `server.prev2.log` and
so on to `server.prev8.log` are the runs before it, newest first. A server that died has a last line from the shell
with its exit code.

`server/src/memory-log.ts` writes a `memory:` line at the start, every 5 minutes, and within 5 seconds of the heap
growing 250 MB since the last line. It has the heap against its limit, the part in large objects, memory outside the
heap, the whole process, and counts of what was running, with the first 8 characters of the ids of the chats at work.
It never has anything a chat says. After a crash, read the last few lines of `server.prev.log`: a steady climb with
nothing running and a jump while one chat works have different causes.

## What filled the memory

The `memory:` lines of a run that died on 2027-01-01 showed a steady climb of about 190 MB an hour for 21 hours, with
nothing running. MCP health checks were leaking: every 30 s each connected server's tools are listed again, and the MCP
SDK compiled every tool's output format again each time with a compiler that keeps all it has compiled. One server of
96 tools kept 35 MB an hour. `tools/src/mcp/output-formats.ts` compiles each format once. Only that one server was
measured, so if the heap still climbs while nothing runs, something else is leaking as well.

Idle Claude Code processes also each kept one or two whole chat histories, about 20 MB each (fixed: `turns.ts`
`watchBetweenReplies`).
