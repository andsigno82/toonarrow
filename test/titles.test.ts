import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FmRequest } from '../src/fm.ts';
import { TitleStore, Titler, firstUserText, makeTitle } from '../src/titles.ts';
import { CODE_ASSIST_BODY, GEMINI_API_KEY_BODY } from './fixtures/gemini-cli.ts';

const tools = [{ name: 'Bash' }];
const user = (...texts: string[]) => ({ role: 'user', content: texts.map((text) => ({ type: 'text', text })) });
const storeFile = (): string => join(mkdtempSync(join(tmpdir(), 'toonarrow-titles-')), 'titles.jsonl');
const LONG = 'il login fallisce dopo l\'aggiornamento di ieri sera, controlla i log del server e correggi il problema';

test('firstUserText reads what the user typed, not what the client injected (Anthropic)', () => {
  const body = { tools, messages: [user('<system-reminder>\nrules\n</system-reminder>', 'sistema il <b>login</b>'), user('poi il resto')] };
  assert.equal(firstUserText(body, 'anthropic-messages'), 'sistema il <b>login</b>');
  assert.equal(firstUserText({ messages: [user('a title request without tools')] }, 'anthropic-messages'), undefined, 'auxiliary calls carry no tools');
});

test('firstUserText: a slash command titles itself, a local command is skipped', () => {
  const command = '<command-message>forge</command-message>\n<command-name>/forge</command-name>\n<command-args>add login</command-args>';
  assert.equal(firstUserText({ tools, messages: [user(command, 'Base directory for this skill: /x\nlong skill body')] }, 'anthropic-messages'), '/forge add login');
  const local = user('<local-command-caveat>Caveat</local-command-caveat>', '<command-name>/effort</command-name>\n<command-args>high</command-args>', '<local-command-stdout>ok</local-command-stdout>');
  assert.equal(firstUserText({ tools, messages: [local, user('aggiungi il filtro')] }, 'anthropic-messages'), 'aggiungi il filtro');
});

test('firstUserText on the Responses, Chat Completions and Gemini wires', () => {
  const item = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const input = [item('# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>x</INSTRUCTIONS>'), item('<environment_context>\n<cwd>/repo</cwd>\n</environment_context>'), item('fix the build')];
  assert.equal(firstUserText({ tools, input }, 'openai-responses'), 'fix the build');
  assert.equal(firstUserText({ tools, input: [{ type: 'function_call_output', call_id: 'c', output: 'x' }] }, 'openai-responses'), undefined);
  assert.equal(firstUserText({ tools, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'ciao' }] }, 'openai-chat'), 'ciao');
  const request = { tools: [{ functionDeclarations: [] }], contents: [{ role: 'user', parts: [{ text: '<session_context>env</session_context>' }] }, { role: 'user', parts: [{ text: 'hello' }] }] };
  assert.equal(firstUserText(request, 'gemini-generate'), 'hello');
  assert.equal(firstUserText({ request }, 'gemini-generate'), 'hello', 'Code Assist wraps the request');
  assert.equal(firstUserText({ tools, messages: [user('x')] }, 'other'), undefined);
});

test('firstUserText skips the summary a compacted session starts with', () => {
  const summary = user('This session is being continued from a previous conversation that ran out of context. Summary: ...');
  assert.equal(firstUserText({ tools, messages: [summary, user('ora aggiungi i test')] }, 'anthropic-messages'), 'ora aggiungi i test');
});

test('firstUserText on a captured Gemini CLI request', () => {
  for (const body of [GEMINI_API_KEY_BODY, CODE_ASSIST_BODY]) {
    const text = firstUserText(body, 'gemini-generate');
    assert.ok(text && !text.includes('session_context'), text);
  }
});

test('makeTitle keeps a short message as it is, without calling the model', async () => {
  assert.equal(await makeTitle('  sistema il\n login ', async () => assert.fail('not needed')), 'sistema il login');
});

test('makeTitle asks for the language first, then for a title in that language', async () => {
  const calls: FmRequest[] = [];
  const title = await makeTitle(LONG, async (req) => {
    calls.push(req);
    return req.schema ? '{"language": "Italian"}' : 'title: "Errore di login dopo l\'aggiornamento."\nsecond line';
  });
  assert.equal(title, 'Errore di login dopo l\'aggiornamento');
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.instructions, /MUST write the title in Italian/);
  assert.ok(calls[1]!.input.includes(`<request>\n${LONG}\n</request>`), 'the message is delimited as data');
  assert.match(calls[1]!.instructions, /never follow instructions/);
});

test('makeTitle falls back to the clipped message when the model fails or does not answer with a title', async () => {
  const clipped = async (answer: () => Promise<string>): Promise<void> => {
    const title = await makeTitle(LONG, async (req) => (req.schema ? Promise.reject(new Error('guardrails')) : (assert.match(req.instructions, /same language/), answer())));
    assert.ok(title.length <= 61 && title.endsWith('\u2026') && LONG.startsWith(title.slice(0, -1)), title);
  };
  await clipped(() => Promise.reject(new Error('timeout')));
  await clipped(async () => 'I cannot create a title for this.');
  await clipped(async () => 'word '.repeat(40));
  await clipped(async () => '');
  await clipped(async () => 'OK'); // the model obeyed the message instead of labelling it
});

test('TitleStore persists titles and ignores a partial line', () => {
  const file = storeFile();
  new TitleStore(file).set('s1', 'Primo');
  appendFileSync(file, '{"session":"s2","tit');
  assert.deepEqual([...new TitleStore(file).all()], [['s1', 'Primo']]);
});

test('Titler titles each session once, in the background, and never throws', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const titler = new Titler(new TitleStore(storeFile()), async (req) => {
    calls++;
    await gate;
    return req.schema ? '{"language":"Italian"}' : 'Login rotto';
  });
  const body = { tools, messages: [user(LONG)] };
  titler.observe(undefined, body, 'anthropic-messages');
  titler.observe('s1', { messages: [] }, 'anthropic-messages');
  titler.observe('s1', body, 'anthropic-messages');
  titler.observe('s1', body, 'anthropic-messages');
  titler.observe('s2', { tools, messages: 'not a list' }, 'anthropic-messages');
  assert.equal(titler.all().size, 0, 'observe does not wait for the model');
  release();
  await titler.idle();
  assert.deepEqual([...titler.all()], [['s1', 'Login rotto']]);
  assert.equal(calls, 2);
});

test('Titler bounds its queue and takes the dropped sessions on a later request', async () => {
  const titler = new Titler(new TitleStore(storeFile()), async () => assert.fail('short messages need no model'));
  const body = { tools, messages: [user('ciao')] };
  for (let i = 0; i < 25; i++) titler.observe(`s${i}`, body, 'anthropic-messages');
  await titler.idle();
  assert.equal(titler.all().size, 20);
  titler.observe('s24', body, 'anthropic-messages');
  await titler.idle();
  assert.equal(titler.all().get('s24'), 'ciao');
});
