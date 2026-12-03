import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSavingsIndex, countMcpSavings } from '../src/mcp-savings.ts';
import { BASH_INLINE_CHARS, parseSearchCalls, runSearchCli } from '../src/mcp/cli-search.ts';
import { edit } from '../src/mcp/edit.ts';
import { CLI_OUTPUT_BUDGET, search } from '../src/mcp/search.ts';
import { Session } from '../src/mcp/session.ts';
import { SessionLog, cliSessionStore, serverSessionStore, sessionLogPath } from '../src/session-share.ts';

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
