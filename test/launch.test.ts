import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { searchCommand } from '../src/shell-read.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { claudeInstructions, codexApiKeyAuth, codexGuidanceOverrides, codexProviderOverrides, codexResumeProvider, opencodeConfig, opencodeOpenaiAuth, preToolUseHook, resolveClientBin, shimScript, splitLauncherFlags, subagentStartHook, healthFeatures, runsVanilla, claudeLaunchArgs, GATED_TOOLS, withShimPathBlock, geminiAuth, geminiEnv, stripJsonComments } from '../src/launch.ts';

// A toonarrow home without the off file: the hook tests never depend on the state of the real ~/.toonarrow.
const onHome = mkdtempSync(join(tmpdir(), 'toonarrow-on-'));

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
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome };
  const read = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Grep' }), env));
  assert.equal(read.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(read.hookSpecificOutput.permissionDecisionReason, /mcp__toonarrow__Search/);
  const write = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Write' }), env));
  assert.match(write.hookSpecificOutput.permissionDecisionReason, /mcp__toonarrow__Edit/);
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Bash' }), env), '');
  assert.equal(await preToolUseHook('not json', env), '');
});

test('hook denies Bash commands that only read files and names the Search call', async () => {
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome };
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

test('hook runs Bash file reads as toonarrow search (allow + updatedInput), keyed by CLAUDE_PID', async () => {
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome, CLAUDE_PID: '4242' };
  const dir = mkdtempSync(join(tmpdir(), "toonarrow it's-"));
  writeFileSync(join(dir, "it's.ts"), "const a = 'x';\nconst b = 2;\n");
  const hook = async (command: string) => preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: 'read', timeout: 5000 }, cwd: dir }), env);
  const out = JSON.parse(await hook(`grep -n "'x'" "it's.ts"`));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  const input = out.hookSpecificOutput.updatedInput;
  assert.equal(input.description, 'read', 'the other Bash inputs are kept');
  assert.equal(input.timeout, 5000);
  assert.match(input.command, /'search' '--session' '4242' '\{"patterns":\["it'\\''s.ts"\]/);
  assert.equal(await hook(input.command), '', 'a rewritten command passes through the hook unchanged');
  assert.equal(await hook(input.command), await hook(input.command));

  // The rewritten command prints what Search returns, under sh, bash and zsh.
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-home-'));
  for (const shell of ['sh', 'bash', 'zsh']) {
    const r = spawnSync(shell, ['-c', input.command], { cwd: dir, env: { ...process.env, TOONARROW_HOME: home }, encoding: 'utf8' });
    if (r.error) continue; // shell not installed
    assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
    assert.match(r.stdout, /^it's.ts \(1 match, 2 lines\):\n1\tconst a = 'x';\n…2-2\n$/, shell);
  }
  assert.deepEqual(readdirSync(join(home, 'mcp-sessions')), ['claude-4242.jsonl'], 'state shared under the Claude Code pid');

  const denied = JSON.parse(await hook('cat "$F"'));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny', 'the shell would expand it first: resolve arguments before using Search');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /needs shell expansion/);
  const noPid = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat a.ts' }, cwd: dir }), { ...env, CLAUDE_PID: undefined }));
  assert.equal(noPid.hookSpecificOutput.permissionDecision, 'deny', 'no shared state without CLAUDE_PID: Edit would bounce');
});

test('hook denies Bash reads needing shell expansion with an actionable reason, not literal paths', async () => {
  const commands = [
    'L=/private/tmp/claude-501/s/848672532444/scratchpad/ios-xcb2.log; grep -nE "error|failed|Failed" $L | grep -v "^.*warning" | head -20',
    'cat "$F"',
    'cat ~/a.ts',
    'cd $R && cat a.ts',
  ];
  for (const command of commands) {
    for (const env of [
      { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome, CLAUDE_PID: '4242' },
      { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome },
    ]) {
      const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' });
      const first = await preToolUseHook(input, env);
      assert.equal(await preToolUseHook(input, env), first, 'same input, same bytes');
      const { hookSpecificOutput: out } = JSON.parse(first);
      assert.equal(out.permissionDecision, 'deny', command);
      for (const phrase of ['needs shell expansion', 'mcp__toonarrow__Search', 'concrete paths', 'pipeline filters']) {
        assert.ok(out.permissionDecisionReason.includes(phrase), `${command}: missing "${phrase}"`);
      }
      for (const bad of ['Equivalent', '$L/**/*', '"patterns"']) {
        assert.ok(!out.permissionDecisionReason.includes(bad), `${command}: must not contain "${bad}"`);
      }
      assert.equal(out.updatedInput, undefined, command);
    }
  }
  assert.equal(
    await preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: commands[0] }, cwd: '/repo' }), {}),
    '',
    'inert outside toonarrow sessions',
  );
});

test('the rewrite is approved without a prompt only when every file it reads is inside the working directory', async () => {
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome, CLAUDE_PID: '4242' };
  const top = mkdtempSync(join(tmpdir(), 'toonarrow-perm-'));
  const cwd = join(top, 'repo');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.ts'), 'a\n');
  writeFileSync(join(top, 'outside.txt'), 'secret\n');
  symlinkSync(join(top, 'outside.txt'), join(cwd, 'src', 'link.txt'));
  symlinkSync(top, join(cwd, 'up'));
  symlinkSync(join(cwd, 'src', 'a.ts'), join(top, 'in-link.ts'));
  const decision = async (command: string) => {
    const out = JSON.parse(await preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }), env)).hookSpecificOutput;
    assert.match(out.updatedInput.command, /'search'/, command);
    return out.permissionDecision;
  };
  assert.equal(await decision('cat src/a.ts'), 'allow');
  assert.equal(await decision('grep -rn a src/a.ts'), 'allow');
  assert.equal(await decision('cat missing.ts'), 'allow', 'nothing read');
  assert.equal(await decision('cat ../outside.txt'), undefined, '.. leaves the working directory: normal permission check');
  assert.equal(await decision('cd .. && cat outside.txt'), undefined);
  assert.equal(await decision(`cat ${join(top, 'outside.txt')}`), undefined);
  assert.equal(await decision('cat src/link.txt'), undefined, 'a symlink that leaves');
  assert.equal(await decision('cat up/outside.txt'), undefined, 'a symlinked directory that leaves');
  assert.equal(await decision("grep -rn secret src"), undefined, 'a glob reaching a symlink that leaves');
  assert.equal(await decision("find src -name '*.ts'"), 'allow');
  assert.equal(await decision('cat ../in-link.ts'), 'allow', 'judged by where the file really is');
});

test('the rewritten command fails at once when toonarrow was uninstalled mid-session', () => {
  const r = spawnSync('sh', ['-c', searchCommand([{ patterns: ['a.ts'] }], [process.execPath], '/nonexistent/toonarrow/cli.ts', '1')], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Cannot find module '\/nonexistent\/toonarrow\/cli.ts'/);
});

test('Claude Code instructions carry the file-tool rule with or without the short-answer rule', () => {
  assert.match(claudeInstructions(true), /^Response length[\s\S]*mcp__toonarrow__Search[\s\S]*auto mode/);
  assert.doesNotMatch(claudeInstructions(false), /Response length/);
  assert.match(claudeInstructions(false), /sed -n/);
  assert.match(claudeInstructions(false), /Commands needing shell expansion are denied/);
});

test('SubagentStart hook: inert outside toonarrow sessions, otherwise the file-tool rule only, same bytes every call', () => {
  assert.equal(subagentStartHook({}), '');
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome };
  const out = subagentStartHook(env);
  const { hookSpecificOutput } = JSON.parse(out);
  assert.equal(hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.match(hookSpecificOutput.additionalContext, /mcp__toonarrow__Search[\s\S]*auto mode/);
  assert.doesNotMatch(hookSpecificOutput.additionalContext, /Response length/);
  assert.equal(subagentStartHook(env), out);
});

test('toonarrow claude removes the native file tools, and the list never runs into the user arguments', () => {
  const args = claudeLaunchArgs('/h/mcp.json', '/h/settings.json', '/h/instructions.md');
  const at = args.indexOf('--disallowedTools');
  assert.deepEqual(args.slice(at + 1, at + 1 + GATED_TOOLS.length).sort(), ['Edit', 'Glob', 'Grep', 'NotebookEdit', 'Read', 'Write']);
  assert.match(args[at + 1 + GATED_TOOLS.length]!, /^--/, 'another option ends the list');
  assert.deepEqual(claudeLaunchArgs('/h/mcp.json', '/h/settings.json', '/h/instructions.md'), args);
});

test('toonarrow off: both hooks are inert, native tools come back in open sessions', async () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-off-'));
  writeFileSync(join(home, 'off'), '');
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: home };
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' } }), env), '');
  assert.equal(await preToolUseHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat a.ts' }, cwd: '/repo' }), env), '');
  assert.equal(subagentStartHook(env), '');
});

test('launchers and shims start the client without toonarrow when the proxy is down or off', () => {
  assert.equal(healthFeatures({ ok: true, features: ['via'], off: true }), undefined);
  assert.deepEqual(healthFeatures({ ok: true, features: ['via', 'responses-websocket'], off: false }), ['via', 'responses-websocket']);
  assert.deepEqual(healthFeatures({ ok: true }), [], 'a build without features is up, not off');
  for (const client of ['claude', 'codex', 'opencode', 'kora']) {
    assert.equal(runsVanilla(client, undefined), true, `${client}: proxy down or off`);
    assert.equal(runsVanilla(client, ['via']), false, `${client}: proxy up`);
  }
  assert.equal(runsVanilla('kora', []), true, 'kora needs the /_via/ route');
  assert.equal(runsVanilla('claude', []), false);
  assert.equal(runsVanilla('gemini', undefined), true);
  assert.equal(runsVanilla('gemini', ['via', 'responses-websocket']), true, 'gemini needs a build with its upstreams');
  assert.equal(runsVanilla('gemini', ['via', 'gemini']), false);
});

test('gemini launcher: auth type from the user settings (JSON with comments), else from the environment', () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-gemini-home-'));
  const env = { GEMINI_CLI_HOME: home };
  assert.deepEqual(geminiAuth(env), { fromEnv: true }, 'no settings, no variables: Gemini asks');
  assert.deepEqual(geminiAuth({ ...env, GEMINI_API_KEY: 'k' }), { type: 'gemini-api-key', fromEnv: true });
  assert.deepEqual(geminiAuth({ ...env, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: 'https://gw' }), { type: 'gateway', fromEnv: true });
  assert.deepEqual(geminiAuth({ ...env, GEMINI_API_KEY: 'k', GOOGLE_GENAI_USE_GCA: 'true' }), { type: 'oauth-personal', fromEnv: true });
  mkdirSync(join(home, '.gemini'));
  writeFileSync(join(home, '.gemini', 'settings.json'), '{\n  // chosen in /auth\n  "security": { "auth": { /* the type */ "selectedType": "oauth-personal" } },\n  "url": "http://x//y"\n}\n');
  assert.deepEqual(geminiAuth({ ...env, GEMINI_API_KEY: 'k' }), { type: 'oauth-personal', fromEnv: false }, 'the settings win over the environment');
  assert.equal(stripJsonComments('{"a": "b // c", /* x */ "d": 1} // e'), '{"a": "b // c",  "d": 1} ');
});

test('gemini launcher: Code Assist always routed, the API key routed, the auth override only for a key in the environment', () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-gemini-env-'));
  mkdirSync(join(home, '.gemini'));
  const base = 'http://127.0.0.1:48700';
  const settings = (type: string) => writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: type } } }));
  settings('gemini-api-key');
  assert.deepEqual(geminiEnv(base, '77', { GEMINI_CLI_HOME: home }), {
    CODE_ASSIST_ENDPOINT: `${base}/codeassist`,
    GOOGLE_GEMINI_BASE_URL: `${base}/gemini`,
    GEMINI_CLI_CUSTOM_HEADERS: 'x-toonarrow-session:77',
  });
  assert.deepEqual(geminiEnv(base, '77', { GEMINI_CLI_HOME: home, GOOGLE_GEMINI_BASE_URL: 'https://gw', CODE_ASSIST_ENDPOINT: 'https://ca', GEMINI_CLI_CUSTOM_HEADERS: 'a:b' }), {
    GEMINI_CLI_CUSTOM_HEADERS: 'a:b,x-toonarrow-session:77',
  }, "the user's own endpoints stay");
  settings('oauth-personal');
  assert.deepEqual(Object.keys(geminiEnv(base, '77', { GEMINI_CLI_HOME: home, GEMINI_API_KEY: 'k' })), ['CODE_ASSIST_ENDPOINT', 'GEMINI_CLI_CUSTOM_HEADERS']);
  const bare = mkdtempSync(join(tmpdir(), 'toonarrow-gemini-bare-'));
  assert.deepEqual(geminiEnv(base, '77', { GEMINI_CLI_HOME: bare, GEMINI_API_KEY: 'k' }), {
    CODE_ASSIST_ENDPOINT: `${base}/codeassist`,
    GOOGLE_GEMINI_BASE_URL: `${base}/gemini`,
    GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key',
    GEMINI_CLI_CUSTOM_HEADERS: 'x-toonarrow-session:77',
  }, 'a key only in the environment: the override keeps the base URL from turning into the gateway type');
  assert.equal(geminiEnv(base, '77', { GEMINI_CLI_HOME: bare, GEMINI_API_KEY: 'k', GEMINI_CLI_AUTH_OVERRIDE: 'oauth-personal' }).GEMINI_CLI_AUTH_OVERRIDE, undefined, "the user's override stays");
  assert.deepEqual(Object.keys(geminiEnv(base, '77', { GEMINI_CLI_HOME: bare })), ['CODE_ASSIST_ENDPOINT', 'GEMINI_CLI_CUSTOM_HEADERS'], 'no auth yet: Gemini asks, nothing forced');
});

test('hook leaves files Search cannot serve to native Read, the only tool that renders them', async () => {
  const env = { TOONARROW_TOOLGATE: '1', TOONARROW_HOME: onHome };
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
