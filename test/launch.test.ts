import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { codexDeveloperInstructions, tomlDeveloperInstructions } from '../src/codex-config.ts';
import { claudeInstructions, codexApiKeyAuth, codexGuidanceOverrides, codexProviderOverrides, codexResumeProvider, opencodeConfig, opencodeOpenaiAuth, preToolUseHook, resolveClientBin, shimScript, splitLauncherFlags, withShimPathBlock } from '../src/launch.ts';

test('shim PATH block in the shell rc is idempotent and removable', () => {
  const rc = 'export FOO=1\nalias ll="ls -l"\n';
  const once = withShimPathBlock(rc, true, '/h/.toonarrow/bin');
  assert.ok(once.startsWith(rc.trimEnd()));
  assert.ok(once.includes('export PATH="/h/.toonarrow/bin:$PATH"'));
  assert.equal(withShimPathBlock(once, true, '/h/.toonarrow/bin'), once, 'installing twice leaves one block');
  assert.equal(withShimPathBlock(once, false, '/h/.toonarrow/bin'), rc.trimEnd(), 'uninstall restores the user text');
  assert.equal(withShimPathBlock('', false), '', 'nothing to remove');
});

test('a shim resolves the real client after its own directory, never itself', () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-shim-'));
  const wrapper = join(root, 'wrapper');
  const shims = join(root, 'shims');
  const real = join(root, 'real');
  for (const [dir, body] of [[wrapper, 'wrapper'], [shims, 'shim'], [real, 'real']] as const) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'kora'), `#!/bin/sh\necho ${body}\n`);
    chmodSync(join(dir, 'kora'), 0o755);
  }
  // A wrapper placed before the shims (cmux) has already run: resolution starts after the shim directory.
  assert.equal(resolveClientBin('kora', { PATH: [wrapper, shims, real].join(':') }, shims), join(real, 'kora'));
  // Shims not in PATH (explicit `toonarrow kora`): first match that is not a shim.
  assert.equal(resolveClientBin('kora', { PATH: [shims, real].join(':') }, join(root, 'elsewhere')), join(shims, 'kora'));
  assert.throws(() => resolveClientBin('kora', { PATH: shims }, shims), /not found in PATH/);
  assert.match(shimScript('kora'), /shim kora "\$@"\n$/);
});

test('a shim installed under another TOONARROW_HOME is skipped, so it never starts itself again', () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-shim-'));
  const other = join(root, 'other-home-bin');
  const real = join(root, 'real');
  mkdirSync(other);
  mkdirSync(real);
  writeFileSync(join(other, 'kora'), shimScript('kora'));
  writeFileSync(join(real, 'kora'), '#!/bin/sh\necho real\n');
  for (const dir of [other, real]) chmodSync(join(dir, 'kora'), 0o755);
  assert.equal(resolveClientBin('kora', { PATH: [other, real].join(':') }, join(root, 'this-home-bin')), join(real, 'kora'));
  assert.throws(() => resolveClientBin('kora', { PATH: other }, join(root, 'this-home-bin')), /not found in PATH/);
});

test('launcher flags: brief by default, toonarrow flags never reach the client', () => {
  assert.deepEqual(splitLauncherFlags(['run', '-m', 'x']), { tools: false, brief: true, args: ['run', '-m', 'x'] });
  assert.deepEqual(splitLauncherFlags(['--toonarrow-tools', '--toonarrow-no-brief', 'run']), { tools: true, brief: false, args: ['run'] });
});

test('opencode config: default routes providers, adds the instructions and leaves native tools alone', () => {
  const c = opencodeConfig('http://127.0.0.1:1', '/tmp/i.md', false) as any;
  assert.deepEqual(Object.keys(c), ['instructions', 'provider']);
  assert.deepEqual(c.instructions, ['/tmp/i.md']);
  assert.deepEqual(Object.keys(opencodeConfig('http://h', undefined, false)), ['provider'], 'no instructions with --toonarrow-no-brief');
  assert.equal(c.provider['zai-coding-plan'].options.baseURL, 'http://127.0.0.1:1/zai-coding-plan');
  assert.equal(c.provider['minimax-coding-plan'].options.baseURL, 'http://127.0.0.1:1/minimax');
  assert.deepEqual(opencodeConfig(undefined, undefined, false), {}, 'no routing when the proxy is down');
});

test('opencode: OpenAI routed by sign-in type, auth store read for its type only', () => {
  const oauth = opencodeConfig('http://h', '/i', false, 'oauth') as any;
  assert.equal(oauth.provider.openai.options.baseURL, 'http://h/chatgpt');
  const api = opencodeConfig('http://h', '/i', false, 'api') as any;
  assert.equal(api.provider.openai.options.baseURL, 'http://h/openai/v1');
  assert.equal((opencodeConfig('http://h', '/i', false) as any).provider.openai, undefined);

  const data = mkdtempSync(join(tmpdir(), 'toonarrow-oc-'));
  mkdirSync(join(data, 'opencode'));
  writeFileSync(join(data, 'opencode', 'auth.json'), JSON.stringify({ openai: { type: 'oauth', access: 'secret' } }));
  assert.equal(opencodeOpenaiAuth({ XDG_DATA_HOME: data }), 'oauth');
  assert.equal(opencodeOpenaiAuth({ XDG_DATA_HOME: join(data, 'missing') }), undefined);
});

test('opencode config with --toonarrow-tools: direct MCP tools, native file tools off, instructions added', () => {
  const c = opencodeConfig('http://127.0.0.1:1', '/tmp/i.md', true) as any;
  assert.equal(c.mcp.servers.toonarrow.codemode, false);
  assert.equal(c.tools.read, false);
  assert.equal(c.tools.apply_patch, false);
  assert.equal(c.permission, undefined);
  assert.deepEqual(c.instructions, ['/tmp/i.md']);
});

test('codex resume: the provider recorded in the rollout is read from session_meta', () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-codex-'));
  const day = join(home, 'sessions', '2026', '11', '03');
  mkdirSync(day, { recursive: true });
  const id = '01a1a0fc-b550-7b92-813a-7760a03fc38c';
  writeFileSync(join(day, `rollout-2026-11-03T11-37-58-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { model_provider: 'openai' } }) + '\n');
  const env = { CODEX_HOME: home };
  assert.equal(codexResumeProvider(['resume', id], env), 'openai');
  assert.equal(codexResumeProvider(['fork', id], env), 'openai');
  assert.equal(codexResumeProvider(['resume'], env), undefined);
  assert.equal(codexResumeProvider(['exec'], env), undefined);
  assert.equal(codexResumeProvider(['resume', 'ffffffff-0000-0000-0000-000000000000'], env), undefined);
});

test('codex resume --last: newest interactive session of the working directory, like Codex', () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-codex-'));
  const day = join(home, 'sessions', '2026', '11', '03');
  mkdirSync(day, { recursive: true });
  const env = { CODEX_HOME: home };
  const session = (n: number, payload: object, mtime: number): void => {
    const f = join(day, `rollout-2026-11-03T12-00-0${n}-ffffffff-0000-0000-0000-00000000000${n}.jsonl`);
    writeFileSync(f, JSON.stringify({ type: 'session_meta', payload }) + '\n');
    utimesSync(f, mtime, mtime);
  };
  session(1, { model_provider: 'toonarrow', cwd: '/repo/a', source: 'cli' }, 1000);
  session(2, { model_provider: 'openai', cwd: '/repo/b', source: 'vscode' }, 2000);
  session(3, { model_provider: 'other', cwd: '/repo/a', source: 'exec' }, 3000);
  assert.equal(codexResumeProvider(['resume', '--last'], env, '/repo/a'), 'toonarrow', 'exec runs are skipped');
  assert.equal(codexResumeProvider(['resume', '--last', '--include-non-interactive'], env, '/repo/a'), 'other');
  assert.equal(codexResumeProvider(['resume', '--last', '--all'], env, '/repo/a'), 'openai', 'newest interactive anywhere');
  assert.equal(codexResumeProvider(['-C', '/repo/b', 'resume', '--last'], env, '/repo/a'), 'openai');
  assert.equal(codexResumeProvider(['resume', '--last'], env, '/repo/none'), undefined);
});

test('codex provider overrides: openai_base_url to the proxy, legacy toonarrow sessions keep their provider', () => {
  const p = (resumed: string | undefined, up: boolean) => codexProviderOverrides(resumed, up, 'http://127.0.0.1:48700').join(' ');
  assert.equal(p(undefined, true), '-c openai_base_url="http://127.0.0.1:48700/chatgpt"');
  assert.equal(p('openai', true), '-c openai_base_url="http://127.0.0.1:48700/chatgpt"');
  assert.equal(p('openai', false), '');
  assert.equal(p(undefined, false), '');
  assert.ok(p('toonarrow', true).includes('model_provider=toonarrow'));
  assert.ok(p('toonarrow', true).includes('base_url="http://127.0.0.1:48700/chatgpt"'));
  assert.ok(p('toonarrow', false).includes('base_url="https://chatgpt.com/backend-api/codex"'));
  assert.equal(codexProviderOverrides('openai', true, 'http://h', true).join(' '), '-c openai_base_url="http://h/openai/v1"', 'API key sign-in');
  assert.equal(codexProviderOverrides(undefined, false, 'http://h', true).join(' '), '');
});

test('codex sign-in type: only auth_mode "apikey" routes to the API base', () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-codex-'));
  const env = { CODEX_HOME: home };
  assert.equal(codexApiKeyAuth(env), false, 'no auth.json (keyring store)');
  for (const [mode, expected] of [['apikey', true], ['chatgpt', false], ['chatgptAuthTokens', false]] as const) {
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: mode, OPENAI_API_KEY: null }));
    assert.equal(codexApiKeyAuth(env), expected, mode);
  }
});

test('hook is inert unless the session was started by toonarrow', async () => {
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Read' }), {}), '');
});

test('hook denies native file tools and names the replacement', async () => {
  const env = { TOONARROW_TOOLGATE: '1' };
  const read = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Grep' }), env));
  assert.equal(read.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(read.hookSpecificOutput.permissionDecisionReason, /mcp__toonarrow__Search/);
  const write = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Write' }), env));
  assert.match(write.hookSpecificOutput.permissionDecisionReason, /mcp__toonarrow__Edit/);
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Bash' }), env), '');
  assert.equal(await preToolUseHook('not json', env), '');
});

test('hook denies Bash commands that only read files and names the Search call', async () => {
  const env = { TOONARROW_TOOLGATE: '1' };
  const bash = (command: string, extra = {}) => preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', ...extra }), env);
  const denied = JSON.parse(await bash("sed -n '10,40p' src/a.ts"));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /mcp__toonarrow__Search \{"patterns":\["src\/a.ts#10-40"\],"path":"\/repo"\}/);
  assert.equal(await bash('npm test'), '');
  assert.equal(await bash('cat a.ts | cat'), '', 'the escape hatch runs');
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-hook-'));
  writeFileSync(join(dir, 'big.log'), Buffer.alloc(2 * 1024 * 1024 + 1, 'a'));
  writeFileSync(join(dir, 'blob'), Buffer.from([0, 1, 2]));
  assert.equal(await bash('grep -n ERROR big.log', { cwd: dir }), '', 'a file over the Search limit stays with Bash');
  assert.notEqual(await bash('sed -n 1,9p big.log', { cwd: dir }), '', 'a range of it goes to Search');
  assert.equal(await bash('cat blob', { cwd: dir }), '', 'binary files stay with Bash');
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat a.ts' } }), {}), '', 'inert outside toonarrow sessions');
});

test('Claude Code instructions carry the file-tool rule with or without the short-answer rule', () => {
  assert.match(claudeInstructions(true), /^Response length[\s\S]*mcp__toonarrow__Search[\s\S]*auto mode/);
  assert.doesNotMatch(claudeInstructions(false), /Response length/);
  assert.match(claudeInstructions(false), /sed -n/);
});

test('hook leaves files Search cannot serve to native Read, the only tool that renders them', async () => {
  const env = { TOONARROW_TOOLGATE: '1' };
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-hook-'));
  writeFileSync(join(dir, 'blob'), Buffer.from([0, 1, 2]));
  writeFileSync(join(dir, 'notes.txt'), 'hello\n');
  const read = (file_path: string) => preToolUseHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path } }), env);
  assert.equal(await read(join(dir, 'brief-1.png')), '', 'image extension passes even before the file exists');
  assert.equal(await read(join(dir, 'SCAN.PDF')), '', 'PDF passes, extension case aside');
  assert.equal(await read(join(dir, 'blob')), '', 'binary content passes without an extension');
  const denied = JSON.parse((await read(join(dir, 'notes.txt')))!);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /still go through native Read/);
  assert.equal(JSON.parse((await read(join(dir, 'missing.txt')))!).hookSpecificOutput.permissionDecision, 'deny', 'unreadable files keep the redirect');
});

test('codex config: developer_instructions read from every TOML string form, tables and profiles', () => {
  assert.deepEqual(tomlDeveloperInstructions('model = "x"\ndeveloper_instructions = "Be \\"brief\\".\\nAlways."\n[profiles.a]\ndeveloper_instructions = \'raw \\n\'\n'), { found: true, value: 'Be "brief".\nAlways.' });
  assert.deepEqual(tomlDeveloperInstructions('[profiles.a]\ndeveloper_instructions = \'raw \\n\'\n', 'profiles.a'), { found: true, value: 'raw \\n' });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = """\nline one\nline \\\n    two"""\n'), { found: true, value: 'line one\nline two' });
  assert.deepEqual(tomlDeveloperInstructions("developer_instructions = '''\nkeep \\n as is'''\n"), { found: true, value: 'keep \\n as is' });
  assert.deepEqual(tomlDeveloperInstructions('[mcp]\ndeveloper_instructions = "not top level"\n'), { found: false });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = ["not", "a string"]\n'), { found: true });

  const home = mkdtempSync(join(tmpdir(), 'toonarrow-codex-'));
  const repo = mkdtempSync(join(tmpdir(), 'toonarrow-repo-'));
  const env = { CODEX_HOME: home };
  assert.deepEqual(codexDeveloperInstructions([], env, repo), {});
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user level"\n[profiles.fast]\ndeveloper_instructions = "fast profile"\n');
  assert.deepEqual(codexDeveloperInstructions([], env, repo), { value: 'user level' });
  assert.deepEqual(codexDeveloperInstructions(['-p', 'fast'], env, repo), { value: 'fast profile' });
  mkdirSync(join(repo, '.codex'));
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, '.codex', 'config.toml'), 'developer_instructions = "project level"\n');
  assert.deepEqual(codexDeveloperInstructions([], env, join(repo, 'sub')), { value: 'project level' });
  writeFileSync(join(repo, '.codex', 'config.toml'), 'developer_instructions = 42\n');
  assert.deepEqual(codexDeveloperInstructions([], env, repo), { unreadable: join(repo, '.codex', 'config.toml') });
});

test('codex launcher: guidance is appended to the configured developer_instructions, MCP tools only on request', () => {
  const brief = codexGuidanceOverrides(false, true, { value: 'Mine.' });
  assert.equal(brief.args.length, 2);
  assert.ok(brief.args[1]!.startsWith('developer_instructions="Mine.\\n\\nResponse length (toonarrow):'));
  assert.ok(!brief.args.join(' ').includes('mcp_servers'), 'no MCP server by default');
  const none = codexGuidanceOverrides(false, true, {});
  assert.ok(none.args[1]!.startsWith('developer_instructions="Response length (toonarrow):'));
  const tools = codexGuidanceOverrides(true, false, {});
  assert.ok(tools.args[1]!.startsWith('mcp_servers.toonarrow={command='));
  assert.ok(tools.args[3]!.includes('tools.mcp__toonarrow__Search') && tools.args[3]!.includes('ALL_TOOLS'));
  const unreadable = codexGuidanceOverrides(false, true, { unreadable: '/x/config.toml' });
  assert.deepEqual(unreadable.args, []);
  assert.match(unreadable.warning!, /not a plain TOML string/);
  assert.deepEqual(codexGuidanceOverrides(false, false, { value: 'Mine.' }).args, [], 'nothing to add: the config stays in charge');
});
