import { readCommand } from '@otherbench/core/domain/codex-commands.js';

/** `foreach ($f in 'a', 'b')`: the one place for text or variables by themselves. Elsewhere another shell could take them for an option or a program. */
const VALUES = /(?:\u0001\d+\u0001|\u0002)(?:[ \t]*,[ \t]*(?:\u0001\d+\u0001|\u0002))*/.source;
const LIST = new RegExp(`\\bforeach\\s*\\(\\s*\\u0002\\s+in[ \\t]*(?:@\\([ \\t]*${VALUES}[ \\t]*\\)|${VALUES})[ \\t]*\\)`, 'gi');
/** What a block, a bracket or a separator begins anew: what stands on either side is judged by itself. */
const BETWEEN = /\b(?:if|elseif)\s*\(|\bforeach\s*\(\s*\u0002\s+in\b|\b(?:else|ForEach-Object)\s*(?=\{)|&&|@?\(|[;|(){}\r\n]/i;
const MAX_LENGTH = 4_000;

/**
 * Whether all a command does is look: each command in it, those in `if`, `foreach` and pipes too, is one `readCommand`
 * knows, and nothing goes to a file. It holds in cmd and bash as well, as the model picks the shell. The caller judges
 * where it looks. A wrong no costs a card.
 */
export function onlyLooks(command: string): boolean {
  // cmd and PowerShell read these in ways of their own.
  if (command.length > MAX_LENGTH || /[%^`\u0001\u0002]/.test(command)) return false;
  const strings: string[] = [];
  const text = command
    .replace(/'[^']*'|"[^"]*"/g, (all) => `\u0001${strings.push(all) - 1}\u0001`)
    .replace(/[12*]?>[ \t]*\$null(?=[\s;|)}]|$)|2>&1/g, ' ')
    // Any other member could be a method, and `$f.Delete()` one that deletes.
    .replace(/\$\w+(?:\.FullName)?(?=[\s;,|)}]|$)/gi, '\u0002');
  // One of the shells could end the text there, and run the rest.
  if (strings.some((one) => /[;&|<>$\r\n]/.test(one))) return false;
  const rest = text.replace(LIST, ';');
  // cmd could hand these what is in the list.
  if (rest !== text && /\b(?:git|rg)\b/i.test(text)) return false;
  return rest.split(BETWEEN).every((part) => {
    const one = part.trim();
    if (one === '') return true;
    // As a list, which PowerShell's own commands take but `readCommand` lets no program have: a variable could hold `--pre=x`.
    const whole = one.replaceAll('\u0002', 'x,x').replace(/\u0001(\d+)\u0001/g, (_, i: string) => strings[Number(i)] ?? '');
    return readCommand(whole, 'powershell') !== null;
  });
}
