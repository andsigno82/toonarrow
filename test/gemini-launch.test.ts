import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `toonarrow gemini` and the `gemini` shim as real processes: a fake health endpoint decides whether the proxy is up,
 * off or an older build, and a fake gemini prints the environment and arguments it was started with.
 */
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const VARS = ['CODE_ASSIST_ENDPOINT', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_CUSTOM_HEADERS', 'GEMINI_CLI_AUTH_OVERRIDE'];

let health: Record<string, unknown> = {};
let server: Server;
let root: string;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(health));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  root = mkdtempSync(join(tmpdir(), 'toonarrow-gemini-launch-'));
  for (const dir of ['tn', 'gemini-home/.gemini', 'bare-home', 'bin']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'tn', 'config.json'), JSON.stringify({ port: (server.address() as AddressInfo).port }));
  writeFileSync(join(root, 'gemini-home', '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }));
  const fake = join(root, 'bin', 'gemini');
  writeFileSync(fake, `#!${process.execPath}\nconst v = ${JSON.stringify(VARS)};\nconsole.log(JSON.stringify({ env: Object.fromEntries(v.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), args: process.argv.slice(2) }));\n`);
  chmodSync(fake, 0o755);
});

after(() => server.close());

function run(args: string[], extra: Record<string, string> = {}): Promise<{ out: { env: Record<string, string>; args: string[] }; stderr: string }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    env: { PATH: process.env.PATH, HOME: root, TOONARROW_HOME: join(root, 'tn'), TOONARROW_GEMINI_BIN: join(root, 'bin', 'gemini'), GEMINI_CLI_HOME: join(root, 'gemini-home'), ...extra },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c));
  child.stderr.on('data', (c: Buffer) => (stderr += c));
  return new Promise((resolve) => child.on('close', () => resolve({ out: JSON.parse(stdout), stderr })));
}

test('proxy up: the launcher and the shim route Gemini CLI through the environment only', async () => {
  health = { ok: true, features: ['via', 'responses-websocket', 'gemini'], off: false };
  const port = (server.address() as AddressInfo).port;
  for (const cmd of [['gemini', '--toonarrow-tools', '-p', 'hi'], ['shim', 'gemini', '--toonarrow-tools', '-p', 'hi']]) {
    const { out, stderr } = await run(cmd);
    assert.deepEqual(out.args, ['-p', 'hi'], 'launcher flags never reach gemini');
    assert.equal(out.env.CODE_ASSIST_ENDPOINT, `http://127.0.0.1:${port}/codeassist`);
    assert.equal(out.env.GOOGLE_GEMINI_BASE_URL, `http://127.0.0.1:${port}/gemini`);
    assert.match(out.env.GEMINI_CLI_CUSTOM_HEADERS!, /^x-toonarrow-session:\d+$/);
    assert.equal(out.env.GEMINI_CLI_AUTH_OVERRIDE, undefined);
    assert.match(stderr, /--toonarrow-tools is not available on Gemini CLI 0\.72 \(it only reads system settings owned by root\)/);
  }
});

test('proxy up, API key only in the environment: base URL plus the auth override', async () => {
  health = { ok: true, features: ['via', 'responses-websocket', 'gemini'], off: false };
  const port = (server.address() as AddressInfo).port;
  const { out } = await run(['gemini', '-p', 'hi'], { GEMINI_CLI_HOME: join(root, 'bare-home'), GEMINI_API_KEY: 'k' });
  assert.equal(out.env.GOOGLE_GEMINI_BASE_URL, `http://127.0.0.1:${port}/gemini`);
  assert.equal(out.env.GEMINI_CLI_AUTH_OVERRIDE, 'gemini-api-key');
});

test('proxy off, down or too old: gemini runs exactly as typed, nothing added', async () => {
  for (const [state, notice] of [
    [{ ok: true, features: ['via', 'gemini'], off: true }, /proxy not running .* \(or off\); starting gemini without toonarrow/],
    [{ ok: true, features: ['via', 'responses-websocket'], off: false }, /older build without the Gemini routes/],
  ] as const) {
    health = state;
    const { out, stderr } = await run(['gemini', '-p', 'hi']);
    assert.deepEqual(out, { env: {}, args: ['-p', 'hi'] });
    assert.match(stderr, notice);
    const shim = await run(['shim', 'gemini', '--toonarrow-tools', '-p', 'hi']);
    assert.deepEqual(shim.out, { env: {}, args: ['--toonarrow-tools', '-p', 'hi'] }, 'the shim passthrough forwards every argument');
  }
});
