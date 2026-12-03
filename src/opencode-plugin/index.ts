import { execFile } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * OpenCode 2.x plugin loaded by `toonarrow opencode --toonarrow-tools` (a `plugins` entry of OPENCODE_CONFIG_CONTENT,
 * nothing written to the user's config): a `shell` call made only of file reads runs as `toonarrow search`, the RTK
 * pattern for OpenCode. The decision is toonarrow's (`toonarrow hook opencode`, opencodeShellRewrite in
 * src/launch.ts); this file only passes the call and the permission rules OpenCode would apply, and replaces the
 * command when told to. Any failure (toonarrow uninstalled, timeout, bad output) runs the command as typed.
 * Runs inside OpenCode (Bun): no toonarrow import, only Node built-ins. Verified on OpenCode 2.4.2: `execute.before`
 * may replace `event.input`, and the model's history keeps its own command.
 */

interface Options {
  /** Node and its flags. */
  node: string[];
  /** toonarrow's cli file. */
  cli: string;
  /** Key of the session state shared with the launcher's MCP server (src/session-share.ts). */
  session: string;
}

interface Rule {
  action: string;
  resource: string;
  effect: string;
}

interface ToolExecuteBefore {
  tool: string;
  sessionID: string;
  agent?: string;
  input: Record<string, unknown>;
}

interface PluginContext {
  options?: unknown;
  location: { directory: string };
  agent: { get(input: { agentID: string }): Promise<{ data?: { permissions?: unknown } }> };
  session: { get(input: { sessionID: string }): Promise<{ permissions?: unknown }> };
  tool: { hook(name: 'execute.before', callback: (event: ToolExecuteBefore) => Promise<void>): Promise<unknown> };
}

const TIMEOUT_MS = 5000;

const rules = (v: unknown): Rule[] =>
  Array.isArray(v) ? v.filter((r): r is Rule => !!r && typeof r.action === 'string' && typeof r.resource === 'string' && typeof r.effect === 'string') : [];

function isOptions(v: unknown): v is Options {
  const o = v as Options | undefined;
  return !!o && Array.isArray(o.node) && o.node.length > 0 && o.node.every((a) => typeof a === 'string') && typeof o.cli === 'string' && typeof o.session === 'string';
}

/** The command toonarrow runs instead, or undefined. */
function rewritten(o: Options, call: Record<string, unknown>): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(o.node[0]!, [...o.node.slice(1), o.cli, 'hook', 'opencode', JSON.stringify(call)], { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      if (err) return done(undefined);
      try {
        const command = (JSON.parse(stdout) as { command?: unknown }).command;
        done(typeof command === 'string' && command ? command : undefined);
      } catch {
        done(undefined);
      }
    });
  });
}

export default {
  id: 'toonarrow',
  async setup(ctx: PluginContext): Promise<void> {
    const o = ctx.options;
    if (!isOptions(o)) return;
    await ctx.tool.hook('execute.before', async (event) => {
      const command = event.input.command;
      // Background commands are left alone: their output arrives later, as a notification.
      if (event.tool !== 'shell' || typeof command !== 'string' || event.input.background === true) return;
      const directory = ctx.location.directory;
      const workdir = typeof event.input.workdir === 'string' ? event.input.workdir : '.';
      let all: Rule[];
      try {
        // The agent's merged rules (defaults, config, agent), then the session's own, as OpenCode evaluates them.
        const agent = event.agent ? rules((await ctx.agent.get({ agentID: event.agent })).data?.permissions) : [];
        const session = rules((await ctx.session.get({ sessionID: event.sessionID })).permissions);
        all = [...agent, ...session];
      } catch {
        return;
      }
      const next = await rewritten(o, { command, cwd: resolve(directory, workdir), directory, rules: all, session: o.session });
      if (next) event.input = { ...event.input, command: next };
    });
  },
};
