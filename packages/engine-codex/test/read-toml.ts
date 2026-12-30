export type Toml = string | number | boolean | Toml[] | { [key: string]: Toml };

/** Reads `-c key=value` settings as Codex does: a dotted name up to the first `=`, then one TOML value. Only what startConfig writes. */
export function readToml(config: readonly string[]): Record<string, Toml> {
  const out: Record<string, Toml> = {};
  for (const entry of config) {
    const at = entry.indexOf('=');
    const names = entry.slice(0, at).split('.');
    const last = names.pop()!;
    let table = out;
    for (const name of names) table = (table[name] ??= {}) as Record<string, Toml>;
    if (last in table) throw new Error(`${entry.slice(0, at)} is set twice`);
    table[last] = value(entry.slice(at + 1));
  }
  return out;
}

function value(text: string): Toml {
  let at = 0;
  const take = (token: string): boolean => {
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const need = (token: string): void => {
    if (!take(token)) throw new Error(`expected ${token} at ${at} in ${text}`);
  };
  const string = (): string => {
    const found = /^"((?:[^"\\\u0000-\u0008\u000a-\u001f\u007f]|\\(?:[btnfr"\\]|u[0-9A-Fa-f]{4}))*)"/.exec(text.slice(at));
    if (!found) throw new Error(`not a TOML string at ${at} in ${text}`);
    at += found[0].length;
    return JSON.parse(found[0].replaceAll('\t', '\\t')) as string;
  };
  const read = (): Toml => {
    if (text[at] === '"') return string();
    if (take('[')) {
      const list: Toml[] = [];
      while (!take(']')) {
        if (list.length > 0) need(',');
        list.push(read());
      }
      return list;
    }
    if (take('{')) {
      const table: Record<string, Toml> = {};
      while (!take('}')) {
        if (Object.keys(table).length > 0) need(',');
        const key = string();
        if (key in table) throw new Error(`${key} is set twice`);
        need('=');
        table[key] = read();
      }
      return table;
    }
    const found = /^(true|false|\d+)/.exec(text.slice(at));
    if (!found) throw new Error(`not TOML at ${at} in ${text}`);
    at += found[0].length;
    return found[0] === 'true' ? true : found[0] === 'false' ? false : Number(found[0]);
  };
  const result = read();
  if (at !== text.length) throw new Error(`more after the value in ${text}`);
  return result;
}
