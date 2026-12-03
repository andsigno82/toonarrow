import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPENCODE_PLUGIN_DIR,
  type OpencodeRule,
  codexGuidanceOverrides,
  codexHookCommand,
  codexHookOverrides,
  codexHookTrustHash,
  codexPreToolUseHook,
  opencodeConfig,
  opencodeShellRewrite,
  opencodeShellVerdict,
} from '../src/launch.ts';
import plugin from '../src/opencode-plugin/index.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Homes without the off file, and one with it: the tests never depend on the state of the real ~/.toonarrow.
const onHome = mkdtempSync(join(tmpdir(), 'toonarrow-on-'));
const offHome = mkdtempSync(join(tmpdir(), 'toonarrow-off-'));
writeFileSync(join(offHome, 'off'), '');

function project(): { cwd: string; top: string } {
  const top = mkdtempSync(join(tmpdir(), 'toonarrow-hooks-'));
  const cwd = join(top, 'repo');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.ts'), 'const a = 1;\nconst b = 2;\n');
  writeFileSync(join(top, 'outside.txt'), 'secret\n');
  return { cwd, top };
}

/** A CODEX_HOME with no rules, so the user's real ~/.codex/rules never decide a test. */
const codexHome = mkdtempSync(join(tmpdir(), 'toonarrow-codex-home-'));
const codexEnv = { TOONARROW_HOME: onHome, CODEX_HOME: codexHome };
const codexEvent = (command: string, cwd: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, ...extra }, cwd, permission_mode: 'default' });

test('codex hook: file reads inside the working directory run as toonarrow search (allow + updatedInput)', async () => {
  const { cwd } = project();
  const out = JSON.parse(await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd, { workdir: 'x' }), '4242', codexEnv)).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'allow', 'Codex applies updatedInput only with allow');
  assert.equal(out.updatedInput.workdir, 'x', 'the other inputs are kept');
  assert.match(out.updatedInput.command, /'search' '--session' '4242' '\{"patterns":\["src\/a.ts"\]/);
  assert.equal(await codexPreToolUseHook(codexEvent(out.updatedInput.command, cwd), '4242', codexEnv), '', 'second pass: the rewritten command runs as it is');

  // What the rewritten command prints, and the state it shares under the launcher's key.
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-home-'));
  const r = spawnSync('zsh', ['-c', out.updatedInput.command], { cwd, env: { ...process.env, TOONARROW_HOME: home }, encoding: 'utf8' });
  if (!r.error) {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^src\/a.ts \(2 lines, \d+B\):\n1\tconst a = 1;\n2\tconst b = 2;\n$/);
    assert.deepEqual(readdirSync(join(home, 'mcp-sessions')), ['claude-4242.jsonl']);
  }
});

test('codex hook: everything else runs as typed', async () => {
  const { cwd, top } = project();
  const none = async (event: string, session = '4242', env: NodeJS.ProcessEnv = codexEnv) => assert.equal(await codexPreToolUseHook(event, session, env), '', event);
  await none(codexEvent('cat ../outside.txt', cwd), '4242');
  await none(codexEvent(`cat ${join(top, 'outside.txt')}`, cwd));
  await none(codexEvent('cat "$F"', cwd), '4242');
  await none(codexEvent('npm test', cwd));
  await none(codexEvent('cat src/a.ts | cat', cwd), '4242');
  await none(JSON.stringify({ tool_name: 'apply_patch', tool_input: { command: 'cat src/a.ts' }, cwd }));
  await none('not json');
  await none(codexEvent('cat src/a.ts', cwd), 'abc');
  await none(codexEvent('cat src/a.ts', cwd), '4242', { ...codexEnv, TOONARROW_HOME: offHome });
});

test('codex hook: stays out when Codex rules may prompt for or forbid a command', async () => {
  const { cwd } = project();
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-codex-rules-'));
  mkdirSync(join(home, 'rules'));
  const env = { TOONARROW_HOME: onHome, CODEX_HOME: home };
  writeFileSync(join(home, 'rules', 'default.rules'), 'prefix_rule(pattern=["cat", "vite.config.ts"], decision="allow")\nprefix_rule(pattern=["go", "test"])\n');
  assert.notEqual(await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd), '4242', env), '', 'allow rules only: the rewrite runs');
  writeFileSync(join(home, 'rules', 'default.rules'), 'prefix_rule(pattern=["cat"], decision = "forbidden")\n');
  assert.equal(await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd), '4242', env), '');
  writeFileSync(join(home, 'rules', 'default.rules'), '');
  mkdirSync(join(cwd, '.codex', 'rules'), { recursive: true });
  writeFileSync(join(cwd, '.codex', 'rules', 'p.rules'), "prefix_rule(pattern=['grep'], decision='prompt')\n");
  assert.equal(await codexPreToolUseHook(codexEvent('cat a.ts', join(cwd, 'src')), '4242', env), '', 'project rules from the working directory up');
});

test('codex trust hash: the value Codex 0.172 computed for a verified hook', () => {
  // Verified on codex-cli 0.172.0: with this trusted_hash under the session-flags key the hook ran; without it, it was skipped.
  assert.equal(
    codexHookTrustHash('/private/tmp/claude-501/s/098987268912/scratchpad/mc/hook.sh', '^Bash$', 10),
    'sha256:7315848c50627c68be74cad144ad40063c28ba097d4abf64794fbadff23d1f2a',
  );
});

test('codex overrides: the hook and its trust in the -c layer, MCP server keyed like the hook, same bytes every run', () => {
  const args = codexHookOverrides('4242');
  assert.deepEqual(args, codexHookOverrides('4242'));
  assert.equal(args.length, 4);
  assert.equal(args[0], '-c');
  const command = codexHookCommand('4242');
  assert.ok(args[1]!.startsWith('hooks.PreToolUse=[{matcher="^Bash$",hooks=[{type="command",command='));
  assert.ok(args[1]!.includes(JSON.stringify(command)) && args[1]!.endsWith(',timeout=30}]}]'));
  assert.equal(args[3], `hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0"={trusted_hash="${codexHookTrustHash(command)}"}}`);
  assert.match(command, /^\[ ! -f '[^']+cli\.(ts|js)' \] \|\| '.+' 'hook' 'codex' '4242'$/);
  const tools = codexGuidanceOverrides(true, false, {}, '4242');
  assert.match(tools.args[1]!, /,"mcp","--session","4242"\],env=\{TOONARROW_HOME=".+"\}\}$/, 'Codex drops TOONARROW_HOME from MCP servers: passed explicitly');
  assert.match(codexGuidanceOverrides(true, false, {}).args[1]!, /,"mcp"\],env=/, 'no key, no shared session');
});

test('codex hook with the session directory: the rewritten command shares the state there, second pass unchanged', async () => {
  const { cwd } = project();
  const share = mkdtempSync(join(tmpdir(), 'toonarrow-share-dir-'));
  const once = await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd), '4242', codexEnv, share);
  assert.equal(once, await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd), '4242', codexEnv, share), 'same bytes every time');
  const command = JSON.parse(once).hookSpecificOutput.updatedInput.command as string;
  assert.ok(command.includes(` 'search' '--session' '4242' '--share-dir' '${share}' '{"patterns":["src/a.ts"]`), command);
  assert.equal(await codexPreToolUseHook(codexEvent(command, cwd), '4242', codexEnv, share), '', 'second pass: the rewritten command runs as it is');
  assert.match(JSON.parse(await codexPreToolUseHook(codexEvent('cat src/a.ts', cwd), '4242', codexEnv, 'rel/dir')).hookSpecificOutput.updatedInput.command, /'--session' '4242' '\{/, 'a relative directory is ignored');
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-home-'));
  const r = spawnSync('zsh', ['-c', command], { cwd, env: { ...process.env, TOONARROW_HOME: home }, encoding: 'utf8' });
  if (!r.error) {
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(share), ['claude-4242.jsonl']);
    assert.equal(existsSync(join(home, 'mcp-sessions')), false, 'nothing under the home a sandboxed command cannot write');
  }
  const args = codexHookOverrides('4242', share);
  assert.deepEqual(args, codexHookOverrides('4242', share));
  assert.ok(codexHookCommand('4242', share).endsWith(` 'hook' 'codex' '4242' '${share}'`));
  assert.ok(args[3]!.includes(codexHookTrustHash(codexHookCommand('4242', share))), 'trusted under the command it runs');
  assert.ok(codexGuidanceOverrides(true, false, {}, '4242', share).args[1]!.includes(`,"mcp","--session","4242","--share-dir",${JSON.stringify(share)}],env=`));
});

test('codex hook through the cli: stdin event, JSON out', () => {
  const { cwd } = project();
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'hook', 'codex', '77'], {
    input: codexEvent('head -n 1 src/a.ts', cwd),
    env: { ...process.env, ...codexEnv },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.updatedInput.command, /'--session' '77' '\{"patterns":\["src\/a.ts#1-1"\]/);
  const share = mkdtempSync(join(tmpdir(), 'toonarrow-share-dir-'));
  const withDir = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'hook', 'codex', '77', share], {
    input: codexEvent('head -n 1 src/a.ts', cwd),
    env: { ...process.env, ...codexEnv },
    encoding: 'utf8',
  });
  assert.equal(withDir.status, 0, withDir.stderr);
  assert.ok(JSON.parse(withDir.stdout).hookSpecificOutput.updatedInput.command.includes(`'--session' '77' '--share-dir' '${share}' '{"patterns":["src/a.ts#1-1"]`));
});

// The rules OpenCode 2.4.2 reported for its default `build` agent with no user config (ctx.agent.get).
const DEFAULT_RULES: OpencodeRule[] = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'allow' },
  { action: 'browser', resource: '*', effect: 'deny' },
];

test('opencode verdict: last matching rule per resource, no match asks, any deny wins', () => {
  assert.equal(opencodeShellVerdict(DEFAULT_RULES, ['cat a.ts']), 'allow');
  assert.equal(opencodeShellVerdict([], ['cat a.ts']), 'ask');
  const rules = [...DEFAULT_RULES, { action: 'shell', resource: 'git status *', effect: 'deny' }];
  assert.equal(opencodeShellVerdict(rules, ['git status']), 'deny', 'a pattern ending in " *" also matches no arguments');
  assert.equal(opencodeShellVerdict(rules, ['git status --short']), 'deny');
  assert.equal(opencodeShellVerdict(rules, ['git statusx']), 'allow');
  assert.equal(opencodeShellVerdict([...rules, { action: 'shell', resource: 'git *', effect: 'allow' }], ['git status']), 'allow', 'the last match wins');
  assert.equal(opencodeShellVerdict([...DEFAULT_RULES, { action: 'sh?ll', resource: 'cat ?.ts', effect: 'ask' }], ['cat a.ts', 'ls']), 'ask');
});

test('opencode rewrite: only when OpenCode allows the original and the new command, for files inside the directory', async () => {
  const { cwd, top } = project();
  const call = (command: string, extra: { rules?: OpencodeRule[]; cwd?: string } = {}) =>
    opencodeShellRewrite({ command, cwd: extra.cwd ?? cwd, directory: cwd, rules: extra.rules ?? DEFAULT_RULES, session: '4242' }, { TOONARROW_HOME: onHome });
  const command = await call('cat src/a.ts');
  assert.match(command!, /'search' '--session' '4242' '\{"patterns":\["src\/a.ts"\]/);
  assert.equal(await call(command!), undefined, 'second pass: the rewritten command runs as it is');
  assert.match((await call('cat ../src/a.ts', { cwd: join(cwd, 'src') }))!, /'search'/, 'inside the directory from a workdir below it');

  assert.equal(await call('cat ../outside.txt'), undefined, 'outside: OpenCode keeps its external_directory check');
  assert.equal(await call(`grep -n secret ${join(top, 'outside.txt')}`), undefined);
  assert.equal(await call('cat src/a.ts', { rules: [...DEFAULT_RULES, { action: 'shell', resource: 'cat *', effect: 'deny' }] }), undefined, 'a deny on the original stays');
  assert.equal(await call('cd src && cat a.ts', { rules: [...DEFAULT_RULES, { action: 'shell', resource: 'cat *', effect: 'ask' }] }), undefined, 'judged per chain step too');
  assert.equal(await call('cat src/a.ts | head -1', { rules: [...DEFAULT_RULES, { action: 'shell', resource: 'head *', effect: 'ask' }] }), undefined, 'and per pipeline stage');
  assert.equal(await call('cat src/a.ts', { rules: [{ action: 'shell', resource: '*', effect: 'ask' }] }), undefined, 'a prompt is never skipped');
  // OpenCode 2.4.2 checks the raw text of each command, quotes and redirections included (verified with a probe plugin).
  assert.equal(await call('cat src/a.ts', { rules: [...DEFAULT_RULES, { action: 'shell', resource: `'${process.execPath}' *`, effect: 'ask' }] }), undefined, 'nor added');
  assert.equal(await call('cat src/a.ts', { rules: [] }), undefined);
  assert.equal(await call('cat "$F"'), undefined);
  assert.equal(await opencodeShellRewrite({ command: 'cat src/a.ts', cwd, directory: cwd, rules: DEFAULT_RULES, session: '4242' }, { TOONARROW_HOME: offHome }), undefined, 'inert while off');
  assert.equal(await opencodeShellRewrite({ command: 'cat src/a.ts', cwd, directory: cwd, rules: DEFAULT_RULES, session: 'x' }, { TOONARROW_HOME: onHome }), undefined);
});

test('opencode config: the plugin and the MCP server share the launcher key, only with --toonarrow-tools', () => {
  const c = opencodeConfig('http://127.0.0.1:1', undefined, true, undefined, '4242') as any;
  assert.deepEqual(c.mcp.servers.toonarrow.command.slice(-3), ['mcp', '--session', '4242']);
  assert.equal(c.plugins.length, 1);
  assert.equal(c.plugins[0].package, OPENCODE_PLUGIN_DIR);
  assert.deepEqual(c.plugins[0].options.node, [process.execPath, '--disable-warning=ExperimentalWarning']);
  assert.match(c.plugins[0].options.cli, /cli\.(ts|js)$/);
  assert.equal(c.plugins[0].options.session, '4242');
  assert.equal((opencodeConfig('http://127.0.0.1:1', undefined, false, undefined, '4242') as any).plugins, undefined);
  assert.equal((opencodeConfig('http://127.0.0.1:1', undefined, true) as any).plugins, undefined);
});

test('opencode plugin: replaces a shell read with what toonarrow answers, leaves the rest', async () => {
  const { cwd } = project();
  const prev = process.env.TOONARROW_HOME;
  process.env.TOONARROW_HOME = onHome; // inherited by `toonarrow hook opencode`
  try {
    let hook: ((e: any) => Promise<void>) | undefined;
    const seen: unknown[] = [];
    const ctx = {
      options: { node: [process.execPath, '--disable-warning=ExperimentalWarning'], cli: CLI, session: '4242' },
      location: { directory: cwd },
      agent: { get: async (i: unknown) => (seen.push(i), { data: { permissions: DEFAULT_RULES } }) },
      session: { get: async () => ({}) },
      tool: { hook: async (_name: string, cb: (e: any) => Promise<void>) => void (hook = cb) },
    };
    await plugin.setup(ctx);
    const event = (input: Record<string, unknown>, tool = 'shell') => ({ tool, sessionID: 's1', agent: 'build', input });
    const read = event({ command: 'cat a.ts', workdir: 'src', timeout: 1000 });
    await hook!(read);
    assert.match(read.input.command as string, /'search' '--session' '4242' '\{"patterns":\["a.ts"\],"path":"[^"]+\/src"\}'$/);
    assert.equal(read.input.timeout, 1000);
    assert.deepEqual(seen, [{ agentID: 'build' }]);
    for (const e of [event({ command: 'npm test' }), event({ command: 'cat a.ts', background: true }), event({ filePath: 'a.ts' }, 'read')]) {
      const before = JSON.stringify(e.input);
      await hook!(e);
      assert.equal(JSON.stringify(e.input), before);
    }
    // A broken toonarrow (cli gone) leaves the command as typed.
    let broken: ((e: any) => Promise<void>) | undefined;
    await plugin.setup({ ...ctx, options: { ...ctx.options, cli: '/nonexistent/cli.ts' }, tool: { hook: async (_n: string, cb: (e: any) => Promise<void>) => void (broken = cb) } });
    const kept = event({ command: 'cat src/a.ts' });
    await broken!(kept);
    assert.equal(kept.input.command, 'cat src/a.ts');
    // Without toonarrow's options the plugin registers nothing.
    let registered = false;
    await plugin.setup({ ...ctx, options: undefined, tool: { hook: async () => void (registered = true) } });
    assert.equal(registered, false);
  } finally {
    if (prev === undefined) delete process.env.TOONARROW_HOME;
    else process.env.TOONARROW_HOME = prev;
  }
});
