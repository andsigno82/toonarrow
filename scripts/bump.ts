// Version bump: package.json, package-lock.json (root + packages[""]) and `export const VERSION` in src/proxy.ts move
// together and are verified to match. Usage: node scripts/bump.ts <major|minor|patch|x.y.z>   |   node scripts/bump.ts --check
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION_FILES = ['package.json', 'package-lock.json', 'src/proxy.ts'] as const;

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseVersion(v: string): [number, number, number] | undefined {
  const m = SEMVER.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`not x.y.z: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** Resolves `major|minor|patch|x.y.z` against the current version; refuses invalid, equal or backwards versions. */
export function nextVersion(current: string, spec: string): string {
  const cur = parseVersion(current);
  if (!cur) throw new Error(`current version is not x.y.z: ${current}`);
  let next: string;
  if (spec === 'major') next = `${cur[0] + 1}.0.0`;
  else if (spec === 'minor') next = `${cur[0]}.${cur[1] + 1}.0`;
  else if (spec === 'patch') next = `${cur[0]}.${cur[1]}.${cur[2] + 1}`;
  else if (parseVersion(spec)) next = spec;
  else throw new Error(`invalid version "${spec}": expected major, minor, patch or x.y.z`);
  if (compareVersions(next, current) <= 0) throw new Error(`${next} is not greater than the current version ${current}`);
  return next;
}

const JSON_VERSION = /^(\s*"version":\s*")([^"]*)(")/m;
const LOCK_ROOT_PKG = /(\s*"packages":\s*\{\s*""\s*:\s*\{[^}]*?"version":\s*")([^"]*)(")/;
const PROXY_VERSION = /^(export const VERSION = ')([^']*)(';)/m;

/** The version each file declares, read from the file text. */
export function readVersions(files: { pkg: string; lock: string; proxy: string }): Record<string, string | undefined> {
  const lockRoot = JSON_VERSION.exec(files.lock)?.[2];
  const lockPkg = (JSON.parse(files.lock) as { packages?: Record<string, { version?: string }> }).packages?.['']?.version;
  return {
    'package.json': JSON_VERSION.exec(files.pkg)?.[2],
    'package-lock.json': lockRoot,
    'package-lock.json packages[""]': lockPkg,
    'src/proxy.ts': PROXY_VERSION.exec(files.proxy)?.[2],
  };
}

/** Throws unless every declared version is present and equal; returns it. */
export function checkVersions(files: { pkg: string; lock: string; proxy: string }): string {
  const found = readVersions(files);
  const values = new Set(Object.values(found));
  const [only] = values;
  if (values.size !== 1 || only === undefined) {
    throw new Error(`versions disagree:\n${Object.entries(found).map(([f, v]) => `  ${f}: ${v ?? '(not found)'}`).join('\n')}`);
  }
  return only;
}

function replaceOnce(text: string, re: RegExp, version: string, label: string): string {
  if (!re.test(text)) throw new Error(`${label}: version field not found`);
  return text.replace(re, (_m, pre: string, _old: string, post: string) => `${pre}${version}${post}`);
}

/** Pure text edits: only the version bytes change, formatting is untouched. */
export function applyVersion(files: { pkg: string; lock: string; proxy: string }, version: string): { pkg: string; lock: string; proxy: string } {
  return {
    pkg: replaceOnce(files.pkg, JSON_VERSION, version, 'package.json'),
    lock: replaceOnce(replaceOnce(files.lock, JSON_VERSION, version, 'package-lock.json'), LOCK_ROOT_PKG, version, 'package-lock.json packages[""]'),
    proxy: replaceOnce(files.proxy, PROXY_VERSION, version, 'src/proxy.ts'),
  };
}

function load(root: string) {
  return {
    pkg: readFileSync(join(root, 'package.json'), 'utf8'),
    lock: readFileSync(join(root, 'package-lock.json'), 'utf8'),
    proxy: readFileSync(join(root, 'src/proxy.ts'), 'utf8'),
  };
}

/** Bumps the three files in `root`, then re-reads and verifies them. Returns [from, to]. */
export function bump(root: string, spec: string): [string, string] {
  const before = load(root);
  const from = checkVersions(before);
  const to = nextVersion(from, spec);
  const after = applyVersion(before, to);
  writeFileSync(join(root, 'package.json'), after.pkg);
  writeFileSync(join(root, 'package-lock.json'), after.lock);
  writeFileSync(join(root, 'src/proxy.ts'), after.proxy);
  const verified = checkVersions(load(root));
  if (verified !== to) throw new Error(`verification failed: wrote ${to}, read back ${verified}`);
  return [from, to];
}

export function check(root: string): string {
  return checkVersions(load(root));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const arg = process.argv[2];
  try {
    if (process.argv.length !== 3 || !arg) throw new Error('usage: bump <major|minor|patch|x.y.z> | --check');
    if (arg === '--check') console.log(check(root));
    else {
      const [from, to] = bump(root, arg);
      console.log(`${from} -> ${to}`);
    }
  } catch (e) {
    console.error(`bump: ${(e as Error).message}`);
    process.exit(1);
  }
}
