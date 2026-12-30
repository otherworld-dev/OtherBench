const PROXY = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']);
/** This machine itself: Codex asks OtherBench for its tools there, with a token no proxy may see. */
const HERE = ['127.0.0.1', 'localhost'];

/**
 * What Codex gets of this machine's environment besides engine-codex's own short list: the proxy's settings, in either
 * letter case, and nothing else (a RIPGREP_CONFIG_PATH, say, can name a program that every search would run). Their
 * values can hold a password, so they are never logged.
 */
export function codexProxyEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const given = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '');
  const proxy = given.filter(([name]) => PROXY.has(name.toUpperCase()));
  if (proxy.length === 0) return {};
  const direct = given.filter(([name]) => name.toUpperCase() === 'NO_PROXY');
  const withHere = (list: string): string => {
    const hosts = list.split(',').map((host) => host.trim()).filter((host) => host !== '');
    return hosts.includes('*') ? '*' : [...hosts, ...HERE.filter((host) => !hosts.includes(host))].join(',');
  };
  return Object.fromEntries([...proxy, ...(direct.length > 0 ? direct : [['NO_PROXY', ''] as [string, string]]).map(([name, list]) => [name, withHere(list)])]);
}
