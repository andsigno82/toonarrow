import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dayStamp } from '../src/ledger.ts';
import { McpSavingsIndex, countMcpSavings, pruneSavings, recordSaving, savingKey } from '../src/mcp-savings.ts';
import { search } from '../src/mcp/search.ts';
import { Session } from '../src/mcp/session.ts';

const anthropic = (text: string, name = 'mcp__toonarrow__Search', isError = false) => ({
  messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) }] },
  ],
});

test('the proxy counts Search results the MCP server recorded, on every request that carries them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-saved-'));
  const index = new McpSavingsIndex(dir);
  assert.equal(countMcpSavings(anthropic('a.ts#1-9: [unchanged since your last read]'), 'anthropic-messages', index), undefined, 'nothing recorded yet');
  recordSaving(dir, 'a.ts#1-9: [unchanged since your last read]', 420);
  recordSaving(dir, 'ignored', 0);
  assert.deepEqual(countMcpSavings(anthropic('a.ts#1-9: [unchanged since your last read]'), 'anthropic-messages', index), { blocks: 1, charsSaved: 420 });
  assert.deepEqual(countMcpSavings(anthropic('a.ts#1-9: [unchanged since your last read]'), 'anthropic-messages', index), { blocks: 1, charsSaved: 420 }, 'same count on the next request');
  assert.equal(countMcpSavings(anthropic('a.ts#1-9: [unchanged since your last read]', 'Read'), 'anthropic-messages', index), undefined, 'other tools are not looked up');
  assert.equal(countMcpSavings(anthropic('a.ts#1-9: [unchanged since your last read]', 'mcp__toonarrow__Search', true), 'anthropic-messages', index), undefined, 'error results are left out');

  const chat = { messages: [{ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'toonarrow_Search' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'a.ts#1-9: [unchanged since your last read]' }] };
  assert.deepEqual(countMcpSavings(chat, 'openai-chat', index), { blocks: 1, charsSaved: 420 });
  const responses = { input: [{ type: 'function_call', name: 'mcp__toonarrow__Search', call_id: 'r1' }, { type: 'function_call_output', call_id: 'r1', output: 'a.ts#1-9: [unchanged since your last read]' }] };
  assert.deepEqual(countMcpSavings(responses, 'openai-responses', index), { blocks: 1, charsSaved: 420 });
});

test('the index reads appended records and waits for a partial last line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-saved-'));
  const index = new McpSavingsIndex(dir);
  recordSaving(dir, 'x', 5);
  index.refresh();
  const today = join(dir, `saved-${dayStamp(new Date())}.jsonl`);
  appendFileSync(today, `{"h":"${savingKey('y')}","sa`);
  index.refresh();
  assert.equal(index.lookup('x'), 5);
  assert.equal(index.lookup('y'), 0);
  appendFileSync(today, 'ved":7}\nnot json\n');
  index.refresh();
  assert.equal(index.lookup('y'), 7);
});

test('records older than the retention are pruned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-saved-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'saved-2000-01-01.jsonl'), '');
  recordSaving(dir, 'x', 1);
  pruneSavings(dir);
  assert.equal(existsSync(join(dir, 'saved-2000-01-01.jsonl')), false);
  const index = new McpSavingsIndex(dir);
  index.refresh();
  assert.equal(index.lookup('x'), 1);
});

test('Search reports what stubs, outlines and folded matches kept out against a complete read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toonarrow-mcp-'));
  const body = Array.from({ length: 200 }, (_, i) => `export function f${i}(a: number): number {\n  return a + ${i};\n}`).join('\n');
  writeFileSync(join(root, 'big.ts'), body);
  const session = new Session();
  const first = { chars: 0 };
  const full = await search({ patterns: ['big.ts'] }, session, root, first);
  assert.equal(first.chars, 0, 'a first read is the complete read');
  const again = { chars: 0 };
  const stub = await search({ patterns: ['big.ts'] }, session, root, again);
  assert.match(stub, /\[unchanged since your last read\]/);
  assert.equal(again.chars, full.length + 1 - (stub.length + 1));
  const outline = { chars: 0 };
  await search({ patterns: ['big.ts'], summary: true }, new Session(), root, outline);
  assert.ok(outline.chars > 0);
  const grep = { chars: 0 };
  const folded = await search({ patterns: ['big.ts'], contentRegex: 'return a \\+ 1\\d;' }, new Session(), root, grep);
  assert.match(folded, /…/);
  assert.ok(grep.chars >= 0);
});
