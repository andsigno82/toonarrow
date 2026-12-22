#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPTURE_DIR, CONFIG_PATH, HOME_DIR, LEDGER_DIR, LOG_DIR, MCP_SAVINGS_DIR, OFF_FILE, RUNTIME_PATH, SESSIONS_DIR, TITLES_PATH, initConfig, isOff, loadConfig, setAppleFm, setCompressConfig } from './config.ts';
import { fmRespond, fmUnavailable } from './fm.ts';
import { TitleStore, Titler } from './titles.ts';
import { McpSavingsIndex } from './mcp-savings.ts';
import type { Config } from './config.ts';
import { Ledger, dayStamp } from './ledger.ts';
import { clientLabel, grouped, isInference } from './report.ts';
import type { LedgerEntry } from './ledger.ts';
import { SHIM_CLIENTS, SHIM_DIR, codexPreToolUseHook, launchClaude, launchCodex, launchGemini, launchKora, launchOpencode, launchShim, opencodeShellRewrite, preToolUseHook, subagentStartHook } from './launch.ts';
import { currentPlatform } from './platform/index.ts';
import { VERSION, createProxyServer } from './proxy.ts';
import { SessionMemoStore } from './session-memo.ts';

const CLI_PATH = fileURLToPath(import.meta.url);

const baseUrl = (c: Config): string => `http://${c.host}:${c.port}`;

function serve(): void {
  const config = loadConfig();
  const log = (m: string): void => console.error(`[toonarrow] ${m}`);
  const server = createProxyServer({
    config,
    titles: config.appleFm ? new Titler(new TitleStore(TITLES_PATH), (r) => fmRespond(r), log) : undefined,
    ledger: new Ledger(LEDGER_DIR),
    captureDir: CAPTURE_DIR,
    memo: new SessionMemoStore(SESSIONS_DIR),
    mcpSavings: new McpSavingsIndex(MCP_SAVINGS_DIR),
    isOff: () => isOff(),
    log,
  });
  server.listen(config.port, config.host, () => {
    writeFileSync(RUNTIME_PATH, JSON.stringify({ host: config.host, port: config.port, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() }) + '\n');
    console.error(`[toonarrow] ${VERSION} listening on ${baseUrl(config)} (capture: ${config.capture})`);
  });
  const stop = (): void => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

async function status(): Promise<void> {
  const config = loadConfig();
  console.log(`state: ${isOff() ? `off (${join(HOME_DIR, OFF_FILE)}; "toonarrow on" turns it back on)` : 'on'}`);
  try {
    const res = await fetch(`${baseUrl(config)}/_toonarrow/health`, { signal: AbortSignal.timeout(2000) });
    console.log(`running: ${baseUrl(config)} ${JSON.stringify(await res.json())}`);
  } catch {
    console.log(`not running on ${baseUrl(config)}`);
    process.exitCode = 1;
  }
}

type GroupBy = 'day' | 'model' | 'session' | 'upstream' | 'client';

const groupKey = (e: LedgerEntry, by: GroupBy): string =>
  by === 'day' ? dayStamp(new Date(e.ts)) : by === 'model' ? (e.model ?? '?') : by === 'session' ? (e.sessionKey ?? '?') : by === 'upstream' ? e.upstream : clientLabel(e.client);

async function stats(args: string[]): Promise<void> {
  const days = Number(flag(args, '--days') ?? 1);
  const by = (flag(args, '--by') ?? 'model') as GroupBy;
  const entries = await new Ledger(LEDGER_DIR).read(days);
  const titles = by === 'session' && loadConfig().appleFm ? new TitleStore(TITLES_PATH).all() : undefined;
  const fmt = (n: number): string => n.toLocaleString('en-US');
  const table = grouped(entries.filter(isInference), (e) => groupKey(e, by), by).map((r) => {
    const prompt = r.input + r.cacheRead + r.cacheWrite;
    return {
      [by]: r[by],
      ...(titles ? { title: titles.get(String(r[by])) ?? '' } : {}),
      requests: r.requests,
      errors: r.errors,
      input: fmt(r.input),
      cacheRead: fmt(r.cacheRead),
      cacheWrite: fmt(r.cacheWrite),
      output: fmt(r.output),
      cacheHit: prompt ? `${((100 * r.cacheRead) / prompt).toFixed(1)}%` : '-',
      saved: fmt(r.savedSkills + r.savedBash + r.savedTools + r.savedMcp),
    };
  });
  if (!table.length) console.log(`no requests in the last ${days} day(s)`);
  else console.table(table);
}

/** Ranks skills by recorded use; with --write, keeps the descriptions of those used at least --min times. */
async function skills(args: string[]): Promise<void> {
  const min = Number(flag(args, '--min') ?? 1);
  const { readSkillUsage } = await import('./skill-usage.ts');
  const rows = [...(await readSkillUsage())]
    .map(([skill, u]) => ({ skill, opencode: u.opencode, claude: u.claude, kora: u.kora, total: u.opencode + u.claude + u.kora }))
    .sort((a, b) => b.total - a.total || a.skill.localeCompare(b.skill));
  const keep = rows.filter((r) => r.total >= min).map((r) => r.skill).sort();
  if (rows.length) console.table(rows);
  console.log(`${keep.length} skill(s) used at least ${min} time(s) keep their description; every other skill is listed by id only`);
  if (!args.includes('--write')) return console.log('dry run: pass --write to save compress.keepSkills and enable compress.skills');
  setCompressConfig({ skills: true, keepSkills: keep });
  console.log(`saved to ${CONFIG_PATH}; restart the proxy to apply`);
}

/** `toonarrow fm [on|off]`: the optional Apple on-device model, used for session titles. */
async function appleFm(action: string | undefined): Promise<void> {
  if (action !== undefined && action !== 'on' && action !== 'off') throw new Error('usage: toonarrow fm [on|off]');
  const reason = action === 'off' ? undefined : await fmUnavailable();
  if (action === undefined) {
    console.log(`apple fm: ${loadConfig().appleFm ? 'on' : 'off'} (${reason ? `unavailable: ${reason}` : 'on-device model available'})`);
    return;
  }
  if (reason) throw new Error(`Apple Foundation Models unavailable: ${reason}`);
  setAppleFm(action === 'on');
  console.log(`saved to ${CONFIG_PATH}; restart the proxy to apply: "toonarrow install" (cuts the responses in progress)`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function install(): void {
  const platform = currentPlatform();
  const cmd = { execPath: process.execPath, cliPath: CLI_PATH };
  const wrapper = platform.wrapperPath();
  const rc = platform.shellRc();
  if (initConfig()) console.log(`config: created ${CONFIG_PATH}`);
  mkdirSync(LOG_DIR, { recursive: true });
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, platform.wrapperScript(cmd));
  chmodSync(wrapper, 0o755);
  console.log(`wrapper: ${wrapper}`);
  const service = platform.installService(cmd, LOG_DIR);
  console.log(`daemon: ${service.label} loaded (${service.path})`);
  mkdirSync(SHIM_DIR, { recursive: true });
  for (const client of SHIM_CLIENTS) {
    const path = join(SHIM_DIR, client);
    writeFileSync(path, platform.shimScript(client, cmd));
    chmodSync(path, 0o755);
  }
  writeFileSync(rc, platform.withShimPathBlock(existsSync(rc) ? readFileSync(rc, 'utf8') : '', true, SHIM_DIR));
  console.log(`shims: ${SHIM_CLIENTS.join(', ')} in ${SHIM_DIR}, first in PATH via ${rc} (open a new shell)`);
}

function uninstall(): void {
  const platform = currentPlatform();
  const wrapper = platform.wrapperPath();
  const rc = platform.shellRc();
  platform.removeService();
  rmSync(wrapper, { force: true });
  for (const client of SHIM_CLIENTS) rmSync(join(SHIM_DIR, client), { force: true });
  if (existsSync(rc)) writeFileSync(rc, platform.withShimPathBlock(readFileSync(rc, 'utf8'), false, SHIM_DIR));
  console.log(`removed daemon, wrapper, shims and the ${rc} block; data kept in ${dirname(CONFIG_PATH)}`);
}

// Static client config has no fallback: with toonarrow off that client stops working. The launchers check the proxy
// at start and run the client directly when it is down (Kora CLI included, like Claude Code).
const HARD_DEPENDENCY = '# WARNING: static config, the client fails while toonarrow is down. Prefer the launcher (toonarrow <client>), which runs it directly when the proxy is off.\n';

function env(client: string | undefined): void {
  const u = baseUrl(loadConfig());
  const snippets: Record<string, string> = {
    claude: `# shell, or "env" in ~/.claude/settings.json\nexport ANTHROPIC_BASE_URL=${u}/anthropic`,
    codex: `# ~/.codex/config.toml (user-level only): the built-in openai provider through toonarrow\nopenai_base_url = "${u}/chatgpt"     # ChatGPT login; "${u}/openai/v1" with an API key`,
    opencode: `// opencode.json\n{\n  "provider": {\n    "anthropic": { "options": { "baseURL": "${u}/anthropic/v1" } },\n    "openai": { "options": { "baseURL": "${u}/openai/v1" } }\n  }\n}`,
    kora: `# Kora CLI: every remote provider goes through toonarrow (/_via/<scheme>/<host>/<path>)\nexport KORA_LLM_PROXY=${u}`,
    gemini: `# Gemini CLI: Google sign-in (Code Assist), and the API key when selected in /auth\nexport CODE_ASSIST_ENDPOINT=${u}/codeassist\nexport GOOGLE_GEMINI_BASE_URL=${u}/gemini`,
  };
  for (const k of ['claude', 'codex', 'opencode', 'kora', 'gemini']) snippets[k] = HARD_DEPENDENCY + snippets[k];
  if (!client || !snippets[client]) {
    console.error(`usage: toonarrow env <${Object.keys(snippets).join('|')}>`);
    process.exitCode = 1;
    return;
  }
  console.log(snippets[client]);
}

const USAGE = `toonarrow ${VERSION}
usage:
  toonarrow serve                         run the proxy in the foreground
  toonarrow status                        on/off state and health check of the running proxy
  toonarrow off | on                      off: new sessions start without toonarrow and the proxy relays open ones unchanged; on: undo
  toonarrow stats [--days N] [--by day|model|session|upstream|client]
  toonarrow dashboard                     open the local dashboard (served by the running proxy at /_toonarrow/)
  toonarrow install | uninstall           background service (launchd on macOS, systemd --user on Linux), ~/.local/bin/toonarrow wrapper, client shims (claude, codex, opencode, kora, gemini)
  toonarrow env <claude|codex|opencode|kora|gemini>
  toonarrow skills [--min N] [--write]    rank skills by use (OpenCode, Claude Code, Kora); --write keeps descriptions only for those
  toonarrow fm [on|off]                   optional, macOS 27: session titles in the dashboard and stats from Apple's on-device model
  toonarrow estimate [--days N]           what toonarrow would save on your local Claude Code, Codex, OpenCode and Kora history (default 30 days)
  toonarrow mcp                           MCP stdio server with the Search and Edit tools
  toonarrow search [--session PID] JSON   run Search calls (a call or a list) as the MCP tool does; what the client hooks run for shell file reads
  toonarrow claude [args]                 run Claude Code through toonarrow (proxy, MCP tools, native file tools gated)
  toonarrow codex [--toonarrow-tools] [args] run Codex through toonarrow (proxy, short-answer rule; --toonarrow-tools adds the Search/Edit MCP tools and runs shell file reads as Search)
  toonarrow opencode [--toonarrow-tools] [args] run OpenCode through toonarrow (private server + proxy; --toonarrow-tools swaps native file tools for toonarrow_Search/toonarrow_Edit and runs shell file reads as Search)
  toonarrow kora [args]                   run the Kora CLI through toonarrow (KORA_LLM_PROXY)
  toonarrow gemini [args]                 run Gemini CLI through toonarrow (proxy only: CODE_ASSIST_ENDPOINT, GOOGLE_GEMINI_BASE_URL with an API key)
                                     claude/codex/opencode add a short-answers rule to the system prompt; --toonarrow-no-brief leaves it out
  toonarrow config                        print config path and effective config`;

/** `toonarrow off`: new sessions start without toonarrow, open ones pass through the proxy unchanged; `on` undoes it. */
function setOff(off: boolean): void {
  const path = join(HOME_DIR, OFF_FILE);
  if (off) {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(path, '');
    console.log('toonarrow is off: new sessions start without it, open sessions pass through the proxy unchanged ("toonarrow on" to undo)');
  } else {
    rmSync(path, { force: true });
    console.log('toonarrow is on: new sessions start through it');
  }
}

async function main(argv: string[]): Promise<void> {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 24) throw new Error(`Node >= 24 required (running ${process.version})`);
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'serve':
      return serve();
    case 'status':
      return status();
    case 'off':
      return setOff(true);
    case 'on':
      return setOff(false);
    case 'stats':
      return stats(args);
    case 'dashboard': {
      const url = `${baseUrl(loadConfig())}/_toonarrow/`;
      console.log(url);
      currentPlatform().openUrl(url);
      return;
    }
    case 'install':
      return install();
    case 'uninstall':
      return uninstall();
    case 'env':
      return env(args[0]);
    case 'estimate': {
      const i = args.indexOf('--days');
      const days = i >= 0 ? Number(args[i + 1]) : 30;
      if (!Number.isFinite(days) || days <= 0) {
        console.error('usage: toonarrow estimate [--days N]');
        process.exitCode = 2;
        return;
      }
      const { estimateAll, formatEstimate } = await import('./estimate.ts');
      console.log(formatEstimate(await estimateAll(days, loadConfig().compress), days));
      return;
    }
    case 'skills':
      return skills(args);
    case 'fm':
      return appleFm(args[0]);
    case 'mcp': {
      // Loaded lazily: the proxy daemon never needs the MCP SDK or tree-sitter. --claude-session: the server of a
      // `toonarrow claude` session shares its state with the `toonarrow search` runs of its Claude Code process (the
      // parent, src/session-share.ts); --session KEY: the same under the pid of a `toonarrow codex`/`opencode` launcher,
      // in the directory of --share-dir DIR when given (Codex: one its sandboxed shell commands can write).
      const { runMcpServer } = await import('./mcp/server.ts');
      const { SESSION_SHARE_DIR, serverSessionStore } = await import('./session-share.ts');
      const key = args[0] === '--claude-session' ? String(process.ppid) : args[0] === '--session' && /^\d+$/.test(args[1] ?? '') ? args[1]! : undefined;
      const shareDir = args[0] === '--session' && args[2] === '--share-dir' && isAbsolute(args[3] ?? '') ? args[3]! : SESSION_SHARE_DIR;
      const store = key ? serverSessionStore(shareDir, key) : undefined;
      return runMcpServer(process.cwd(), MCP_SAVINGS_DIR, store);
    }
    case 'search': {
      // Loaded lazily like the MCP server; --session shares the state of the MCP server of that Claude Code process.
      const { runSearchCli } = await import('./mcp/cli-search.ts');
      const { SESSION_SHARE_DIR } = await import('./session-share.ts');
      const { text, code } = await runSearchCli(args, { cwd: process.cwd(), shareDir: SESSION_SHARE_DIR, savingsDir: MCP_SAVINGS_DIR });
      (code === 2 ? process.stderr : process.stdout).write(text + '\n');
      process.exitCode = code;
      return;
    }
    case 'hook': {
      if (args[0] === 'opencode') {
        // Called by the toonarrow OpenCode plugin with the shell call as one JSON argument: {"command"} or {}.
        const command = await opencodeShellRewrite(JSON.parse(args[1] ?? '{}'));
        process.stdout.write(JSON.stringify(command ? { command } : {}));
        return;
      }
      if (args[0] !== 'pretooluse' && args[0] !== 'subagentstart' && args[0] !== 'codex') throw new Error(`unknown hook: ${args[0]}`);
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      const input = Buffer.concat(chunks).toString('utf8');
      const out = args[0] === 'pretooluse' ? await preToolUseHook(input) : args[0] === 'codex' ? await codexPreToolUseHook(input, args[1] ?? '', process.env, args[2]) : subagentStartHook();
      if (out) process.stdout.write(out);
      return;
    }
    case 'claude':
      process.exitCode = await launchClaude(args);
      return;
    case 'codex':
      process.exitCode = await launchCodex(args);
      return;
    case 'opencode':
      process.exitCode = await launchOpencode(args);
      return;
    case 'kora':
      process.exitCode = await launchKora(args);
      return;
    case 'gemini':
      process.exitCode = await launchGemini(args);
      return;
    case 'shim':
      process.exitCode = await launchShim(args[0] ?? '', args.slice(1));
      return;
    case 'config':
      console.log(resolve(CONFIG_PATH));
      console.log(JSON.stringify(loadConfig(), null, 2));
      return;
    default:
      console.log(USAGE);
      if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  console.error(`toonarrow: ${err.message}`);
  process.exit(1);
});
