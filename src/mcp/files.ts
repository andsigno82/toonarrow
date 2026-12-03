import { createHash } from 'node:crypto';
import { glob, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

/** Directories never walked by globs (explicit file paths still work). */
export const IGNORED_DIR = /(^|\/)(node_modules|\.git|\.hg|\.svn|dist|build|target|\.next|\.nuxt|\.venv|venv|__pycache__|\.cache|\.turbo)$/;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Per-image ceiling, base64-encoded: the Claude API takes 10 MB, Amazon Bedrock 5 MB; the smaller one holds everywhere. */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;

export interface Target {
  abs: string;
  rel: string;
  /** 1-based inclusive line range from a `path#start-end` suffix. */
  range?: [number, number];
  mtimeMs: number;
  size: number;
  /** Named directly (not found through a glob). */
  explicit: boolean;
  /** Name path from a `path#Class.method` suffix: the lines of that outline symbol. */
  symbol?: string;
}

export function splitRange(pattern: string): { path: string; range?: [number, number] } {
  const m = /^(.*)#(\d+)(?:-(\d+))?$/.exec(pattern);
  if (!m) return { path: pattern };
  const start = Math.max(1, Number(m[2]));
  const end = m[3] ? Number(m[3]) : Number.MAX_SAFE_INTEGER;
  return { path: m[1]!, range: [start, Math.max(start, end)] };
}

/** A `#name` or `#Class.method` suffix after the last `#`. */
const SYMBOL_SUFFIX = /^(.*)#([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/;

/**
 * `path#start-end`, `path#start` or `path#Class.method`. A symbol suffix is only a candidate: callers use it when the
 * whole string is not itself an existing file and the part before `#` is one (`fileSymbol`), so a file whose name
 * contains `#` keeps reading as it did.
 */
export function splitTarget(pattern: string): { path: string; range?: [number, number]; symbol?: string } {
  const r = splitRange(pattern);
  if (r.range) return r;
  const m = SYMBOL_SUFFIX.exec(pattern);
  return m ? { path: m[1]!, symbol: m[2]! } : { path: pattern };
}

const GLOB_CHARS = /[*?[{]/;

export const hashText = (text: string | Buffer): string => createHash('sha1').update(text).digest('hex').slice(0, 16);

export const displayPath = (root: string, abs: string): string => {
  const rel = relative(root, abs);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs;
};

export const isBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

/** Image extensions Search serves as image blocks: the media types the Anthropic API accepts. */
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

/** Media type from the file signature (never from the extension: a wrong image block makes the API reject the whole conversation). */
export function sniffImage(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head = buf.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

export const isPdf = (buf: Buffer): boolean => buf.subarray(0, 5).toString('latin1') === '%PDF-';

async function fileStat(abs: string): Promise<{ mtimeMs: number; size: number } | undefined> {
  try {
    const s = await stat(abs);
    return s.isFile() ? { mtimeMs: s.mtimeMs, size: s.size } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves file paths and globs (relative to root) to files. Explicit paths keep their order;
 * glob matches are sorted by modification time, newest first.
 */
export async function expand(patterns: string[], root: string, limit: number): Promise<{ targets: Target[]; truncated: number; errors: string[] }> {
  const targets: Target[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  let truncated = 0;
  for (const pattern of patterns) {
    const split = splitTarget(pattern);
    if (split.symbol && !(await fileStat(resolve(root, pattern)))) {
      const abs = resolve(root, split.path);
      const base = await fileStat(abs);
      if (base) {
        // Several symbols of one file may be read in one call: each is its own target.
        const key = `${abs}#${split.symbol}`;
        if (!seen.has(key)) targets.push({ abs, rel: displayPath(root, abs), symbol: split.symbol, ...base, explicit: true });
        seen.add(key);
        continue;
      }
    }
    const { path, range } = split.symbol ? { path: pattern, range: undefined } : split;
    const abs = resolve(root, path);
    const direct = await fileStat(abs);
    if (direct) {
      if (!seen.has(abs)) targets.push({ abs, rel: displayPath(root, abs), range, ...direct, explicit: true });
      seen.add(abs);
      continue;
    }
    const found = targets.length;
    const matches: Target[] = [];
    for await (const p of glob(path, { cwd: root, exclude: (name: string) => IGNORED_DIR.test(name) })) {
      const file = resolve(root, p);
      if (seen.has(file)) continue;
      const s = await fileStat(file);
      if (!s) continue;
      seen.add(file);
      matches.push({ abs: file, rel: displayPath(root, file), range, ...s, explicit: false });
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
    targets.push(...matches);
    if (split.symbol && targets.length === found && GLOB_CHARS.test(split.path)) {
      errors.push(`${pattern}: a "#symbol" works on one file path, not on a glob; find the symbol with contentRegex`);
    }
  }
  if (targets.length > limit) {
    truncated = targets.length - limit;
    targets.length = limit;
  }
  return { targets, truncated, errors };
}
