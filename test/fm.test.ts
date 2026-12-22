import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fmRespond, fmUnavailable } from '../src/fm.ts';

/** A stand-in for /usr/bin/fm: a shell script in its own directory, which also receives what it was called with. */
function fakeFm(body: string): { bin: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'toonarrow-fm-'));
  const bin = join(dir, 'fm');
  writeFileSync(bin, `#!/bin/sh\nDIR='${dir}'\n${body}\n`);
  chmodSync(bin, 0o755);
  return { bin, dir };
}

const AVAILABLE = "printf '  Apple Foundation Models\\n  \u2713 system (AFM 3)\\n  \u2717 pcc (not available)\\n'; exit 1";

test('fmRespond asks the on-device model only, with the input on stdin', async () => {
  const { bin, dir } = fakeFm('printf "%s\\n" "$@" > "$DIR/args"; cat > "$DIR/stdin"; echo "  Un titolo  "');
  const out = await fmRespond({ instructions: 'Label it', input: '-n not a flag', schema: { type: 'object' } }, bin);
  assert.equal(out, 'Un titolo');
  assert.equal(readFileSync(join(dir, 'stdin'), 'utf8'), '-n not a flag');
  const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
  const valueOf = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
  assert.equal(args[0], 'respond');
  assert.equal(valueOf('--model'), 'system', 'never the configured default, which may be remote');
  assert.equal(valueOf('--guardrails'), 'permissive-content-transformations');
  assert.equal(valueOf('--instructions'), 'Label it');
  assert.equal(valueOf('--schema'), '{"type":"object"}');
  assert.ok(args.includes('--no-stream') && args.includes('--greedy'));
});

test('fmRespond rejects on failure and on timeout', async () => {
  await assert.rejects(fmRespond({ instructions: 'x', input: 'y' }, fakeFm('echo "Error: guardrails" >&2; exit 1').bin), /guardrails/);
  await assert.rejects(fmRespond({ instructions: 'x', input: 'y' }, fakeFm('exec sleep 5').bin, 200));
  await assert.rejects(fmRespond({ instructions: 'x', input: 'y' }, '/nonexistent/fm'));
});

test('fmUnavailable says why the on-device model cannot be used', async () => {
  assert.equal(await fmUnavailable(fakeFm(AVAILABLE).bin, 'darwin'), undefined, '`fm models` exits 1 when only pcc is missing');
  assert.match((await fmUnavailable(fakeFm(AVAILABLE).bin, 'linux'))!, /macOS 27/);
  assert.match((await fmUnavailable('/nonexistent/fm', 'darwin'))!, /macOS 27/);
  assert.match((await fmUnavailable(fakeFm("printf '  \u2717 system (not ready)\\n'; exit 1").bin, 'darwin'))!, /not ready/);
  assert.match((await fmUnavailable(fakeFm('echo "YOU HAVE NOT AGREED TO THE TERMS" >&2; exit 69').bin, 'darwin'))!, /sudo fm license/);
});

test('toonarrow fm turns the feature on and off, keeping the rest of the config', { skip: process.platform !== 'darwin' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'toonarrow-fm-home-'));
  writeFileSync(join(home, 'config.json'), '{"port": 1234}\n');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const run = async (bin: string, ...args: string[]): Promise<string> =>
    (await promisify(execFile)(process.execPath, [cli, 'fm', ...args], { env: { ...process.env, TOONARROW_HOME: home, TOONARROW_FM: bin } })).stdout;
  const config = (): Record<string, unknown> => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const ok = fakeFm(AVAILABLE).bin;

  assert.match(await run(ok), /apple fm: off/);
  await run(ok, 'on');
  assert.deepEqual(config(), { port: 1234, appleFm: true });
  assert.match(await run(ok), /apple fm: on/);
  await run(ok, 'off');
  assert.deepEqual(config(), { port: 1234, appleFm: false });
  await assert.rejects(run('/nonexistent/fm', 'on'), /macOS 27/);
  assert.equal(config().appleFm, false, 'refused: nothing written');
});
