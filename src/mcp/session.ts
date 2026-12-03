/** One change to a session's state: a file seen with a content hash, or a view returned to the agent. */
export type SessionEvent = { seen: string; hash: string } | { returned: string };

/**
 * Where a session's events are shared with other processes of the same agent session (src/session-share.ts): the
 * MCP server and the `toonarrow search` runs a Claude Code hook substitutes for Bash file reads.
 */
export interface SessionStore {
  /** Events other processes recorded since the last call, in order. */
  read(): SessionEvent[];
  append(event: SessionEvent): void;
}

/**
 * State of one agent session: what the agent has seen, so Edit can refuse blind or stale edits and Search can answer
 * repeated reads with a stub. Without a store it lives as long as the process (an MCP stdio server lives as long as
 * its client); with one, every call first applies what the other processes of the session recorded.
 */
export class Session {
  #seen = new Map<string, string>();
  #returned = new Set<string>();
  #store: SessionStore | undefined;

  constructor(store?: SessionStore) {
    this.#store = store;
  }

  #sync(): void {
    for (const e of this.#store?.read() ?? []) {
      if ('seen' in e) this.#seen.set(e.seen, e.hash);
      else this.#returned.add(e.returned);
    }
  }

  /** Records that the agent saw `abs` with content hash `hash`. */
  markSeen(abs: string, hash: string): void {
    this.#sync();
    this.#seen.set(abs, hash);
    this.#store?.append({ seen: abs, hash });
  }

  seenHash(abs: string): string | undefined {
    this.#sync();
    return this.#seen.get(abs);
  }

  /** True if this exact view (file, range, content) was already returned; records it otherwise. */
  returnedBefore(key: string): boolean {
    this.#sync();
    if (this.#returned.has(key)) return true;
    this.#returned.add(key);
    this.#store?.append({ returned: key });
    return false;
  }
}
