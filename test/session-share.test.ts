import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSavingsIndex, countMcpSavings } from '../src/mcp-savings.ts';
import { BASH_INLINE_CHARS, parseSearchCalls, runSearchCli } from '../src/mcp/cli-search.ts';
import { edit } from '../src/mcp/edit.ts';
import { CLI_OUTPUT_BUDGET, search } from '../src/mcp/search.ts';
import { Session } from '../src/mcp/session.ts';
import { SessionLog, cliSessionStore, codexSessionDir, removeCodexSessionDir, serverSessionStore, sessionLogPath } from '../src/session-share.ts';

const deadPid = (): number => spawnSync('true').pid!;

test('two sessions on one log see each other: seen hashes in order, returned views', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-share-'));
  const path = sessionLogPath(dir, '42');
  const a = new Session(new SessionLog(path));
  const b = new Session(new SessionLog(path));
  a.markSeen('/r/x.ts', 'h1');
  assert.equal(b.seenHash('/r/x.ts'), 'h1');
  b.markSeen('/r/x.ts', 'h2');
  a.markSeen('/r/y.ts', 'h3');
  assert.equal(a.seenHash('/r/x.ts'), 'h2', 'the latest event wins, own events replayed in log order');
  assert.equal(a.returnedBefore('/r/x.ts#1-9@h2'), false);
  assert.equal(b.returnedBefore('/r/x.ts#1-9@h2'), true);
  assert.equal(new Session().seenHash('/r/x.ts'), undefined, 'without a store the state is the process own');
  assert.throws(() => sessionLogPath(dir, '../x'), /invalid session key/);
});

test('a reader skips a partial last line and damaged lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-share-'));
  const path = sessionLogPath(dir, '7');
  const log = new SessionLog(path);
  writeFileSync(path, 'not json\n{"seen":"/a","hash":"h1"}\n{"seen":"/b","ha');
  assert.deepEqual(log.read(), [{ seen: '/a', hash: 'h1' }]);
  appendFileSync(path, 'sh":"h2"}\n');
  assert.deepEqual(log.read(), [{ seen: '/b', hash: 'h2' }]);
  assert.deepEqual(log.read(), []);
  assert.deepEqual(new SessionLog(join(dir, 'missing', 'claude-1.jsonl')).read(), [], 'no file, no events');
});

test('the MCP server keeps what toonarrow search recorded before it started, and starts over a log owned by another server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-share-'));
  new Session(cliSessionStore(dir, '9')).markSeen('/a', 'h1');
  const server = new Session(serverSessionStore(dir, '9', 1000));
  assert.equal(server.seenHash('/a'), 'h1');
  assert.equal(new Session(serverSessionStore(dir, '9', 1000)).seenHash('/a'), 'h1', 'the same server reopening keeps the log');
  assert.equal(new Session(serverSessionStore(dir, '9', 2000)).seenHash('/a'), undefined, 'another server: an earlier Claude Code process with the same pid, or a restart');
  assert.match(readFileSync(sessionLogPath(dir, '9'), 'utf8'), /^\{"server":2000\}\n$/);
});

test('toonarrow search starts over a log whose MCP server is gone, and shares it while the server lives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-share-'));
  const path = sessionLogPath(dir, '5');
  writeFileSync(path, `{"server":${deadPid()}}\n{"seen":"/a","hash":"old"}\n{"returned":"/a#1-9@old"}\n`);
  const cli = new Session(cliSessionStore(dir, '5'));
  assert.equal(cli.seenHash('/a'), undefined);
  assert.equal(cli.returnedBefore('/a#1-9@old'), false, 'no stale [unchanged] stub');
  writeFileSync(path, `{"server":${process.pid}}\n{"seen":"/a","hash":"live"}\n`);
  assert.equal(new Session(cliSessionStore(dir, '5')).seenHash('/a'), 'live');
});

test('logs untouched for two days are pruned when an MCP server starts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-share-'));
  const old = sessionLogPath(dir, '1');
  writeFileSync(old, '{"seen":"/a","hash":"h"}\n');
  const then = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(old, then, then);
  writeFileSync(sessionLogPath(dir, '2'), '');
  serverSessionStore(dir, '3', 1);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(sessionLogPath(dir, '2')), true);
});

test('toonarrow search prints the MCP Search output and shares the read with the MCP server: Edit accepts it, Search stubs it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-cli-'));
  const shareDir = join(root, 'share');
  const savingsDir = join(root, 'saved');
  writeFileSync(join(root, 'a.ts'), 'const a = 1;\nconst b = 2;\n');
  const server = new Session(serverSessionStore(shareDir, '77'));
  const o = { cwd: '/', shareDir, savingsDir };
  const call = JSON.stringify({ patterns: ['a.ts'], path: root });
  const out = await runSearchCli(['--session', '77', call], o);
  assert.deepEqual(out, { text: await search({ patterns: ['a.ts'] }, new Session(), root), code: 0 });
  const edited = await edit([{ file_path: 'a.ts', old_string: 'const b = 2;', new_string: 'const b = 3;' }], server, root);
  assert.equal(edited.isError, false, edited.text);
  await runSearchCli(['--session', '77', JSON.stringify({ patterns: ['a.ts#1-1'], path: root })], o);
  const stub = await search({ patterns: ['a.ts#1-1'] }, server, root);
  assert.match(stub, /\[unchanged since your last read\]/, 'a view shown through Bash is not shown again');
  // The stub is shorter than the read: recorded under the text Claude Code returns, found by the proxy in Bash results.
  const again = await runSearchCli(['--session', '77', JSON.stringify({ patterns: ['a.ts#1-1'], path: root })], o);
  assert.match(again.text, /\[unchanged/);
  const body = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'sed -n 1p a.ts' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: again.text }] }] };
  assert.equal(countMcpSavings(body, 'anthropic-messages', new McpSavingsIndex(savingsDir))?.blocks, 1);
});

test('toonarrow search: several calls, errors, usage, stateless without --session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-cli-'));
  writeFileSync(join(root, 'a.ts'), 'x\n');
  writeFileSync(join(root, "it's.md"), 'y\n');
  const o = { cwd: root, shareDir: join(root, 'share'), savingsDir: join(root, 'saved') };
  const two = await runSearchCli([JSON.stringify([{ patterns: ['a.ts'] }, { patterns: ["it's.md"] }])], o);
  assert.equal(two.text, `${await search({ patterns: ['a.ts'] }, new Session(), root)}\n\n${await search({ patterns: ["it's.md"] }, new Session(), root)}`);
  assert.equal((await runSearchCli([JSON.stringify({ patterns: ['a.ts'] })], o)).text, (await runSearchCli([JSON.stringify({ patterns: ['a.ts'] })], o)).text, 'no session: no stubs');
  assert.equal(existsSync(o.shareDir), false);
  const bad = await runSearchCli([JSON.stringify({ patterns: ['a.ts'], contentRegex: '(' })], o);
  assert.equal(bad.code, 1);
  assert.match(bad.text, /^error: invalid contentRegex/);
  assert.equal((await runSearchCli(['{"patterns":3}'], o)).code, 1);
  assert.equal((await runSearchCli(['not json'], o)).code, 1);
  assert.equal((await runSearchCli([], o)).code, 2);
  assert.equal((await runSearchCli(['--session', 'x/../1', '{}'], o)).code, 2);
  assert.deepEqual(parseSearchCalls('{"patterns":"[\\"a\\",\\"b\\"]","context":2,"mode":"content"}'), [{ patterns: ['a', 'b'], context: 2, mode: 'content' }]);
  assert.throws(() => parseSearchCalls('{"patterns":["a"],"context":99}'), /context/);
});

test('a toonarrow search run stays within the CLI budget across its calls; only the lines shown count as returned, the cut file counts for Edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-cli-'));
  const shareDir = join(root, 'share');
  writeFileSync(join(root, 'big.ts'), Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'x'.repeat(100)}`).join('\n'));
  writeFileSync(join(root, 'small.ts'), 'const s = 1;\n');
  const o = { cwd: root, shareDir, savingsDir: join(root, 'saved') };
  const run = JSON.stringify([{ patterns: ['big.ts'] }, { patterns: ['small.ts'] }]);
  const out = await runSearchCli(['--session', '8', run], o);
  assert.ok(CLI_OUTPUT_BUDGET < BASH_INLINE_CHARS && out.text.length <= CLI_OUTPUT_BUDGET, `${out.text.length}`);
  const m = /\n\[lines (\d+)-400 not shown: output budget; read "big\.ts#\1-400"\]\n\n/.exec(out.text);
  assert.ok(m, out.text.slice(-300));
  const next = Number(m[1]);
  assert.ok(out.text.includes(`\n${next - 1}\tline ${next - 1} `) && !out.text.includes(`\n${next}\tline ${next} `));
  assert.ok(out.text.endsWith('\n\nsmall.ts (1 lines, 13B):\n1\tconst s = 1;'), 'a later call keeps room of its own');
  assert.equal((await runSearchCli([run], o)).text, (await runSearchCli([run], o)).text, 'same input and files, same bytes');
  const server = new Session(new SessionLog(sessionLogPath(shareDir, '8')));
  assert.equal(await search({ patterns: [`big.ts#1-${next - 1}`] }, server, root), `big.ts#1-${next - 1}: [unchanged since your last read]`);
  assert.match(await search({ patterns: [`big.ts#${next}-400`] }, server, root), new RegExp(`\\n${next}\\tline ${next} `), 'the rest is served');
  assert.ok(server.seenHash(join(root, 'big.ts')));
});

test('codex session directory: private, named after the launcher, stale ones of dead launchers pruned', () => {
  const base = mkdtempSync(join(tmpdir(), 'toonarrow-tmp-'));
  const dead = deadPid();
  mkdirSync(join(base, `toonarrow-session-${dead}-AbC123`));
  writeFileSync(join(base, `toonarrow-session-${dead}-AbC123`, 'claude-1.jsonl'), '{}\n');
  mkdirSync(join(base, `toonarrow-session-${process.pid}-xYz789`));
  mkdirSync(join(base, `toonarrow-session-${dead}-other`));
  const dir = codexSessionDir('4242', base)!;
  assert.match(dir, new RegExp(`/toonarrow-session-4242-[A-Za-z0-9]{6}$`));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.notEqual(codexSessionDir('4242', base), dir, 'a new directory per run: no state from an earlier launcher with the same pid');
  const left = readdirSync(base);
  assert.ok(!left.includes(`toonarrow-session-${dead}-AbC123`), 'launcher gone: deleted');
  assert.ok(left.includes(`toonarrow-session-${process.pid}-xYz789`), 'launcher alive: kept');
  assert.ok(left.includes(`toonarrow-session-${dead}-other`), 'not a session directory name: kept');
  assert.throws(() => codexSessionDir('../x', base), /invalid session key/);
  assert.equal(codexSessionDir('1', join(base, 'missing')), undefined);
  removeCodexSessionDir(dir);
  assert.equal(existsSync(dir), false);
  removeCodexSessionDir(join(base, `toonarrow-session-${dead}-other`));
  assert.equal(existsSync(join(base, `toonarrow-session-${dead}-other`)), true, 'only directories made by codexSessionDir');
});

test('toonarrow search --share-dir: the log of the session directory, shared both ways with the MCP server there', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-cli-'));
  const home = join(root, 'home-share');
  const dir = codexSessionDir('91', root)!;
  writeFileSync(join(root, 'a.ts'), 'const a = 1;\n');
  const server = new Session(serverSessionStore(dir, '91'));
  const o = { cwd: '/', shareDir: home, savingsDir: join(root, 'saved') };
  const call = JSON.stringify({ patterns: ['a.ts'], path: root });
  const first = await runSearchCli(['--session', '91', '--share-dir', dir, call], o);
  assert.equal(first.code, 0);
  assert.equal(existsSync(home), false, 'the default directory is not used');
  const edited = await edit([{ file_path: join(root, 'a.ts'), old_string: 'const a = 1;', new_string: 'const a = 2;' }], server, root);
  assert.equal(edited.isError, false, 'a shell read counts as read for Edit');
  const again = await runSearchCli(['--session', '91', '--share-dir', dir, call], o);
  assert.doesNotMatch(again.text, /\[unchanged/, 'the file changed');
  const third = await runSearchCli(['--session', '91', '--share-dir', dir, call], o);
  assert.match(third.text, /\[unchanged since your last read\]/, 'second shell read of the same view: stub');
  assert.match(await search({ patterns: ['a.ts'] }, server, root), /\[unchanged since your last read\]/, 'and the MCP server sees it');
  assert.equal((await runSearchCli(['--session', '91', '--share-dir', 'rel', call], o)).code, 2);
  assert.equal((await runSearchCli(['--session', '91', '--share-dir'], o)).code, 2);
  assert.equal((await runSearchCli(['--share-dir', dir, call], o)).code, 2, '--share-dir only after --session');
});
