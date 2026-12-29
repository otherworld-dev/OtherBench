import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenedGitArgs } from '@otherbench/core/domain/hardened-git.js';
import { runProcess, type RunResult } from '../code/process.js';
import { JobGit, JobGitError, NO_FETCH_ENV } from '../jobs/git.js';

/** Which ignore rule decides about a path: the file it is in as git names it, its pattern, and whether it ignores (a `!` pattern doesn't). */
export interface IgnoreRule {
  source: string;
  pattern: string;
  ignores: boolean;
}

/**
 * What moving a project's rules (move-to-agents.ts) asks git about the
 * project, with the runner jobs use (jobs/git.ts): no hook, alias, fsmonitor
 * or prompt. Only reads, never fetches what a partial clone lacks, and never
 * through a clean or smudge filter: a file is compared with the stored text
 * itself. Paths are from the repository's top.
 */
export class ProjectGit {
  private readonly dir = mkdtempSync(join(tmpdir(), 'otherbench-git-'));
  private readonly git = new JobGit({ root: this.dir, branchPrefix: 'job' });

  constructor(private readonly folder: string) {}

  /** The top folder of the repository `folder` is in. Asked first: it refuses a repository that leads to another machine. Throws when there is none. */
  async top(): Promise<string> {
    const { root } = this.git.branchFacts();
    if (!root) throw new JobGitError("Git can't say which repository this is.");
    return root(this.folder);
  }

  /** The files at or below `path` that git has staged or committed to its index. */
  async tracked(path: string): Promise<string[]> {
    return (await this.must(['--literal-pathspecs', 'ls-files', '-z', '--', path])).split('\0').filter(Boolean);
  }

  /** How a file's bytes compare with what git holds. Line endings alone are not a change: git rewrites those itself. */
  async state(path: string, bytes: Buffer): Promise<'untracked' | 'clean' | 'changed'> {
    // <mode> <id> <stage>, once per stage of a file in conflict.
    const staged = (await this.must(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', path])).split('\0').filter(Boolean).map((e) => e.split(/[ \t]/)[1]);
    const committed = await this.committedId(path);
    if (staged.length === 0 && committed === undefined) return 'untracked';
    if (staged.length !== 1 || staged[0] === undefined || staged[0] !== committed) return 'changed';
    const stored = await this.must(['cat-file', 'blob', committed]);
    return stored === bytes.toString('utf8').replace(/\r\n/g, '\n') ? 'clean' : 'changed';
  }

  /** The text of a file in the last commit, or null when it isn't in it. */
  async committed(path: string): Promise<string | null> {
    const id = await this.committedId(path);
    return id === undefined ? null : this.must(['cat-file', 'blob', id]);
  }

  /** The rule that decides whether git ignores an untracked path, there or not; null when none does. */
  async rule(path: string): Promise<IgnoreRule | null> {
    const r = await this.run(['check-ignore', '-v', '-z', '--stdin'], `${path}\0`);
    if (r.code === 1) return null;
    const [source = '', , pattern = ''] = this.checked(r, 'check-ignore').split('\0');
    return { source, pattern, ignores: !pattern.startsWith('!') };
  }

  /**
   * Those of `paths`, there or not, that git doesn't ignore. With `lines`, as if a global ignore file held just those
   * lines: every other ignore file outranks it, so what is ignored then also is with them in `.git/info/exclude`.
   */
  async visible(paths: string[], lines: string[] = []): Promise<string[]> {
    const as: string[] = [];
    if (lines.length > 0) {
      const file = join(this.dir, 'as-if');
      writeFileSync(file, `${lines.join('\n')}\n`);
      as.push('-c', `core.excludesFile=${file}`);
    }
    const out: string[] = [];
    // Some at a time, so the answer is never cut.
    for (let at = 0; at < paths.length; at += 500) {
      const some = paths.slice(at, at + 500);
      const r = await this.run([...as, 'check-ignore', '-z', '--stdin'], `${some.join('\0')}\0`);
      const ignored = new Set(r.code === 1 ? [] : this.checked(r, 'check-ignore').split('\0'));
      out.push(...some.filter((path) => !ignored.has(path)));
    }
    return out;
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  private async committedId(path: string): Promise<string | undefined> {
    if ((await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) return undefined;
    // <mode> <type> <id>
    return (await this.must(['ls-tree', '-z', 'HEAD', '--', path])).split(/[ \t]/)[2];
  }

  private run(args: string[], input?: string): Promise<RunResult> {
    return runProcess('git', [...hardenedGitArgs(this.git.ensureNoHooksDir()), '--no-pager', '-C', this.folder, ...args], {
      cwd: this.dir,
      timeoutMs: 60_000,
      env: { ...this.git.env(), ...NO_FETCH_ENV },
      ...(input === undefined ? {} : { input }),
    });
  }

  private async must(args: string[]): Promise<string> {
    return this.checked(await this.run(args), args.find((a) => !a.startsWith('--')) ?? '');
  }

  private checked(r: RunResult, what: string): string {
    if (r.code !== 0 || r.truncated) throw new JobGitError(`git ${what} failed${r.timedOut ? ' (timed out)' : ''}: ${r.stderr.trim()}`);
    return r.stdout;
  }
}
