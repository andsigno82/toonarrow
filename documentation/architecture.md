# toonarrow architecture

A local HTTP proxy (Node >= 24, TypeScript run natively, zero runtime dependencies) between coding agents and
provider APIs. It reads every request, rewrites the context deterministically, forwards it, and tees the response to
record token usage.

## Request flow

```text
client (Claude Code / Codex / OpenCode / Kora / Gemini CLI)
  -> http://127.0.0.1:48700/<upstream>/<path>          named upstream from config (anthropic, openai, chatgpt, ...)
     or http://127.0.0.1:48700/_via/<scheme>/<host>/<path>   target carried in the path (Kora)
  -> detectWire(path)        anthropic-messages | openai-responses | openai-chat | gemini-generate | other
  -> parse body, request metadata (model, stream, session, client)
  -> rewrites                shell results (compress.bash), skill listings (compress.skills)
                             re-serialized only when something changed
  -> upstream (accept-encoding: identity)
  <- response streamed back byte for byte, tee into the usage collector
  -> ledger ~/.toonarrow/usage/usage-YYYY-MM-DD.jsonl
```

## Invariants

1. **Deterministic and idempotent.** Every rewrite is a pure function of the block it touches. The same history
   yields the same bytes on every request, and a second pass changes nothing, so the provider's cached prefix
   survives. Each transformation has a second-pass test. Within a session the first decision for each block (and
   the skill keep-list of the first request) is recorded in `~/.toonarrow/sessions/` and replayed, so a rule
   upgrade or a config change applies only to blocks the provider has not cached yet (`src/session-memo.ts`).
2. **Fail-soft.** An unparsable body, an unknown format or a low gain is forwarded unchanged.
3. **Escape hatch.** Every compressed shell output ends with `[toonarrow <rule>: N->M chars; ... | cat]`. A command
   ending in `| cat` is never compressed, so `cmd | cat` (or `( … ) | cat` for a chain) always returns the raw output.
4. **Rules only where the origin is certain.** Command rules apply to a simple command, to the last step of a
   chain whose other steps print nothing on success (`cd dir`, `export`, `set`, `unset`, `source`, `nvm use`,
   variable assignments), or to the head of a pipeline whose remaining stages only select lines (`head`, `tail`,
   `sort`, `uniq`, `grep`, `rg`, `tee`, bare `cat`). Filter options are a whitelist per command: any other option
   (`grep -n/-H/-A/--color`, `head -c`, `uniq -c`…) or a file operand makes the origin ambiguous. On output whose
   origin stays ambiguous (loops, several real commands, rewriting filters like `sed`/`awk`) only the `byFormat`
   rules run: each recognises a tool by its
   output signature and rewrites just the lines in its own format — a run of `path:N:text` matches becomes a
   grouped grep report while every other line passes through byte for byte. When several format rules recognise
   the same output the one that removes the most bytes wins; everything else gets the lossless generic cleanup
   (ANSI codes, redraws, repeated lines with a count).
5. **Diagnostics survive.** Rules never drop error and warning lines, failing test names or `file:line` references;
   each rule has a sample in `test/fixtures/shell-samples.ts` and property tests check that its signal lines survive.
6. **JSON bytes are kept.** Inside JSON tool results only the edited string fields change (`src/compress/json.ts`);
   the payload is never re-serialized.
7. **Never a dependency.** With the proxy off, every client runs exactly as without toonarrow (see Client
   integration).

## Modules

| File | Role |
|---|---|
| `src/config.ts` | `~/.toonarrow/config.json`: host, port, upstreams, capture (`off`/`meta`/`full`), compress |
| `src/proxy.ts` | server, routing (`/<upstream>/`, `/_via/`), rewrites, usage tee, early client close, dashboard routes |
| `src/wire.ts`, `src/sse.ts`, `src/usage.ts` | wire detection, incremental SSE parser, provider-neutral usage, stream error events |
| `src/meta.ts` | session and client identity, body decoding (gzip/br/zstd), header redaction |
| `src/compress/shell/` | per-command rules by family (`files`, `git`, `tests`, `build`) and the registry in `index.ts`: ls -l, git log/status, grep/rg, find/fd, pytest, vitest/jest, tsc, go test, cargo, npm/pip install, make |
| `src/compress/request.ts` | shell call/result pairing for Anthropic Messages, Responses API, Chat Completions and Gemini `generateContent`; the Codex code-mode script reader (statement grammar, `write_stdin` sessions) |
| `src/compress/memo.ts`, `src/session-memo.ts` | per-session memo of compression decisions and its on-disk store |
| `src/compress/search.ts` | non-shell search results, lossless: OpenCode `grep` (common directory factored, `Line N:` -> `N:`), Kora `searchCode` (JSON -> grep-style text with count, truncation and note); `is_error` results untouched; Anthropic, Chat Completions and Responses wires |
| `src/compress/json.ts` | byte-preserving JSON edits: in-place replacement of top-level string fields (also inside one top-level object field), whitespace-only minify |
| `src/compress/skills.ts` | skill listings: Codex entries regrouped by root (lossless, always on); with `compress.skills`, full entry for skills in `compress.keepSkills`, names only for the rest |
| `src/skill-usage.ts` | skill usage from local history (OpenCode database, Claude Code transcripts, Kora sessions), for `toonarrow skills` |
| `src/estimate.ts` | `toonarrow estimate`: local history of each client rebuilt as its request bodies and passed to the proxy's rewrites, offline |
| `src/ledger.ts`, `src/report.ts` | JSONL usage ledger; aggregation shared by `toonarrow stats` and the dashboard |
| `src/fm.ts`, `src/titles.ts` | optional Apple on-device model (`fm`, `appleFm`) and the session titles it writes (see Session titles) |
| `src/dashboard.ts` | local dashboard page served at `/_toonarrow/` |
| `src/launch.ts`, `src/codex-config.ts` | client launchers (Gemini CLI: environment only), shims, the Claude Code and Codex `PreToolUse` hooks, the OpenCode shell rewrite; the `developer_instructions` a Codex run would use (TOML string reader) |
| `src/opencode-plugin/` | OpenCode 2.x plugin loaded by `toonarrow opencode --toonarrow-tools`: passes each `shell` call and the agent's permission rules to `toonarrow hook opencode`, replaces the command when told to |
| `src/shell-read.ts` | shell commands that only read files (`cat`, `head`, `sed -n` ranges, `grep`/`rg`, `find -name`, alone or chained), the Search calls that serve them and the `toonarrow search` command the hooks substitute |
| `src/session-share.ts` | Session state (files seen for Edit's read-gate, views returned for `[unchanged]` stubs) shared by the MCP server and `toonarrow search` of one agent session: append-only log keyed by a pid (Claude Code's, or the `toonarrow codex`/`opencode` launcher's); Codex sessions keep it in a directory under `$TMPDIR` (see Shared session state) |
| `src/mcp-savings.ts` | Search savings: recorded by the MCP server under the hash of each result, looked up by the proxy in every request that carries it |
| `src/platform/` | what differs per OS: background service, `toonarrow` wrapper, shim scripts, shell rc block, opening a URL, executable lookup; macOS in `darwin.ts` (launchd), Linux in `linux.ts` (`systemd --user`), other systems not supported yet |
| `src/mcp/*` | MCP stdio server with `Search` and `Edit` (multi-file reads, folded grep, tree-sitter outlines, `#symbol` addressing, read-gate, post-edit syntax check); `cli-search.ts`: `toonarrow search`, the same Search from the command line |
| `src/cli.ts` | `serve`, `status`, `stats`, `dashboard`, `skills`, `estimate`, `install`/`uninstall`, `env`, `mcp`, `search`, `hook`, launchers |

## Proxy routes

| Route | Purpose |
|---|---|
| `/<upstream>/<path>` | forward to a named upstream from `config.upstreams` |
| `/_via/<scheme>/<host>/<path>` | forward to the target in the path; a target pointing back at toonarrow is refused |
| `/_toonarrow/health` | `{ ok, version, pid, features, off }`; clients require `features` to contain `via` before using `/_via/`, and treat `off: true` as a proxy that is down |
| `/_toonarrow/`, `/_toonarrow/api/summary?days=N` | dashboard page and its data |

Errors produced by toonarrow itself carry `x-toonarrow-error`: `route` means nothing was forwarded (safe to resend
directly), `upstream` and `internal` mean the request may have been forwarded.

## Verified wire formats

Shell tools whose results are compressed:

| Client | Call | Result |
|---|---|---|
| Claude Code | `tool_use` `Bash`, `input.command` | `tool_result.content`, string or one text block |
| Codex | `custom_tool_call` `exec` scripts made only of known statements (below); `function_call` `exec_command`/`shell`/`bash` | `*_output`: a header (`Script completed\nWall time …`), then one part per call in call order: JSON `{output}`, a `Promise.allSettled` result `{status, value: {output}}`, or the plain output; a single call may also be `...Output:\n<text>`. Parts that do not line up one per call pass through |
| OpenCode 2.x | `shell`, `input.command` (Chat, Anthropic and Responses wires) | `role: tool` message, `tool_result` or `function_call_output` |
| Kora | `executeCommand`, `{command, readOnly}` | JSON `{success, stdout, stderr, exit_code}`: `stdout` and `stderr` are compressed |
| Gemini CLI 0.72.0 | `functionCall {id, name: run_shell_command, args: {command}}` in a `model` turn | `functionResponse {id, name, response: {output}}` in the next `user` turn: `<untrusted_context[ source="shell_remote"]>\nOutput: <text>` then, each only when it applies, `Error:`, `Exit Code:`, `Signal:`, `Background PIDs:`, `Process Group PGID:` lines and `\n</untrusted_context>`, plus `\n\n[System] Tool input parameters … were modified by a hook before execution.` when a hook changed the command. Only `<text>` is compressed; `(empty)`, summaries, cancelled or backgrounded commands and `response.error` pass |

Codex code-mode statements (Codex 0.160-0.166): `text(await tools.X({...}))`; `const r = await tools.X({...});
text(r.output)` or `text(JSON.stringify(r))`; `const rs = await Promise.allSettled([...])` or `Promise.all([...])`
followed by `for (const r of rs) text(...)` or `rs.forEach(text)`. The script is scanned with string literals and
comments respected; each `tools.*` call is one output part. `exec_command` parts are compressed with their `cmd`,
`write_stdin` parts with the command running in that `session_id` (learned from an earlier exec result that carried
it, kept per conversation and per WebSocket), other tools' parts (`web__run`, `apply_patch`) stay as they are. Any
other statement (`ALL_TOOLS` lookups, post-processing like `.slice()`, template literals with `${}`) leaves the whole
script alone. Codex merges or truncates the parts when the output is too long; then the count no longer matches
and nothing is touched.

Gemini (`gemini-generate`, Gemini CLI 0.72.0 against a scripted server): with an API key `POST
<base>/v1beta/models/<model>:streamGenerateContent?alt=sse` (`:generateContent` for side calls such as the model
router), body `{contents, systemInstruction, tools, generationConfig}`; with Google sign-in (Code Assist) `POST
<endpoint>/v1internal:streamGenerateContent?alt=sse`, body `{model, project, user_prompt_id, request: {contents, …,
session_id}}`. Other Code Assist methods (`loadCodeAssist`, `retrieveUserQuota`, `listExperiments`, `countTokens`)
are `other`. Every call carries an `id` that its response repeats; parallel calls are parts of one turn. Streams are
`data: {candidates, usageMetadata, modelVersion, responseId}` events, wrapped as `{response: {…}, traceId}` by Code
Assist. The upstreams are `gemini` (`generativelanguage.googleapis.com`) and `codeassist` (`cloudcode-pa.googleapis.com`).

Skill listings: OpenCode `<available_skills>` (XML entries `<id>/<name>/<description>`), Kora `## Available Skills`
(lines `- **name**: description`), Codex `<skills_instructions>` (`### Skill roots` table, then `### Available
skills` lines `- name: [description ](file: rN/path/SKILL.md)`). Codex entries without a description whose file is
`<root>/<name>/SKILL.md` become one `- rN: a, b, c` line per root, under a note giving that rule: every path is
recoverable, so this runs without `compress.skills`, and only when it makes the listing shorter. With
`compress.skills`, unused skills of every format are collapsed into names; they stay loadable by name.

Session identity, in order: `x-claude-code-session-id`, Claude Code `metadata.user_id`, `session_id` header (Codex),
`session_id` body field (Kora, which may also send `x-opencode-session-id` from a session-header rule),
`x-opencode-session-id`, `prompt_cache_key`. On the Gemini wire: `request.session_id` (Code Assist, Gemini's own
session), else `x-toonarrow-session`, which `toonarrow gemini` adds through `GEMINI_CLI_CUSTOM_HEADERS` with its own
pid (the API key wire carries no session id). The proxy never forwards that header.

## Usage accounting

- `input` excludes cached tokens on every wire, so `input + cacheRead + cacheWrite` is the full prompt.
- Gemini `usageMetadata` (field names from the API reference; the scripted server cannot prove them on a live
  stream): `input = promptTokenCount + toolUsePromptTokenCount - cachedContentTokenCount`, `cacheRead =
  cachedContentTokenCount`, `output = candidatesTokenCount + thoughtsTokenCount` (thinking is billed as output),
  `reasoning = thoughtsTokenCount`; the last chunk that carries usage wins, `modelVersion` names the model.
- Saved tokens are estimated per request: characters removed by toonarrow times the request's own token density
  (billed prompt tokens divided by the bytes actually sent). They are tokens that would otherwise have been sent in
  that request.
- MCP Search results are never rewritten. The MCP server compares each result with a complete read (the content
  an `[unchanged]` stub or an outline stands for, the `grep -n` lines folded matches replace; never negative) and
  appends the difference under the hash of the result text to `~/.toonarrow/mcp-savings/`. The proxy counts every
  Search result in a request against those records, at the same token density, as `mcp` in the ledger (HTTP wires;
  not over the Responses WebSocket).
- An error event inside a 2xx stream (for example a gateway 429 relayed as an SSE event) is recorded as
  `stream error: ...` and counted as a failed request.
- Only inference requests (Anthropic Messages, Responses, Chat Completions, Gemini generateContent) enter totals, sessions, models and
  clients. Model lists, health probes and other paths are only counted, as "not inference".

## Search output budget

Claude Code 2.1.335 (read in the binary, then measured headless with `-p --model haiku`):

- an MCP result whose text blocks hold over 50000 characters and no image is saved under
  `~/.claude/projects/<project>/<session>/tool-results/` and the model gets only the path; with Read removed it can
  reach that file only through Bash (rewritten to Search outside the cwd: a permission prompt);
- before that, the result is kept as it is while its estimate, text characters / 4 plus 1600 tokens per image block,
  is at most half of `MAX_MCP_OUTPUT_TOKENS` (12500 of 25000). Past it the result is counted for real (token-count
  API) and, over the limit, cut: with images it ends with `[OUTPUT TRUNCATED - exceeded 25000 token limit]` (8
  images of 2000x2000 px: all kept, plus that notice; 7: no check at all, about 4950 real tokens each). Beyond 100000
  characters of text plus 6400 per image (code, not measured), images are left out and saved to a file;
- Claude Code fits every MCP image to about 500 KB and 2000 px before sending it (noise PNGs of 100 KB arrived as
  they were; of 1 MB, 2.9 MB and 3.5 MB as JPEGs of 320-500 KB; 2000x2000 px PNGs at 1932x1932) and adds an
  `[Image: source: <saved file>, ...]` text block after each one;
- Bash output over `bashOutputMaxChars` (30000) is saved to a file the same way.

So one Search call carries at most 45000 characters of text over MCP (`MCP_OUTPUT_BUDGET`) and one `toonarrow
search` run 28000 (`CLI_OUTPUT_BUDGET`, all its calls and separators; each later call keeps 300 characters of its
own); an image block costs 6400 characters of the MCP budget (`IMAGE_BUDGET_CHARS`, Claude Code's 1600 tokens), so
the estimate stays at most 11250 tokens plus the lines Claude Code adds. Constants in `src/mcp/search.ts`.

- Files are added whole while they fit. The first one that does not is cut at a line boundary and ends with
  `[lines A-B not shown: output budget; read "path#A-B"]`; the files after it follow as
  `[+N files not read: output budget; read them in another call]` and one pattern per line. Regex results are cut
  the same way per file (`search "path#A-B" again`: a regex search honors a range) and the files with matches after
  it are counted and listed; an outline is cut at a symbol (`read "path#A-B" with summary: true`: an outline with a
  range lists the symbols that start in it); glob listings end with `[+N paths not listed: output budget; ...]`.
  The room for those closing lines is reserved before each file is added, so they always fit.
- An image that does not fit becomes `<path>: image not shown: output budget; read it alone with Search(...)`
  (alone it always fits); the following files are still tried. `MAX_IMAGE_BASE64` stays 5 MB: Claude Code accepted
  every size up to it and re-encodes anyway.
- Only what is shown is recorded: a cut file is returned only for the lines shown, so a later read of the rest is
  never stubbed and a re-read of the part shown is. A cut file counts as read for Edit, as a range read does: the
  read-gate is per file and content hash, `old_string` must still match text on disk, and refusing it would send the
  model back to the same cut read. Files listed as not read, and images not shown, are not marked seen.
- The output depends only on the call, the files and the session state: same input, same files, same bytes.

## Symbols, syntax check and stale edits

Three additions to `Search` and `Edit` (src/mcp/*), each a pure function of the call, the files and the session state.

- **`path#Class.method` (Serena's `find_symbol` name path + body).** A `#` suffix that is not `A-B`/`A` and is a dotted
  identifier names an outline symbol: its name path is the tree-sitter `name` field (C/C++ `declarator`, Rust impl
  `type`, Go type spec) joined to its enclosing class-like symbol with dots. Exact name path first, else every symbol
  whose path ends with `.name` (`get` finds `Store.get`). One symbol reads as the range read of its lines: header
  `path#name (lines A-B of N, size):`, same session key `abs#A-B@hash` (so a later `path#A-B` read is a stub and vice
  versa), same read-gate, same budget cut. Several names list the candidates with their `path#A-B`; none lists the
  top-level symbols; neither marks the file seen. With `summary: true` the outline is limited to the symbol, with
  `contentRegex` the search. Several symbols of one file can be read in one call (each is its own target).
  Splitting: a range suffix always wins (unchanged); a symbol suffix is used only when the whole string is not an
  existing file and the part before `#` is one, so `notes#draft` keeps reading as a file; a glob with a symbol suffix
  that matches nothing answers that `#symbol` needs one file path. `Edit` with `file_path: "x.ts#name"` scopes
  `old_string` to the symbol's lines, resolved against the text as the earlier edits of the call left it (errors:
  `symbol_not_found`, `ambiguous_symbol`, `no_outline`); an edit without `old_string` keeps the literal path.
- **Syntax check after Edit (Aider's tree-sitter lint).** For a language the outline supports, the file is parsed
  before and after the edit; ERROR nodes (outermost only) and MISSING nodes are keyed by message and the trimmed text
  of their line, and the errors whose key is not among the old ones (as a multiset) are appended to that file's
  result: line, message and the line before and after, at most 5. The edit stays applied. Only edited files are parsed.
- **`stale` with content.** When the file changed on disk since it was read, the error carries the current lines
  the edit was aimed at: its `#A-B`/`#symbol` scope, else where `old_string` (or the first of its distinctive lines
  still there) is now with 5 lines of context, else the whole file when it has at most 60 lines; never more than 60.
  They are read through `Search("path#A-B")` with the call's MCP budget, so numbering, stubs and session records are
  exactly a Search of those lines. That marks the file seen with its current hash, as every range read does: the
  read-gate stays per file and content hash, unchanged, and the retry passes it because `old_string` must still
  match the text on disk. Nothing locatable in a longer file: the plain "read it again" error, nothing recorded.

## Client integration

**Shims (default).** `toonarrow install` writes `claude`, `codex`, `opencode`, `kora` and `gemini` shims to `~/.toonarrow/bin`
and puts that directory first in PATH through a marked block in `~/.zshrc`. A shim:

- checks `/_toonarrow/health`; when the proxy is down or toonarrow is off it runs the real client unchanged;
- otherwise applies the client's launcher (below);
- resolves the real binary after its own directory and removes that directory from the child's PATH, so wrappers in
  the chain (terminal integrations, other proxies' shims) can never re-enter it.

**Launchers** (`toonarrow <client>`), all without touching the client's global configuration. When the proxy is down
or toonarrow is off, each one prints one stderr line and runs the client through the shim passthrough: the arguments
typed (minus the `--toonarrow-*` flags), the user's environment, no flag, variable or config added. The one
exception is resuming a Codex session recorded under toonarrow 0.1.x's custom provider (below).

- Claude Code: `ANTHROPIC_BASE_URL`, `--disallowedTools Read Grep Glob Edit Write NotebookEdit` (no MultiEdit: 2.1.335 warns about unknown tools) (removes the
  native file tools from the main agent and every subagent, verified on Claude Code 2.1.335; placed before another
  option so the list never absorbs the user's prompt), `--mcp-config` (Search/Edit, with `alwaysLoad: true` so they
  are never deferred behind ToolSearch), `--settings` (`PreToolUse` hook on Bash and, as a backstop, on the same
  native tools while `TOONARROW_TOOLGATE=1`: it only fires if a user `--disallowedTools` in the arguments replaced
  toonarrow's list; for Read it leaves images, PDFs and other binaries alone;
  `SubagentStart` hook that, under the same variable, adds the file-tool rule to every subagent's context as
  `additionalContext`, since subagents do not get the appended system prompt), `--append-system-prompt-file`
  (file-tool rule, short-answer rule). Both settings live only in the files the launcher passes: nothing is written
  to `~/.claude`, and a passthrough (proxy down or off) gets neither the flags nor `TOONARROW_TOOLGATE`. Both hooks
  return nothing while toonarrow is off, and their command is a no-op once the cli file is gone (toonarrow
  uninstalled mid-session).
  The hook also rewrites Bash commands made only of file reads Search reproduces (`src/shell-read.ts`) into
  `toonarrow search '<calls>'` (`updatedInput`, the RTK pattern), so the model gets Search's output in the same turn;
  the transcript keeps the model's own command. `permissionDecision: allow` only when every file the calls reach
  (globs expanded, symlinks and `..` resolved) is inside the hook's `cwd`; otherwise the rewritten command goes
  through the normal permission check. It is one plain command: Claude Code 2.1.335 flags a `[ -f cli ] || { …; }`
  guard as obfuscation, and a missing cli file already fails at once in node. The rewritten command is not a read,
  so a second pass leaves it alone. Commands the shell would expand first (`$`, backticks, `~`), or a hook without
  `CLAUDE_PID`, are denied with the equivalent Search calls instead. Anything else runs, and so do reads of files
  Search skips (binary, over 2 MB without a range) and `cmd | cat`.
  `toonarrow search --session <pid>` shares the session of the MCP server (`mcp --claude-session`) through
  `~/.toonarrow/mcp-sessions/claude-<pid>.jsonl` (`src/session-share.ts`): a file read through Bash counts as read
  for Edit and later reads of the same view answer `[unchanged]`. The key is the Claude Code pid (the MCP server's
  parent; `CLAUDE_PID` in hooks, subagents included), not the session id, which the MCP server keeps from its start
  across `/clear` and `/resume`. The log is append-only (parallel Bash calls lose no event); a log whose MCP server
  is gone starts over, logs untouched for 2 days are pruned. Its output stays within the CLI budget (Search output
  budget, below); should it still exceed Claude Code's inline limit (30000 characters), its views are not recorded as
  returned. Its savings are recorded like the MCP server's, under the text
  with trailing whitespace trimmed as Claude Code returns it, and the proxy looks them up in Bash results too. Claude Code's auto mode tells the agent to read files with `cat`/`sed -n`/`grep`; in
  measured sessions 93% of file reads went through Bash, so the appended rule overrides that advice.
- Codex: `-c` overrides for `openai_base_url` and `developer_instructions`; `mcp_servers.toonarrow` only with
  `--toonarrow-tools` (Codex code mode defers MCP tools: they are on the `tools` object and in `ALL_TOOLS` but not
  described to the model, so the launcher then also tells it to call `tools.mcp__toonarrow__Search`/`Edit`).
  A `developer_instructions` override replaces the configured value, so the launcher reads the one the run would use
  and appends toonarrow's guidance after it; a value that is not a plain TOML string disables the guidance instead of
  being dropped. Codex's layers, highest first (loader of 0.172, checked request by request against a scripted
  Responses API server): project `.codex/config.toml` from the `cwd` (or `-C`/`--cd`) up to the project root (nearest
  `project_root_markers`, default `.git` with a HEAD), each only when its directory, the project root or the
  repository root (a linked worktree's main checkout) is `trust_level = "trusted"` in `[projects."<path>"]` (untrusted
  layers are ignored, never promoted to the `-c` value); the profile layer `$CODEX_HOME/<name>.config.toml` of
  `-p`/`--profile` (0.134+; `--profile-v2` on 0.131-0.133); `$CODEX_HOME/config.toml`; the system config.
  `--ignore-user-config` drops the user and profile layers. A legacy `[profiles.<name>]` table is never a source:
  Codex never read `developer_instructions` from it, and from 0.134 `-p <name>` refuses to start while it exists.
  `openai_base_url` is Codex's documented seam for pointing the built-in `openai` provider at a proxy (`openai` is
  a reserved provider id: `[model_providers.openai]` cannot be overridden). Codex records the provider id in each
  session and refuses `resume`/`fork` on a mismatch (`modelProviderMismatch`); keeping `openai` means sessions made
  through toonarrow, with plain codex or in the IDE extension resume in any of them. toonarrow 0.1.x used a custom
  `toonarrow` provider instead: for those sessions only, the launcher reads the recorded `model_provider` from the
  rollout's `session_meta` (session UUID, or `--last` with Codex's filters: working directory, interactive sources)
  and resumes them with that provider, straight to `chatgpt.com/backend-api/codex` when the proxy is down. The base
  URL follows the sign-in: `/chatgpt` for ChatGPT, `/openai/v1` when `auth_mode` in `$CODEX_HOME/auth.json` is
  `apikey` (only that field is read; credentials in the OS keyring count as ChatGPT).
  With `--toonarrow-tools` shell calls made only of file reads run as `toonarrow search` too (the RTK pattern, `rtk
  hook codex`), through a `PreToolUse` hook passed for the run only: `-c hooks.PreToolUse=[…]` (matcher `^Bash$`,
  Codex's hook name for `exec_command`/`shell` and their code-mode nested calls) and `-c hooks.state={…}` with its
  `trusted_hash` under the session-flags key `/<session-flags>/config.toml:pre_tool_use:0:0`. Codex 0.172 runs a
  configured hook only once trusted and reads `hooks.state` from the user and session-flags layers; the hash is
  sha256 of the normalized handler identity as JSON with sorted keys (`event_name`, `matcher`, `hooks: [{type,
  command, timeout, async}]`; Codex's `hook_hash`/`version_for_toml`). So nothing is written to `~/.codex`, no other
  hook gets trusted (`--dangerously-bypass-hook-trust` would also run the untrusted hooks of any project), and the
  user's own hooks keep running alongside. Codex applies `updatedInput` only with `permissionDecision: allow`, then
  still runs its own approval and sandbox checks on the new command; the model's history keeps its own command.
  Rewritten: reads Search reproduces, all inside the call's `cwd` (the `workdir` it runs in), no shell expansion, no
  file Search skips. Left as typed: everything else, and every command while a `.rules` file of `$CODEX_HOME/rules`
  or of a `.codex/rules` directory from the `cwd` up holds a `prompt` or `forbidden` decision (the rules would judge
  `toonarrow search` instead of the read). The MCP server (`mcp --session <launcher pid>`) and the rewritten command
  share the session log under the launcher's pid, which lives as long as Codex, in a directory of the run under
  `$TMPDIR` that the launcher passes to both (`--share-dir`; see Shared session state): the rewritten command runs
  in Codex's sandbox, which does not let it write `~/.toonarrow`. Codex starts MCP servers with a filtered environment that drops
  `TOONARROW_HOME`, so the server gets it in `mcp_servers.toonarrow.env`. Verified on codex-cli 0.172.0 with a
  scripted Responses API server.
- OpenCode 2.x: `opencode --standalone` with `OPENCODE_CONFIG_CONTENT` (provider base URLs, instructions file;
  `--toonarrow-tools` swaps native file tools for the MCP ones). The shared background service never sees the
  client's environment, hence the private server.
  With `--toonarrow-tools` the config also loads `src/opencode-plugin` (a `plugins` entry: concatenated with the
  user's own plugins, nothing written to their config). Its `tool.execute.before` hook sends each `shell` call, with
  the agent's merged permission rules and the session's, to `toonarrow hook opencode`, and replaces `input.command`
  with the `toonarrow search` command it gets back (the RTK pattern; on any failure the command runs as typed).
  OpenCode 2.4.2 evaluates `shell` permissions on the command after that hook, on the raw text of each command
  (quotes and redirections kept), so a blind rewrite would escape a `cat *` deny rule. The rewrite therefore needs
  `allow` from those rules for the original command (whole, per chain step, per pipeline stage, with and without
  redirections) and for the new one, and every file inside the session's directory (no `external_directory` check
  is skipped): the verdict cannot change. Background commands are left alone. The MCP server (`mcp --session`) and
  the plugin share the session log under the launcher's pid; there is no sandbox, so the sharing works both ways.
  Verified on OpenCode 2.4.2 with a scripted Chat Completions server, the plugin from source and compiled.
- Kora CLI: `KORA_LLM_PROXY=<proxy>`; Kora rewrites every remote provider base URL to `/_via/`. Kora Desktop has an
  opt-in setting instead (an app started from Finder sees no shell environment).
- Gemini CLI (0.72.0): proxy only (compression, ledger, shim, off/vanilla), configured through the environment;
  nothing written to `~/.gemini` or the project. A proxy whose health lacks the `gemini` feature counts as down.
  - `CODE_ASSIST_ENDPOINT=<proxy>/codeassist` always (only Google sign-in and compute credentials use it; the OAuth
    exchange goes straight to Google), unless the user set one.
  - `GOOGLE_GEMINI_BASE_URL=<proxy>/gemini` when the API key is the auth, unless the user set a base URL (a
    gateway): `security.auth.selectedType = gemini-api-key` in the user settings (`$GEMINI_CLI_HOME/.gemini` or
    `~/.gemini`, JSON with comments; only that field is read), or `GEMINI_API_KEY` in the environment and no
    `selectedType`.
  - `GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key` only in that second case, unless the user set one. **Unofficial seam.**
    With the key only in the environment Gemini ranks the base URL above `GEMINI_API_KEY`, picks the `gateway` type
    and exits with "Invalid auth method selected." (41, verified); the override fixes it (verified). It is not
    documented: `gemini.js` uses it to pass the chosen auth type to the child it relaunches (memory flags, sandbox)
    and deletes it from the environment after the first child starts, so a later relaunch inside the same run
    detects `gateway` again. Recheck it on every Gemini CLI upgrade; when it breaks, those runs fall back to going
    direct (drop the base URL for the env-only key) and the user chooses "Use Gemini API Key" in `/auth`.
  - `GEMINI_CLI_CUSTOM_HEADERS` gains `x-toonarrow-session:<launcher pid>` (the API key wire carries no session id).
  - Vertex AI is not routed.
  - `--toonarrow-tools` is dropped with a one-line notice: no Search/Edit, shell read rewrite or short-answer rule.

  **Blocked: no settings layer per run.** `GEMINI_CLI_SYSTEM_SETTINGS_PATH` and `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` are
  skipped ("Security Warning: Skipping system settings file … is not owned by root") unless the file and every parent
  directory are owned by root and not writable by group or others; the `command` of their MCP servers too. Flags add
  neither MCP servers nor hooks. What 0.72.0 does offer, verified: `--policy <toml>` with `deny` rules removes native
  tools from the request (but replaces the user's `~/.gemini/policies` instead of adding to it); a `BeforeTool` hook
  runs before the policy check and the confirmation, so both see the rewritten command, and its `tool_input` is
  merged into the arguments; hooks of the user and workspace layers all run, `tools.exclude` is their union; the
  `instructions` of an MCP server reach the model inside the first user message (`<project_context>`, trusted folders
  only), as does a `GEMINI.md` of an `--include-directories` directory, which in interactive mode asks for trust at
  every start. Options for the tools, if Gemini still offers no per-run seam (decision D, the current state, is the
  proxy only):
  - A. Overlay `GEMINI_CLI_HOME`: a per-run home that links every entry of `~/.gemini` except a generated
    `settings.json` (user settings plus the toonarrow MCP server, hook and exclusions). Per run, but fragile: Gemini's
    writes to its settings are lost, files it creates in `~/.gemini` (first login, trusted folders) land in the
    overlay, and `~/.agents` moves with the home.
  - B. Extension in `~/.gemini/extensions/toonarrow` (`mcpServers`, `hooks`, `excludeTools` in the manifest): writes
    to the user's configuration and is active without toonarrow too, unless runs pass `-e`, which turns off every
    extension not listed.
  - C. Root-owned system settings (`/Library/Application Support/GeminiCli/settings.json`, `sudo` at install):
    global and static, active in vanilla runs too.
  - In A, B and C the hook runs before the policy check, so a `deny` rule on `cat *` judges the rewritten command:
    the same rule check the OpenCode plugin needs.

The short-answer rule can be left out with `--toonarrow-no-brief` (Claude Code keeps the file-tool rule).

**Off (`toonarrow off` / `toonarrow on`).** Fermat-style vanilla mode, stored as the file `~/.toonarrow/off`
(`isOff()` in `src/config.ts`, one stat per check). While it exists:

- shims and launchers start new sessions without toonarrow (they check the file, and `/_toonarrow/health` reports
  `off: true` for a proxy run under the same home);
- the proxy keeps listening for sessions already open and relays each request and response unchanged: client headers
  as sent (no identity encoding), no rewrite, memo, capture or ledger entry; over the Responses WebSocket each
  `response.create` is relayed as received and its turn not recorded. The state is read per request;
- the Claude Code hooks allow native tools again, and the Codex hook and OpenCode plugin run shell reads as typed;
  the MCP Search/Edit tools keep working.

Turning it off or on in the middle of a session changes the bytes of blocks already sent (compressed before, raw
after, or the other way round), so the provider's cached prefix breaks once at the switch.

## Shared session state

The MCP server and the `toonarrow search` commands a client hook substitutes for shell file reads share one session
state (`src/session-share.ts`): files seen with their hash (Edit's read-gate) and views returned (`[unchanged]`
stubs). It is an append-only JSONL log, one event per line written with a single append, so parallel processes lose
no event and a reader skips a partial last line; `{"server":pid}` lines name the MCP server that owns it, and a log
whose server is gone (pid reused, server restarted) starts over, replaced atomically.

| Client | Key | Directory | Sandbox of the rewritten command |
|---|---|---|---|
| Claude Code | its pid (`CLAUDE_PID`, the MCP server's parent) | `~/.toonarrow/mcp-sessions/` | none |
| OpenCode | launcher pid | `~/.toonarrow/mcp-sessions/` | none |
| Codex | launcher pid | `$TMPDIR/toonarrow-session-<pid>-XXXXXX/` | `workspace-write` by default |

Codex runs shell commands, rewritten ones included, in its sandbox. Under `workspace-write` (codex-cli 0.172 on
macOS, probed from a sandboxed command) the writable paths are the working directory, `$TMPDIR` and `/tmp`; the
command cannot write `$HOME`, `$CODEX_HOME` or the project's `.git`. `toonarrow codex --toonarrow-tools` therefore
creates a private directory for the run under the temporary directory (`mkdtemp`, mode 0700, launcher pid in the
name) and passes it explicitly to the MCP server (`mcp --session <pid> --share-dir <dir>`) and to the hook, which
hands it to the rewritten command (`search --session <pid> --share-dir <dir>`). Codex derives that writable root
from the same `$TMPDIR` the launcher sees (else `/tmp`, like `os.tmpdir()`); the MCP server is not sandboxed and
reads and writes the directory as well. The user's sandbox is not widened: no `writable_roots`, no change of
`sandbox_mode`. A new directory per run means a pid reused by a later launcher never sees earlier state. The
launcher deletes the directory when Codex exits, and deletes those of launchers no longer running when it starts.
Where the directory is not writable (`read-only`, or `workspace-write` with `exclude_tmpdir_env_var = true`; both
verified) the rewritten command still prints Search's output, but its reads stay unshared (fail-soft).

Savings of the rewritten Codex commands are not counted: the proxy looks up Search savings only in Search results
and Claude Code Bash results, and Codex wraps `exec_command` output with its own header (`Chunk ID`, `Wall time`,
`Output:`), so a record written by the command would match nothing.

Verified end to end on codex-cli 0.172.0 (`codex exec -s workspace-write`, code mode, scripted Responses API server,
`TOONARROW_HOME` outside the writable roots): a shell read lets `mcp__toonarrow__Edit` through the read-gate, a
second shell read of the same view returns `[unchanged since your last read]`, and the MCP Search stubs a view the
shell showed; with the log under `TOONARROW_HOME` the same run got `not_in_session` from Edit.

## Session titles (Apple Foundation Models)

Opt-in (`appleFm`, `toonarrow fm on|off`), macOS 27+. After a request has been sent (HTTP and Responses WebSocket),
`Titler.observe` takes the first message the user typed from an agent turn (a request that offers tools, so the
clients' own side calls are ignored), skipping what clients inject (system reminders, `AGENTS.md`, environment and
session context, local commands, skill bodies, compaction summaries; a slash command is its name and arguments).
Up to 60 characters it is its own title. Longer messages go to `/usr/bin/fm respond --model system`, one session at
a time (queue of 20), in two steps: the language from a closed list (guided generation), then a 3-7 word title in that
language, with the message delimited as data and permissive guardrails (Apple's mode for text-to-text
transformations). A failure, a refusal, a one-word or over-long answer leaves the clipped message. Titles are
appended to `~/.toonarrow/titles.jsonl`; the summary API and `stats --by session` add them to session rows.

What the on-device model is deliberately not used for:

- **Rewriting or summarizing context.** Rewrites must be deterministic, lossless where it matters and free of latency;
  the model is none of these, and an OS update may change its answers.
- **Answering the clients' side calls** (Claude Code titles and probes) instead of the provider: on 43 days of the
  author's ledger every small Haiku call together cost about 0.04 $, against a wire-exact response to synthesize.
- **Short descriptions for skills listed by name only:** they would add thousands of tokens to every request.

Constraints: context window 4-8K tokens depending on the Mac's model variant, one model queue shared by every app of
the Mac (hence never in the request path, 60 s timeout). Apple's `fm` terms forbid programmatic use except where
expressly permitted; Apple presents `fm respond` as meant for scripts and automation (WWDC26 session 334).

## Provider quirks

- ChatGPT backend (`chatgpt.com/backend-api/codex`): no `content-type` on responses, and Codex closes the connection
  right after `response.completed`; usage is kept from what already streamed.
- Responses API WebSocket mode (Codex 0.166.0, verified against the ChatGPT backend): the built-in `openai` provider
  opens `ws(s)://<base>/responses`, offers `permessage-deflate` and accepts a handshake without it. It sends a
  warmup `response.create` (`generate: false`, empty input), then one `response.create` per turn with only the new
  input items and `previous_response_id`; the tool call answered by a `*_output` item arrived earlier as a server
  `response.output_item.done`. toonarrow relays the socket (`src/ws.ts`): client `response.create` messages get the
  HTTP Responses rewrite with the connection's known calls, server events pass through untouched, and each turn is
  one ledger entry (`method: WS`, `transport: websocket`). When the upstream refuses the socket the client gets
  426: Codex then falls back to HTTPS at once, while any other refusal (e.g. 405) costs it 5 reconnect attempts
  first. Other WebSocket paths are refused with 426. The `ws` package is loaded on the first upgrade only.
- OpenCode with OpenAI OAuth also tries a Responses WebSocket first; it is relayed the same way.
- Some gateways relay upstream errors as an SSE event inside an HTTP 200 stream.

## Local data

`~/.toonarrow/`: `config.json`, `usage/` (ledger), `sessions/` (per-session memo of compression decisions: one
private JSONL file per session, deleted after 14 days without use, capped at 32 MB each), `mcp-savings/` (Search
savings by result hash, one file per day, kept 14 days), `mcp-sessions/` (session state shared by the MCP server and
`toonarrow search`, keyed by the Claude Code or launcher pid, kept 2 days; Codex sessions use a directory under
`$TMPDIR` instead, deleted when the session ends), `capture/` (only with
`capture` on), `titles.jsonl` (only with `appleFm`: short titles derived from the first typed message), `logs/`,
`bin/` (shims), `runtime.json`. Nothing leaves the machine except the proxied requests themselves: no account, no telemetry.
