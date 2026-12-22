import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_DIR, isOff, loadConfig } from './config.ts';
import { SESSION_HEADER } from './meta.ts';
import { codexDeveloperInstructions } from './codex-config.ts';
import { splitChain, splitPipe, stripRedirections } from './compress/shell/common.ts';
import { BRIEF_GUIDANCE, fileToolGuidance } from './guidance.ts';
import { MAX_FILE_BYTES, expand, isBinary, splitRange } from './mcp/files.ts';
import { currentPlatform } from './platform/index.ts';
import { codexSessionDir, removeCodexSessionDir } from './session-share.ts';
import { type SearchCall, searchCommand, shellExpands, shellQuote, shellRead } from './shell-read.ts';

// Sibling of this module: cli.ts when run from source, cli.js in the npm build.
const CLI_PATH = fileURLToPath(new URL(`./cli${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning'];
const NODE_ARGS = [...NODE_FLAGS, CLI_PATH];

/**
 * Native file tools replaced by mcp__toonarrow__Search / mcp__toonarrow__Edit: removed from the session (main agent and
 * subagents) with --disallowedTools, and still denied by the PreToolUse hook as a backstop while the gate is on.
 */
// No MultiEdit: Claude Code 2.1.335 no longer has it and warns on every launch about a deny rule for an unknown tool.
export const GATED_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'NotebookEdit'];
export const TOOLGATE_ENV = 'TOONARROW_TOOLGATE';

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** Extensions native Read renders but Search cannot serve (images; PDFs can sniff as text yet are served as raw bytes). */
const RENDERED_EXTENSIONS = new Set(['.avif', '.bmp', '.gif', '.heic', '.heif', '.ico', '.jpeg', '.jpg', '.pdf', '.png', '.tif', '.tiff', '.webp']);

/**
 * True for a file Search would skip (binary) or only serve as raw bytes (images, PDFs): the hook leaves it to
 * native Read, the only tool that renders it. An unreadable path keeps the deny: Search reports the failure.
 */
function searchCannotServe(filePath: string): boolean {
  if (RENDERED_EXTENSIONS.has(extname(filePath).toLowerCase())) return true;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const head = Buffer.alloc(8000);
    return isBinary(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * True when a Search call would skip a named file the shell reads fine: binary, or over Search's size limit without a
 * line range. Globs and directories are not checked (Search reports what it skips there).
 */
function searchSkips(search: SearchCall): boolean {
  if (search.path && /[$~]/.test(search.path)) return false;
  return search.patterns.some((p) => {
    const { path, range } = splitRange(p);
    if (/[*?[$~]/.test(path)) return false;
    const abs = resolve(search.path ?? '.', path);
    try {
      const st = statSync(abs);
      return st.isFile() && ((!range && st.size > MAX_FILE_BYTES) || searchCannotServe(abs));
    } catch {
      return false;
    }
  });
}

/** The hooks act only in sessions started by `toonarrow claude`, and never while toonarrow is off. */
const gateOn = (env: NodeJS.ProcessEnv): boolean => env[TOOLGATE_ENV] === '1' && !isOff(env.TOONARROW_HOME ?? HOME_DIR);

/** Files a glob may reach in the permission check: at least as many as Search scans (src/mcp/search.ts). */
const PERMISSION_SCAN_LIMIT = 5000;

/** True when `p` is `dir` or below it; both already real paths. */
const within = (dir: string, p: string): boolean => {
  const rel = relative(dir, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * True when every file the Search calls would read or list lies inside `boundary` (default: the hook's working
 * directory) once symlinks are resolved: the files their patterns reach (globs expanded as Search expands them, `..`
 * resolved), relative to each call's path. Patterns that reach no file read nothing.
 */
async function readsInside(searches: SearchCall[], cwd: string | undefined, boundary: string | undefined = cwd): Promise<boolean> {
  if (!cwd || !boundary) return false;
  const base = realpathOr(boundary);
  for (const s of searches) {
    const { targets } = await expand(s.patterns, resolve(cwd, s.path ?? '.'), PERMISSION_SCAN_LIMIT);
    if (!targets.every((t) => within(base, realpathOr(t.abs)))) return false;
  }
  return true;
}

/**
 * The Search calls a Codex or OpenCode hook runs in place of `command`, or undefined when the command runs as typed:
 * not made only of reads Search reproduces, a file Search skips, something the shell would expand first (`toonarrow
 * search` gets literal strings), or a file outside `boundary`. Those clients judge the rewritten command with their own
 * permission rules, which no longer see the paths: a read outside the boundary keeps its original command, and with it
 * the client's own check.
 */
async function insideReads(command: string, cwd: string | undefined, boundary: string | undefined): Promise<SearchCall[] | undefined> {
  const read = command ? shellRead(command, cwd) : undefined;
  if (!read || read.searches.some(searchSkips) || shellExpands(command)) return undefined;
  return (await readsInside(read.searches, cwd, boundary)) ? read.searches : undefined;
}

/**
 * Runs the tool with `input` in place of the model's (Claude Code's updatedInput). `allow` approves it without a
 * prompt; otherwise Claude Code evaluates the new command under the session's permission rules and mode.
 */
const rewrite = (input: Record<string, unknown>, allow: boolean): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(allow ? { permissionDecision: 'allow' } : {}), updatedInput: input } });

const deny = (reason: string): string => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/**
 * Claude Code PreToolUse hook, active when the session was started by `toonarrow claude`: denies native file tools,
 * and rewrites Bash commands that only read files (src/shell-read.ts) into `toonarrow search` with the same reads, so
 * the model gets Search's output in the same turn (the RTK pattern: allow + updatedInput). The rewritten command shares
 * its session state with the MCP server through CLAUDE_PID (src/session-share.ts): what it shows counts as read for
 * mcp__toonarrow__Edit. Without CLAUDE_PID, static reads are denied with the equivalent Search call; reads the
 * shell would expand are denied asking for concrete arguments and a direct Search call; reads Search cannot serve
 * run untouched.
 */
export async function preToolUseHook(input: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!gateOn(env)) return '';
  let tool = '';
  let filePath = '';
  let command = '';
  let cwd: string | undefined;
  let toolInput: Record<string, unknown> = {};
  try {
    const event = JSON.parse(input);
    tool = event.tool_name ?? '';
    if (event.tool_input && typeof event.tool_input === 'object') toolInput = event.tool_input;
    filePath = event.tool_input?.file_path ?? '';
    command = typeof event.tool_input?.command === 'string' ? event.tool_input.command : '';
    cwd = typeof event.cwd === 'string' ? event.cwd : undefined;
  } catch {
    return '';
  }
  if (tool === 'Bash') {
    const read = command ? shellRead(command, cwd) : undefined;
    if (!read || read.searches.some(searchSkips)) return '';
    if (shellExpands(command)) return deny(
      'toonarrow: this file-read command needs shell expansion, so it cannot be converted automatically to mcp__toonarrow__Search. Resolve variables, substitutions and ~ to concrete paths and search arguments, then call mcp__toonarrow__Search directly. Preserve the intent of pipeline filters; the hook does not translate them. Do not pass shell expressions as literal Search paths.',
    );
    const session = env.CLAUDE_PID;
    if (session && /^\d+$/.test(session)) {
      // Approved without a prompt only for reads inside the working directory (Andrea's decision); the rest goes through
      // the normal permission check, as the original command would.
      const allow = await readsInside(read.searches, cwd);
      return rewrite({ ...toolInput, command: searchCommand(read.searches, [process.execPath, ...NODE_FLAGS], CLI_PATH, session) }, allow);
    }
    const calls = read.searches.map((s) => `mcp__toonarrow__Search ${JSON.stringify(s)}`).join('; ');
    return deny(
      `toonarrow: file reads go through mcp__toonarrow__Search in this session, not through Bash (${[...new Set(read.kinds)].join(', ')}). Equivalent ${read.searches.length > 1 ? 'calls, which can run in parallel' : 'call'}: ${calls}. Bash stays available for building, testing, git and other commands.`,
    );
  }
  if (!GATED_TOOLS.includes(tool)) return '';
  if (tool === 'Read' && filePath && searchCannotServe(filePath)) return '';
  const replacement = READ_TOOLS.has(tool) ? 'mcp__toonarrow__Search' : 'mcp__toonarrow__Edit';
  return deny(
    `toonarrow: ${tool} is disabled in this session, use ${replacement} instead (Bash stays available for running commands).${tool === 'Read' ? ' Images, PDFs and other binaries still go through native Read.' : ''}`,
  );
}

/**
 * Claude Code's own prompt may tell the agent to read files with cat, sed -n or grep through Bash (auto mode does);
 * this note, appended to the system prompt after it, settles the conflict for toonarrow sessions.
 */
const CLAUDE_TOOLS_NOTE =
  'This holds in every permission mode, auto mode included: it replaces any general advice to read or search files with cat, head, sed -n, grep or find through Bash. Static read-only Bash commands of that kind are run as Search by a hook, or denied with a Search call when session sharing is unavailable. Commands needing shell expansion are denied: resolve concrete paths and search arguments, then use Search directly, preserving the intent of any pipeline filters.';

/**
 * Claude Code SubagentStart hook, active like preToolUseHook: subagents do not get `--append-system-prompt-file`, so
 * the file-tool rule reaches them as additionalContext (the short-answer rule does not: they report to the parent).
 */
export function subagentStartHook(env: NodeJS.ProcessEnv = process.env): string {
  if (!gateOn(env)) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: fileToolGuidance('mcp__toonarrow__Search', 'mcp__toonarrow__Edit', CLAUDE_TOOLS_NOTE) } });
}

/** Client shims written by `toonarrow install`; the directory goes first in PATH (Fermat-style `claude` shim). */
export const SHIM_DIR = join(HOME_DIR, 'bin');
export const SHIM_CLIENTS = ['claude', 'codex', 'opencode', 'kora', 'gemini'] as const;
/** Set to the client name once a shim ran, so a shim reached again in the same chain (cmux, Fermat) passes through. */
export const SHIM_GUARD = 'TOONARROW_SHIM_ACTIVE';
/** Second line of every shim script (platform/posix.ts): how a shim is recognised wherever it is installed. */
export const SHIM_MARKER = '# toonarrow shim';

const realpathOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * The real client binary: the first `name` in PATH after the shim directory, so a toonarrow shim never resolves to
 * itself (other wrappers placed before it, like cmux's, have already run by then).
 */
export function resolveClientBin(name: string, env: NodeJS.ProcessEnv = process.env, shimDir: string = SHIM_DIR): string {
  const shim = realpathOr(shimDir);
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const at = dirs.findIndex((d) => realpathOr(d) === shim);
  let candidates = (at >= 0 ? dirs.slice(at + 1) : dirs).filter((d) => realpathOr(d) !== shim);
  for (;;) {
    const found = currentPlatform().resolveExecutable(name, candidates);
    if (!found) throw new Error(`${name} not found in PATH`);
    if (!isShim(found)) return found;
    // A toonarrow shim outside shimDir (written under another TOONARROW_HOME): running it would start this shim
    // again, without end. Its directory is skipped.
    const dir = realpathOr(dirname(found));
    const rest = candidates.filter((d) => realpathOr(d) !== dir);
    if (rest.length === candidates.length) throw new Error(`${name} resolves to the toonarrow shim ${found}`);
    candidates = rest;
  }
}

/** True when `path` starts like a script written by shimScript (the first bytes only: clients are large binaries). */
function isShim(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(256);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString('latin1').includes(SHIM_MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * PATH without the shim directory. Every client a shim starts gets it, so neither the client nor a wrapper
 * between the shim and the client (cmux re-runs `claude` after dropping its own directory) can re-enter the shim.
 */
export function pathWithoutShims(path: string = process.env.PATH ?? '', shimDir: string = SHIM_DIR): string {
  const shim = realpathOr(shimDir);
  return path
    .split(delimiter)
    .filter((d) => d && realpathOr(d) !== shim)
    .join(delimiter);
}

/**
 * `env` with PATH replaced, under the PATH key the source already uses: Windows keeps `Path`, and a second key
 * would leave the child process with the old value.
 */
export function envWithPath(env: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
  const key = keys.includes('PATH') ? 'PATH' : (keys[0] ?? 'PATH');
  return { ...env, [key]: path };
}

/** Shell rc text with the toonarrow PATH block, see platform/posix.ts. */
export const withShimPathBlock = (text: string, add: boolean, shimDir: string = SHIM_DIR): string =>
  currentPlatform().withShimPathBlock(text, add, shimDir);

export const shimScript = (client: string): string => currentPlatform().shimScript(client, { execPath: process.execPath, cliPath: CLI_PATH });

/**
 * Entry point of the shims: the user types `kora` (or claude, codex, opencode) and toonarrow attaches when it runs,
 * like Fermat's `claude` shim. With toonarrow off the client runs exactly as without toonarrow (Fermat's vanilla mode).
 */
export async function launchShim(client: string, argv: string[]): Promise<number> {
  if (process.env[SHIM_GUARD] === client) return passthrough(client, argv);
  process.env[SHIM_GUARD] = client;
  const config = loadConfig();
  if (runsVanilla(client, await proxyFeatures(`http://${config.host}:${config.port}`))) return passthrough(client, argv);
  switch (client) {
    case 'claude':
      return launchClaude(argv);
    case 'codex':
      return launchCodex(argv);
    case 'opencode':
      return launchOpencode(argv);
    case 'kora':
      return launchKora(argv);
    case 'gemini':
      return launchGemini(argv);
    default:
      throw new Error(`no toonarrow shim for ${client}`);
  }
}

/** Route a client needs from the proxy beyond the named upstreams every build has. */
const REQUIRED_FEATURE: Record<string, string> = { kora: 'via', gemini: 'gemini' };

/**
 * True when a shim or launcher must start the client as without toonarrow: no proxy answering, toonarrow off (the
 * proxy then answers like a missing one, see healthFeatures), or a build without the routes the client needs (Kora:
 * /_via/; Gemini CLI: the gemini and codeassist upstreams).
 */
export const runsVanilla = (client: string, features: string[] | undefined): boolean =>
  !features || (Object.hasOwn(REQUIRED_FEATURE, client) && !features.includes(REQUIRED_FEATURE[client]!));

/** Routes announced by a `/_toonarrow/health` body; undefined when toonarrow is off, which new sessions treat as down. */
export function healthFeatures(body: unknown): string[] | undefined {
  const health = (body && typeof body === 'object' ? body : {}) as { features?: unknown; off?: unknown };
  if (health.off === true) return undefined;
  return Array.isArray(health.features) ? health.features.filter((f): f is string => typeof f === 'string') : [];
}

/** Features announced by a running toonarrow, or undefined when none answers or toonarrow is off. */
async function proxyFeatures(base: string): Promise<string[] | undefined> {
  if (isOff()) return undefined;
  try {
    const res = await fetch(`${base}/_toonarrow/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return undefined;
    return healthFeatures(await res.json());
  } catch {
    return undefined;
  }
}

/**
 * The real client with the arguments and environment it was given, as if toonarrow were not installed: what shims
 * and launchers run while the proxy is down or toonarrow is off. Only the shim directory leaves PATH.
 */
function passthrough(client: string, args: string[]): Promise<number> {
  return run(process.env[`TOONARROW_${client.toUpperCase()}_BIN`] ?? resolveClientBin(client), args, envWithPath(process.env, pathWithoutShims()));
}

const vanillaNotice = (base: string, client: string): string => `toonarrow: proxy not running on ${base} (or off); starting ${client} without toonarrow`;

function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: 'inherit', env });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** Environment without another proxy's wrapper variables (e.g. Fermat), so sessions do not mix. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = envWithPath(process.env, pathWithoutShims());
  for (const k of Object.keys(env)) if (/^(FERMAT|FERMATSLASTTOKEN|FILETOFISH|QUOTIENT)_/.test(k) || k === 'ANTHROPIC_CUSTOM_HEADERS') delete env[k];
  return env;
}

/** Launcher flags consumed by toonarrow; everything else goes to the client untouched. */
export function splitLauncherFlags(argv: string[]): { tools: boolean; brief: boolean; args: string[] } {
  return {
    tools: argv.includes('--toonarrow-tools'),
    brief: !argv.includes('--toonarrow-no-brief'),
    args: argv.filter((a) => a !== '--toonarrow-tools' && a !== '--toonarrow-no-brief'),
  };
}

/** Text appended to Claude Code's system prompt: the file-tool rule always, the short-answer rule unless turned off. */
export const claudeInstructions = (brief: boolean): string =>
  [...(brief ? [BRIEF_GUIDANCE] : []), fileToolGuidance('mcp__toonarrow__Search', 'mcp__toonarrow__Edit', CLAUDE_TOOLS_NOTE)].join('\n\n');

export async function launchClaude(argv: string[]): Promise<number> {
  const { brief, args } = splitLauncherFlags(argv);
  const config = loadConfig();
  const base = `http://${config.host}:${config.port}`;
  if (runsVanilla('claude', await proxyFeatures(base))) {
    console.error(vanillaNotice(base, 'claude'));
    return passthrough('claude', args);
  }
  mkdirSync(HOME_DIR, { recursive: true });
  const mcpPath = join(HOME_DIR, 'claude-mcp.json');
  const settingsPath = join(HOME_DIR, 'claude-settings.json');
  // alwaysLoad: Search/Edit stay in context instead of deferred behind ToolSearch, for the main agent and subagents.
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: { toonarrow: { command: process.execPath, args: [...NODE_ARGS, 'mcp', '--claude-session'], alwaysLoad: true } } }, null, 2));
  // A no-op once the cli file is gone (toonarrow uninstalled mid-session): the session keeps running untouched.
  const hookCommand = (event: string): string => `[ ! -f '${CLI_PATH}' ] || ${[process.execPath, ...NODE_ARGS, 'hook', event].map((a) => `'${a}'`).join(' ')}`;
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [{ matcher: [...GATED_TOOLS, 'Bash'].join('|'), hooks: [{ type: 'command', command: hookCommand('pretooluse') }] }],
          SubagentStart: [{ hooks: [{ type: 'command', command: hookCommand('subagentstart') }] }],
        },
      },
      null,
      2,
    ),
  );

  const env = cleanEnv();
  env[TOOLGATE_ENV] = '1';
  env.ANTHROPIC_BASE_URL = `${base}/anthropic`;
  const instructionsPath = join(HOME_DIR, 'claude-instructions.md');
  writeFileSync(instructionsPath, claudeInstructions(brief) + '\n');
  return run(env.TOONARROW_CLAUDE_BIN ?? resolveClientBin('claude'), [...claudeLaunchArgs(mcpPath, settingsPath, instructionsPath), ...args], env);
}

/**
 * Flags `toonarrow claude` puts before the user's arguments (never on a passthrough). --disallowedTools takes a list
 * of values, so another option follows it: it can never absorb the user's prompt as a tool name.
 */
export const claudeLaunchArgs = (mcpPath: string, settingsPath: string, instructionsPath: string): string[] => [
  '--disallowedTools',
  ...GATED_TOOLS,
  '--mcp-config',
  mcpPath,
  '--settings',
  settingsPath,
  '--append-system-prompt-file',
  instructionsPath,
];

/** OpenCode provider id -> toonarrow upstream name, and the path suffix its SDK expects in baseURL. */
const OPENCODE_PROVIDERS: Record<string, string> = {
  'zai-coding-plan': 'zai-coding-plan',
  'minimax-coding-plan': 'minimax',
  minimax: 'minimax',
  'opencode-go': 'opencode-go',
  opencode: 'opencode',
  anthropic: 'anthropic/v1',
};

/** OpenCode built-in tools replaced by toonarrow_Search / toonarrow_Edit. */
export const OPENCODE_GATED_TOOLS = ['read', 'grep', 'glob', 'edit', 'write', 'apply_patch'];

/**
 * How the user is signed in to OpenAI in OpenCode: 'oauth' (ChatGPT plan, served by the Codex backend)
 * or 'api' (API key). Only the `type` field of OpenCode's auth store is read.
 */
export function opencodeOpenaiAuth(env: NodeJS.ProcessEnv = process.env): 'oauth' | 'api' | undefined {
  const dataDir = env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'opencode') : join(homedir(), '.local', 'share', 'opencode');
  try {
    const type = JSON.parse(readFileSync(join(dataDir, 'auth.json'), 'utf8'))?.openai?.type;
    return type === 'oauth' || type === 'api' ? type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Proxy routing always; toonarrow instructions when given; with `tools`, the toonarrow file tools replace the native ones.
 * Shell deny rules were tried and dropped: OpenCode only answers "Permission denied: shell" and GLM
 * then probed Code Mode and spawned subagents instead of switching to toonarrow_Search.
 */
export function opencodeConfig(base: string | undefined, instructionsPath: string | undefined, tools: boolean, openaiAuth?: 'oauth' | 'api', session?: string): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  // Merged with the user's own instructions (verified: arrays from config sources are concatenated).
  if (instructionsPath) config.instructions = [instructionsPath];
  if (tools) {
    // OpenCode 2.x schema; codemode: false exposes toonarrow_Search/toonarrow_Edit as direct tools
    // instead of hiding them behind the `execute` Code Mode runtime.
    const mcp = [process.execPath, ...NODE_ARGS, 'mcp', ...(session ? ['--session', session] : [])];
    config.mcp = { servers: { toonarrow: { type: 'local', command: mcp, codemode: false } } };
    config.tools = Object.fromEntries(OPENCODE_GATED_TOOLS.map((t) => [t, false]));
    // V2 plugin entry (a directory): shell commands that only read files run as `toonarrow search`, sharing the MCP
    // server's session (opencodeShellRewrite).
    if (session) config.plugins = [{ package: OPENCODE_PLUGIN_DIR, options: { node: [process.execPath, ...NODE_FLAGS], cli: CLI_PATH, session } }];
  }
  if (base) {
    const providers = { ...OPENCODE_PROVIDERS };
    // OAuth requests go to the ChatGPT Codex backend; with an API key, to api.openai.com.
    if (openaiAuth) providers.openai = openaiAuth === 'oauth' ? 'chatgpt' : 'openai/v1';
    config.provider = Object.fromEntries(Object.entries(providers).map(([id, upstream]) => [id, { options: { baseURL: `${base}/${upstream}` } }]));
  }
  return config;
}

/**
 * OpenCode 2.x routes requests through a shared background service that never sees this
 * process's environment, so the session runs on a private server (--standalone) that does.
 */
export async function launchOpencode(argv: string[]): Promise<number> {
  const { tools, brief, args } = splitLauncherFlags(argv);
  const config = loadConfig();
  const base = `http://${config.host}:${config.port}`;
  if (runsVanilla('opencode', await proxyFeatures(base))) {
    console.error(vanillaNotice(base, 'opencode'));
    return passthrough('opencode', args);
  }
  const env = cleanEnv();
  mkdirSync(HOME_DIR, { recursive: true });
  const note = 'They are direct tools in your tool list: call toonarrow_Search and toonarrow_Edit directly, never through execute or Code Mode.';
  const sections = [...(brief ? [BRIEF_GUIDANCE] : []), ...(tools ? [fileToolGuidance('toonarrow_Search', 'toonarrow_Edit', note)] : [])];
  let instructionsPath: string | undefined;
  if (sections.length) {
    instructionsPath = join(HOME_DIR, 'opencode-instructions.md');
    writeFileSync(instructionsPath, sections.join('\n\n') + '\n');
  }
  // The launcher's pid keys the state its MCP server shares with the rewritten shell reads: it lives as long as OpenCode.
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(opencodeConfig(base, instructionsPath, tools, opencodeOpenaiAuth(), String(process.pid)));
  return run(env.TOONARROW_OPENCODE_BIN ?? resolveClientBin('opencode'), ['--standalone', ...args], env);
}

/** The toonarrow OpenCode plugin (src/opencode-plugin/): a directory, as OpenCode 2.x requires of local plugins. */
export const OPENCODE_PLUGIN_DIR = fileURLToPath(new URL('./opencode-plugin', import.meta.url));

/** One OpenCode 2.x permission rule, as an agent's merged `permissions` list carries it. */
export interface OpencodeRule {
  action: string;
  resource: string;
  effect: string;
}

/**
 * OpenCode's whole-value wildcard (`*` any run of characters, `?` one) as a regex; a shell pattern ending in ` *` also
 * matches the command without arguments (OpenCode 2.x permissions docs).
 */
function wildcard(pattern: string): RegExp {
  const body = (p: string): string => [...p].map((c) => (c === '*' ? '[\\s\\S]*' : c === '?' ? '[\\s\\S]' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  return pattern.endsWith(' *') ? new RegExp(`^${body(pattern.slice(0, -2))}(?: [\\s\\S]*)?$`) : new RegExp(`^${body(pattern)}$`);
}

/** OpenCode's verdict on a `shell` action over `resources`: last matching rule per resource, no match asks; any deny, else any ask. */
export function opencodeShellVerdict(rules: OpencodeRule[], resources: string[]): 'allow' | 'ask' | 'deny' {
  const shell = rules.filter((r) => wildcard(r.action).test('shell'));
  const effects = resources.map((res) => shell.findLast((r) => wildcard(r.resource).test(res))?.effect ?? 'ask');
  return effects.includes('deny') ? 'deny' : effects.every((e) => e === 'allow') ? 'allow' : 'ask';
}

/**
 * Every string OpenCode's scanner may check for `command`, and more: the whole command, each step of a chain, each
 * stage of a pipeline, with and without redirections. A rewrite needs all of them allowed, so it never lifts a rule.
 */
function shellResources(command: string): string[] {
  const out = new Set([command.trim()]);
  for (const step of splitChain(command.trim())) {
    for (const part of [step, ...splitPipe(step)]) for (const s of [part.trim(), stripRedirections(part).trim()]) if (s) out.add(s);
  }
  return [...out];
}

/** What the toonarrow OpenCode plugin sends for a `shell` call (src/opencode-plugin/index.ts). */
export interface OpencodeShellCall {
  command: string;
  /** The tool's `workdir`, resolved against `directory`. */
  cwd: string;
  /** The session's location: OpenCode asks `external_directory` for anything outside it. */
  directory: string;
  /** The agent's merged permission rules, then the session's. */
  rules: OpencodeRule[];
  session: string;
}

/**
 * The command the toonarrow OpenCode plugin runs in place of a `shell` call made only of file reads, or undefined to
 * run it as typed. OpenCode 2.4.2 evaluates its permissions on the command after `execute.before` (verified: a
 * rewritten `cat` no longer meets a `cat *` deny rule), so the rewrite happens only when OpenCode would allow the
 * original command and the rewritten one without a prompt, and only for files inside the session's directory (no
 * `external_directory` check is skipped): the same verdict either way. Inert while toonarrow is off.
 */
export async function opencodeShellRewrite(call: OpencodeShellCall, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (isOff(env.TOONARROW_HOME ?? HOME_DIR) || !/^\d+$/.test(call.session)) return undefined;
  if (opencodeShellVerdict(call.rules, shellResources(call.command)) !== 'allow') return undefined;
  const searches = await insideReads(call.command, call.cwd, call.directory);
  if (!searches) return undefined;
  const command = searchCommand(searches, [process.execPath, ...NODE_FLAGS], CLI_PATH, call.session);
  return opencodeShellVerdict(call.rules, [command]) === 'allow' ? command : undefined;
}

/**
 * Kora CLI: KORA_LLM_PROXY makes Kora send every remote provider request to <proxy>/_via/<scheme>/<host>/<path>,
 * so toonarrow needs no list of Kora's providers (kora, builtins, custom_*, OpenAI OAuth). Loopback endpoints stay direct.
 * Like ANTHROPIC_BASE_URL for Claude Code, Kora only honors the variable: it is set only when a toonarrow serving
 * /_via/ answers, and mid-session availability is the daemon's job (`toonarrow install`).
 */
export async function launchKora(argv: string[]): Promise<number> {
  const { args } = splitLauncherFlags(argv);
  const config = loadConfig();
  const base = `http://${config.host}:${config.port}`;
  const features = await proxyFeatures(base);
  if (runsVanilla('kora', features)) {
    console.error(features ? `toonarrow: proxy on ${base} is an older build without the /_via/ route (restart it); starting kora without toonarrow` : vanillaNotice(base, 'kora'));
    return passthrough('kora', args);
  }
  const env = cleanEnv();
  env.KORA_LLM_PROXY = base;
  return run(env.TOONARROW_KORA_BIN ?? resolveClientBin('kora'), args, env);
}

/** Gemini CLI settings directory: `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini` (Storage of Gemini CLI 0.72.0). */
const geminiDir = (env: NodeJS.ProcessEnv): string => join(env.GEMINI_CLI_HOME || homedir(), '.gemini');

/** Gemini reads settings.json as JSON with comments (strip-json-comments): comments outside strings are dropped. */
export function stripJsonComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = (nl < 0 ? text.length : nl) - 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? text.length : close + 1;
    } else out += c;
  }
  return out;
}

/**
 * Gemini CLI auth type as 0.72.0 picks it before any credential is read: `security.auth.selectedType` of the user
 * settings, else the environment (getAuthTypeFromEnv: GOOGLE_GENAI_USE_GCA, GOOGLE_GENAI_USE_VERTEXAI,
 * GOOGLE_GEMINI_BASE_URL, GEMINI_API_KEY, Cloud Shell / compute ADC). Only that field is read; `.env` files Gemini
 * also loads are not, so a key kept there is not seen (the run then just skips the API key route).
 */
export function geminiAuth(env: NodeJS.ProcessEnv = process.env): { type?: string; fromEnv: boolean } {
  try {
    const type = JSON.parse(stripJsonComments(readFileSync(join(geminiDir(env), 'settings.json'), 'utf8')))?.security?.auth?.selectedType;
    if (typeof type === 'string' && type) return { type, fromEnv: false };
  } catch {
    // No or unreadable user settings: Gemini falls back to the environment as well.
  }
  if (env.GOOGLE_GENAI_USE_GCA === 'true') return { type: 'oauth-personal', fromEnv: true };
  if (env.GOOGLE_GENAI_USE_VERTEXAI === 'true') return { type: 'vertex-ai', fromEnv: true };
  if (env.GOOGLE_GEMINI_BASE_URL) return { type: 'gateway', fromEnv: true };
  if (env.GEMINI_API_KEY) return { type: 'gemini-api-key', fromEnv: true };
  if (env.CLOUD_SHELL === 'true' || env.GEMINI_CLI_USE_COMPUTE_ADC === 'true') return { type: 'compute-default-credentials', fromEnv: true };
  return { fromEnv: true };
}

/**
 * Variables `toonarrow gemini` adds (verified on Gemini CLI 0.72.0 against a scripted server):
 * - `CODE_ASSIST_ENDPOINT=<proxy>/codeassist`: Google sign-in and compute credentials talk to Code Assist there; the
 *   OAuth exchange itself goes straight to Google. Unused by the other auth types, so always set, unless the user
 *   points it elsewhere.
 * - `GOOGLE_GEMINI_BASE_URL=<proxy>/gemini` when the API key is the auth: chosen in the user settings, or only
 *   present in the environment. A base URL the user set (a gateway) is left alone.
 * - `GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key` only with the key in the environment and no `selectedType`: there
 *   Gemini's environment detection ranks the base URL above GEMINI_API_KEY and picks the `gateway` type, which
 *   0.72.0 refuses ("Invalid auth method selected."). The override is an unofficial seam (Gemini's own relaunch
 *   channel, removed from the environment after the first child starts); see documentation/architecture.md.
 * - `GEMINI_CLI_CUSTOM_HEADERS` gains `x-toonarrow-session:<session>`: the API key wire carries no session id; the
 *   proxy reads the header and never forwards it.
 * Vertex AI is not routed.
 */
export function geminiEnv(base: string, session: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env.CODE_ASSIST_ENDPOINT) out.CODE_ASSIST_ENDPOINT = `${base}/codeassist`;
  const auth = geminiAuth(env);
  if (auth.type === 'gemini-api-key' && !env.GOOGLE_GEMINI_BASE_URL) {
    out.GOOGLE_GEMINI_BASE_URL = `${base}/gemini`;
    if (auth.fromEnv && !env.GEMINI_CLI_AUTH_OVERRIDE) out.GEMINI_CLI_AUTH_OVERRIDE = 'gemini-api-key';
  }
  const header = `${SESSION_HEADER}:${session}`;
  out.GEMINI_CLI_CUSTOM_HEADERS = env.GEMINI_CLI_CUSTOM_HEADERS ? `${env.GEMINI_CLI_CUSTOM_HEADERS},${header}` : header;
  return out;
}

/**
 * Gemini CLI through the proxy, configured only through the environment: nothing is written to `~/.gemini` or to the
 * project. Search/Edit and the shell read rewrite need a settings layer per run, which 0.72.0 does not offer (a
 * system settings file is ignored unless root owns it and every parent directory), so `--toonarrow-tools` is not
 * available: the flag is dropped with a notice.
 */
export async function launchGemini(argv: string[]): Promise<number> {
  const { tools, args } = splitLauncherFlags(argv);
  const config = loadConfig();
  const base = `http://${config.host}:${config.port}`;
  const features = await proxyFeatures(base);
  if (runsVanilla('gemini', features)) {
    console.error(features ? `toonarrow: proxy on ${base} is an older build without the Gemini routes (restart it); starting gemini without toonarrow` : vanillaNotice(base, 'gemini'));
    return passthrough('gemini', args);
  }
  if (tools) console.error('toonarrow: --toonarrow-tools is not available on Gemini CLI 0.72 (it only reads system settings owned by root); starting gemini with the proxy only');
  const env = cleanEnv();
  // The launcher's pid keys the session on the API key wire: it lives as long as Gemini CLI.
  Object.assign(env, geminiEnv(base, String(process.pid), env));
  return run(env.TOONARROW_GEMINI_BIN ?? resolveClientBin('gemini'), args, env);
}

interface CodexSessionMeta {
  model_provider?: unknown;
  cwd?: unknown;
  source?: unknown;
}

/** The `session_meta` payload on the first line of a Codex rollout (about 22 KB, base instructions included). */
function codexSessionMeta(file: string): CodexSessionMeta | undefined {
  try {
    const fd = openSync(file, 'r');
    try {
      const head = Buffer.alloc(256 * 1024);
      const line = head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString('utf8').split('\n', 1)[0]!;
      const payload = JSON.parse(line)?.payload;
      return payload && typeof payload === 'object' ? payload : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const realpath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// Sessions the resume picker and --last offer by default; `exec` runs and subagent threads need flags or are hidden.
const INTERACTIVE_SOURCES = new Set(['cli', 'vscode']);

/** Codex's state directory: `$CODEX_HOME`, else ~/.codex. */
const codexHome = (env: NodeJS.ProcessEnv): string => env.CODEX_HOME ?? join(homedir(), '.codex');

/**
 * `model_provider` recorded for the session `codex resume`/`fork` reopens, or undefined when the target cannot be
 * identified (no resume, interactive picker, session name, archived or missing rollout). Only toonarrow 0.1.x
 * sessions, recorded under the custom `toonarrow` provider, need it: Codex refuses a resume whose recorded provider
 * differs from the current one (modelProviderMismatch). `--last` follows Codex's filters: the newest session of the
 * working directory (`-C`/`--cd`, any directory with `--all`), interactive only unless `--include-non-interactive`.
 */
export function codexResumeProvider(args: string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | undefined {
  const at = args.findIndex((a) => a === 'resume' || a === 'fork');
  if (at < 0) return undefined;
  const rest = args.slice(at + 1);
  const sessions = join(codexHome(env), 'sessions');
  let rollouts: string[];
  try {
    rollouts = (readdirSync(sessions, { recursive: true }) as string[]).filter((f) => /^rollout-.*\.jsonl$/.test(basename(f))).map((f) => join(sessions, f));
  } catch {
    return undefined;
  }
  const provider = (meta: CodexSessionMeta | undefined): string | undefined => (typeof meta?.model_provider === 'string' ? meta.model_provider : undefined);
  const id = rest.find((a) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(a));
  if (id) {
    const file = rollouts.find((f) => f.endsWith(`-${id.toLowerCase()}.jsonl`));
    return file ? provider(codexSessionMeta(file)) : undefined;
  }
  if (!rest.includes('--last')) return undefined;
  const cdAt = args.findIndex((a) => a === '-C' || a === '--cd');
  const cd = cdAt >= 0 ? args[cdAt + 1] : args.find((a) => a.startsWith('--cd='))?.slice(5);
  const dir = rest.includes('--all') ? undefined : realpath(resolve(cwd, cd ?? '.'));
  const interactiveOnly = !rest.includes('--include-non-interactive');
  const recent = rollouts
    .map((f) => {
      try {
        return { f, t: statSync(f).mtimeMs };
      } catch {
        return { f, t: 0 };
      }
    })
    .sort((a, b) => b.t - a.t);
  for (const { f } of recent) {
    const meta = codexSessionMeta(f);
    if (!meta) continue;
    if (dir !== undefined && (typeof meta.cwd !== 'string' || realpath(meta.cwd) !== dir)) continue;
    if (interactiveOnly && !(typeof meta.source === 'string' && INTERACTIVE_SOURCES.has(meta.source))) continue;
    return provider(meta);
  }
  return undefined;
}

/**
 * True when Codex is signed in with an API key: `auth_mode` "apikey" in `$CODEX_HOME/auth.json`, the value Codex
 * writes for `codex login --with-api-key`. Only that field is read. A ChatGPT sign-in, or credentials kept in the OS
 * keyring (no auth.json), gives false.
 */
export function codexApiKeyAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return JSON.parse(readFileSync(join(codexHome(env), 'auth.json'), 'utf8'))?.auth_mode === 'apikey';
  } catch {
    return false;
  }
}

/**
 * How Codex reaches the model through toonarrow: the built-in `openai` provider pointed at the proxy with
 * `openai_base_url`, Codex's documented seam for an LLM proxy. Sessions stay recorded as `openai`, so plain codex and
 * the IDE extension resume them and the other way round, and Codex keeps its WebSocket transport (relayed by the
 * proxy). Sessions recorded by toonarrow 0.1.x under the custom `toonarrow` provider resume with that provider:
 * through the proxy, or straight to the ChatGPT backend when it is down, so they still open, uncompressed.
 */
export function codexProviderOverrides(resumed: string | undefined, up: boolean, base: string, apiKey = false): string[] {
  if (resumed === 'toonarrow') {
    const url = up ? `${base}/chatgpt` : 'https://chatgpt.com/backend-api/codex';
    return ['-c', 'model_provider=toonarrow', '-c', `model_providers.toonarrow={name="toonarrow",base_url=${JSON.stringify(url)},wire_api="responses",requires_openai_auth=true}`];
  }
  // openai_base_url replaces the ChatGPT backend or the API base, whichever the sign-in uses.
  return up ? ['-c', `openai_base_url=${JSON.stringify(`${base}/${apiKey ? 'openai/v1' : 'chatgpt'}`)}`] : [];
}

/** Codex code mode exposes MCP tools as nested tools of `exec`, possibly left out of its description (deferred). */
const CODEX_TOOLS_NOTE =
  'They are nested tools of exec: call `await tools.mcp__toonarrow__Search({...})` and `await tools.mcp__toonarrow__Edit({...})`; they may be missing from the exec description but are listed in ALL_TOOLS.';

/**
 * The `-c` overrides for toonarrow's guidance and tools. A `developer_instructions` override replaces the
 * configured one, so the configured text comes first and toonarrow's sections follow; when it cannot be read
 * the guidance is left out rather than dropping the user's instructions.
 */
export function codexGuidanceOverrides(
  tools: boolean,
  brief: boolean,
  own: { value?: string; unreadable?: string },
  session?: string,
  shareDir?: string,
): { args: string[]; warning?: string } {
  const toml = (s: string): string => JSON.stringify(s);
  const mcp = [...NODE_ARGS, 'mcp', ...(session ? ['--session', session, ...(shareDir ? ['--share-dir', shareDir] : [])] : [])];
  // Codex starts MCP servers with a filtered environment that drops TOONARROW_HOME (verified on 0.172.0): the server
  // gets the launcher's home explicitly, so its session log and savings land where `toonarrow search` and the proxy look.
  const args = tools ? ['-c', `mcp_servers.toonarrow={command=${toml(process.execPath)},args=[${mcp.map(toml).join(',')}],env={TOONARROW_HOME=${toml(HOME_DIR)}}}`] : [];
  const sections = [...(brief ? [BRIEF_GUIDANCE] : []), ...(tools ? [fileToolGuidance('tools.mcp__toonarrow__Search', 'tools.mcp__toonarrow__Edit', CODEX_TOOLS_NOTE)] : [])];
  if (!sections.length) return { args };
  if (own.unreadable) return { args, warning: `toonarrow: developer_instructions in ${own.unreadable} is not a plain TOML string; toonarrow's guidance is not added` };
  return { args: [...args, '-c', `developer_instructions=${toml([own.value?.trim(), ...sections].filter(Boolean).join('\n\n'))}`] };
}

/** Codex's tool name for shell calls in hook events (`exec_command`, `shell`, and their code-mode nested calls). */
const CODEX_HOOK_MATCHER = '^Bash$';
const CODEX_HOOK_TIMEOUT_SEC = 30;
/** Trust key of the first PreToolUse handler of the `-c` layer (Codex 0.172 hooks/src/engine/discovery.rs). */
const CODEX_HOOK_STATE_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0';

/**
 * The Codex PreToolUse hook command; a no-op once the cli file is gone (toonarrow uninstalled mid-session). `shareDir`:
 * the session's directory under the temporary directory (codexSessionDir), handed on to the rewritten commands.
 */
export const codexHookCommand = (session: string, shareDir?: string): string =>
  `[ ! -f ${shellQuote(CLI_PATH)} ] || ${[process.execPath, ...NODE_ARGS, 'hook', 'codex', session, ...(shareDir ? [shareDir] : [])].map(shellQuote).join(' ')}`;

/** JSON with object keys sorted at every level, as serde_json's sort_all_objects leaves it. */
const sortedJson = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(sortedJson).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sortedJson((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v);

/**
 * The hash Codex trusts a command hook under (hook_hash + version_for_toml in Codex 0.172): sha256 of the normalized
 * handler identity as JSON with sorted keys. Codex runs a configured hook only once its `trusted_hash` matches.
 */
export function codexHookTrustHash(command: string, matcher: string = CODEX_HOOK_MATCHER, timeout: number = CODEX_HOOK_TIMEOUT_SEC): string {
  const identity = { event_name: 'pre_tool_use', matcher, hooks: [{ type: 'command', command, timeout, async: false }] };
  return `sha256:${createHash('sha256').update(sortedJson(identity)).digest('hex')}`;
}

/**
 * The `-c` overrides that install the PreToolUse hook for this run only: the hook in the session-flags layer and its
 * trust in the same layer (Codex reads `hooks.state` from the user and session-flags layers), so nothing is written to
 * the user's config and no other hook is trusted. Verified on Codex 0.172.0: without the state the hook is skipped as
 * untrusted; `--dangerously-bypass-hook-trust` would also run every untrusted hook of the user's projects.
 */
export function codexHookOverrides(session: string, shareDir?: string): string[] {
  const toml = (s: string): string => JSON.stringify(s);
  const command = codexHookCommand(session, shareDir);
  return [
    '-c',
    `hooks.PreToolUse=[{matcher=${toml(CODEX_HOOK_MATCHER)},hooks=[{type="command",command=${toml(command)},timeout=${CODEX_HOOK_TIMEOUT_SEC}}]}]`,
    '-c',
    `hooks.state={${toml(CODEX_HOOK_STATE_KEY)}={trusted_hash=${toml(codexHookTrustHash(command))}}}`,
  ];
}

/**
 * True when Codex execution rules could judge a file read stricter than `toonarrow search`: a `prompt` or `forbidden`
 * decision in a `.rules` file of `$CODEX_HOME/rules` or of a `.codex/rules` directory from `cwd` up. The rewritten
 * command is classified by those rules in place of the original, so it would escape them: the hook then stays out.
 */
function codexRulesRestrict(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = [join(codexHome(env), 'rules')];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(join(dir, '.codex', 'rules'));
    if (dirname(dir) === dir) break;
  }
  return dirs.some((d) => {
    let names: string[];
    try {
      names = readdirSync(d).filter((n) => n.endsWith('.rules'));
    } catch {
      return false;
    }
    return names.some((n) => {
      try {
        return /\bdecision\s*=\s*["'](?:prompt|forbidden)["']/.test(readFileSync(join(d, n), 'utf8'));
      } catch {
        return true; // a rules file it cannot read may hold either
      }
    });
  });
}

/**
 * Codex PreToolUse hook, installed by `toonarrow codex --toonarrow-tools` (codexHookOverrides): a shell call made only
 * of file reads Search reproduces, all inside the call's working directory, runs as `toonarrow search` sharing the
 * session of the launcher's MCP server. Codex 0.172 applies `updatedInput` only with `permissionDecision: allow`, then
 * still runs its own approval and sandbox checks on the new command (verified: a read-only sandbox still blocked its
 * writes); the model's history keeps its own command. Reads outside the working directory, commands Codex rules may
 * prompt for or forbid, and everything else run as typed. Inert while toonarrow is off. `shareDir`: where the
 * session's state lives (codexSessionDir), a directory the sandboxed command can write; without it, SESSION_SHARE_DIR.
 */
export async function codexPreToolUseHook(input: string, session: string, env: NodeJS.ProcessEnv = process.env, shareDir?: string): Promise<string> {
  if (isOff(env.TOONARROW_HOME ?? HOME_DIR) || !/^\d+$/.test(session)) return '';
  let toolInput: Record<string, unknown> = {};
  let cwd: string | undefined;
  try {
    const event = JSON.parse(input);
    if (event.tool_name !== 'Bash' || !event.tool_input || typeof event.tool_input !== 'object') return '';
    toolInput = event.tool_input;
    cwd = typeof event.cwd === 'string' ? event.cwd : undefined;
  } catch {
    return '';
  }
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  if (!cwd || codexRulesRestrict(cwd, env)) return '';
  const searches = await insideReads(command, cwd, cwd);
  if (!searches) return '';
  const call = shareDir && isAbsolute(shareDir) ? codexSearchCommand(searches, session, shareDir) : searchCommand(searches, [process.execPath, ...NODE_FLAGS], CLI_PATH, session);
  return rewrite({ ...toolInput, command: call }, true);
}

/** searchCommand with the session's directory: `node cli search --session <pid> --share-dir <dir> '<calls>'`. */
function codexSearchCommand(searches: SearchCall[], session: string, shareDir: string): string {
  const call = JSON.stringify(searches.length === 1 ? searches[0] : searches);
  return [process.execPath, ...NODE_FLAGS, CLI_PATH, 'search', '--session', session, '--share-dir', shareDir, call].map(shellQuote).join(' ');
}

export async function launchCodex(argv: string[]): Promise<number> {
  const { tools, brief, args } = splitLauncherFlags(argv);
  const config = loadConfig();
  const base = `http://${config.host}:${config.port}`;
  if (runsVanilla('codex', await proxyFeatures(base))) {
    // A session recorded under toonarrow 0.1.x's custom provider only opens with that provider: the one override kept.
    if (codexResumeProvider(args) === 'toonarrow') {
      console.error(`toonarrow: proxy not running on ${base} (or off); resuming the toonarrow session against the ChatGPT backend directly, uncompressed`);
      return passthrough('codex', [...codexProviderOverrides('toonarrow', false, base), ...args]);
    }
    console.error(vanillaNotice(base, 'codex'));
    return passthrough('codex', args);
  }
  const env = cleanEnv();
  // The MCP file tools are opt-in on Codex: its code mode defers MCP tools (not described to the model), and
  // for plain file reads Search returns no fewer bytes than cat.
  // With the file tools, shell file reads run as `toonarrow search` (codexPreToolUseHook), sharing the MCP server's
  // session under the launcher's pid: it lives as long as Codex. The state lives in a directory of this run under the
  // temporary directory, which Codex's workspace-write sandbox lets shell commands write (src/session-share.ts).
  const session = tools ? String(process.pid) : undefined;
  const shareDir = session ? codexSessionDir(session) : undefined;
  const guidance = codexGuidanceOverrides(tools, brief, codexDeveloperInstructions(args, env), session, shareDir);
  if (guidance.warning) console.error(guidance.warning);
  const extra = [...guidance.args, ...(session ? codexHookOverrides(session, shareDir) : [])];
  extra.push(...codexProviderOverrides(codexResumeProvider(args, env), true, base, codexApiKeyAuth(env)));
  try {
    return await run(env.TOONARROW_CODEX_BIN ?? resolveClientBin('codex'), [...extra, ...args], env);
  } finally {
    if (shareDir) removeCodexSessionDir(shareDir);
  }
}
