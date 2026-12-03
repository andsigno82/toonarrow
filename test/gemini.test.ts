import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rewriteGemini } from '../src/compress/request.ts';
import type { Memo } from '../src/compress/memo.ts';
import { requestMeta } from '../src/meta.ts';
import { rewriteRequest } from '../src/rewrite.ts';
import { createCollector, normalizeGemini, usageFromBody } from '../src/usage.ts';
import { detectWire } from '../src/wire.ts';
import { CODE_ASSIST_BODY, CODE_ASSIST_HEADERS, CODE_ASSIST_PATH, GEMINI_API_KEY_BODY, GEMINI_API_KEY_HEADERS, GEMINI_API_KEY_PATH } from './fixtures/gemini-cli.ts';

const path = (p: string): string => p.split('?')[0]!;
const parts = (body: any, turn: number): any[] => (body.request ?? body).contents[turn].parts;
const output = (body: any, turn: number, i: number): string => parts(body, turn)[i].functionResponse.response.output;

test('detectWire: Gemini API key and Code Assist generate calls; other Code Assist methods are not inference', () => {
  assert.equal(detectWire(path(GEMINI_API_KEY_PATH)), 'gemini-generate');
  assert.equal(detectWire(path(CODE_ASSIST_PATH)), 'gemini-generate');
  assert.equal(detectWire('/v1beta/models/gemini-3.5-flash-lite:generateContent'), 'gemini-generate');
  assert.equal(detectWire('/v1internal:generateContent'), 'gemini-generate');
  for (const p of ['/v1internal:loadCodeAssist', '/v1internal:countTokens', '/v1beta/models/x:countTokens', '/v1internal:recordCodeAssistMetrics']) {
    assert.equal(detectWire(p), 'other', p);
  }
});

test('requestMeta: model and stream from the path (API key) or the body (Code Assist), session from Code Assist or the launcher header', () => {
  const key = requestMeta('gemini-generate', GEMINI_API_KEY_HEADERS, GEMINI_API_KEY_BODY, path(GEMINI_API_KEY_PATH));
  assert.equal(key.model, 'gemini-3.1-pro-preview-customtools');
  assert.equal(key.stream, true);
  assert.equal(key.sessionKey, '4242');
  assert.equal(key.sessionSource, 'header:x-toonarrow-session');
  assert.equal(key.client, 'GeminiCLI-tui/0.72.0/gemini-3.1-pro-preview');

  const ca = requestMeta('gemini-generate', CODE_ASSIST_HEADERS, CODE_ASSIST_BODY, path(CODE_ASSIST_PATH));
  assert.equal(ca.model, CODE_ASSIST_BODY.model);
  assert.equal(ca.stream, true);
  assert.equal(ca.sessionKey, CODE_ASSIST_BODY.request.session_id);
  assert.equal(ca.sessionSource, 'body:request.session_id');

  const side = requestMeta('gemini-generate', {}, { contents: [] }, '/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.deepEqual([side.model, side.stream, side.sessionKey], ['gemini-3.5-flash-lite', false, undefined]);
});

for (const [name, fixture] of [['API key', GEMINI_API_KEY_BODY], ['Code Assist', CODE_ASSIST_BODY]] as const) {
  test(`rewriteGemini (${name}): run_shell_command output compressed inside its wrapper, everything else as sent`, () => {
    const body = structuredClone(fixture) as any;
    const stats = rewriteGemini(body);
    assert.equal(stats.bashBlocks, 1);
    assert.ok(stats.bashCharsSaved > 0);
    const ls = output(body, 2, 0);
    assert.ok(ls.startsWith('<untrusted_context>\nOutput: '), ls);
    assert.match(ls, /\[toonarrow ls-long: \d+→\d+ chars; .*\| cat`\]\nProcess Group PGID: \d+\n<\/untrusted_context>$/s);
    assert.equal(output(body, 4, 0), output(fixture, 4, 0), 'read_file untouched');
    assert.equal(output(body, 4, 1), output(fixture, 4, 1), '`| cat` is the escape hatch');
    assert.equal(output(body, 4, 2), output(fixture, 4, 2), '(empty) output with an exit code');
    // Only the one string changed.
    parts(body, 2)[0].functionResponse.response.output = output(fixture, 2, 0);
    assert.equal(JSON.stringify(body), JSON.stringify(fixture));
  });

  test(`rewriteGemini (${name}): a second pass changes nothing and every request yields the same bytes`, () => {
    const a = structuredClone(fixture) as any;
    const b = structuredClone(fixture) as any;
    rewriteGemini(a);
    rewriteGemini(b);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    const again = structuredClone(a);
    assert.equal(rewriteGemini(again).bashBlocks, 0);
    assert.equal(JSON.stringify(again), JSON.stringify(a));
  });
}

const LS = ['total 2048', ...Array.from({ length: 30 }, (_, i) => `-rw-r--r--@  1 user  staff  ${1000 + i} 24 set 09:10 file-${i}.ts`)].join('\n');

const shellTurn = (result: Record<string, unknown>, command = 'ls -la', callId = 'run_shell_command_1_0', resultId = callId) => ({
  contents: [
    { role: 'user', parts: [{ text: 'list' }] },
    { role: 'model', parts: [{ functionCall: { id: callId, args: { command }, name: 'run_shell_command' } }] },
    { role: 'user', parts: [{ functionResponse: { id: resultId, name: 'run_shell_command', response: result } }] },
  ],
});

test('rewriteGemini: trailer lines, the source attribute and the hook note keep their bytes', () => {
  const text = `<untrusted_context source="shell_remote">\nOutput: ${LS}\nError: spawn failed\nExit Code: 2\nSignal: SIGTERM\nBackground PIDs: 12, 13\nProcess Group PGID: 99\n</untrusted_context>\n\n[System] Tool input parameters (command) were modified by a hook before execution.`;
  const body = shellTurn({ output: text });
  assert.equal(rewriteGemini(body).bashBlocks, 1);
  const out = output(body, 2, 0);
  assert.ok(out.startsWith('<untrusted_context source="shell_remote">\nOutput: file-0.ts'));
  assert.ok(out.endsWith('\nError: spawn failed\nExit Code: 2\nSignal: SIGTERM\nBackground PIDs: 12, 13\nProcess Group PGID: 99\n</untrusted_context>\n\n[System] Tool input parameters (command) were modified by a hook before execution.'));
  assert.ok(out.includes('[toonarrow ls-long:'));
});

test('rewriteGemini: shapes it does not know pass unchanged', () => {
  const cases: Array<[string, any]> = [
    ['no wrapper (summary or older client)', shellTurn({ output: `Output: ${LS}\nProcess Group PGID: 5` })],
    ['wrapper never closed', shellTurn({ output: `<untrusted_context>\nOutput: ${LS}` })],
    ['cancelled command', shellTurn({ output: `<untrusted_context>\nCommand was cancelled by user before it could complete. Below is the output before it was cancelled:\n${LS}\n</untrusted_context>` })],
    ['error result', shellTurn({ error: `Tool "run_shell_command" not found.` })],
    ['response without the call', shellTurn({ output: `<untrusted_context>\nOutput: ${LS}\n</untrusted_context>` }, 'ls -la', 'a', 'b')],
    ['another tool', { contents: [{ role: 'model', parts: [{ functionCall: { id: 'x', name: 'grep_search', args: { command: 'ls -la' } } }] }, { role: 'user', parts: [{ functionResponse: { id: 'x', name: 'grep_search', response: { output: `<untrusted_context>\nOutput: ${LS}\n</untrusted_context>` } } }] }] }],
  ];
  for (const [name, body] of cases) {
    const before = JSON.stringify(body);
    assert.equal(rewriteGemini(body).bashBlocks, 0, name);
    assert.equal(JSON.stringify(body), before, name);
  }
});

test('rewriteGemini: the session memo replays the first decision for a block', () => {
  const store = new Map<string, string | null>();
  const memo: Memo = { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) };
  const text = `<untrusted_context>\nOutput: ${LS}\nProcess Group PGID: 7\n</untrusted_context>`;
  const first = shellTurn({ output: text });
  rewriteGemini(first, memo);
  assert.equal(store.size, 1);
  const stored = [...store.values()][0]!;
  store.set([...store.keys()][0]!, `${stored}\n[memo]`);
  const second = shellTurn({ output: text });
  rewriteGemini(second, memo);
  assert.ok(output(second, 2, 0).includes('[memo]\nProcess Group PGID: 7'), 'replayed, not recomputed');
});

test('rewriteRequest routes the Gemini wire through the shell rewrite', () => {
  const body = structuredClone(GEMINI_API_KEY_BODY) as any;
  const r = rewriteRequest(body, 'gemini-generate', { bash: true, skills: false, keepSkills: [] }, new Set());
  assert.equal(r.changed, true);
  assert.equal(r.compression?.bashBlocks, 1);
  const off = structuredClone(GEMINI_API_KEY_BODY) as any;
  assert.equal(rewriteRequest(off, 'gemini-generate', { bash: false, skills: false, keepSkills: [] }, new Set()).changed, false);
});

const USAGE = { promptTokenCount: 1234, candidatesTokenCount: 56, totalTokenCount: 1297, cachedContentTokenCount: 1000, thoughtsTokenCount: 7, toolUsePromptTokenCount: 3 };

test('normalizeGemini: cached tokens out of input, tool-use prompt in, thoughts billed as output', () => {
  assert.deepEqual(normalizeGemini(USAGE), { input: 237, cacheRead: 1000, cacheWrite: 0, output: 63, reasoning: 7 });
  assert.deepEqual(normalizeGemini({ promptTokenCount: 10, candidatesTokenCount: 2 }), { input: 10, cacheRead: 0, cacheWrite: 0, output: 2, reasoning: 0 });
});

const chunk = (extra: Record<string, unknown>) => ({ candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] }, index: 0 }], modelVersion: 'gemini-2.5-pro', responseId: 'r1', ...extra });

test('Gemini SSE: usage of the last chunk, API key and Code Assist (wrapped) streams', () => {
  const plain = `data: ${JSON.stringify(chunk({}))}\r\n\r\ndata: ${JSON.stringify(chunk({ usageMetadata: USAGE }))}\r\n\r\n`;
  const wrapped = `data: ${JSON.stringify({ response: chunk({}), traceId: 't' })}\r\n\r\ndata: ${JSON.stringify({ response: chunk({ usageMetadata: USAGE }), traceId: 't' })}\r\n\r\n`;
  for (const sse of [plain, wrapped]) {
    const c = createCollector('gemini-generate', 'text/event-stream', true)!;
    const bytes = Buffer.from(sse);
    for (let i = 0; i < bytes.length; i += 7) c.push(bytes.subarray(i, i + 7));
    const got = c.finish();
    assert.equal(got.model, 'gemini-2.5-pro');
    assert.deepEqual(got.usage, normalizeGemini(USAGE));
    assert.equal(got.streamError, undefined);
  }
});

test('Gemini JSON bodies and stream errors', () => {
  assert.deepEqual(usageFromBody('gemini-generate', chunk({ usageMetadata: USAGE })).usage, normalizeGemini(USAGE));
  assert.deepEqual(usageFromBody('gemini-generate', { response: chunk({ usageMetadata: USAGE }), traceId: 't' }).usage, normalizeGemini(USAGE));
  // streamGenerateContent without alt=sse: a JSON array of chunks.
  assert.deepEqual(usageFromBody('gemini-generate', [chunk({}), chunk({ usageMetadata: USAGE })] as any).usage, normalizeGemini(USAGE));
  const c = createCollector('gemini-generate', 'text/event-stream')!;
  c.push(Buffer.from(`data: ${JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted', status: 'RESOURCE_EXHAUSTED' } })}\n\n`));
  assert.equal(c.finish().streamError, 'Resource has been exhausted');
});
