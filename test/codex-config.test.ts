import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexDeveloperInstructions, codexProfileArg, tomlDeveloperInstructions, tomlStringAt } from '../src/codex-config.ts';

const tmp = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
/** A checkout Codex recognises as a project root: `.git` with a HEAD. */
const gitRepo = (): string => {
  const repo = tmp('toonarrow-repo-');
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return repo;
};
const trusted = (dir: string, level = 'trusted'): string => `[projects."${dir}"]\ntrust_level = "${level}"\n`;

test('codex config: developer_instructions read from every TOML string form, tables and profiles', () => {
  assert.deepEqual(tomlDeveloperInstructions('model = "x"\ndeveloper_instructions = "Be \\"brief\\".\\nAlways."\n[profiles.a]\ndeveloper_instructions = \'raw \\n\'\n'), { found: true, value: 'Be "brief".\nAlways.' });
  assert.deepEqual(tomlDeveloperInstructions('[profiles.a]\ndeveloper_instructions = \'raw \\n\'\n', 'profiles.a'), { found: true, value: 'raw \\n' });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = """\nline one\nline \\\n    two"""\n'), { found: true, value: 'line one\nline two' });
  assert.deepEqual(tomlDeveloperInstructions("developer_instructions = '''\nkeep \\n as is'''\n"), { found: true, value: 'keep \\n as is' });
  assert.deepEqual(tomlDeveloperInstructions('[mcp]\ndeveloper_instructions = "not top level"\n'), { found: false });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = ["not", "a string"]\n'), { found: true });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = "bad \\q escape"\n'), { found: true });
});

test('codex config: the TOML reader follows tables, dotted and quoted keys, and skips multi-line values whole', () => {
  // A header-looking line inside a multi-line string is text, not a table.
  const multi = 'notes = """\n[profiles.x]\ndeveloper_instructions = "inside"\n"""\ndeveloper_instructions = "top"\n';
  assert.deepEqual(tomlDeveloperInstructions(multi), { found: true, value: 'top' });
  assert.deepEqual(tomlDeveloperInstructions(multi, 'profiles.x'), { found: false });
  // Multi-line arrays with brackets inside strings and comments.
  const arrays = 'project_root_markers = [\n  "a]b", # ] not the end\n  ".hg",\n]\ndeveloper_instructions = "after array"\n';
  assert.deepEqual(tomlDeveloperInstructions(arrays), { found: true, value: 'after array' });
  // Keys under an array of tables never match a plain table.
  assert.deepEqual(tomlDeveloperInstructions('[[skills]]\ndeveloper_instructions = "element"\n'), { found: false });
  // Quoted header parts keep their dots; dotted keys add to the table path.
  const projects = '[projects."/a.b/c d"]\ntrust_level = "trusted"\n[projects]\n\'/x\'.trust_level = "untrusted"\n';
  assert.deepEqual(tomlStringAt(projects, ['projects', '/a.b/c d', 'trust_level']), { found: true, value: 'trusted' });
  assert.deepEqual(tomlStringAt(projects, ['projects', '/x', 'trust_level']), { found: true, value: 'untrusted' });
  assert.deepEqual(tomlDeveloperInstructions('developer_instructions = "crlf" # note\r\n[t]\r\n'), { found: true, value: 'crlf' });
});

test('codex config: -p/--profile and --profile-v2 in every form, invalid names refused like Codex', () => {
  assert.equal(codexProfileArg(['-p', 'fast']), 'fast');
  assert.equal(codexProfileArg(['exec', '--profile', 'fast', 'hi']), 'fast');
  assert.equal(codexProfileArg(['--profile=fast']), 'fast');
  assert.equal(codexProfileArg(['-pfast']), 'fast');
  assert.equal(codexProfileArg(['-p=fast']), 'fast');
  assert.equal(codexProfileArg(['--profile-v2', 'fast']), 'fast');
  assert.equal(codexProfileArg(['-p', 'a', '-p', 'b']), 'b', 'the last one wins');
  assert.equal(codexProfileArg(['-p', '../etc']), undefined, 'never a path outside CODEX_HOME');
  assert.equal(codexProfileArg(['--', '-p', 'fast']), undefined);
  assert.equal(codexProfileArg(['-p']), undefined);
  assert.equal(codexProfileArg(['--profile-v2=fast']), 'fast');
});

// The layering below was observed on codex-cli 0.172.0 against a scripted Responses API server (developer message
// of the request): project (trusted) > profile file > config.toml; untrusted project layers are ignored.
test('codex config: the developer_instructions Codex 0.172 sends, layer by layer', () => {
  const home = tmp('toonarrow-codex-');
  const repo = gitRepo();
  const env = { CODEX_HOME: home };
  const di = (args: string[], cwd = repo) => codexDeveloperInstructions(args, env, cwd);
  assert.deepEqual(di([]), {});

  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n');
  assert.deepEqual(di([]), { value: 'user' });
  assert.deepEqual(di(['-p', 'fast']), { value: 'user' }, 'a missing profile file is an empty layer');

  writeFileSync(join(home, 'fast.config.toml'), 'developer_instructions = "profile file"\n');
  assert.deepEqual(di(['-p', 'fast']), { value: 'profile file' });
  assert.deepEqual(di(['--profile=fast']), { value: 'profile file' });
  assert.deepEqual(di([]), { value: 'user' }, 'the profile file only with -p');

  mkdirSync(join(repo, '.codex'));
  mkdirSync(join(repo, 'sub', '.codex'), { recursive: true });
  writeFileSync(join(repo, '.codex', 'config.toml'), 'developer_instructions = "project"\n');
  assert.deepEqual(di(['-p', 'fast']), { value: 'profile file' }, 'an untrusted project layer is ignored');
  assert.deepEqual(di([]), { value: 'user' });

  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n' + trusted(repo));
  assert.deepEqual(di(['-p', 'fast']), { value: 'project' }, 'a trusted project layer beats the profile');
  writeFileSync(join(repo, 'sub', '.codex', 'config.toml'), 'model = "x"\n');
  assert.deepEqual(di(['-p', 'fast'], join(repo, 'sub')), { value: 'project' }, 'a nearer layer without the key leaves the parent one');
  writeFileSync(join(repo, 'sub', '.codex', 'config.toml'), "developer_instructions = 'sub'\n");
  assert.deepEqual(di([], join(repo, 'sub')), { value: 'sub' }, 'nearest layer first, trusted through the project root');

  // -C/--cd moves the project lookup like Codex does, whatever the launcher's own cwd.
  const elsewhere = tmp('toonarrow-cwd-');
  assert.deepEqual(di(['-C', repo], elsewhere), { value: 'project' });
  assert.deepEqual(di([`--cd=${join(repo, 'sub')}`], elsewhere), { value: 'sub' });
  assert.deepEqual(di(['-C', 'sub'], repo), { value: 'sub' }, 'relative to the cwd');
  assert.deepEqual(di([], elsewhere), { value: 'user' });

  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n' + trusted(repo, 'untrusted'));
  assert.deepEqual(di([]), { value: 'user' }, 'explicitly untrusted');

  // Trust may come from the profile layer, which Codex merges before deciding.
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n');
  writeFileSync(join(home, 'fast.config.toml'), 'developer_instructions = "profile file"\n' + trusted(repo));
  assert.deepEqual(di(['-p', 'fast']), { value: 'project' });
  assert.deepEqual(di([]), { value: 'user' });
  assert.deepEqual(di(['-p', 'fast', '--ignore-user-config']), {}, '--ignore-user-config drops user, profile and the trust they hold');

  writeFileSync(join(repo, '.codex', 'config.toml'), 'developer_instructions = 42\n');
  assert.deepEqual(di(['-p', 'fast']), { unreadable: join(repo, '.codex', 'config.toml') });
});

test('codex config: a legacy [profiles.<name>] table is never a source of developer_instructions', () => {
  const home = tmp('toonarrow-codex-');
  const repo = gitRepo();
  const env = { CODEX_HOME: home };
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n[profiles.fast]\ndeveloper_instructions = "legacy table"\n');
  writeFileSync(join(home, 'fast.config.toml'), 'developer_instructions = "profile file"\n');
  // Up to 0.133 -p selects the table (which has no developer_instructions field); from 0.134 Codex refuses to start.
  assert.deepEqual(codexDeveloperInstructions(['-p', 'fast'], env, repo), { value: 'user' });
  assert.deepEqual(codexDeveloperInstructions(['-p', 'other'], env, repo), { value: 'user' }, 'no other.config.toml');
  writeFileSync(join(home, 'config.toml'), 'profile = "fast"\ndeveloper_instructions = "user"\n');
  assert.deepEqual(codexDeveloperInstructions(['-p', 'fast'], env, repo), { value: 'user' });
});

test('codex config: project layers stop at the project root and honour project_root_markers', () => {
  const home = tmp('toonarrow-codex-');
  const outer = tmp('toonarrow-outer-');
  const repo = join(outer, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(outer, '.codex'));
  writeFileSync(join(outer, '.codex', 'config.toml'), 'developer_instructions = "above the root"\n');
  const env = { CODEX_HOME: home };
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n' + trusted(outer) + trusted(repo));
  assert.deepEqual(codexDeveloperInstructions([], env, repo), { value: 'user' }, 'a layer above the project root is not read');
  writeFileSync(join(home, 'config.toml'), 'project_root_markers = [".root"]\ndeveloper_instructions = "user"\n' + trusted(outer) + trusted(repo));
  writeFileSync(join(outer, '.root'), '');
  assert.deepEqual(codexDeveloperInstructions([], env, repo), { value: 'above the root' }, 'the configured marker moves the root up');
  // CODEX_HOME itself is never a project layer.
  const home2 = join(outer, '.codex');
  assert.deepEqual(codexDeveloperInstructions([], { CODEX_HOME: home2 }, outer), { value: 'above the root' }, 'read as the user config, not twice');
});

test('codex config: a linked worktree is trusted through its main checkout, like Codex', () => {
  const home = tmp('toonarrow-codex-');
  const base = tmp('toonarrow-wt-');
  const main = join(base, 'main');
  const wt = join(base, 'wt');
  const admin = join(main, '.git', 'worktrees', 'wt');
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/wt\n');
  writeFileSync(join(admin, 'gitdir'), join(wt, '.git') + '\n');
  writeFileSync(join(admin, 'commondir'), '../..\n');
  mkdirSync(join(wt, '.codex'), { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`);
  writeFileSync(join(wt, '.codex', 'config.toml'), 'developer_instructions = "worktree"\n');
  const env = { CODEX_HOME: home };
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n');
  assert.deepEqual(codexDeveloperInstructions([], env, wt), { value: 'user' });
  writeFileSync(join(home, 'config.toml'), 'developer_instructions = "user"\n' + trusted(main));
  assert.deepEqual(codexDeveloperInstructions([], env, wt), { value: 'worktree' });
  // Same inputs, same answer: the launcher's -c override is a pure function of the files.
  assert.deepEqual(codexDeveloperInstructions([], env, wt), codexDeveloperInstructions([], env, wt));
});
