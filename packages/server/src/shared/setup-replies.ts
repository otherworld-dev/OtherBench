import type { ReplySetupWatch, SetupWrite } from '@otherbench/core/ports/setup-watch.js';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { realFolderPath } from '../real-folder.js';
import { scanCovers } from './setup-scan.js';
import type { SetupWatchService } from './setup-watch.js';

/** How long a reply's end waits for a command that was told to stop. */
const SETTLE_MS = 10_000;

interface Reply {
  /** Null once every folder is stored; otherwise why no command may run. */
  begun: Promise<string | null>;
  ids: string[];
  running: number;
  idle: (() => void) | null;
}

/**
 * Watches the folders of each reply that runs a command: from just before its
 * first one until the reply has ended. Used by the tool provider and the turn
 * runner, so it covers API models only; Claude Code's own shell isn't watched.
 */
export class SetupReplies implements ReplySetupWatch {
  private readonly replies = new Map<string, Reply>();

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
      reply = { ids, begun: this.begin(ctx, ids), running: 0, idle: null };
      this.replies.set(ctx.messageId, reply);
    }
    reply.running++;
    const refusal = (await reply.begun) ?? (ctx.signal.aborted ? STOPPED : null);
    if (refusal !== null) this.done(reply);
    return refusal;
  }

  afterShell(ctx: ToolContext): void {
    const reply = this.replies.get(ctx.messageId);
    if (reply) this.done(reply);
  }

  approvedWrite(write: SetupWrite): void {
    this.watch.approvedWrite(write);
  }

  /** For the turn runner, once a reply has ended: null when it ran no command, else what to add to it as a notice. */
  settle(messageId: string): Promise<string | null> | null {
    const reply = this.replies.get(messageId);
    return reply ? this.finish(messageId, reply) : null;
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
    this.replies.delete(messageId);
    let unchecked = false;
    for (const id of reply.ids) {
      const { waiting, checked } = await this.watch.end(id);
      // A waiting change says so on its own card.
      if (!waiting && checked !== 'all') unchecked = true;
    }
    return unchecked ? "This chat's folder is too big to check in full, so a file that sets up your AIs may have been changed without OtherBench noticing." : null;
  }

  private done(reply: Reply): void {
    reply.running--;
    if (reply.running === 0) reply.idle?.();
  }
}

const STOPPED = 'The reply was stopped before this command ran.';

/** The workspace and every extra folder a command may write to, without one a scan of another already covers. */
function writableFolders(ctx: ToolContext): string[] {
  const extra = (ctx.folders ?? []).filter((f) => f.access === 'readwrite').map((f) => f.root);
  const all = [...(ctx.workspaceRoot ? [ctx.workspaceRoot] : []), ...extra].map(realFolderPath);
  return all.filter((folder, i) => !all.some((other, j) => i !== j && scanCovers(other, folder) && (j < i || !scanCovers(folder, other))));
}
