import { describe, expect, it } from 'vitest';
import { isReadOnlyCommand, namesSecretFile, readCommand } from '../src/domain/codex-commands.js';

const reads = (command: string): boolean => isReadOnlyCommand(command, 'powershell');

describe('isReadOnlyCommand in PowerShell', () => {
  it.each([
    'rg foo src',
    'rg -n -i "foo bar" src',
    "rg -n 'foo$' -g 'index*.ts' packages/core",
    "rg foo -g '!*.test.ts' -T md",
    'rg --files -g "!dist"',
    'rg foo -g "*.ts"',
    'rg --glob "*.mp4" foo src',
    'rg -t ts foo',
    'rg --type rust foo src',
    "rg -e 'foo' src",
    'Get-Content 0x10',
    'Get-Content a1,b2.txt',
    'Get-Content a.txt',
    'get-content -LiteralPath src/a.txt -TotalCount 40',
    'Get-Content -Path "My Docs/a.txt" -Raw',
    'Get-Content C:\\ws\\a.txt',
    'Get-Content .\\src\\a.txt',
    'cat ".\\src\\a.txt"',
    'rg foo ".\\src"',
    'Get-ChildItem | Select-Object -First 5',
    'Get-ChildItem -Recurse -Filter *.ts src | Select-Object Name, Length | Format-Table -AutoSize',
    'Get-ChildItem src\\*.ts',
    'Get-Content a.txt | Select-String -Pattern "x y" -Context 2,3',
    'Get-Content a.txt | Measure-Object -Line',
    "Get-Content -LiteralPath 'app/[slug]/page.tsx'",
    'git status',
    'git --no-pager status --short',
    'git status -s -b --porcelain --branch',
    'git diff --stat',
    'git diff --name-only --staged',
    'git diff --name-status',
    'git diff --cached --name-status --stat',
    'git diff --cached --stat',
    'git log',
    'git log -n 3 --name-only',
    'git log --stat -20',
    'git branch',
    'git branch -a -vv',
    'git rev-parse HEAD',
    'git rev-parse --abbrev-ref HEAD',
    'git rev-parse --show-toplevel',
    'git log --oneline -5',
    "rg '^import .* from' src",
    'rg "^foo" src',
    'git branch --show-current',
    'git status\nGet-Content a.txt',
    'git status; git diff --stat',
    'git status; git status; git log -3',
    'Get-Content a.txt; Get-Content b.txt',
  ])('is one: %s', (command) => expect(reads(command)).toBe(true));

  it.each([
    // The plan's list.
    'rg --pre x foo',
    'rg --pre=x foo',
    'git diff --output=x',
    'git -c core.pager=x log',
    'Get-Content a; Remove-Item b',
    'Get-Content (Remove-Item b)',
    'cat a > b',
    '$x',
    '& foo',
    'Get-Content `a',
    'Get-Content a\nRemove-Item b',
    '',
    '  \n ',
    // Chained and hidden.
    'git status && Remove-Item b',
    'git status | Remove-Item b',
    'git status || git diff',
    'git status &',
    'Get-Content a 2>$null',
    'Get-Content a # note',
    'Get-Content "$(Remove-Item b)"',
    'Get-Content "$env:USERPROFILE/x"',
    'Get-Content $HOME/x',
    'Get-Content @(1)',
    'Get-Content @x',
    'Get-Content "a',
    "Get-Content 'a",
    // Script blocks, and parameters that set things.
    'Get-ChildItem | Where-Object { Remove-Item b }',
    'Get-ChildItem | ForEach-Object { $_ }',
    'Get-ChildItem | % Delete',
    'Get-ChildItem | ? Name',
    'Get-ChildItem | Select-Object @{n="x";e={Remove-Item b}}',
    'Get-ChildItem | Select-Object {Remove-Item b}',
    'Get-ChildItem -OutVariable x',
    'Get-ChildItem -OutVariable:x',
    'Get-ChildItem -ov x',
    'Get-ChildItem -PipelineVariable x',
    'Get-ChildItem -Rec',
    'Get-Content a -Stream x',
    'Get-Content a -Wait',
    'Get-Content -Path:a',
    'Get-Content -Pa"th" a',
    'Get-Content a b',
    'Get-Content -Path',
    // Files a pipe hands on could be any.
    'Get-ChildItem -Recurse | Get-Content',
    'Get-ChildItem -Recurse | Select-String foo',
    'Write-Output C:/x | Get-Content',
    'Write-Output C:/x | Get-Item',
    'Get-Location | Get-ChildItem',
    'Get-ChildItem | Select-Object -First 5 | Select-String foo',
    // Other programs, or these by another name.
    'echo hi',
    'type a',
    'sort a',
    'sls deploy',
    'sls foo a.txt',
    'gci write a.txt',
    'gci',
    'gc a.txt',
    'gi a.txt',
    'dir',
    'where rg',
    'Get-ChildItem | select Name',
    'Get-ChildItem | measure',
    'Get-ChildItem | ft Name',
    'Get-ChildItem | fl',
    'select x',
    'sort /O b a',
    'tee x',
    'Set-Location ..',
    './rg foo',
    'C:/tools/rg.exe foo',
    '"git" status',
    'Microsoft.PowerShell.Management\\Get-Content a',
    'Get-Contenṫ a',
    // ripgrep.
    'rg --hostname-bin x foo',
    'rg -z foo',
    'rg -L foo',
    'rg --follow foo',
    'rg -f list',
    'rg',
    'rg foo *',
    'rg -nz foo',
    'rg --% foo',
    // git.
    'git',
    'git diff --ext-diff',
    'git diff --textconv',
    'git diff --no-index a b',
    'git log --show-signature',
    "git log --format='%G?'",
    'git --exec-path=x status',
    'git -C .. status',
    'git --git-dir=x status',
    'git --paginate log',
    'git grep -O foo',
    'git grep --open-files-in-pager=x foo',
    'git branch new',
    'git branch -D old',
    'git tag v1',
    'git remote add x y',
    'git remote update',
    'git fetch',
    'git st',
    'git constructor',
    'git stash',
    'git diff HEAD@{1}',
    'git diff -o x',
    // Places a path may not lead.
    'Get-Content Env:X',
    'Get-ChildItem Env:',
    'Get-ChildItem HKCU:',
    'Get-ChildItem HKCU:\\Software',
    'Get-Content Registry::HKCU',
    'Get-Content \\\\server\\share\\a',
    'Get-Content //server/share/a',
    "Get-Content '\\\\server\\share\\a'",
    'Get-Content FileSystem::\\\\server\\a',
    'Get-Content /etc/passwd',
    'Get-Content ~/x',
    'Get-Content a.txt:hidden',
    'Get-Content C:a.txt',
    'git diff C:a D:b',
    'git diff D:secret.txt x',
    'git log ^main',
    'Get-Content a,Env:X',
    'Get-Content 0x10,a.txt',
    'Get-Content a.txt, 0x10',
    'Get-Content -LiteralPath a.txt,1e3',
    'Get-Content 1kb,a.txt',
    'Get-Content .5,a.txt',
    'Get-Content +2,a.txt',
    'Select-String foo 010,a.txt',
    'cat a.txt,0x10',
    'Get-Content a, //server/x',
    'Get-Content src/*.ts',
    'Get-ChildItem */x',
    'rg foo //server/share',
    'rg foo Env:x',
    'git diff //server/a //server/b',
    'git diff -- :/x',
    'Get-ChildItem -Filter ../../*',
  ])('is not one: %j', (command) => expect(reads(command)).toBe(false));

  it.each([
    // Codex can be told to use cmd or bash instead, and doesn't say so.
    ['cmd runs what follows a | in quotes', 'rg "a|del x" src'],
    ['cmd runs what follows a & in single quotes', "Get-Content 'a & del x'"],
    ['cmd writes a file at > in quotes', 'rg "Promise<void>" src'],
    ['cmd splits single quotes at spaces, into an option', "rg 'a --pre=evil.cmd b' src"],
    ['cmd splits single quotes at spaces, into a path', "rg 'a C:/Users/me/.ssh/id b' src"],
    ['cmd splits single quotes at spaces, into another machine', "rg 'a //server/x b' src"],
    ['cmd splits single quotes at spaces, into a folder above', "rg 'a .. b' src"],
    ['the same for a one-word name that may be a program', "cat 'a //server/x b'"],
    ["cmd's quotes end early at one inside single quotes", "git log | Select-String '\"' | Select-String 'a --output=x b'"],
    ['cmd puts in a variable', 'rg "%PATH%" src'],
    ['cmd escapes the quote', 'git log ^"a b" | cat'],
    ['cmd drops a caret, leaving an option', 'rg ^--pre=x foo'],
    ['cmd drops a caret, leaving an option in double quotes', 'rg "^--pre=x" foo'],
    ['cmd drops two carets, leaving an option', 'rg ^^--pre=x foo'],
    ['cmd drops a caret, leaving an option in single quotes', "rg 'a ^--pre=x' src"],
    ['cmd drops a caret, leaving a git option', 'git log ^--output=x'],
    ['cmd drops a caret, leaving a path to another machine', "rg 'a /^/server/x' src"],
    ['cmd drops a caret, leaving a drive', 'git diff C^:a D^:b'],
    ['cmd drops a caret, leaving nothing', 'rg "^" src'],
    ['bash runs $() between quotes that a backslash shifts', 'rg "a\\" \'$(rm x)\' "b\\"'],
    ['bash drops a backslash, leaving an option', 'rg \\--pre=x foo'],
    ['bash drops a backslash, leaving an option inside', 'rg -\\-pre=x foo'],
  ])('is not one where %s', (_why, command) => expect(reads(command)).toBe(false));

  it.each([
    // PowerShell ends the argument at the quote; the last four are a list, whose comma it takes away.
    'rg "SECRET"--pre=node scripts/x.js',
    "rg 'SECRET'--pre=node scripts/x.js",
    'rg a"b" src',
    'git log "HEAD"--output=pwn.txt',
    'git diff "HEAD"--output=x',
    'git diff "HEAD""--output=x"',
    "git log -n 3 --format='%h %s'",
    'Select-String "SECRET"../out/secret.txt',
    'Select-String "SECRET"C:/Users/x/secret.txt',
    'Get-Content "a""b"',
    'git log HEAD,"x"--output=x',
    'git log --grep=a,"b"--output=x',
    'git log HEAD ,--output=x',
    'git log HEAD, x',
    'rg a,--pre=x src',
  ])('is not one with a word Windows PowerShell splits: %s', (command) => expect(reads(command)).toBe(false));

  it.each(['cat .\\./out/secret.txt', 'cat .\\./.\\./.\\./.ssh/id_rsa', 'cat .\\env', 'cat .e\\nv', 'cat src\\a.txt', 'rg SECRET .e\\nv', 'git grep SECRET -- .e\\nv', 'rg foo\\.bar src', 'ls src\\x', 'gc .\\a', 'git show HEAD:src\\a'])(
    'is not one with a backslash bash would drop: %s',
    (command) => expect(reads(command)).toBe(false)
  );

  it.each([
    'git log -1 --format=format:evil%ProgramFiles:~10,1%--output=pwn2.txt',
    'git log --format=%PATH%',
    'git log --format=%h%s',
    'git log --format=%h,%s',
    'git log "--format=%h %s"',
    'git log --format=%h --pretty=%s',
    'git log --format=%h\ngit log --format=%s',
    'git log --format=%h; Get-Content a%b',
    'git log --format=evil%h',
    'git log --format=format:x',
    'git log --format=%x41',
    'git log --format=%',
    'git log --format=%G?',
    'git log --format=%+GG',
    'git log "--format=% G?"',
    'git log --format=%-GS',
    'git log --format=mine',
    'git log --grep=%h',
    'Get-Content %a%b',
  ])('is not one with text cmd could put a variable in, or a format not on the list: %s', (command) => expect(reads(command)).toBe(false));

  it.each([
    // To cmd one command: `cat a; rg ../out/x src` has cat read ../out/x.
    'cat a.txt; rg ../../secret src',
    'ls; git status',
    'rg foo; git log --follow',
    'rg foo src; rg bar src',
    'git log -5; git status',
    'git log HEAD; git status',
    'git status --short ; git log',
    'git status --short; git diff --stat',
    'rg -e --stats; git status',
    'git log -- --stat; git diff',
    'Get-Content a.txt; rg foo src',
    'rg foo src; Get-Content a.txt',
    'git log -5;',
    'git status; git log -5;',
    'git status; rg foo; git log',
    'git status -s; git log',
  ])('is not one where cmd would give a program the next command too: %s', (command) => expect(reads(command)).toBe(false));
  it.each(['rg "-n" ../out/secret.txt', "rg '-n' ../out/secret.txt src", 'rg -T md "--" x', 'cat "-n" a.txt', "cat 'x @list y'", "cat '@list'", "cat '{.,b}'", 'rg -T "a b" //server/x src', 'rg -T "a b" C:x src'])('is not one that cmd or its cat reads as other files: %s', (command) => expect(reads(command)).toBe(false));

  it.each(["rg SECRET 'link'", "rg --files 'link'", "rg -e x 'link'", "rg SECRET src 'link'", "cat 'a.txt'", "ls 'src'"])('is not one with a path in single quotes, which cmd leaves on: %s', (command) => expect(reads(command)).toBe(false));
  it('names what single quotes make of the words in them', () => {
    expect(readCommand("rg 'a b' src", 'powershell')).toMatchObject({ paths: ['src'], loose: ["'a", "b'", 'a b', 'a', 'b', 'src'] });
    expect(readCommand("rg -T \"a b\" 'x' src", 'powershell')?.loose).toContain("'x'");
  });
  it.each(['rg -e --files src', 'rg -e -x src', "rg -e '-x' src", 'rg -T -x foo', 'git log -S --stat', 'git log -n -5', 'git grep -e --cached x'])('is not one with a value that looks like an option: %s', (command) => expect(reads(command)).toBe(false));

  it.each([
    'rg --hidden foo',
    'rg --no-ignore foo',
    'rg --no-ignore-vcs foo',
    'rg -u foo',
    'rg -uu foo',
    'rg -. foo',
    'rg -n. foo',
    'rg --hidden --no-ignore SECRET -g ".en*"',
    'rg SECRET -g ".en*"',
    'rg SECRET --glob=.en*',
    'rg SECRET -g "*"',
    "rg SECRET -g '*.ts'",
    'rg SECRET -g *.ts',
    'rg SECRET -g "*.t?"',
    'rg SECRET -g "*.*"',
    'rg SECRET -g "*.d.ts"',
    'rg SECRET -g "*.{ts,env}"',
    'rg SECRET -g "**.ts"',
    'rg SECRET --glob=*.ts',
    'rg SECRET -t "a b"',
    'rg SECRET -t t^s',
    'rg SECRET -t',
    'rg -t --hidden SECRET',
    "rg SECRET --type-add 'ts:*'",
    'rg SECRET -g "src/*"',
    'rg SECRET -g "src/**"',
    'rg SECRET -g "**/x"',
    'rg SECRET -g "?env"',
    'rg SECRET -g "[.]env"',
    'rg SECRET -g "{a,.env}"',
    'rg SECRET --iglob ".E*"',
    'rg SECRET -g "!!.env"',
    'rg SECRET -g "/.e*"',
    'rg -tall SECRET',
    'rg --type=all SECRET',
    "git grep --untracked SECRET -- '.e*'",
    "git grep SECRET -- '.e*'",
    "git grep SECRET -- 'src/?env'",
    "git diff -- '*'",
    'git grep --untracked SECRET',
    'git grep SECRET -- .claude',
    'git grep SECRET HEAD:.claude',
    'git show HEAD:.claude/',
    'Select-String SECRET *',
    'Select-String SECRET .e*',
    'Get-Content .e*',
    'Get-ChildItem -Recurse -Force | Select-String SECRET',
    'Get-ChildItem -Recurse -Force | Get-Content',
  ])('is not one that could read a hidden file: %s', (command) => expect(reads(command)).toBe(false));

  it.each([
    ['a quote inside single quotes', 'rg \'x" --pre=evil "y\' src'],
    ['a backslash before the closing quote', "rg 'a b\\' --hidden 'c'"],
    ['an empty argument, which is dropped', "rg '' src"],
    ['an option with a dot, which is split', 'rg -g.x foo'],
  ])('is not one where Windows PowerShell passes on %s wrongly', (_why, command) => expect(reads(command)).toBe(false));

  it.each(['‘', '’', '“', '”', '–', '—', '\u00a0', '\u2028', '\u0000', '\u001b', '\u007f'])('refuses the odd character %j anywhere', (c) => {
    expect(reads(`rg "a${c}b" src`)).toBe(false);
    expect(reads(`rg a${c}b src`)).toBe(false);
  });
  it('takes letters of any alphabet', () => expect(reads('rg "größe" src')).toBe(true));
  it('refuses one too long to be worth reading, and one nested too deeply', () => {
    expect(reads(`rg ${'a'.repeat(5000)}`)).toBe(false);
    expect(reads(`${'('.repeat(100)}rg a${')'.repeat(100)}`)).toBe(false);
  });
});

describe('isReadOnlyCommand in a POSIX shell', () => {
  it.each(['cat a.txt', 'ls -la src', 'head -n5 a', 'rg foo src | head -5', 'git status', 'pwd'])('is one: %s', (c) => expect(isReadOnlyCommand(c, 'posix')).toBe(true));
  it.each(['cat a > b', 'cat *', 'cat ~/x', 'cat link/../x', 'cat a; rm b', 'sort -o x a', 'tail -f a', 'Get-Content a', 'cat <<EOF\nx\nEOF', 'f() { rm x; }', 'x=1 rg a'])('is not one: %j', (c) => expect(isReadOnlyCommand(c, 'posix')).toBe(false));
});

describe('readCommand', () => {
  const read = (command: string) => readCommand(command, 'powershell');
  it('names what is read', () => {
    expect(read('Get-Content a.txt\ncat src/b.txt')).toEqual({ programs: ['get-content', 'cat'], paths: ['a.txt', 'src/b.txt'], searches: [], loose: ['src/b.txt'], git: false });
    expect(read('rg foo src docs')).toMatchObject({ paths: ['src', 'docs'] });
    expect(read('rg -e foo src')).toMatchObject({ paths: ['src'] });
    expect(read('Get-Content a, b')).toMatchObject({ paths: ['a', 'b'] });
    expect(read("Get-Content 'a,b'")).toMatchObject({ paths: ['a', 'b', 'a,b'] });
    expect(read('Get-Content ../../x')).toMatchObject({ paths: ['../../x'] });
  });
  it('gives the folder itself when no path is named, and the folder of a pattern', () => {
    expect(read('rg foo')).toMatchObject({ paths: ['.'] });
    expect(read('Get-ChildItem -Recurse')).toMatchObject({ paths: ['.'] });
    expect(read('Get-ChildItem *.ts')).toMatchObject({ paths: ['.'] });
    expect(read('Get-ChildItem C:/ws/src/*.ts')).toMatchObject({ paths: ['C:/ws/src/'] });
  });
  it('says when it runs git', () => expect(read('git diff --stat')).toEqual({ programs: ['git'], paths: [], searches: [], loose: [], git: true }));
  it.each([
    // Commits, paths and what else git takes, whatever it would have done with them.
    'git diff',
    'git --no-pager diff',
    'git diff HEAD~1',
    'git diff HEAD',
    'git diff --staged',
    'git diff --cached',
    'git diff src',
    'git diff -- src/a.ts',
    'git diff --stat main..dev',
    'git diff --stat -- src',
    'git diff ../a C:/b',
    'git diff C^:/a C^:/b',
    'git diff a/.^./.^./b x',
    'git diff --all',
    'git diff --branches',
    'git diff --tags',
    'git diff --remotes',
    'git diff --stat --all',
    'git diff --merge-base',
    'git diff HEAD~1:a.txt..HEAD~1:b.txt',
    'git diff abc123..def456 -- a.txt',
    'git diff -p --stat',
    'git diff -U3 --stat',
    'git diff --stat=80',
    'git log HEAD',
    'git log main..dev',
    'git log -- a.txt',
    'git log -p',
    'git log -U1',
    'git log --patch',
    'git log --check',
    'git log --all',
    'git log --follow',
    'git log --format=%h',
    'git log --pretty=oneline',
    'git log --grep=x',
    'git log -S x',
    'git log -n x',
    'git log -n',
    'git log -n -5',
    'git log -n5',
    'git log -5x',
    'git log --one^line',
    'git log "--oneline"',
    "git log '-5'",
    'git log --oneline=x',
    'git show',
    'git show HEAD',
    'git show --stat abc123',
    'git show v1.0-3-gabc1234',
    'git show HEAD:src/a.ts',
    'git grep foo',
    'git grep foo HEAD~1',
    'git grep -- foo HEAD~1',
    'git grep --cached foo',
    'git grep foo -- src',
    'git blame a.txt',
    'git blame HEAD~1 -- a.txt',
    'git status src',
    'git status -u',
    'git status -sb',
    'git status --ignored',
    'git branch --list x',
    'git branch -d x',
    'git rev-parse HEAD~1',
    'git rev-parse HEAD:a',
    'git remote -v',
    'git tag',
    'git ls-files',
    'git --no-pager',
    'git --no-pager --no-pager log',
  ])('is null for all else of git: %s', (command) => expect(read(command)).toBeNull());
  it('names what is searched, and what cmd would take for words of their own', () => {
    expect(read('rg foo')).toMatchObject({ searches: ['.'], loose: [] });
    expect(read('rg "import x from" src; Get-Content "a b"')).toBeNull();
    expect(read('rg "import x from" src')).toMatchObject({ searches: ['src'], loose: ['import x from', 'import', 'x', 'from', 'src'] });
    expect(read('rg -T "a b" ../out src')).toMatchObject({ paths: ['src'], loose: ['a b', 'a', 'b', '../out', 'src'] });
  });
});

describe('namesSecretFile', () => {
  it.each(['Get-Content .env', 'cat ./.env.local', 'cat src\\.env', 'cat ".env"', 'cat .e"nv"', 'cat .e`nv', 'git show HEAD:.env', 'cat *.env', 'cat .env*', 'cat .ENV', 'rg x --glob=.env', 'cat .env::$DATA', 'gci .claude/certificates', 'gci .Claude\\certificates\\x', 'node -e "read(\'.env\')"'])('sees it in %s', (c) => expect(namesSecretFile(c)).toBe(true));
  it.each(['rg process.env src', 'rg "process\\.env\\.FOO"', 'node -e "import.meta.env.X"', 'cat .envrc', 'cat src/env.ts', 'cat foo.env', 'gci certificates', '$env:PATH', 'cat .env-notes'])('sees none in %s', (c) => expect(namesSecretFile(c)).toBe(false));
});
