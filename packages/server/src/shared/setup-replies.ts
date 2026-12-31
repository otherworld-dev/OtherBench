import type { ReplySetupWatch, SetupWrite } from '@otherbench/core/ports/setup-watch.js';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { realFolderPath } from '../real-folder.js';
import { scanCovers } from './setup-scan.js';
import type { SetupWatchService } from './setup-watch.js';

/** How long a reply's end waits for a command that was told to stop. */
const SETTLE_MS = 10_000;

interface Reply {
  chatId: string;
  /** Null once every folder is stored; otherwise why no command may run. */
  begun: Promise<string | null>;
  ids: string[];
  running: number;
  idle: (() => void) | null;
  /** The reply is over and a command still ran: its folders are ended once the last one returns. */
  late: boolean;
  /** A command left a program running. */
  leftRunning: boolean;
}

const LEFT_RUNNING = "A program this reply started is still running. OtherBench can't tell if it changes files that set up your AIs.";
const TOO_BIG = "This chat's folder is too big to check in full, so a file that sets up your AIs may have been changed without OtherBench noticing.";
const LINKED_OUT = "A link among the files that set up your AIs in this chat's folder leads out of it. OtherBench doesn't check what it leads to, after this reply or later ones.";
const FAILED = "OtherBench couldn't check the files that set up your AIs after this reply, so one may have been changed.";

/**
 * Watches the folders of each reply that runs a command: from just before its
 * first one until the reply and its last command have ended. Used by the tool provider, the Codex engine and the turn
 * runner, so it covers API models and Codex; Claude Code's own shell isn't watched.
 */
export class SetupReplies implements ReplySetupWatch {
  private readonly replies = new Map<string, Reply>();
  /** What a chat was told of its folder that stays true, as `chat notice`: said once in each, or every reply there would say it. */
  private readonly told = new Set<string>();

  constructor(
    private readonly watch: Pick<SetupWatchService, 'begin' | 'end' | 'approvedWrite'>,
    private readonly settleMs = SETTLE_MS
  ) {}

  async beforeShell(ctx: ToolContext): Promise<string | null> {
    // Checked and entered in one step: once a reply is told to stop, `settle` knows every command that could still run.
    if (ctx.signal.aborted) return STOPPED;
    let reply = this.replies.get(ctx.messageId);
    if (!reply) {
      const ids: string[] = [];
      reply = { ids, begun: this.begin(ctx, ids), running: 0, idle: null, late: false, leftRunning: false, chatId: ctx.chatId };
      this.replies.set(ctx.messageId, reply);
    }
    if (reply.late) return STOPPED;
    reply.running++;
    const refusal = (await reply.begun) ?? (ctx.signal.aborted ? STOPPED : null);
    if (refusal !== null) this.done(ctx.messageId, reply);
    return refusal;
  }

  afterShell(ctx: ToolContext, leftRunning = false): void {
    const reply = this.replies.get(ctx.messageId);
    if (!reply) return;
    reply.leftRunning ||= leftRunning;
    this.done(ctx.messageId, reply);
  }

  approvedWrite(write: SetupWrite): void {
    this.watch.approvedWrite(write);
  }

  /** For the turn runner, once a reply has ended: null when it ran no command, else what to add to it as a notice. */
  settle(messageId: string): Promise<string | null> | null {
    const reply = this.replies.get(messageId);
    return reply && !reply.late ? this.finish(messageId, reply) : null;
  }

  private async begin(ctx: ToolContext, ids: string[]): Promise<string | null> {
    try {
      for (const folder of writableFolders(ctx)) ids.push(await this.watch.begin({ chatId: ctx.chatId, messageId: ctx.messageId, folder }));
      return null;
    } catch (err) {
      return `OtherBench couldn't check the files that set up AIs in this chat's folders (${String((err as NodeJS.ErrnoException)?.code ?? 'error')}), so no command can run in this reply.`;
    }
  }

  private async finish(messageId: string, reply: Reply): Promise<string | null> {
    await reply.begun;
    if (reply.running > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([new Promise<void>((resolve) => (reply.idle = resolve)), new Promise<void>((resolve) => (timer = setTimeout(resolve, this.settleMs)))]);
      clearTimeout(timer);
    }
    const notices = reply.leftRunning ? [LEFT_RUNNING] : [];
    // A command that won't stop: the reply ends without it, its folders are watched until it returns (`done`).
    if (reply.running > 0) reply.late = true;
    else notices.push(...(await this.endAll(messageId, reply)));
    return notices.length > 0 ? notices.join(' ') : null;
  }

  /** Ends every folder, whatever happens to one of them, and gives what the reply should say of it. */
  private async endAll(messageId: string, reply: Reply): Promise<string[]> {
    this.replies.delete(messageId);
    const notices = new Set<string>();
    for (const id of reply.ids) {
      try {
        const { waiting, checked } = await this.watch.end(id);
        // A waiting change says so on its own card.
        if (waiting || checked === 'all') continue;
        const notice = checked === 'links' ? LINKED_OUT : TOO_BIG;
        const key = `${reply.chatId} ${notice}`;
        if (this.told.has(key)) continue;
        this.told.add(key);
        notices.add(notice);
      } catch (err) {
        console.error('[otherbench-server] could not check the setup files a reply may have changed:', (err as NodeJS.ErrnoException)?.code ?? 'error');
        notices.add(FAILED);
      }
    }
    return [...notices];
  }

  private done(messageId: string, reply: Reply): void {
    reply.running--;
    if (reply.running > 0) return;
    reply.idle?.();
    // Its reply is over, so only the card can still tell the user.
    if (reply.late) void this.endAll(messageId, reply);
  }
}

const STOPPED = 'The reply was stopped before this command ran.';

/** The workspace and every extra folder a command may write to, without one a scan of another already covers. */
function writableFolders(ctx: ToolContext): string[] {
  const extra = (ctx.folders ?? []).filter((f) => f.access === 'readwrite').map((f) => f.root);
  const all = [...(ctx.workspaceRoot ? [ctx.workspaceRoot] : []), ...extra].map(realFolderPath);
  return all.filter((folder, i) => !all.some((other, j) => i !== j && scanCovers(other, folder) && (j < i || !scanCovers(folder, other))));
}
