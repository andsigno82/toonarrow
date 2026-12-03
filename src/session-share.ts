import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { HOME_DIR } from './config.ts';
import type { SessionEvent, SessionStore } from './mcp/session.ts';

/**
 * Session state shared by the processes of one agent session: the toonarrow MCP server and the `toonarrow search`
 * commands a client hook substitutes for shell file reads. A file read through the shell then counts as read for
 * the MCP Edit tool, and a later Search of the same view answers "[unchanged]", as if the read had gone through the
 * MCP server.
 *
 * The key is a pid that lives as long as the session. Claude Code: its own pid; the MCP server is its direct child
 * (process.ppid), hooks get it as CLAUDE_PID, in subagents too (verified on Claude Code 2.1.335). The session id does
 * not fit: the MCP server keeps the one it was started with across /clear and /resume, while hooks get the current
 * one. Codex and OpenCode: the pid of the `toonarrow codex`/`opencode` launcher, the client's parent, passed to the
 * MCP server (`mcp --session`) and to the hook or plugin; Codex's shell env does not reach its MCP servers.
 *
 * The file is an append-only log, one JSON event per line written with a single append: processes running in
 * parallel (Bash calls of one turn, the MCP server) never lose each other's events, and a reader skips a partial
 * last line. `{"server":pid}` lines name the MCP server that owns the log; a log whose server is gone comes from an
 * earlier Claude Code process with the same pid, or from an MCP server since restarted, and starts over (replaced
 * atomically), like the in-memory state of a restarted server.
 *
 * Codex runs shell commands in its sandbox: under `workspace-write` (codex-cli 0.172, verified on macOS) a command
 * writes only to its working directory, `$TMPDIR` and `/tmp`, not to `$HOME` or `$CODEX_HOME`. A Codex session's log
 * therefore lives in a directory of its own under the temporary directory (codexSessionDir), which the launcher
 * passes to the MCP server and to the hook: the sandbox is not widened, and the MCP server, not sandboxed, reads and
 * writes it too. Claude Code and OpenCode run hooks and plugins without a sandbox and keep SESSION_SHARE_DIR.
 */
export const SESSION_SHARE_DIR = join(HOME_DIR, 'mcp-sessions');

/** Logs untouched for this long are deleted when an MCP server starts. */
export const SESSION_RETENTION_MS = 2 * 24 * 3600 * 1000;

type LogLine = SessionEvent | { server: number };

export const sessionLogPath = (dir: string, key: string): string => {
  if (!/^\d+$/.test(key)) throw new Error(`invalid session key: ${key}`);
  return join(dir, `claude-${key}.jsonl`);
};

function parse(line: string): LogLine | undefined {
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    if (typeof r.seen === 'string' && typeof r.hash === 'string') return { seen: r.seen, hash: r.hash };
    if (typeof r.returned === 'string') return { returned: r.returned };
    if (typeof r.server === 'number') return { server: r.server };
  } catch {
    // A damaged line is skipped.
  }
  return undefined;
}

/** The MCP server named by the last `server` line, or undefined. */
function owner(path: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let server: number | undefined;
  for (const line of text.split('\n')) {
    const r = line ? parse(line) : undefined;
    if (r && 'server' in r) server = r.server;
  }
  return server;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Replaces the log with `lines` in one rename. */
function reset(path: string, lines: LogLine[]): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  renameSync(tmp, path);
}

/** A session log read incrementally. Failures (unwritable home, sandboxed shell) leave the session unshared. */
export class SessionLog implements SessionStore {
  #path: string;
  #offset = 0;

  constructor(path: string) {
    this.#path = path;
  }

  read(): SessionEvent[] {
    let size: number;
    try {
      size = statSync(this.#path).size;
    } catch {
      return [];
    }
    if (size < this.#offset) this.#offset = 0; // replaced by a reset
    if (size === this.#offset) return [];
    const buf = Buffer.alloc(size - this.#offset);
    let fd: number | undefined;
    try {
      fd = openSync(this.#path, 'r');
      readSync(fd, buf, 0, buf.length, this.#offset);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const end = buf.lastIndexOf(10);
    if (end < 0) return [];
    this.#offset += end + 1;
    const events: SessionEvent[] = [];
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      const r = line ? parse(line) : undefined;
      if (r && !('server' in r)) events.push(r);
    }
    return events;
  }

  append(event: SessionEvent): void {
    try {
      appendFileSync(this.#path, JSON.stringify(event) + '\n');
    } catch {
      // Sharing only: the process keeps its own state.
    }
  }
}

function prune(dir: string, now: number): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!/^claude-\d+\.jsonl(\.\d+\.tmp)?$/.test(name)) continue;
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > SESSION_RETENTION_MS) rmSync(path, { force: true });
    }
  } catch {
    // No directory yet.
  }
}

/**
 * The MCP server's store: prunes old logs, then takes over the log of its Claude Code process. Events written by
 * `toonarrow search` before the server started are kept; a log owned by another server starts over.
 */
export function serverSessionStore(dir: string, key: string, serverPid: number = process.pid, now: number = Date.now()): SessionLog {
  const path = sessionLogPath(dir, key);
  try {
    mkdirSync(dir, { recursive: true });
    prune(dir, now);
    const server = owner(path);
    if (server !== undefined && server !== serverPid) reset(path, [{ server: serverPid }]);
    else if (server === undefined) appendFileSync(path, JSON.stringify({ server: serverPid }) + '\n');
  } catch {
    // Unshared.
  }
  return new SessionLog(path);
}

/** The store of one `toonarrow search` run: the log of its Claude Code process, started over if its server is gone. */
export function cliSessionStore(dir: string, key: string): SessionLog {
  const path = sessionLogPath(dir, key);
  try {
    mkdirSync(dir, { recursive: true });
    const server = owner(path);
    if (server !== undefined && !alive(server)) reset(path, []);
  } catch {
    // Unshared.
  }
  return new SessionLog(path);
}

/** Name of a Codex session directory: the launcher pid, then mkdtemp's random suffix. */
const CODEX_DIR = /^toonarrow-session-(\d+)-[A-Za-z0-9]{6}$/;

/**
 * A new private directory (mode 0700, random name) for the shared state of the Codex session keyed by `key`, under
 * `base`: the temporary directory Codex's `workspace-write` sandbox leaves writable (it reads `$TMPDIR`, else `/tmp`;
 * os.tmpdir() follows the same variable). Directories of launchers no longer running are deleted first; their pid
 * is in the name. Undefined if it cannot be created: the session then uses SESSION_SHARE_DIR, unshared under a
 * sandbox.
 */
export function codexSessionDir(key: string, base: string = tmpdir()): string | undefined {
  if (!/^\d+$/.test(key)) throw new Error(`invalid session key: ${key}`);
  try {
    for (const name of readdirSync(base)) {
      const m = CODEX_DIR.exec(name);
      if (m && !alive(Number(m[1]))) rmSync(join(base, name), { recursive: true, force: true });
    }
  } catch {
    // Another user's directory, or no listing: left alone.
  }
  try {
    return mkdtempSync(join(base, `toonarrow-session-${key}-`));
  } catch {
    return undefined;
  }
}

/** Deletes a directory made by codexSessionDir when its session ends; anything else is left alone. */
export function removeCodexSessionDir(dir: string): void {
  if (!CODEX_DIR.test(basename(dir))) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Pruned by the next launcher.
  }
}
