import type { GitCommit, GitFileChange, GitStatus } from '@otherbench/core/types/code.js';

/**
 * Parsers for the git output the Code tab reads (spec 2026-10-20-code-tab-design,
 * Goal 2). All of it is machine-readable output git promises to keep stable
 * (`--porcelain=v2 -z`, `--format`), never the human text, so a git upgrade or a
 * locale change cannot change what these see.
 */

/** XY from porcelain v2 uses '.' for unchanged; the UI shape uses ' '. */
const letter = (c: string | undefined): string => (!c || c === '.' ? ' ' : c);

/**
 * `git status --porcelain=v2 --branch -z`. Records are NUL-separated, so paths
 * with spaces or newlines arrive verbatim. A rename/copy record ("2 ...") is
 * followed by one extra NUL-separated record holding the original path.
 * Ignored entries ("!") are skipped.
 */
export function parseStatusV2(out: string): GitStatus {
  const status: GitStatus = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0, files: [] };
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const rec = records[i] ?? '';
    if (rec === '') continue;
    if (rec.startsWith('# ')) {
      const space = rec.indexOf(' ', 2);
      const key = space === -1 ? rec.slice(2) : rec.slice(2, space);
      const value = space === -1 ? '' : rec.slice(space + 1);
      if (key === 'branch.head') {
        if (value === '(detached)') status.detached = true;
        else status.branch = value;
      } else if (key === 'branch.upstream') {
        status.upstream = value;
      } else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          status.ahead = Number(m[1]);
          status.behind = Number(m[2]);
        }
      }
      continue;
    }
    const kind = rec[0];
    if (kind === '1') {
      // 1 XY sub mH mI mW hH hI path   (8 fields, then the path)
      const f = splitFields(rec, 8);
      if (f) status.files.push({ path: f.path, index: letter(f.head[1]?.[0]), worktree: letter(f.head[1]?.[1]) });
    } else if (kind === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path <NUL> origPath   (9 fields, then the path)
      const f = splitFields(rec, 9);
      const orig = records[++i];
      if (f) {
        const change: GitFileChange = { path: f.path, index: letter(f.head[1]?.[0]), worktree: letter(f.head[1]?.[1]) };
        if (orig) change.origPath = orig;
        status.files.push(change);
      }
    } else if (kind === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path   (10 fields, then the path)
      const f = splitFields(rec, 10);
      if (f) status.files.push({ path: f.path, index: letter(f.head[1]?.[0]), worktree: letter(f.head[1]?.[1]) });
    } else if (kind === '?') {
      status.files.push({ path: rec.slice(2), index: '?', worktree: '?' });
    }
    // '!' (ignored) and anything unknown: skipped.
  }
  return status;
}

/** Splits `n` space-separated leading fields off a record; the rest, spaces and all, is the path. */
function splitFields(rec: string, n: number): { head: string[]; path: string } | null {
  const head: string[] = [];
  let pos = 0;
  for (let k = 0; k < n; k++) {
    const sp = rec.indexOf(' ', pos);
    if (sp === -1) return null;
    head.push(rec.slice(pos, sp));
    pos = sp + 1;
  }
  return { head, path: rec.slice(pos) };
}

/** `git branch --format=%(HEAD)%00%(refname:short)`: one "*" or " ", a NUL, the name, per line. */
export function parseBranches(out: string): { name: string; current: boolean }[] {
  const branches: { name: string; current: boolean }[] = [];
  for (const line of out.split('\n')) {
    if (line === '') continue;
    const nul = line.indexOf('\0');
    if (nul === -1) continue;
    const name = line.slice(nul + 1);
    // A detached HEAD shows up as "(HEAD detached at ...)"; it is not a branch to switch to.
    if (name === '' || name.startsWith('(')) continue;
    branches.push({ name, current: line.slice(0, nul) === '*' });
  }
  return branches;
}

/** `git remote -v`: "name<TAB>url (fetch|push)". Only the fetch lines are kept. */
export function parseRemotes(out: string): { name: string; url: string }[] {
  return parseRemotesRaw(out).map((r) => ({ name: r.name, url: redactUrls(r.url) }));
}

/**
 * The same, with each URL exactly as the folder's config has it. Only for
 * recording an app's remotes, where `storableRemotes` takes any credential out
 * itself (redactUrls would also drop the `git@` an `ssh://` URL needs); never
 * for anything shown or logged.
 */
export function parseRemotesRaw(out: string): { name: string; url: string }[] {
  const remotes: { name: string; url: string }[] = [];
  for (const line of out.split('\n')) {
    const m = /^(\S+)\t(.*) \(fetch\)$/.exec(line.trimEnd());
    if (m) remotes.push({ name: m[1]!, url: m[2]! });
  }
  return remotes;
}

/** The format `parseLog` reads: fields split by NUL, records ended by 0x1e, so a subject can hold anything printable. */
export const LOG_FORMAT = '%H%x00%h%x00%an%x00%ct%x00%s%x1e';

/** `git log --format=LOG_FORMAT`. `unpushed` holds the full hashes on no remote. */
export function parseLog(out: string, unpushed: ReadonlySet<string>): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const f = rec.replace(/^\n+/, '').split('\0');
    if (f.length < 5 || !f[0]) continue;
    const at = Number(f[3]);
    commits.push({ sha: f[0], short: f[1] ?? '', author: f[2] ?? '', at: Number.isFinite(at) ? at : 0, subject: f[4] ?? '', unpushed: unpushed.has(f[0]) });
  }
  return commits;
}

/** `git log --numstat --format=`: lines added and removed, binary files ("-") left out. */
export function sumNumstat(out: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of out.split('\n')) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) {
      added += Number(m[1]);
      removed += Number(m[2]);
    }
  }
  return { added, removed };
}

/** Commit times (unix seconds, one per line) counted into `weeks` week-long buckets ending at `nowSec`, oldest first. */
export function weeklyCounts(out: string, nowSec: number, weeks: number): number[] {
  const counts = new Array<number>(weeks).fill(0);
  const week = 7 * 24 * 3600;
  for (const line of out.split('\n')) {
    const at = Number(line.trim());
    if (line.trim() === '' || !Number.isFinite(at)) continue;
    const back = Math.floor((nowSec - at) / week);
    if (back >= 0 && back < weeks) counts[weeks - 1 - back]! += 1;
  }
  return counts;
}

/**
 * Removes `user:password@` / `token@` from URL-form addresses (`scheme://...@host`),
 * in a remote's URL and in any text git printed (error messages, push/pull
 * output), so a credential embedded in a remote never reaches the UI or a log.
 * scp-style `git@host:path` has no `://`, carries no secret, and is left as is.
 */
export function redactUrls(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1');
}
