import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dayStamp } from './ledger.ts';
import type { Wire } from './wire.ts';

/**
 * Characters the MCP Search tool kept out of the context, against a complete read: an `[unchanged]` stub instead of
 * the content it stands for, an outline instead of the file, folded matches instead of `grep -n` lines. Search
 * results never pass through a rewrite, so the MCP server records each saving under the hash of the text it
 * returned, and the proxy looks up every Search result present in a request. Like a rewrite, a saving then counts
 * in every request that carries the result.
 */
export interface McpSavings {
  blocks: number;
  charsSaved: number;
}

/** Days of records the proxy reads; older files are deleted when an MCP server starts. */
export const RETENTION_DAYS = 14;

export const savingKey = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);

const fileFor = (dir: string, d: Date): string => join(dir, `saved-${dayStamp(d)}.jsonl`);

/** MCP server side: one line per Search result shorter than the complete read. Failures never reach the tool. */
export function recordSaving(dir: string, text: string, saved: number, now: Date = new Date()): void {
  if (!(saved > 0)) return;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(fileFor(dir, now), JSON.stringify({ h: savingKey(text), saved }) + '\n');
  } catch {
    // Accounting only.
  }
}

/** Deletes record files older than RETENTION_DAYS. */
export function pruneSavings(dir: string, now: Date = new Date()): void {
  const keep = new Set(recentNames(now));
  try {
    for (const name of readdirSync(dir)) if (/^saved-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && !keep.has(name)) rmSync(join(dir, name), { force: true });
  } catch {
    // No directory yet.
  }
}

function recentNames(now: Date): string[] {
  return Array.from({ length: RETENTION_DAYS }, (_, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    return `saved-${dayStamp(d)}.jsonl`;
  });
}

/** Proxy side: the records of the last RETENTION_DAYS days, read incrementally as the MCP servers append. */
export class McpSavingsIndex {
  #dir: string;
  #saved = new Map<string, number>();
  #offsets = new Map<string, number>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** Reads what was appended since the last call; a partial last line waits for the next one. */
  refresh(now: Date = new Date()): void {
    for (const name of recentNames(now)) {
      const path = join(this.#dir, name);
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        continue;
      }
      const from = this.#offsets.get(name) ?? 0;
      if (size <= from) continue;
      const buf = Buffer.alloc(size - from);
      const fd = openSync(path, 'r');
      try {
        readSync(fd, buf, 0, buf.length, from);
      } finally {
        closeSync(fd);
      }
      const end = buf.lastIndexOf(10);
      if (end < 0) continue;
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        try {
          const r = JSON.parse(line) as { h?: unknown; saved?: unknown };
          if (typeof r.h === 'string' && typeof r.saved === 'number') this.#saved.set(r.h, r.saved);
        } catch {
          // A damaged line is skipped.
        }
      }
      this.#offsets.set(name, from + end + 1);
    }
  }

  lookup(text: string): number {
    return this.#saved.get(savingKey(text)) ?? 0;
  }
}

/**
 * Names of the toonarrow Search tool: Claude Code and Codex (`mcp__toonarrow__Search`), OpenCode (`toonarrow_Search`).
 * Claude Code's Bash results are looked up too: the PreToolUse hook runs Bash file reads as `toonarrow search`
 * (src/mcp/cli-search.ts), which records its savings under the text Claude Code returns; other Bash output matches
 * no record.
 */
const SEARCH_TOOL = /^(mcp__toonarrow__|toonarrow_)Search$/;
const CLAUDE_BASH = 'Bash';

/** The text of a tool result: a string, or a single text block. */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.length === 1 && typeof content[0]?.text === 'string') return content[0].text;
  return undefined;
}

/** Search results in a request body, on every inference wire; error results are left out. */
export function searchResults(body: any, wire: Wire): string[] {
  const ids = new Set<string>();
  const texts: string[] = [];
  const add = (content: unknown): void => {
    const t = resultText(content);
    if (t !== undefined) texts.push(t);
  };
  if (wire === 'anthropic-messages' && Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (!Array.isArray(msg?.content)) continue;
      for (const b of msg.content) {
        if (msg.role === 'assistant' && b?.type === 'tool_use' && (SEARCH_TOOL.test(b.name) || b.name === CLAUDE_BASH)) ids.add(b.id);
        else if (msg.role === 'user' && b?.type === 'tool_result' && !b.is_error && ids.has(b.tool_use_id)) add(b.content);
      }
    }
  } else if (wire === 'openai-chat' && Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const c of msg.tool_calls) if (SEARCH_TOOL.test(c?.function?.name)) ids.add(c.id);
      } else if (msg?.role === 'tool' && ids.has(msg.tool_call_id)) add(msg.content);
    }
  } else if (wire === 'openai-responses' && Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type === 'function_call' && SEARCH_TOOL.test(item.name)) ids.add(item.call_id);
      else if (item?.type === 'function_call_output' && ids.has(item.call_id)) add(item.output);
    }
  }
  return texts;
}

/** Savings of the Search results a request carries, or undefined when there are none. */
export function countMcpSavings(body: unknown, wire: Wire, index: McpSavingsIndex): McpSavings | undefined {
  const texts = searchResults(body, wire);
  if (!texts.length) return undefined;
  index.refresh();
  const s: McpSavings = { blocks: 0, charsSaved: 0 };
  for (const t of texts) {
    const saved = index.lookup(t);
    if (saved > 0) {
      s.blocks++;
      s.charsSaved += saved;
    }
  }
  return s.blocks ? s : undefined;
}
