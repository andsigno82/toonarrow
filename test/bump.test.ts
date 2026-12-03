import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyVersion, bump, check, checkVersions, compareVersions, nextVersion } from '../scripts/bump.ts';

const PKG = '{\n  "name": "x",\n  "version": "0.4.0",\n  "scripts": {}\n}\n';
const LOCK = '{\n  "name": "x",\n  "version": "0.4.0",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "x",\n      "version": "0.4.0",\n      "dependencies": {\n        "ws": "^8.0.0"\n      }\n    },\n    "node_modules/ws": {\n      "version": "8.22.0"\n    }\n  }\n}\n';
const PROXY = "import a from 'a';\n\nexport const VERSION = '0.4.0';\n\nexport const other = 1;\n";

test('nextVersion resolves parts and exact versions, refuses invalid and non-increasing ones', () => {
  assert.equal(nextVersion('0.4.0', 'patch'), '0.4.1');
  assert.equal(nextVersion('0.4.7', 'minor'), '0.5.0');
  assert.equal(nextVersion('0.4.7', 'major'), '1.0.0');
  assert.equal(nextVersion('0.4.0', '0.10.0'), '0.10.0');
  for (const bad of ['0.4.0', '0.3.9', '1.0', 'v1.0.0', '1.0.0-rc.1', '01.0.0', '', 'Patch']) assert.throws(() => nextVersion('0.4.0', bad), bad);
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0);
});

test('applyVersion changes only the version bytes and checkVersions agrees', () => {
  const out = applyVersion({ pkg: PKG, lock: LOCK, proxy: PROXY }, '0.5.0');
  assert.equal(out.pkg, PKG.replace('0.4.0', '0.5.0'));
  assert.equal(out.lock, LOCK.replace(/"version": "0\.4\.0"/g, '"version": "0.5.0"'));
  assert.equal(out.proxy, PROXY.replace('0.4.0', '0.5.0'));
  assert.equal(JSON.parse(out.lock).packages['node_modules/ws'].version, '8.22.0');
  assert.equal(checkVersions(out), '0.5.0');
  // second pass: same bytes
  assert.deepEqual(applyVersion(out, '0.5.0'), out);
});

test('checkVersions names the file that disagrees', () => {
  assert.throws(() => checkVersions({ pkg: PKG, lock: LOCK, proxy: PROXY.replace('0.4.0', '0.3.0') }), /src\/proxy\.ts: 0\.3\.0/);
  assert.throws(() => checkVersions({ pkg: PKG, lock: LOCK.replace('"version": "0.4.0",\n      "dep', '"version": "0.3.0",\n      "dep'), proxy: PROXY }), /packages\[""\]: 0\.3\.0/);
  assert.throws(() => checkVersions({ pkg: PKG, lock: LOCK, proxy: 'nothing' }), /not found/);
});

test('bump writes the three files in a directory and refuses to go backwards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'package.json'), PKG);
    writeFileSync(join(dir, 'package-lock.json'), LOCK);
    writeFileSync(join(dir, 'src/proxy.ts'), PROXY);
    assert.deepEqual(bump(dir, 'minor'), ['0.4.0', '0.5.0']);
    assert.equal(check(dir), '0.5.0');
    assert.equal(readFileSync(join(dir, 'src/proxy.ts'), 'utf8'), PROXY.replace('0.4.0', '0.5.0'));
    assert.throws(() => bump(dir, '0.4.0'), /not greater/);
    assert.equal(check(dir), '0.5.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
