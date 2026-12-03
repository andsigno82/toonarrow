import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { IMAGE_EXT, MAX_FILE_BYTES, MAX_IMAGE_BASE64, expand, hashText, isBinary, isPdf, sniffImage } from './files.ts';
import type { Target } from './files.ts';
import { lookupSymbol, outline, symbolProblem } from './outline.ts';
import type { OutlineSymbol } from './outline.ts';
import type { Session } from './session.ts';

/** An MCP content block of a Search result. */
export type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** A piece of output in order: a text line or an image block. */
type Part = string | Extract<Block, { type: 'image' }>;

export type SearchMode = 'paths' | 'content' | 'count';

export interface SearchParams {
  patterns: string[];
  path?: string;
  contentRegex?: string;
  ignoreCase?: boolean;
  /** Lines of context around each regex match. */
  context?: number;
  mode?: SearchMode;
  /** Structural outline instead of file content. */
  summary?: boolean;
}

const READ_LINES = 500;
const MAX_LINE_CHARS = 2000;
const MAX_MATCHES_PER_FILE = 50;
const MAX_CONTENT_FILES = 30;
const MAX_LISTED_FILES = 200;
const MAX_SCANNED_FILES = 5000;
const MAX_MATCHED_FILES = 100;

/**
 * Characters of text one Search result may carry. Claude Code 2.1.335 saves an MCP text result over 50000 characters
 * to a file and shows the model only its path, and Bash output over `bashOutputMaxChars` (30000) likewise: without
 * Read the model cannot open that file. Each budget stays under its limit with room for what Claude Code adds.
 */
export const MCP_OUTPUT_BUDGET = 45000;
export const CLI_OUTPUT_BUDGET = 28000;
/**
 * What an image block costs of the budget. Claude Code estimates an MCP result at text characters / 4 plus 1600 tokens
 * per image and, past half of MAX_MCP_OUTPUT_TOKENS (12500 of 25000), counts it for real and truncates it: 1600 tokens
 * are 6400 characters, so a result within MCP_OUTPUT_BUDGET stays under that check (measured, documentation/architecture.md).
 */
export const IMAGE_BUDGET_CHARS = 6400;

/** What is left of a result's budget: the views of one call, or of all the calls of one `toonarrow search` run. */
export class Budget {
  left: number;
  readonly imageChars: number;

  constructor(chars: number, imageChars: number) {
    this.left = chars;
    this.imageChars = imageChars;
  }
}

export const mcpBudget = (): Budget => new Budget(MCP_OUTPUT_BUDGET, IMAGE_BUDGET_CHARS);

const size = (n: number): string => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)}KB`);
const clip = (l: string): string => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…(+${l.length - MAX_LINE_CHARS} chars)` : l);
const numbered = (lines: string[], from: number, to: number): string[] => lines.slice(from - 1, to).map((l, i) => `${from + i}\t${clip(l)}`);

/** Characters of output lines joined by newlines (each line plus its separator). */
const charsOf = (lines: string[]): number => lines.reduce((n, l) => n + l.length + 1, 0);
const partsChars = (parts: Part[], imageChars: number): number => parts.reduce((n, p) => n + (typeof p === 'string' ? p.length + 1 : imageChars), 0);

/** Charges lines the budget does not decide about (one-line answers, notes reserved up front). */
function spend(budget: Budget, lines: string[]): string[] {
  budget.left -= charsOf(lines);
  return lines;
}

/** A target as the pattern that reads it again: its path and range, or its symbol. */
const patternOf = (t: Target): string => {
  if (t.symbol) return `${t.rel}#${t.symbol}`;
  return t.range ? `${t.rel}#${t.range[0]}${t.range[1] === Number.MAX_SAFE_INTEGER ? '' : `-${t.range[1]}`}` : t.rel;
};
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The files the budget leaves out after a cut, by path. The room for them is reserved before each file is added. */
function notRead(rest: Target[]): string[] {
  if (!rest.length) return [];
  return [`[+${rest.length} ${plural(rest.length, 'file', 'files')} not read: output budget; read ${plural(rest.length, 'it', 'them')} in another call]`, ...rest.map(patternOf)];
}

function notSearched(rest: Target[], paths: boolean): string[] {
  if (!rest.length) return [];
  const line = `[+${rest.length} ${plural(rest.length, 'file', 'files')} with matches not shown: output budget; search ${plural(rest.length, 'it', 'them')} in another call]`;
  return [line, ...(paths ? rest.map(patternOf) : [])];
}

/**
 * How many `body` lines fit in `room` after `head` and before `tail(k)`, the line naming where to resume when `k`
 * lines are kept: at least one and fewer than all, 0 when not even one fits.
 */
function longestPrefix(head: string[], body: string[], room: number, tail: (kept: number) => string): number {
  let used = charsOf(head) + charsOf(body);
  for (let k = body.length - 1; k >= 1; k--) {
    used -= body[k]!.length + 1;
    if (used + tail(k).length + 1 <= room) return k;
  }
  return 0;
}

/**
 * Characters Search kept out of the context against a complete read: the content an `[unchanged]` stub or an outline
 * stands for, the `grep -n` lines folded matches replace. Recorded by the MCP server (src/mcp-savings.ts).
 */
export interface Savings {
  chars: number;
}

/** The output of one file within the room it was given; `cut` when the budget stopped inside it. */
interface FileView {
  parts: Part[];
  cut?: boolean;
}

/** The content view of a file: header, numbered lines, continuation hint (a symbol's header names its lines instead). */
function contentView(t: Target, lines: string[], from: number, to: number): string[] {
  if (t.symbol) return [`${t.rel}#${t.symbol} (lines ${from}-${to} of ${lines.length}, ${size(t.size)}):`, ...numbered(lines, from, to)];
  const out = [`${t.rel} (${lines.length} lines, ${size(t.size)}):`, ...numbered(lines, from, to)];
  if (to < lines.length) out.push(`[lines ${from}-${to} of ${lines.length}; continue with "${t.rel}#${to + 1}-${Math.min(lines.length, to + READ_LINES)}"]`);
  return out;
}

const stubOf = (t: Target, from: number, to: number): string => `${t.symbol ? `${t.rel}#${t.symbol} (lines ${from}-${to})` : `${t.rel}#${from}-${to}`}: [unchanged since your last read]`;

/**
 * A `#symbol` target as the range read of that symbol's lines (the target keeps its symbol for the header), or the
 * lines saying why the name does not resolve to one symbol. Targets without a symbol are returned as they are.
 */
async function resolveSymbol(t: Target, text: string): Promise<{ t: Target } | { problem: string[] }> {
  if (!t.symbol) return { t };
  const r = await lookupSymbol(t.abs, text, t.symbol);
  if ('found' in r) return { t: { ...t, range: [r.found.start, r.found.end] } };
  return { problem: symbolProblem(t.rel, t.symbol, r) };
}

/** `grep -n` output for these hits: `path:N:line` (just `N:line` for a single named file), context lines with `-`, `--` between groups. */
function grepChars(t: Target, lines: string[], hits: number[], context: number, prefix: boolean): number {
  let chars = 0;
  let groups = 0;
  let last = 0;
  for (const h of hits) {
    const from = Math.max(1, h - context, last + 1);
    const to = Math.min(lines.length, h + context);
    if (from > to) continue;
    if (from > last + 1) groups++;
    for (let n = from; n <= to; n++) chars += (prefix ? t.rel.length + 1 : 0) + String(n).length + 1 + lines[n - 1]!.length + 1;
    last = to;
  }
  return chars + (context > 0 ? Math.max(0, groups - 1) * 3 : 0);
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const pdfSkip = (t: Target): string => `PDF (${size(t.size)}), not served; use Bash: pdftotext '${t.rel}' -`;

async function readText(t: Target): Promise<string | { skip: string }> {
  if (/\.pdf$/i.test(t.rel)) return { skip: pdfSkip(t) };
  if (t.size > MAX_FILE_BYTES && !t.range) return { skip: `too large (${size(t.size)}); read a range like "${t.rel}#1-200"` };
  const buf = await readFile(t.abs);
  if (isPdf(buf)) return { skip: pdfSkip(t) };
  if (isBinary(buf)) return { skip: `binary file (${size(t.size)}), not served; use Bash tools (file, xxd, strings)` };
  return buf.toString('utf8');
}

/**
 * An image file as text line + image block; oversized, mislabelled or unchanged images become a text line only, and so
 * does one the budget has no room for, asking for a call of its own (where it always fits).
 */
async function readImage(t: Target, session: Session, room: number, imageChars: number): Promise<FileView | undefined> {
  const fit = (lines: string[]): FileView | undefined => (charsOf(lines) <= room ? { parts: lines } : undefined);
  const base64Length = 4 * Math.ceil(t.size / 3);
  if (base64Length > MAX_IMAGE_BASE64) {
    return fit([`${t.rel}: skipped, image too large (${size(t.size)}, ${(base64Length / 1048576).toFixed(1)}MB base64; the limit is ${MAX_IMAGE_BASE64 / 1048576}MB)`]);
  }
  const buf = await readFile(t.abs);
  const mimeType = sniffImage(buf);
  if (!mimeType) return fit([`${t.rel}: skipped, not a valid PNG, JPEG, GIF or WebP image (${size(t.size)})`]);
  const head = `${t.rel} (${mimeType}, ${size(t.size)}):`;
  const stub = `${t.rel}: [unchanged since your last read]`;
  if (Math.max(head.length + 1 + imageChars, stub.length + 1) > room) {
    return fit([`${t.rel}: image not shown: output budget; read it alone with Search({ patterns: "${t.rel}" })`]);
  }
  const hash = hashText(buf);
  session.markSeen(t.abs, hash);
  if (session.returnedBefore(`${t.abs}#image@${hash}`)) return { parts: [stub] };
  return { parts: [head, { type: 'image', data: buf.toString('base64'), mimeType }] };
}

/** Hint for a collapsed gap: the first symbol that starts inside it. */
function gapHint(symbols: OutlineSymbol[] | undefined, from: number, to: number): string {
  const s = symbols?.find((x) => x.start >= from && x.start <= to);
  if (!s) return '';
  const label = s.label.length > 60 ? `${s.label.slice(0, 60)}…` : s.label;
  return ` [next: ${label} at line ${s.start}]`;
}

/** The folded matches of a file, with the source line each output line starts at (`starts[0]`, the header, is 0). */
async function renderMatches(t: Target, lines: string[], hits: number[], context: number): Promise<{ view: string[]; starts: number[] }> {
  const shown = hits.slice(0, MAX_MATCHES_PER_FILE);
  const windows: [number, number][] = [];
  for (const h of shown) {
    const from = Math.max(1, h - context);
    const to = Math.min(lines.length, h + context);
    const last = windows[windows.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else windows.push([from, to]);
  }
  const symbols = await outline(t.abs, lines.join('\n')).catch(() => undefined);
  const view = [`${t.rel} (${hits.length} match${hits.length === 1 ? '' : 'es'}, ${lines.length} lines):`];
  const starts = [0];
  let cursor = 1;
  for (const [from, to] of windows) {
    if (from > cursor) {
      view.push(`…${cursor}-${from - 1}${gapHint(symbols, cursor, from - 1)}`);
      starts.push(cursor);
    }
    view.push(...numbered(lines, from, to));
    for (let n = from; n <= to; n++) starts.push(n);
    cursor = to + 1;
  }
  if (hits.length > shown.length) view.push(`… +${hits.length - shown.length} more matches in this file; narrow the regex or read a range`);
  else if (cursor <= lines.length) view.push(`…${cursor}-${lines.length}${gapHint(symbols, cursor, lines.length)}`);
  if (view.length > starts.length) starts.push(cursor);
  return { view, starts };
}

interface Matched {
  t: Target;
  text: string;
  lines: string[];
  hits: number[];
}

async function regexSearch(p: SearchParams, targets: Target[], session: Session, mode: SearchMode, budget: Budget, savings?: Savings): Promise<string[]> {
  let re: RegExp;
  try {
    re = new RegExp(p.contentRegex!, p.ignoreCase ? 'i' : '');
  } catch (e) {
    return spend(budget, [`error: invalid contentRegex: ${(e as Error).message}`]);
  }
  const found: Matched[] = [];
  const problems: string[] = [];
  let matchedFiles = 0;
  let total = 0;
  for (const named of targets) {
    const text = await readText(named);
    if (typeof text !== 'string') continue;
    const resolved = await resolveSymbol(named, text);
    if ('problem' in resolved) {
      problems.push(...resolved.problem);
      continue;
    }
    const { t } = resolved;
    const lines = splitLines(text);
    const [lo, hi] = t.range ?? [1, lines.length];
    const hits: number[] = [];
    for (let n = lo; n <= Math.min(hi, lines.length); n++) if (re.test(lines[n - 1]!)) hits.push(n);
    if (!hits.length) continue;
    total += hits.length;
    if (++matchedFiles <= MAX_MATCHED_FILES) found.push({ t, text, lines, hits });
  }
  spend(budget, problems);
  if (!found.length) return [...problems, ...spend(budget, [`no matches for /${p.contentRegex}/ in ${targets.length} file(s)`])];

  const tail: string[] = [];
  if (matchedFiles > found.length) tail.push(`[+${matchedFiles - found.length} more files with matches; narrow the patterns]`);
  if (mode === 'count') tail.push(`total: ${total} in ${found.length} file(s)`);
  spend(budget, tail);
  const context = Math.max(0, p.context ?? 0);
  const out: string[] = [];
  for (let i = 0; i < found.length; i++) {
    const { t, text, lines, hits } = found[i]!;
    const after = notSearched(found.slice(i + 1).map((f) => f.t), mode !== 'count');
    const room = budget.left - charsOf(after);
    let view: string[] | undefined;
    let shownHits = hits;
    let cut = false;
    if (mode === 'count') view = [`${t.rel}: ${hits.length}`];
    else {
      const r = await renderMatches(t, lines, hits, context);
      view = r.view;
      if (charsOf(view) > room) {
        const end = Math.min(t.range?.[1] ?? lines.length, lines.length);
        const starts = r.starts.slice(1);
        const hint = (k: number): string => {
          const a = starts[k]!;
          const b = Math.max(a, end);
          return `[lines ${a}-${b} not shown: output budget; search "${t.rel}#${a}-${b}" again]`;
        };
        const kept = longestPrefix([view[0]!], view.slice(1), room, hint);
        view = kept ? [...view.slice(0, kept + 1), hint(kept)] : undefined;
        shownHits = hits.filter((h) => h < starts[kept]!);
        cut = true;
      }
    }
    if (!view || charsOf(view) > room) {
      out.push(...spend(budget, notSearched(found.slice(i).map((f) => f.t), mode !== 'count')));
      break;
    }
    session.markSeen(t.abs, hashText(text));
    out.push(...spend(budget, view));
    if (savings && mode !== 'count') savings.chars += Math.max(0, grepChars(t, lines, shownHits, context, targets.length > 1 || !t.explicit) - charsOf(view));
    if (cut) {
      out.push(...spend(budget, after));
      break;
    }
  }
  out.push(...tail);
  return [...problems, ...out];
}

/** An outline, its symbols limited to the range when one is given, cut at a symbol when it does not fit. */
function outlineView(t: Target, lines: string[], symbols: OutlineSymbol[], from: number, to: number, room: number, savings?: Savings): FileView | undefined {
  const range = t.range;
  const listed = range ? symbols.filter((s) => s.start >= range[0] && s.start <= range[1]) : symbols;
  const head = [`${t.rel} (${lines.length} lines, ${size(t.size)}) outline:`];
  const body = listed.length ? listed.map((s) => `${'  '.repeat(s.depth)}${s.start}-${s.end} ${s.label}`) : [`no symbols start in lines ${patternOf(t).slice(t.rel.length + 1)}`];
  let view = [...head, ...body];
  let cut = false;
  if (charsOf(view) > room) {
    const end = Math.min(range?.[1] ?? lines.length, lines.length);
    const hint = (k: number): string => `[outline of lines ${listed[k]!.start}-${end} not shown: output budget; read "${t.rel}#${listed[k]!.start}-${end}" with summary: true]`;
    const kept = longestPrefix(head, body, room, hint);
    if (!kept) return undefined;
    view = [...head, ...body.slice(0, kept), hint(kept)];
    cut = true;
  }
  if (savings && from <= lines.length) savings.chars += Math.max(0, charsOf(contentView(t, lines, from, to)) - charsOf(view));
  return { parts: view, cut };
}

/** One file of a content read within `room`; undefined when nothing of it fits. */
async function readOne(p: SearchParams, named: Target, session: Session, room: number, imageChars: number, savings?: Savings): Promise<FileView | undefined> {
  if (IMAGE_EXT.test(named.rel)) return readImage(named, session, room, imageChars);
  const fit = (lines: string[]): FileView | undefined => (charsOf(lines) <= room ? { parts: lines } : undefined);
  const text = await readText(named);
  if (typeof text !== 'string') return fit([`${named.rel}: skipped, ${text.skip}`]);
  // A symbol reads as the range of its lines: same session keys, stubs, read-gate and budget as a range read.
  const resolved = await resolveSymbol(named, text);
  if ('problem' in resolved) return fit(resolved.problem);
  const { t } = resolved;
  const lines = splitLines(text);
  const hash = hashText(text);
  if (!lines.length) {
    const view = fit([`${t.rel}: (empty file)`]);
    if (view) session.markSeen(t.abs, hash);
    return view;
  }
  const from = t.range?.[0] ?? 1;
  const to = Math.min(lines.length, t.range?.[1] ?? READ_LINES);
  const prefix: string[] = [];
  if (p.summary) {
    const symbols = await outline(t.abs, text).catch(() => undefined);
    if (symbols?.length) return outlineView(t, lines, symbols, from, to, room, savings);
    prefix.push(`${t.rel}: no outline available for this file type, showing content`);
  }
  if (from > lines.length) return fit([...prefix, `${t.rel}: range starts after the end of the file (${lines.length} lines)`]);
  const full = contentView(t, lines, from, to);
  if (charsOf(prefix) + charsOf(full) <= room) {
    session.markSeen(t.abs, hash);
    if (session.returnedBefore(`${t.abs}#${from}-${to}@${hash}`)) {
      const stub = stubOf(t, from, to);
      if (savings) savings.chars += Math.max(0, charsOf(full) - charsOf([stub]));
      return { parts: [...prefix, stub] };
    }
    return { parts: [...prefix, ...full] };
  }
  // Cut at a line boundary. The file counts as read for Edit like any range read (the read-gate is per file and
  // content hash), and only the lines shown count as returned, so a later read of the rest is never stubbed.
  const head = [...prefix, full[0]!];
  const body = numbered(lines, from, to);
  const hint = (k: number): string => `[lines ${from + k}-${to} not shown: output budget; read "${t.rel}#${from + k}-${to}"]`;
  const kept = longestPrefix(head, body, room, hint);
  if (!kept) return undefined;
  const last = from + kept - 1;
  session.markSeen(t.abs, hash);
  if (session.returnedBefore(`${t.abs}#${from}-${last}@${hash}`)) {
    const stub = stubOf(t, from, last);
    const shown = [full[0]!, ...body.slice(0, kept)];
    if (savings) savings.chars += Math.max(0, charsOf(shown) - charsOf([stub]));
    return { parts: [...prefix, stub, hint(kept)], cut: true };
  }
  return { parts: [...head, ...body.slice(0, kept), hint(kept)], cut: true };
}

/**
 * Files whole while they fit the budget; the first that does not is cut at a line boundary and the files after it are
 * listed as not read. The listing of the files still to come is reserved before each file, so it always fits.
 */
async function readFiles(p: SearchParams, targets: Target[], session: Session, budget: Budget, savings?: Savings): Promise<Part[]> {
  const out: Part[] = [];
  const files = targets.slice(0, MAX_CONTENT_FILES);
  const more = spend(budget, targets.length > files.length ? [`[+${targets.length - files.length} more files not read; narrow the patterns]`] : []);
  for (let i = 0; i < files.length; i++) {
    const after = notRead(files.slice(i + 1));
    const view = await readOne(p, files[i]!, session, budget.left - charsOf(after), budget.imageChars, savings);
    if (view) {
      out.push(...view.parts);
      budget.left -= partsChars(view.parts, budget.imageChars);
    }
    if (!view || view.cut) {
      out.push(...spend(budget, view ? after : notRead(files.slice(i))));
      break;
    }
  }
  out.push(...more);
  return out;
}

/** Glob matches as paths while they fit, then how many were left out. */
function listPaths(targets: Target[], budget: Budget): string[] {
  const left = (n: number): string[] => (n ? [`[+${n} paths not listed: output budget; narrow the patterns]`] : []);
  const out: string[] = [];
  for (let i = 0; i < targets.length; i++) {
    const line = [targets[i]!.rel];
    if (charsOf(line) + charsOf(left(targets.length - i - 1)) > budget.left) {
      out.push(...spend(budget, left(targets.length - i)));
      break;
    }
    out.push(...spend(budget, line));
  }
  return out;
}

/**
 * Normalizes the patterns argument. Some models (GLM via OpenCode) send the array JSON-encoded
 * as a single string: `"[\"a.ts\", \"b.ts\"]"`.
 */
export function normalizePatterns(patterns: string | string[]): string[] {
  if (Array.isArray(patterns)) return patterns;
  const trimmed = patterns.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
    } catch {
      // Not JSON: a glob character class like "[ab].ts" stays a single pattern.
    }
  }
  return [patterns];
}

/** Merges consecutive text parts into one block (joined by newlines); images stay their own blocks. */
function toBlocks(parts: Part[]): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  const flush = (): void => {
    if (lines.length) blocks.push({ type: 'text', text: lines.join('\n') });
    lines = [];
  };
  for (const part of parts) {
    if (typeof part === 'string') lines.push(part);
    else {
      flush();
      blocks.push(part);
    }
  }
  flush();
  return blocks;
}

/**
 * One Search call. Its text stays within `budget` (images count `budget.imageChars` each): same call, same files and
 * same session state give the same bytes.
 */
export async function searchBlocks(p: SearchParams, session: Session, cwd: string, savings?: Savings, budget: Budget = mcpBudget()): Promise<Block[]> {
  const root = resolve(cwd, p.path ?? '.');
  const scanning = p.contentRegex !== undefined;
  const { targets, truncated, errors } = await expand(p.patterns, root, scanning ? MAX_SCANNED_FILES : MAX_LISTED_FILES);
  if (!targets.length) return toBlocks(spend(budget, errors.length ? errors : [`no files matched ${p.patterns.join(', ')} under ${root}`]));
  spend(budget, errors);

  const mode: SearchMode = p.mode ?? (scanning || p.summary || targets.every((t) => t.explicit) ? 'content' : 'paths');
  const notListed = spend(budget, truncated ? [`[+${truncated} more files not ${scanning ? 'scanned' : 'listed'}; narrow the patterns]`] : []);
  let out: Part[];
  if (scanning) out = await regexSearch(p, targets, session, mode === 'paths' ? 'count' : mode, budget, savings);
  else if (mode === 'paths') out = listPaths(targets, budget);
  else if (mode === 'count') out = spend(budget, [`${targets.length} file(s)`]);
  else out = await readFiles(p, targets, session, budget, savings);
  out.push(...notListed);
  return toBlocks([...errors, ...out]);
}

/** The text of a result: text blocks joined by newlines, image blocks left out. */
export const blocksText = (blocks: Block[]): string => blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');

export async function search(p: SearchParams, session: Session, cwd: string, savings?: Savings, budget?: Budget): Promise<string> {
  return blocksText(await searchBlocks(p, session, cwd, savings, budget));
}
