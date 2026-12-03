import { isAbsolute } from 'node:path';
import { recordSaving } from '../mcp-savings.ts';
import { cliSessionStore } from '../session-share.ts';
import { Budget, CLI_OUTPUT_BUDGET, normalizePatterns, search } from './search.ts';
import type { SearchParams } from './search.ts';
import { Session } from './session.ts';
import type { SessionEvent, SessionStore } from './session.ts';

/**
 * Characters of Bash output Claude Code shows the model inline (2.1.335: setting `bashOutputMaxChars`, default 30000);
 * past it the model gets a preview and a file path. The output stays within CLI_OUTPUT_BUDGET (src/mcp/search.ts); should
 * it still be longer, its views are not recorded as returned.
 */
export const BASH_INLINE_CHARS = 30000;

/** Holds the events of one run until its output is known: views the model may not see inline are dropped. */
class PendingStore implements SessionStore {
  #inner: SessionStore;
  #pending: SessionEvent[] = [];

  constructor(inner: SessionStore) {
    this.#inner = inner;
  }

  read(): SessionEvent[] {
    return this.#inner.read();
  }

  append(event: SessionEvent): void {
    this.#pending.push(event);
  }

  commit(returned: boolean): void {
    for (const e of this.#pending) if (returned || 'seen' in e) this.#inner.append(e);
  }
}

/** Characters each later call of a run keeps for its own output once the earlier calls used the budget. */
const CALL_RESERVE = 300;

const MODES = new Set(['paths', 'content', 'count']);

/** One Search call from JSON, checked like the MCP tool's input schema. */
function toParams(raw: unknown): SearchParams {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const patterns = typeof r.patterns === 'string' ? normalizePatterns(r.patterns) : r.patterns;
  if (!Array.isArray(patterns) || !patterns.length || !patterns.every((p) => typeof p === 'string')) throw new Error('patterns must be a string or a list of strings');
  const p: SearchParams = { patterns };
  if (r.path !== undefined) {
    if (typeof r.path !== 'string') throw new Error('path must be a string');
    p.path = r.path;
  }
  if (r.contentRegex !== undefined) {
    if (typeof r.contentRegex !== 'string') throw new Error('contentRegex must be a string');
    p.contentRegex = r.contentRegex;
  }
  for (const k of ['ignoreCase', 'summary'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'boolean') throw new Error(`${k} must be a boolean`);
    p[k] = r[k];
  }
  if (r.context !== undefined) {
    if (!Number.isInteger(r.context) || (r.context as number) < 0 || (r.context as number) > 20) throw new Error('context must be an integer from 0 to 20');
    p.context = r.context as number;
  }
  if (r.mode !== undefined) {
    if (typeof r.mode !== 'string' || !MODES.has(r.mode)) throw new Error('mode must be "paths", "content" or "count"');
    p.mode = r.mode as SearchParams['mode'];
  }
  return p;
}

/** The calls of `toonarrow search <json>`: one Search call object, or a list of them. */
export function parseSearchCalls(json: string): SearchParams[] {
  const raw: unknown = JSON.parse(json);
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) throw new Error('no search call');
  return list.map(toParams);
}

export interface SearchCliOptions {
  cwd: string;
  shareDir: string;
  savingsDir: string;
}

/**
 * `toonarrow search [--session <pid> [--share-dir <dir>]] '<json>'`: runs Search calls as the MCP tool does and returns
 * the text it would return, the outputs of several calls separated by a blank line. Exit code 1 when a call answers
 * `error:`. With --session the state is shared with the MCP server of that session, keyed by the Claude Code pid or
 * the launcher pid (src/session-share.ts), in --share-dir when the launcher gave one (Codex: a directory its sandbox
 * lets the command write).
 */
export async function runSearchCli(args: string[], o: SearchCliOptions): Promise<{ text: string; code: number }> {
  let session: string | undefined;
  let shareDir: string | undefined;
  let rest = args;
  if (rest[0] === '--session') {
    session = rest[1];
    rest = rest.slice(2);
    if (rest[0] === '--share-dir') {
      shareDir = rest[1] ?? '';
      rest = rest.slice(2);
    }
  }
  if (rest.length !== 1 || (session !== undefined && !/^\d+$/.test(session)) || (shareDir !== undefined && !isAbsolute(shareDir))) {
    return { text: "usage: toonarrow search [--session <pid> [--share-dir <dir>]] '<json Search call or list of calls>'", code: 2 };
  }
  let calls: SearchParams[];
  try {
    calls = parseSearchCalls(rest[0]!);
  } catch (e) {
    return { text: `error: invalid search call: ${(e as Error).message}`, code: 1 };
  }
  const store = session ? new PendingStore(cliSessionStore(shareDir ?? o.shareDir, session)) : undefined;
  const s = new Session(store);
  const savings = { chars: 0 };
  // One budget for the whole output, separators included: Claude Code shows the model one Bash result. Each call keeps
  // room for the calls after it to say what they did not read.
  const budget = new Budget(CLI_OUTPUT_BUDGET, 0);
  const outputs: string[] = [];
  for (const [i, call] of calls.entries()) {
    const reserved = (calls.length - 1 - i) * (CALL_RESERVE + 2);
    budget.left -= reserved;
    outputs.push(await search(call, s, o.cwd, savings, budget));
    budget.left += reserved - (i < calls.length - 1 ? 2 : 0);
  }
  const text = outputs.join('\n\n');
  const failed = outputs.some((t) => t.startsWith('error:'));
  store?.commit(text.length <= BASH_INLINE_CHARS);
  // Claude Code trims the trailing whitespace of Bash output: the proxy finds the result under that text.
  if (!failed) recordSaving(o.savingsDir, text.trimEnd(), savings.chars);
  return { text, code: failed ? 1 : 0 };
}
