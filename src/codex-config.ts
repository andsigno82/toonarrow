import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Reads the `developer_instructions` a Codex run would use, so the launcher can append toonarrow's guidance to
 * it: a `-c developer_instructions=...` override replaces the configured value, it does not add to it.
 * Only what that needs is read from the TOML files (string values, table headers, `projects.<path>.trust_level`,
 * `project_root_markers`); nothing else in them is interpreted.
 */

/** A TOML string starting at `src[i]`: its value (undefined for an escape this reader does not know) and its end. */
function scanString(src: string, i: number): { value?: string; end: number } | undefined {
  const q = src[i];
  if (q !== '"' && q !== "'") return undefined;
  const multi = src.startsWith(q.repeat(3), i);
  const literal = q === "'";
  const close = multi ? q.repeat(3) : q;
  let j = i + (multi ? 3 : 1);
  if (multi && src[j] === '\n') j++;
  else if (multi && src.startsWith('\r\n', j)) j += 2;
  let out: string | undefined = '';
  const add = (s: string): void => {
    if (out !== undefined) out += s;
  };
  for (; j < src.length; j++) {
    if (src.startsWith(close, j)) {
      // A multi-line string may end with up to two quotes of its own: `"""a""""` is `a"`.
      if (multi) {
        for (let k = 0; k < 2 && src[j + 3] === q; k++) add(src[j++]!);
      }
      return { value: out, end: j + close.length };
    }
    const c = src[j]!;
    if (!multi && c === '\n') return undefined;
    if (literal || c !== '\\') {
      add(c);
      continue;
    }
    const e = src[++j];
    if (multi && (e === '\n' || e === ' ' || e === '\t' || e === '\r')) {
      // Line-ending backslash: drop the newline and the whitespace that follows.
      while (j < src.length && /[\s]/.test(src[j]!)) j++;
      j--;
      continue;
    }
    const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
    if (e !== undefined && e in simple) add(simple[e]!);
    else if (e === 'u' || e === 'U') {
      const n = e === 'u' ? 4 : 8;
      const hex = src.slice(j + 1, j + 1 + n);
      if (/^[0-9a-fA-F]+$/.test(hex) && hex.length === n) {
        add(String.fromCodePoint(parseInt(hex, 16)));
        j += n;
      } else out = undefined;
    } else out = undefined;
  }
  return undefined;
}

/** Decodes a TOML string value starting at `src[i]`; undefined when it is not a string this reader knows. */
export function tomlString(src: string, i: number): string | undefined {
  return scanString(src, i)?.value;
}

const skipBlank = (src: string, i: number): number => {
  while (src[i] === ' ' || src[i] === '\t') i++;
  return i;
};

/** A dotted key at `src[i]` (bare, `"basic"` or `'literal'` parts): its parts and where it ends. */
function scanKey(src: string, i: number): { parts: string[]; end: number } | undefined {
  const parts: string[] = [];
  for (;;) {
    i = skipBlank(src, i);
    const bare = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 256));
    if (bare) {
      parts.push(bare[0]);
      i += bare[0].length;
    } else if ((src[i] === '"' || src[i] === "'") && !src.startsWith(src[i]!.repeat(3), i)) {
      const s = scanString(src, i);
      if (s?.value === undefined) return undefined;
      parts.push(s.value);
      i = s.end;
    } else return undefined;
    i = skipBlank(src, i);
    if (src[i] !== '.') return { parts, end: i };
    i++;
  }
}

/** End of the value at `src[i]`: a string, an array or inline table (nesting, strings and comments skipped), or the rest of the line. */
function skipValue(src: string, i: number): number {
  const s = scanString(src, i);
  if (s) return s.end;
  if (src[i] !== '[' && src[i] !== '{') {
    while (i < src.length && src[i] !== '\n' && src[i] !== '#') i++;
    return i;
  }
  let depth = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      const str = scanString(src, i);
      if (!str) return src.indexOf('\n', i) < 0 ? src.length : src.indexOf('\n', i);
      i = str.end;
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return i + 1;
    i++;
  }
  return i;
}

/**
 * The entries of a TOML document in order: every table header (`header: true`, `at: -1`) and every key/value pair
 * with its full path (table + dotted key) and the offset of its value. Multi-line values are skipped whole, so a
 * line inside a string never reads as a header. Keys under `[[array.tables]]` get a path no lookup matches.
 */
function* tomlEntries(src: string): Generator<{ path: string[]; at: number; header?: true }> {
  let table: string[] = [];
  let i = 0;
  while (i < src.length) {
    i = skipBlank(src, i);
    const c = src[i];
    if (c === '\n' || c === '\r') {
      i++;
      continue;
    }
    let next: number | undefined;
    if (c === '[') {
      const aot = src[i + 1] === '[';
      const k = scanKey(src, i + (aot ? 2 : 1));
      const close = aot ? ']]' : ']';
      if (k && src.startsWith(close, k.end)) {
        table = aot ? ['[[', ...k.parts] : k.parts;
        if (!aot) yield { path: table, at: -1, header: true };
        next = k.end + close.length;
      }
    } else if (c !== '#' && c !== undefined) {
      const k = scanKey(src, i);
      if (k && src[k.end] === '=') {
        const at = skipBlank(src, k.end + 1);
        yield { path: [...table, ...k.parts], at };
        next = skipValue(src, at);
      }
    }
    // Whatever is left on the line (a comment, or a line this reader does not understand) is skipped.
    const nl = src.indexOf('\n', next ?? i);
    i = nl < 0 ? src.length : nl + 1;
  }
}

const samePath = (a: string[], b: string[]): boolean => a.length === b.length && a.every((p, k) => p === b[k]);

/**
 * A string key of a TOML document: `{ found: false }` when absent, `{ found: true, value }` when read,
 * `{ found: true }` when present in a form this reader does not decode.
 */
export function tomlStringAt(src: string, path: string[]): { found: boolean; value?: string } {
  for (const e of tomlEntries(src)) {
    if (e.header || !samePath(e.path, path)) continue;
    const value = tomlString(src, e.at);
    return value === undefined ? { found: true } : { found: true, value };
  }
  return { found: false };
}

/** `developer_instructions` of one TOML table (`''` = top level, `profiles.fast` = `[profiles.fast]`). */
export function tomlDeveloperInstructions(src: string, table = ''): { found: boolean; value?: string } {
  const parts = table ? scanKey(table, 0)?.parts : [];
  return parts ? tomlStringAt(src, [...parts, 'developer_instructions']) : { found: false };
}

/** An array of strings at `src[i]` (`["a", 'b']`); undefined for anything else. */
function tomlStringArray(src: string, i: number): string[] | undefined {
  if (src[i] !== '[') return undefined;
  const out: string[] = [];
  for (i++; ; ) {
    while (/[\s,]/.test(src[i] ?? '') || src[i] === '#') {
      if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++;
      else i++;
    }
    if (src[i] === ']') return out;
    const s = scanString(src, i);
    if (s?.value === undefined) return undefined;
    out.push(s.value);
    i = s.end;
  }
}

/** The last value of a clap option (`-x v`, `-xv`, `-x=v`, `--long v`, `--long=v`), up to `--`. */
function optionValue(args: string[], short: string, longs: string[]): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (a === `-${short}` || longs.some((l) => a === `--${l}`)) {
      if (args[i + 1] !== undefined) value = args[++i];
    } else if (a.startsWith(`-${short}`) && !a.startsWith('--')) value = a.slice(2).replace(/^=/, '');
    else {
      const l = longs.find((l) => a.startsWith(`--${l}=`));
      if (l) value = a.slice(l.length + 3);
    }
  }
  return value;
}

/** Codex's `-p`/`--profile` (0.134+) or `--profile-v2` (0.131-0.133) value; Codex accepts `[A-Za-z0-9_-]+` only. */
export function codexProfileArg(args: string[]): string | undefined {
  const name = optionValue(args, 'p', ['profile', 'profile-v2']);
  return name !== undefined && /^[A-Za-z0-9_-]+$/.test(name) ? name : undefined;
}

const read = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
/** The trust-map spellings of a directory, as Codex looks them up: canonical path first, then as given. */
const trustKeys = (p: string): string[] => [...new Set([real(p), p])];

/** A `.git` file's `gitdir:` target, resolved against its folder (Codex reads at most 64 KiB, never through a link). */
function gitdirOf(dotGit: string): string | undefined {
  try {
    const st = lstatSync(dotGit);
    if (!st.isFile() || st.size > 64 * 1024) return undefined;
  } catch {
    return undefined;
  }
  const target = /^gitdir:\s*(.+?)\s*$/.exec(read(dotGit)?.trim() ?? '')?.[1];
  return target ? resolve(dirname(dotGit), target) : undefined;
}

/**
 * The repository root Codex checks trust against (git-utils trust.rs): the nearest checkout from `cwd`, or for a
 * linked worktree the main checkout that owns it. Undefined when that cannot be established.
 */
function gitTrustRoot(cwd: string): string | undefined {
  let root: string | undefined;
  for (let dir = isDir(cwd) ? cwd : dirname(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit) && (!isDir(dotGit) || existsSync(join(dotGit, 'HEAD')))) {
      root = dir;
      break;
    }
    if (dirname(dir) === dir) return undefined;
  }
  const dotGit = join(root, '.git');
  if (isDir(dotGit)) return root;
  const gitDir = gitdirOf(dotGit);
  if (!gitDir || !isDir(gitDir) || lstatSync(gitDir).isSymbolicLink()) return undefined;
  const canonical = real(gitDir);
  if (basename(dirname(canonical)) !== 'worktrees') return undefined;
  const common = dirname(dirname(canonical));
  const registered = read(join(canonical, 'gitdir'))?.trim();
  const commondir = read(join(canonical, 'commondir'))?.trim();
  if (!registered || !commondir) return undefined;
  const worktreeDotGit = resolve(canonical, registered);
  if (basename(worktreeDotGit) !== '.git' || real(dirname(worktreeDotGit)) !== real(root) || real(resolve(canonical, commondir)) !== common) return undefined;
  const mainRoot = dirname(dirname(dirname(gitDir)));
  const mainDotGit = join(mainRoot, '.git');
  const mainGitDir = isDir(mainDotGit) ? mainDotGit : gitdirOf(mainDotGit);
  return mainGitDir && real(mainGitDir) === common ? mainRoot : undefined;
}

/** Codex's project root: the nearest directory from `cwd` holding a marker (`.git` only with a HEAD), else `cwd`. */
function projectRoot(cwd: string, markers: string[]): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const m of markers) {
      const p = join(dir, m);
      if (existsSync(p) && !(m === '.git' && isDir(p) && !existsSync(join(p, 'HEAD')))) return dir;
    }
    if (dirname(dir) === dir) return cwd;
  }
}

/** Whether a user config holds Codex's legacy profile `name`: a `[profiles.<name>]` table or `profile = "<name>"`. */
function legacyProfile(src: string | undefined, name: string): boolean {
  if (src === undefined) return false;
  for (const e of tomlEntries(src)) {
    if (e.path[0] === 'profiles' && e.path[1] === name) return true;
    if (!e.header && e.path.length === 1 && e.path[0] === 'profile' && tomlString(src, e.at) === name) return true;
  }
  return false;
}

/** The system config Codex layers below the user's (config loader: `/etc/codex/config.toml`, or ProgramData on Windows). */
const systemConfig = (env: NodeJS.ProcessEnv): string =>
  process.platform === 'win32' ? join(env.ProgramData ?? 'C:\\ProgramData', 'OpenAI', 'Codex', 'config.toml') : '/etc/codex/config.toml';

/**
 * The configured `developer_instructions` for this Codex run, as Codex's config loader layers them (verified on
 * codex-cli 0.172.0), highest precedence first:
 * - project `.codex/config.toml` from `cwd` up to the project root, nearest first, each only when its directory,
 *   the project root or the repository root is `trusted` in `[projects."<path>"]` (an untrusted layer is ignored);
 * - the profile layer `$CODEX_HOME/<name>.config.toml` of `-p`/`--profile` (`--profile-v2` before 0.134);
 * - `$CODEX_HOME/config.toml`;
 * - the system config.
 * Project layers are looked up from `-C`/`--cd` when given. `--ignore-user-config` drops the user and profile layers. A legacy `[profiles.<name>]` table is never a source:
 * Codex never read `developer_instructions` from it, and since 0.134 `-p <name>` refuses to start while it exists.
 * `unreadable` names the file when the value is there but not decodable.
 */
export function codexDeveloperInstructions(args: string[], env: NodeJS.ProcessEnv, cwd = process.cwd()): { value?: string; unreadable?: string } {
  const home = env.CODEX_HOME ?? join(homedir(), '.codex');
  const dashDash = args.indexOf('--');
  const ignoreUser = (dashDash < 0 ? args : args.slice(0, dashDash)).includes('--ignore-user-config');
  const profile = codexProfileArg(args);
  const userFile = join(home, 'config.toml');
  // Lowest precedence first.
  const base: string[] = [systemConfig(env)];
  if (!ignoreUser) base.push(userFile);
  const sources = new Map(base.map((f) => [f, read(f)]));
  // With a legacy `[profiles.<name>]` table or `profile = "<name>"`, `-p <name>` selects that table up to Codex 0.133
  // (no profile layer) and refuses to start from 0.134: either way the profile layer is not read.
  if (profile && !ignoreUser && !legacyProfile(sources.get(userFile), profile)) {
    const file = join(home, `${profile}.config.toml`);
    base.push(file);
    sources.set(file, read(file));
  }

  const trust = new Map<string, string>();
  let markers = ['.git'];
  for (const src of sources.values()) {
    if (src === undefined) continue;
    for (const e of tomlEntries(src)) {
      if (e.header) continue;
      if (e.path.length === 3 && e.path[0] === 'projects' && e.path[2] === 'trust_level') {
        const level = tomlString(src, e.at);
        if (level !== undefined) trust.set(e.path[1]!, level);
      } else if (e.path.length === 1 && e.path[0] === 'project_root_markers') markers = tomlStringArray(src, e.at) ?? markers;
    }
  }

  // `-C`/`--cd` is the directory Codex discovers project layers from (verified on 0.172.0).
  const dir0 = resolve(cwd, optionValue(args, 'C', ['cd']) ?? '.');
  const root = markers.length ? projectRoot(dir0, markers) : dir0;
  const repo = gitTrustRoot(dir0);
  const rootKeys = [...trustKeys(root), ...(repo ? trustKeys(repo) : [])];
  const layers: string[] = [];
  for (let dir = dir0; ; dir = dirname(dir)) {
    const dotCodex = join(dir, '.codex');
    if (isDir(dotCodex) && resolve(dotCodex) !== resolve(home) && real(dotCodex) !== real(home)) {
      const key = [...trustKeys(dir), ...rootKeys].find((k) => trust.has(k));
      if (key !== undefined && trust.get(key) === 'trusted') layers.push(join(dotCodex, 'config.toml'));
    }
    if (dir === root || dirname(dir) === dir) break;
  }
  layers.push(...base.slice().reverse());

  for (const file of layers) {
    const src = sources.get(file) ?? read(file);
    if (src === undefined) continue;
    const r = tomlStringAt(src, ['developer_instructions']);
    if (!r.found) continue;
    return r.value === undefined ? { unreadable: file } : { value: r.value };
  }
  return {};
}
