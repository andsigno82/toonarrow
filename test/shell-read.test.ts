import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchCommand, shellExpands, shellQuote, shellRead } from '../src/shell-read.ts';

const search = (command: string, cwd?: string) => {
  const r = shellRead(command, cwd);
  return r && r.searches.length === 1 ? r.searches[0] : r?.searches;
};

test('cat, head and sed -n ranges become Search reads', () => {
  assert.deepEqual(search('cat src/a.ts b.md'), { patterns: ['src/a.ts', 'b.md'] });
  assert.deepEqual(search('head -n 40 src/a.ts'), { patterns: ['src/a.ts#1-40'] });
  assert.deepEqual(search('head -25 a.ts'), { patterns: ['a.ts#1-25'] });
  assert.deepEqual(search('head a.ts'), { patterns: ['a.ts#1-10'] });
  assert.deepEqual(search("sed -n '120,180p' src/a.ts"), { patterns: ['src/a.ts#120-180'] });
  assert.deepEqual(search('sed -n 7p a.ts'), { patterns: ['a.ts#7-7'] });
  assert.deepEqual(search("sed -n '260,$p' a.ts"), { patterns: ['a.ts#260'] });
  assert.deepEqual(shellRead("sed -n '1,5p' a.ts")?.kinds, ['sed -n']);
  assert.deepEqual(search('sed -n 1,80p a.md | cut -c1-200'), { patterns: ['a.md#1-80'] });
});

test('a chain made only of reads, setup steps and echo separators becomes several Search calls', () => {
  assert.deepEqual(search("cd /r && grep -n 'x' a.ts | head -5; echo ---; sed -n 1,9p b.ts"), [
    { patterns: ['a.ts'], contentRegex: 'x', path: '/r' },
    { patterns: ['b.ts#1-9'], path: '/r' },
  ]);
  assert.deepEqual(search('grep -n -e foo -e bar a.ts'), { patterns: ['a.ts'], contentRegex: '(?:foo)|(?:bar)' });
  assert.equal(shellRead('sed -n 1,9p a.ts; ls -la data'), undefined, 'one step that is not a Search read keeps the whole chain');
  assert.equal(shellRead('sed -n 1,9p a.ts 2>/dev/null || grep -rln x app'), undefined);
  assert.equal(shellRead('echo $(date); cat a.ts'), undefined);
});

test('grep and rg become Search regex calls with the options Search reproduces', () => {
  assert.deepEqual(search("grep -rn 'foo(' src"), { patterns: ['src/**/*'], contentRegex: 'foo\\(' });
  assert.deepEqual(search('grep -rnE "a|b" src/x.ts'), { patterns: ['src/x.ts'], contentRegex: 'a|b' });
  assert.deepEqual(search("grep -rn 'a\\|b' --include=*.ts src"), { patterns: ['src/**/*.ts'], contentRegex: 'a|b' });
  assert.deepEqual(search('grep -rniF a.b -C 3 lib'), { patterns: ['lib/**/*'], contentRegex: 'a\\.b', ignoreCase: true, context: 3 });
  assert.deepEqual(search('grep -rl TODO src'), { patterns: ['src/**/*'], contentRegex: 'TODO', mode: 'paths' });
  assert.deepEqual(search('rg -n useState'), { patterns: ['./**/*'], contentRegex: 'useState' });
  assert.deepEqual(search("grep -rw id src | head -20"), { patterns: ['src/**/*'], contentRegex: '\\b(?:id)\\b' });
});

test('find with -name, -type f and -maxdepth becomes a Search listing', () => {
  assert.deepEqual(search("find src -name '*.ts'"), { patterns: ['src/**/*.ts'], mode: 'paths' });
  assert.deepEqual(search("find . -maxdepth 1 -type f -name '*.md' -o -name '*.txt'"), { patterns: ['./*.md', './*.txt'], mode: 'paths' });
});

test('a leading cd and the shell working directory become the Search path', () => {
  assert.deepEqual(search('cd web && cat package.json', '/repo'), { patterns: ['package.json'], path: '/repo/web' });
  assert.deepEqual(search('cat a.ts', '/repo'), { patterns: ['a.ts'], path: '/repo' });
  assert.deepEqual(search('cd $R && cat a.ts', '/repo'), { patterns: ['a.ts'], path: '$R' });
  assert.deepEqual(search('cd $R && cd src && cat a.ts', '/repo'), { patterns: ['a.ts'], path: '$R/src' });
  assert.deepEqual(search('cd web && cat a.ts'), { patterns: ['a.ts'], path: 'web' });
  assert.deepEqual(search('R=/x/y; sed -n 1,9p $R/a.ts'), { patterns: ['$R/a.ts#1-9'] });
});

test('commands that write, transform or need options Search lacks keep running', () => {
  for (const c of [
    'cat a.ts | cat',
    'cat > out.txt',
    'cat a.ts > b.ts',
    'cat <<EOF > f\nx\nEOF',
    'grep -rn foo src | tee hits.txt',
    'grep -rn foo src | sed s/a/b/',
    'grep -o foo a.ts',
    'grep -v foo a.ts',
    'grep foo',
    "grep '[[:alpha:]]' a.ts",
    'sed -i s/a/b/ a.ts',
    "sed -n '/re/p' a.ts",
    "sed 's/a/b/' a.ts",
    'head -c 100 a.ts',
    'tail -n 20 a.ts',
    'cat /dev/null',
    'cat -',
    'find . -newer x',
    'find . -type d',
    "find . -name '*.ts' -exec rm {} +",
    "find . -not -name '*.ts'",
    'find . -maxdepth 2 -name x',
    'ls -la',
    'wc -l a.ts',
    'npm test',
    'git grep foo',
    'for f in *.ts; do cat $f; done',
    'cat a.ts && npm test',
    'cat $(ls *.ts)',
  ]) {
    assert.equal(shellRead(c), undefined, c);
  }
});

test('cat, head and sed on a glob read the files Search lists', () => {
  assert.deepEqual(search('cat src/*.ts'), { patterns: ['src/*.ts'], mode: 'content' });
  assert.deepEqual(search('head -n 5 docs/{a,b}.md'), { patterns: ['docs/{a,b}.md#1-5'], mode: 'content' });
  assert.deepEqual(search('sed -n 1,9p a?.ts'), { patterns: ['a?.ts#1-9'], mode: 'content' });
});

test('shellExpands: variables, substitutions and ~ outside single quotes', () => {
  for (const c of ['cat $F', 'cat "$HOME/a"', 'cat ~/a.md', 'cd ~ && cat a', 'grep -n x `ls`', 'sed -n 1,9p a=~/x']) assert.equal(shellExpands(c), true, c);
  for (const c of ["sed -n '260,$p' a.ts", "grep -n 'a$' x", 'cat a~b.ts', "grep -rn '~' src"]) assert.equal(shellExpands(c), false, c);
});

test('searchCommand: one shell word per argument for any path or regex, and never a read itself (idempotent hook)', () => {
  const calls = [{ patterns: ["it's a \\ \"b\" $x `y`.md"], contentRegex: "'(a|b)'\\s*$", path: '/r e/p' }];
  const cmd = searchCommand(calls, ['/n/node', '--flag'], "/c/it's/cli.ts", '123');
  assert.equal(cmd, searchCommand(calls, ['/n/node', '--flag'], "/c/it's/cli.ts", '123'), 'same bytes every time');
  assert.ok(cmd.endsWith(` ${shellQuote(JSON.stringify(calls[0]))}`), 'one call is passed as an object');
  assert.match(searchCommand([calls[0]!, { patterns: ['b'] }], ['n'], '/c'), /'\[\{/);
  assert.doesNotMatch(searchCommand([{ patterns: ['b'] }], ['n'], '/c'), /--session/);
  assert.equal(shellRead(cmd, '/r'), undefined);
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});
