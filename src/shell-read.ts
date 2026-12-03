import { resolve } from 'node:path';
import { isCompound, isLineFilter, isSetupStep, splitChain, splitPipe, stripRedirections } from './compress/shell/common.ts';

/**
 * Shell commands that only read files Search can serve as well: `cat file`, `head -n N file`, `sed -n 'A,Bp' file`,
 * `grep`/`rg` with paths and options Search reproduces, `find` with name tests, alone or as a chain of such reads
 * (with `cd`, assignments and `echo` separators between them). Used by the Claude Code PreToolUse hook to redirect
 * them to mcp__toonarrow__Search; anything else runs (`tail`, `ls -l`, `wc`, `awk`, write redirections, `| tee`,
 * options Search cannot reproduce, one non-read step in the chain). After each read only line selectors (`head`,
 * `sort`, plain `grep`…), `cat -n` and `cut -c` may follow. `cmd | cat` is the escape hatch and runs.
 */
export interface SearchCall {
  patterns: string[];
  path?: string;
  contentRegex?: string;
  ignoreCase?: boolean;
  context?: number;
  mode?: 'paths' | 'content' | 'count';
}

export interface ShellRead {
  /** What the command does, for the deny message: "cat", "sed -n", "grep"…, one per read in the chain. */
  kinds: string[];
  /** Search calls that serve the same reads, in order. */
  searches: SearchCall[];
}

const tokenize = (s: string): string[] => (s.match(/'[^']*'|"(?:\\.|[^"\\])*"|\S+/g) ?? []).map((t) => t.replace(/^(['"])(.*)\1$/s, '$2'));

/** Device and process files are not regular files Search can read. */
const readable = (p: string): boolean => p !== '-' && !/^\/(dev|proc|sys)\//.test(p);

/** `echo` or `printf` with literal arguments: the separators agents print between reads. */
const isSeparator = (step: string): boolean => !isCompound(step) && /^(echo|printf)(\s|$)/.test(step) && !step.includes('$');

/** Filters after a read that only select or trim whole lines; Search numbers and clips lines itself. */
const isReadFilter = (f: string): boolean => isLineFilter(f) || /^cat\s+-n$/.test(f) || /^cut\s+-c\s*1?-\d+$/.test(f);

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `cat`, `head` and `sed` print the files a glob names: Search lists them unless asked for content. */
const contentRead = (patterns: string[]): SearchCall => (patterns.some((p) => /[*?[{]/.test(p)) ? { patterns, mode: 'content' } : { patterns });

/**
 * A grep basic regular expression as a JavaScript one: `\|`, `\(`, `\)`, `\{`, `\}`, `\+`, `\?` are operators there
 * and the bare characters are literals. Undefined for POSIX classes (`[[:alpha:]]`), which JavaScript reads differently.
 */
function basicToJs(re: string): string | undefined {
  if (re.includes('[:')) return undefined;
  let out = '';
  for (let i = 0; i < re.length; i++) {
    const c = re[i]!;
    if (c === '\\' && i + 1 < re.length) {
      const n = re[++i]!;
      out += '|(){}+?'.includes(n) ? n : `\\${n}`;
    } else out += '|(){}+?'.includes(c) ? `\\${c}` : c;
  }
  return out;
}

function catRead(args: string[]): SearchCall | undefined {
  if (!args.length || args.some((a) => (a.startsWith('-') && a !== '-n') || !readable(a))) return undefined;
  const files = args.filter((a) => a !== '-n');
  return files.length ? contentRead(files) : undefined;
}

function headRead(args: string[]): SearchCall | undefined {
  let n = 10;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let m: RegExpExecArray | null;
    if ((m = /^-(\d+)$/.exec(a) ?? /^--lines=(\d+)$/.exec(a) ?? /^-n(\d+)$/.exec(a))) n = Number(m[1]);
    else if (a === '-n' && /^\d+$/.test(args[i + 1] ?? '')) n = Number(args[++i]);
    else if (a.startsWith('-') || !readable(a)) return undefined;
    else files.push(a);
  }
  return files.length && n > 0 ? contentRead(files.map((f) => `${f}#1-${n}`)) : undefined;
}

/** `sed -n 'Ap'` or `sed -n 'A,Bp'` on files: a line range. Any other script or option may rewrite the lines. */
function sedRead(args: string[]): SearchCall | undefined {
  const opts = args.filter((a) => a.startsWith('-'));
  const rest = args.filter((a) => !a.startsWith('-'));
  if (!opts.length || opts.some((o) => !/^-[nEr]+$/.test(o)) || !opts.some((o) => o.includes('n'))) return undefined;
  const m = /^(\d+)(?:,(\d+|\$))?p$/.exec(rest[0] ?? '');
  const files = rest.slice(1);
  if (!m || !files.length || !files.every(readable)) return undefined;
  const range = m[2] === '$' ? `#${m[1]}` : `#${m[1]}-${m[2] ?? m[1]}`;
  return contentRead(files.map((f) => f + range));
}

// grep options Search reproduces: recursion, line numbers, case, fixed strings, file names, context, counts, file lists.
const GREP_FLAGS = 'rRnHhiEFsIw';

function grepRead(prog: string, args: string[]): SearchCall | undefined {
  const given: string[] = [];
  let ignoreCase = false;
  let fixed = prog === 'fgrep';
  let extended = prog !== 'grep';
  let word = false;
  let context = 0;
  let mode: 'paths' | 'count' | undefined;
  const include: string[] = [];
  const operands: string[] = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let m: RegExpExecArray | null;
    if (!options || !a.startsWith('-') || a === '-') operands.push(a);
    else if (a === '--') options = false;
    else if ((m = /^--include=(.+)$/.exec(a) ?? (prog === 'rg' ? /^--glob=(.+)$/.exec(a) : null))) include.push(m[1]!);
    else if (prog === 'rg' && (a === '-g' || a === '--glob') && args[i + 1]) include.push(args[++i]!);
    else if ((m = /^--(?:context|after-context|before-context)=(\d+)$/.exec(a))) context = Math.max(context, Number(m[1]));
    else if (a === '--ignore-case') ignoreCase = true;
    else if (a === '--fixed-strings') fixed = true;
    else if (a === '--extended-regexp') extended = true;
    else if (a === '--line-number' || a === '--recursive' || a === '--no-messages') continue;
    else if (a.startsWith('--')) return undefined;
    else {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if ('ABC'.includes(c) || c === 'e') {
          const value = a.slice(j + 1) || args[++i];
          if (value === undefined) return undefined;
          if (c === 'e') given.push(value);
          else if (/^\d+$/.test(value)) context = Math.max(context, Number(value));
          else return undefined;
          break;
        }
        if (c === 'l') mode = 'paths';
        else if (c === 'c') mode = 'count';
        else if (c === 'i') ignoreCase = true;
        else if (c === 'F') fixed = true;
        else if (c === 'E') extended = true;
        else if (c === 'w') word = true;
        else if (!GREP_FLAGS.includes(c) || (prog === 'rg' && 'rR'.includes(c))) return undefined;
      }
    }
  }
  if (!given.length && operands.length) given.push(operands.shift()!);
  // grep without paths reads stdin; rg searches the working directory.
  const paths = operands.length ? operands : prog === 'rg' ? ['.'] : [];
  if (!given.length || !paths.length || !paths.every(readable)) return undefined;
  const parts = given.map((p) => (fixed ? escapeRegex(p) : extended ? (p.includes('[:') ? undefined : p) : basicToJs(p)));
  if (parts.some((p) => p === undefined)) return undefined;
  let regex = parts.length === 1 ? parts[0]! : parts.map((p) => `(?:${p})`).join('|');
  if (word) regex = `\\b(?:${regex})\\b`;
  try {
    new RegExp(regex);
  } catch {
    return undefined; // a pattern JavaScript's regex syntax cannot take
  }
  const globs = include.length ? include : ['*'];
  const patterns = paths.flatMap((p) => (/[*?[]/.test(p) || /\.[A-Za-z0-9]+$/.test(p) ? [p] : globs.map((g) => `${p.replace(/\/$/, '')}/**/${g}`)));
  return { patterns, contentRegex: regex, ...(ignoreCase ? { ignoreCase } : {}), ...(context ? { context } : {}), ...(mode ? { mode } : {}) };
}

/**
 * `find` with `-name` tests (alternatives joined by `-o`), `-type f` and `-maxdepth`: Search globs list the same files.
 * Negation, `-path`, `-iname`, other tests (`-newer`, `-size`, `-type d`) and actions (`-exec`, `-delete`) run.
 */
const FIND_TESTS = new Set(['-name', '-type', '-maxdepth', '-print', '-o', '-or', '(', ')']);

function findRead(args: string[]): SearchCall | undefined {
  const first = args.findIndex((a) => a.startsWith('-') || a === '!' || a === '(');
  const roots = first < 0 ? args : args.slice(0, first);
  const tests = first < 0 ? [] : args.slice(first);
  const names: string[] = [];
  let maxDepth = Infinity;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i]!;
    if (!FIND_TESTS.has(t)) return undefined;
    if (t === '-name' || t === '-type' || t === '-maxdepth') {
      const v = tests[++i];
      if (v === undefined) return undefined;
      if (t === '-name') names.push(v);
      else if (t === '-type' && v !== 'f') return undefined;
      else if (t === '-maxdepth') {
        if (!/^\d+$/.test(v) || Number(v) < 1) return undefined;
        maxDepth = Number(v);
      }
    }
  }
  // Only depth 1 and unlimited have a glob form (`dir/x`, `dir/**/x`); several names must be alternatives.
  if (maxDepth !== 1 && maxDepth !== Infinity) return undefined;
  if (names.length > 1 && tests.filter((t) => t === '-o' || t === '-or').length !== names.length - 1) return undefined;
  const dirs = roots.length ? roots : ['.'];
  if (!dirs.every(readable)) return undefined;
  const globs = names.length ? names : ['*'];
  const sep = maxDepth === 1 ? '/' : '/**/';
  return { patterns: dirs.flatMap((d) => globs.map((g) => `${d.replace(/\/$/, '')}${sep}${g}`)), mode: 'paths' };
}

/** One pipeline step that only reads files: the read and its Search equivalent, or undefined. */
function readStep(step: string): { kind: string; search: SearchCall } | undefined {
  const [producer = '', ...filters] = splitPipe(step);
  if (!filters.every(isReadFilter)) return undefined;
  // Output written to a file (`> f`, `| tee f`) is not a read Search can stand in for.
  if (/(^|[^\d&])>|&>|\d>(?!&\d|\/dev\/null)/.test(producer.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''")) || filters.some((f) => /^tee\b/.test(f))) return undefined;
  const target = stripRedirections(producer);
  if (!target || isCompound(target) || /\|\|/.test(target)) return undefined;
  const tokens = tokenize(target);
  const prog = (tokens[0] ?? '').split('/').pop() ?? '';
  const args = tokens.slice(1);
  let search: SearchCall | undefined;
  let kind = prog;
  if (prog === 'cat') search = catRead(args);
  else if (prog === 'head') search = headRead(args);
  else if (prog === 'sed') {
    search = sedRead(args);
    kind = 'sed -n';
  } else if (prog === 'grep' || prog === 'egrep' || prog === 'fgrep' || prog === 'rg') search = grepRead(prog, args);
  else if (prog === 'find') search = findRead(args);
  return search ? { kind, search } : undefined;
}

/** `cd d` from `base`; a directory with a variable or `~` is left for the agent to expand, and so is what follows it. */
const joinDir = (base: string | undefined, d: string): string =>
  d.startsWith('/') || /^[$~]/.test(d) || base === undefined ? d : /[$~]/.test(base) ? `${base}/${d}` : resolve(base, d);

/**
 * The Search calls that serve `command`, or undefined when the command is not made only of file reads Search
 * reproduces. `cwd` is the shell's working directory (the hook's `cwd`): Search gets it, joined with the `cd` steps
 * before each read, as `path`.
 */
export function shellRead(command: string, cwd?: string): ShellRead | undefined {
  const trimmed = command.trim();
  if (/\|\s*cat\s*$/.test(trimmed)) return undefined;
  const kinds: string[] = [];
  const searches: SearchCall[] = [];
  let dir: string | undefined;
  for (const step of splitChain(trimmed)) {
    const t = tokenize(step);
    if (t[0] === 'cd' && t.length === 2 && t[1] !== '-' && !isCompound(step)) {
      dir = joinDir(dir ?? cwd, t[1]!);
      continue;
    }
    if (isSetupStep(step) || isSeparator(step)) continue;
    const read = readStep(step);
    if (!read) return undefined;
    const path = dir ?? cwd;
    kinds.push(read.kind);
    searches.push(path ? { ...read.search, path } : read.search);
  }
  return searches.length ? { kinds, searches } : undefined;
}

/**
 * True when the shell would expand something in `command` before the reads run: a variable, a command substitution or
 * a `~` path outside single quotes. `toonarrow search` gets literal strings, so these reads stay with the agent.
 */
export const shellExpands = (command: string): boolean => /[$`]|(^|[\s=:])~/.test(command.replace(/'[^']*'/g, "''"));

/** A word for sh, bash and zsh: single-quoted, with `'` written as `'\''`. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell command that runs `searches` through `toonarrow search` (src/mcp/cli-search.ts): what the Claude Code and
 * Codex PreToolUse hooks and the OpenCode plugin substitute for a shell command made only of file reads, so the model
 * gets Search's output in the same turn. `node` is the interpreter and its options, `cliPath` toonarrow's cli file,
 * `session` the pid that keys the state shared with the MCP server. One plain command: Claude Code's permission check flags a guard like
 * `[ -f cli ] || { …; }` as obfuscation (2.1.335). If the cli file is gone (toonarrow uninstalled mid-session) node
 * fails at once ("Cannot find module <cli>", exit code 1); the hook is gone with it, so the agent's retry runs the
 * original command. Not itself a read shellRead recognises: a rewritten command passes through the hook unchanged.
 */
export function searchCommand(searches: SearchCall[], node: string[], cliPath: string, session?: string): string {
  const call = JSON.stringify(searches.length === 1 ? searches[0] : searches);
  return [...node, cliPath, 'search', ...(session ? ['--session', session] : []), call].map(shellQuote).join(' ');
}
