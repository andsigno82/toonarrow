import { statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { displayPath, hashText, isBinary, splitTarget } from './files.ts';
import { lookupSymbol, symbolProblem, syntaxIssues } from './outline.ts';
import type { SyntaxIssue } from './outline.ts';
import { mcpBudget, search } from './search.ts';
import type { Budget } from './search.ts';
import type { Session } from './session.ts';

export interface EditItem {
  file_path: string;
  /** Omit to create a file (or, with overwrite, to replace it whole). */
  old_string?: string;
  new_string: string;
  replace_all?: boolean;
  overwrite?: boolean;
}

class EditError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Lines in a snippet or file; a trailing newline does not start a new line. */
const lineCount = (s: string): number => (s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0));
const lineAt = (text: string, offset: number): number => lineCount(text.slice(0, offset + 1)) || 1;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineOffsets(text: string, range: [number, number] | undefined): [number, number] {
  if (!range) return [0, text.length];
  const lines = text.split('\n');
  let start = 0;
  for (let i = 0; i < range[0] - 1 && i < lines.length; i++) start += lines[i]!.length + 1;
  let end = start;
  for (let i = range[0] - 1; i < range[1] && i < lines.length; i++) end += lines[i]!.length + 1;
  return [start, Math.min(end, text.length)];
}

/** Tolerates trailing whitespace and typographic quotes, nothing else. */
function tolerantPattern(old: string): RegExp {
  const body = old
    .split('\n')
    .map((l) =>
      escapeRe(l.replace(/[ \t]+$/, ''))
        .replace(/['‘’]/g, "['‘’]")
        .replace(/["“”]/g, '["“”]'),
    )
    .join('[ \\t]*\\n');
  return new RegExp(body, 'g');
}

interface Match {
  index: number;
  length: number;
}

/** An edit with its `#start-end` lines or `#Class.method` symbol split off the path. */
type ScopedItem = EditItem & { range?: [number, number]; symbol?: string };

interface EditContext {
  session: Session;
  cwd: string;
  /** Room for the file content a `stale` error carries, shared by the files of one call. */
  budget: Budget;
}

function findMatches(text: string, old: string, range: [number, number] | undefined): { matches: Match[]; tolerant: boolean } {
  const [lo, hi] = lineOffsets(text, range);
  const exact: Match[] = [];
  for (let i = text.indexOf(old, lo); i >= 0 && i + old.length <= hi; i = text.indexOf(old, i + old.length)) exact.push({ index: i, length: old.length });
  if (exact.length) return { matches: exact, tolerant: false };
  const re = tolerantPattern(old);
  re.lastIndex = lo;
  const tolerant: Match[] = [];
  for (let m = re.exec(text); m && m.index + m[0].length <= hi; m = re.exec(text)) {
    tolerant.push({ index: m.index, length: m[0].length });
    if (!m[0].length) re.lastIndex++;
  }
  return { matches: tolerant, tolerant: true };
}

function notFoundHint(text: string, old: string): string {
  const probe = old.split('\n').map((l) => l.trim()).find((l) => l.length >= 4);
  if (!probe) return '';
  const lines = text.split('\n');
  const near = lines.flatMap((l, i) => (l.includes(probe) ? [i + 1] : [])).slice(0, 3);
  return near.length ? ` The line "${probe.slice(0, 60)}" appears at line(s) ${near.join(', ')}: re-read that area and copy old_string exactly.` : '';
}

/** The lines `#symbol` names in `text`; an error listing the candidates or the top-level symbols otherwise. */
async function symbolRange(abs: string, rel: string, text: string, symbol: string): Promise<[number, number]> {
  const r = await lookupSymbol(abs, text, symbol);
  if ('found' in r) return [r.found.start, r.found.end];
  const code = 'unsupported' in r ? 'no_outline' : 'candidates' in r ? 'ambiguous_symbol' : 'symbol_not_found';
  throw new EditError(code, symbolProblem(rel, symbol, r).join('\n  '));
}

const STALE_LINES = 60;
const STALE_CONTEXT = 5;

/**
 * The lines of the current file an edit was aimed at: its scope, else where old_string (or the first of its distinctive
 * lines still there) is now, with some context; the whole file when it is short. At most STALE_LINES lines.
 */
async function staleRegion(abs: string, text: string, items: ScopedItem[]): Promise<[number, number] | undefined> {
  const total = lineCount(text);
  const cap = (lo: number, hi: number): [number, number] => [lo, Math.min(hi, total, lo + STALE_LINES - 1)];
  for (const item of items) {
    if (item.old_string === undefined || item.old_string === '') continue;
    let range = item.range;
    if (item.symbol) {
      const r = await lookupSymbol(abs, text, item.symbol);
      if (!('found' in r)) continue;
      range = [r.found.start, r.found.end];
    }
    if (range) {
      if (range[0] <= total) return cap(range[0], range[1]);
      continue;
    }
    const { matches } = findMatches(text, item.old_string, undefined);
    let at: [number, number] | undefined;
    if (matches.length) {
      const first = lineAt(text, matches[0]!.index);
      at = [first, first + Math.max(0, lineCount(item.old_string) - 1)];
    } else {
      const lines = text.split('\n');
      for (const probe of item.old_string.split('\n').map((l) => l.trim()).filter((l) => l.length >= 4)) {
        const n = lines.findIndex((l) => l.includes(probe)) + 1;
        if (n) {
          at = [n, n];
          break;
        }
      }
    }
    if (at) return cap(Math.max(1, at[0] - STALE_CONTEXT), at[1] + STALE_CONTEXT);
  }
  return total && total <= STALE_LINES ? [1, total] : undefined;
}

/**
 * The `stale` error with the current lines the edit was aimed at, read through Search: they are numbered, budgeted and
 * recorded in the session exactly as `Search("rel#A-B")` would record them. Like any range read that marks the file
 * seen with its current hash, so a retry against these lines passes the read-gate; old_string must still match on disk.
 */
async function staleError(abs: string, rel: string, original: string, items: ScopedItem[], ctx: EditContext): Promise<EditError> {
  const text = original.replace(/\r\n/g, '\n');
  const region = await staleRegion(abs, text, items);
  if (!region) return new EditError('stale', `file changed on disk since you read it; read it again with Search({ patterns: "${rel}" })`);
  const [lo, hi] = region;
  const current = await search({ patterns: [`${rel}#${lo}-${hi}`] }, ctx.session, ctx.cwd, undefined, ctx.budget);
  return new EditError('stale', `file changed on disk since you read it; its current lines ${lo}-${hi} follow and now count as read: retry the edit against them\n${current}`);
}

const MAX_SYNTAX_REPORTS = 5;
const MAX_CONTEXT_CHARS = 200;

/**
 * Syntax errors the edit introduced (Aider's lint after each edit): tree-sitter parses the file before and after,
 * errors already there are matched by their key (message and line text) and left out. The edit stays applied.
 */
async function introducedErrors(abs: string, before: string, after: string): Promise<string> {
  let next: SyntaxIssue[] | undefined;
  let old: SyntaxIssue[] | undefined;
  try {
    next = await syntaxIssues(abs, after);
    if (!next?.length) return '';
    old = before ? await syntaxIssues(abs, before) : [];
  } catch {
    return '';
  }
  const known = new Map<string, number>();
  for (const i of old ?? []) known.set(i.key, (known.get(i.key) ?? 0) + 1);
  const added = next.filter((i) => {
    const n = known.get(i.key) ?? 0;
    if (n) known.set(i.key, n - 1);
    return !n;
  });
  if (!added.length) return '';
  const lines = after.split('\n');
  const out = [`  syntax errors introduced by this edit (it is applied; fix them with another edit):`];
  for (const i of added.slice(0, MAX_SYNTAX_REPORTS)) {
    out.push(`  line ${i.line}: ${i.message}`);
    for (let n = Math.max(1, i.line - 1); n <= Math.min(lineCount(after), i.line + 1); n++) {
      const l = lines[n - 1]!;
      out.push(`  ${n}\t${l.length > MAX_CONTEXT_CHARS ? `${l.slice(0, MAX_CONTEXT_CHARS)}…` : l}`);
    }
  }
  if (added.length > MAX_SYNTAX_REPORTS) out.push(`  +${added.length - MAX_SYNTAX_REPORTS} more`);
  return `\n${out.join('\n')}`;
}

async function editFile(abs: string, rel: string, items: ScopedItem[], ctx: EditContext): Promise<string> {
  const { session } = ctx;
  let original: string | undefined;
  try {
    const buf = await readFile(abs);
    if (isBinary(buf)) throw new EditError('binary', 'binary files cannot be edited');
    original = buf.toString('utf8');
  } catch (e) {
    if (e instanceof EditError) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  const creating = original === undefined || original.trim() === '';
  const first = items[0]!;
  if (first.old_string === undefined && !first.overwrite && !creating) {
    throw new EditError('create_exists', 'file exists and is not empty: use old_string to edit it, or overwrite: true to replace it whole');
  }
  if (!creating) {
    const seen = session.seenHash(abs);
    if (!seen) throw new EditError('not_in_session', `file has not been read in this session; read it first with Search({ patterns: "${rel}" })`);
    if (seen !== hashText(original!)) throw await staleError(abs, rel, original!, items, ctx);
  } else if (items.some((i) => i.old_string !== undefined && original === undefined)) {
    throw new EditError('missing', 'file does not exist: omit old_string to create it');
  }

  const crlf = original?.includes('\r\n') ?? false;
  let text = crlf ? original!.replace(/\r\n/g, '\n') : (original ?? '');
  const before = text;
  let firstLine = Number.MAX_SAFE_INTEGER;
  let lastLine = 0;
  let added = 0;
  let removed = 0;
  const notes: string[] = [];

  for (const item of items) {
    if (item.old_string === undefined) {
      removed += lineCount(text);
      text = item.new_string;
      added += lineCount(text);
      firstLine = 1;
      lastLine = Math.max(lastLine, lineCount(text));
      continue;
    }
    if (item.old_string === '') throw new EditError('empty_old_string', 'old_string is empty: omit it to create a file');
    // A symbol is resolved against the text as the earlier edits of this call left it, like a line scope.
    const range = item.symbol ? await symbolRange(abs, rel, text, item.symbol) : item.range;
    const { matches, tolerant } = findMatches(text, item.old_string, range);
    if (!matches.length) {
      const scope = item.symbol ? ` in ${item.symbol} (lines ${range![0]}-${range![1]})` : range ? ` in lines ${range[0]}-${range[1]}` : '';
      throw new EditError('not_found', `old_string not found${scope}.${notFoundHint(text, item.old_string)}`);
    }
    if (matches.length > 1 && !item.replace_all) {
      const at = matches.slice(0, 5).map((m) => lineAt(text, m.index));
      throw new EditError('ambiguous', `old_string occurs ${matches.length} times (lines ${at.join(', ')}); add surrounding context, scope it with "${rel}#<start>-<end>" or "${rel}#<symbol>", or pass replace_all`);
    }
    if (tolerant) notes.push('matched ignoring trailing whitespace/quote style');
    for (const m of [...matches].reverse()) {
      const start = lineAt(text, m.index);
      text = text.slice(0, m.index) + item.new_string + text.slice(m.index + m.length);
      firstLine = Math.min(firstLine, start);
      lastLine = Math.max(lastLine, start + Math.max(0, lineCount(item.new_string) - 1));
      removed += lineCount(item.old_string);
      added += lineCount(item.new_string);
    }
  }

  const next = crlf ? text.replace(/\n/g, '\r\n') : text;
  if (next === original) return `${rel} (unchanged: the edit produces identical content)`;
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, next);
  session.markSeen(abs, hashText(next));
  const note = notes.length ? ` — ${[...new Set(notes)].join('; ')}` : '';
  const syntax = await introducedErrors(abs, before, text);
  if (original === undefined) return `${rel} (created, ${lineCount(text)} lines)${note}${syntax}`;
  return `${rel}#${firstLine}-${Math.max(firstLine, lastLine)} (modified, +${added} -${removed} lines)${note}${syntax}`;
}

const isFile = (abs: string): boolean => {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
};

/**
 * The file and scope of an edit. `#start-end` always splits; `#Class.method` only for an edit with old_string whose
 * whole file_path is not an existing file while the part before `#` is: creating `notes#draft` still creates it.
 */
function scopeOf(item: EditItem, cwd: string): { abs: string; range?: [number, number]; symbol?: string } {
  const { path, range, symbol } = splitTarget(item.file_path);
  if (symbol && (item.old_string === undefined || isFile(resolve(cwd, item.file_path)) || !isFile(resolve(cwd, path)))) {
    return { abs: resolve(cwd, item.file_path) };
  }
  return { abs: resolve(cwd, path), range, symbol };
}

/** Applies edits grouped per file; each file is atomic, files are independent. */
export async function edit(items: EditItem[], session: Session, cwd: string): Promise<{ text: string; isError: boolean }> {
  const groups = new Map<string, { rel: string; items: ScopedItem[] }>();
  for (const item of items) {
    const { abs, range, symbol } = scopeOf(item, cwd);
    const g = groups.get(abs) ?? { rel: displayPath(cwd, abs), items: [] };
    g.items.push({ ...item, range, symbol });
    groups.set(abs, g);
  }
  const ctx: EditContext = { session, cwd, budget: mcpBudget() };
  const out: string[] = [];
  let failed = 0;
  for (const [abs, g] of groups) {
    try {
      out.push(await editFile(abs, g.rel, g.items, ctx));
    } catch (e) {
      failed++;
      const code = e instanceof EditError ? e.code : 'io_error';
      out.push(`✗ ${g.rel} (${code})\n  ${(e as Error).message}`);
    }
  }
  if (failed) out.push(`${groups.size - failed} applied · ${failed} failed.`);
  return { text: out.join('\n'), isError: failed === groups.size };
}
