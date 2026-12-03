import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { edit } from '../src/mcp/edit.ts';
import { MAX_IMAGE_BASE64 } from '../src/mcp/files.ts';
import { Budget, IMAGE_BUDGET_CHARS, MCP_OUTPUT_BUDGET, blocksText, normalizePatterns, search, searchBlocks } from '../src/mcp/search.ts';
import { Session } from '../src/mcp/session.ts';

let root: string;
let session: Session;

const SOURCE = [
  "import { x } from './x';",
  '',
  'export class Store {',
  '  get(key: string) {',
  '    return this.map.get(key);',
  '  }',
  '',
  '  set(key: string, value: number) {',
  '    this.map.set(key, value);',
  '  }',
  '}',
  '',
  'export function helper(a: number): number {',
  '  return a + 1;',
  '}',
  '',
].join('\n');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'toonarrow-mcp-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(root, 'src', 'store.ts'), SOURCE);
  writeFileSync(join(root, 'src', 'notes.md'), '# notes\nstore things\n');
  writeFileSync(join(root, 'node_modules', 'dep', 'index.ts'), 'export const store = 1;\n');
  session = new Session();
});

const read = (patterns: string | string[], extra: object = {}) => search({ patterns: [patterns].flat(), ...extra }, session, root);

test('reads files with line numbers and stubs unchanged re-reads', async () => {
  const first = await read('src/store.ts');
  assert.ok(first.startsWith('src/store.ts (15 lines'));
  assert.ok(first.includes('3\texport class Store {'));
  assert.equal(await read('src/store.ts'), 'src/store.ts#1-15: [unchanged since your last read]');
  const range = await read('src/store.ts#13-14');
  assert.ok(range.includes('13\texport function helper'));
  assert.ok(!range.includes('3\texport class'));
});

test('reads several files in one call', async () => {
  const out = await read(['src/store.ts', 'src/notes.md']);
  assert.ok(out.includes('src/store.ts (15 lines'));
  assert.ok(out.includes('src/notes.md (2 lines'));
});

test('patterns sent as a JSON-encoded string are accepted', async () => {
  assert.deepEqual(normalizePatterns('["src/a.ts", "src/b.ts"]'), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(normalizePatterns('src/[ab].ts'), ['src/[ab].ts']);
  assert.deepEqual(normalizePatterns('[ab].ts'), ['[ab].ts']);
  assert.deepEqual(normalizePatterns(['x']), ['x']);
});

test('globs list paths and skip node_modules', async () => {
  const out = await read('**/*.ts');
  assert.equal(out, 'src/store.ts');
});

test('regex search folds unrelated lines and hints the next symbol', async () => {
  const out = await read('src/**/*.ts', { contentRegex: 'map\\.set' });
  const lines = out.split('\n');
  assert.equal(lines[0], 'src/store.ts (1 match, 15 lines):');
  assert.equal(lines[1], '…1-8 [next: export class Store at line 3]');
  assert.equal(lines[2], '9\t    this.map.set(key, value);');
  assert.equal(lines[3], '…10-15 [next: export function helper(a: number): number at line 13]');
});

test('count mode and missing matches', async () => {
  const counts = (await read('src/**/*', { contentRegex: 'store', ignoreCase: true, mode: 'count' })).split('\n');
  assert.equal(counts.pop(), 'total: 2 in 2 file(s)');
  assert.deepEqual(counts.sort(), ['src/notes.md: 1', 'src/store.ts: 1']);
  assert.match(await read('src/**/*.ts', { contentRegex: 'nothing-here' }), /^no matches/);
});

test('summary returns a tree-sitter outline', async () => {
  const out = await read('src/store.ts', { summary: true });
  assert.equal(
    out.replace(/\d+B\)/, 'xB)'),
    ['src/store.ts (15 lines, xB) outline:', '3-11 export class Store', '  4-6 get(key: string)', '  8-10 set(key: string, value: number)', '13-15 export function helper(a: number): number'].join('\n'),
  );
});

test('outline keeps export on arrow-function constants', async () => {
  writeFileSync(join(root, 'src', 'arrow.ts'), 'export const add = (a: number, b: number): number => a + b;\nconst local = () => 1;\n');
  const out = await read('src/arrow.ts', { summary: true });
  assert.ok(out.includes('1-1 export add = (a: number, b: number): number =>'), out);
  assert.ok(out.includes('2-2 local = () =>'), out);
});

test('edit requires a prior read and detects stale files', async () => {
  const blind = await edit([{ file_path: 'src/store.ts', old_string: 'a + 1', new_string: 'a + 2' }], session, root);
  assert.equal(blind.isError, true);
  assert.match(blind.text, /\(not_in_session\)/);

  await read('src/store.ts');
  writeFileSync(join(root, 'src', 'store.ts'), SOURCE.replace('a + 1', 'a + 9'));
  const stale = await edit([{ file_path: 'src/store.ts', old_string: 'a + 9', new_string: 'a + 2' }], session, root);
  assert.match(stale.text, /\(stale\)/);
});

test('edit applies batched replacements and reports the line range', async () => {
  await read('src/store.ts');
  const r = await edit(
    [
      { file_path: 'src/store.ts', old_string: 'return a + 1;', new_string: 'return a + 2;' },
      { file_path: 'src/store.ts', old_string: 'get(key: string) {', new_string: 'get(key: string): number | undefined {' },
    ],
    session,
    root,
  );
  assert.equal(r.isError, false);
  assert.equal(r.text, 'src/store.ts#4-14 (modified, +2 -2 lines)');
  const after = readFileSync(join(root, 'src', 'store.ts'), 'utf8');
  assert.ok(after.includes('return a + 2;') && after.includes('get(key: string): number | undefined {'));
  // Our own write refreshes the session hash: a follow-up edit needs no re-read.
  const again = await edit([{ file_path: 'src/store.ts', old_string: 'a + 2', new_string: 'a + 3' }], session, root);
  assert.equal(again.isError, false);
});

test('ambiguous matches need context, a line scope or replace_all', async () => {
  await read('src/store.ts');
  const amb = await edit([{ file_path: 'src/store.ts', old_string: 'this.map', new_string: 'this.m' }], session, root);
  assert.match(amb.text, /\(ambiguous\)\n  old_string occurs 2 times \(lines 5, 9\)/);
  const scoped = await edit([{ file_path: 'src/store.ts#8-10', old_string: 'this.map', new_string: 'this.m' }], session, root);
  assert.equal(scoped.text, 'src/store.ts#9-9 (modified, +1 -1 lines)');
  const all = await edit([{ file_path: 'src/store.ts', old_string: 'this.', new_string: 'self.', replace_all: true }], session, root);
  assert.equal(all.isError, false);
  assert.equal(readFileSync(join(root, 'src', 'store.ts'), 'utf8').includes('this.'), false);
});

test('tolerant matching for trailing whitespace and typographic quotes; helpful not_found', async () => {
  writeFileSync(join(root, 'src', 'q.ts'), "const s = 'hello';   \nconst t = 1;\n");
  await read('src/q.ts');
  const r = await edit([{ file_path: 'src/q.ts', old_string: 'const s = ‘hello’;\nconst t = 1;', new_string: "const s = 'hi';\nconst t = 1;" }], session, root);
  assert.match(r.text, /matched ignoring trailing whitespace\/quote style/);
  assert.equal(readFileSync(join(root, 'src', 'q.ts'), 'utf8'), "const s = 'hi';\nconst t = 1;\n");
  const nf = await edit([{ file_path: 'src/q.ts', old_string: 'const t = 2;', new_string: 'x' }], session, root);
  assert.match(nf.text, /\(not_found\)/);
});

test('create, refuse to clobber, overwrite after reading; CRLF preserved', async () => {
  const created = await edit([{ file_path: 'src/new/a.ts', new_string: 'export const a = 1;\n' }], session, root);
  assert.equal(created.text, 'src/new/a.ts (created, 1 lines)');
  const clobber = await edit([{ file_path: 'src/store.ts', new_string: 'x' }], session, root);
  assert.match(clobber.text, /\(create_exists\)/);
  writeFileSync(join(root, 'src', 'win.ts'), 'a\r\nb\r\n');
  await read('src/win.ts');
  await edit([{ file_path: 'src/win.ts', old_string: 'a\nb', new_string: 'a\nc' }], session, root);
  assert.equal(readFileSync(join(root, 'src', 'win.ts'), 'utf8'), 'a\r\nc\r\n');
});

test('files are atomic and independent within one call', async () => {
  await read(['src/store.ts', 'src/notes.md']);
  const r = await edit(
    [
      { file_path: 'src/notes.md', old_string: 'store things', new_string: 'keep things' },
      { file_path: 'src/store.ts', old_string: 'return a + 1;', new_string: 'return a + 5;' },
      { file_path: 'src/store.ts', old_string: 'does not exist', new_string: 'x' },
    ],
    session,
    root,
  );
  assert.equal(r.isError, false);
  assert.match(r.text, /1 applied · 1 failed\./);
  assert.ok(readFileSync(join(root, 'src', 'notes.md'), 'utf8').includes('keep things'));
  assert.ok(readFileSync(join(root, 'src', 'store.ts'), 'utf8').includes('return a + 1;'), 'failed file left untouched');
});

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const blocks = (patterns: string[], extra: object = {}) => searchBlocks({ patterns, ...extra }, session, root);

test('an image file is served as an image block with its media type and base64, preceded by a text line', async () => {
  writeFileSync(join(root, 'shot.png'), PNG_1PX);
  const out = await blocks(['shot.png']);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { type: 'text', text: `shot.png (image/png, ${PNG_1PX.length}B):` });
  assert.deepEqual(out[1], { type: 'image', data: PNG_1PX.toString('base64'), mimeType: 'image/png' });
});

test('the media type comes from the signature, and text and image blocks keep the order of the patterns', async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
  writeFileSync(join(root, 'photo.jpg'), jpeg);
  writeFileSync(join(root, 'wrong.png'), 'not an image');
  const out = await blocks(['src/notes.md', 'photo.jpg', 'wrong.png', 'src/store.ts#1-2']);
  assert.deepEqual(
    out.map((b) => (b.type === 'image' ? `image:${b.mimeType}` : 'text')),
    ['text', 'image:image/jpeg', 'text'],
    'notes + jpeg caption, then the jpeg block, then the remaining text',
  );
  const text = blocksText(out);
  assert.ok(text.includes('src/notes.md (2 lines'));
  assert.ok(text.includes('photo.jpg (image/jpeg'));
  assert.ok(text.includes('wrong.png: skipped, not a valid PNG, JPEG, GIF or WebP image'));
  assert.ok(text.includes('src/store.ts (15 lines') && text.indexOf('wrong.png') < text.indexOf('src/store.ts'));
});

test('a re-read of an unchanged image returns the stub, a changed one is served again; the second pass is identical', async () => {
  writeFileSync(join(root, 'shot.png'), PNG_1PX);
  const first = await blocks(['shot.png']);
  assert.equal(first[1]!.type, 'image');
  assert.deepEqual(await blocks(['shot.png']), [{ type: 'text', text: 'shot.png: [unchanged since your last read]' }]);
  assert.deepEqual(await blocks(['shot.png']), [{ type: 'text', text: 'shot.png: [unchanged since your last read]' }], 'stub is stable');
  const fresh = await searchBlocks({ patterns: ['shot.png'] }, new Session(), root);
  assert.deepEqual(fresh, first, 'same file, same bytes in a new session');
  writeFileSync(join(root, 'shot.png'), Buffer.concat([PNG_1PX, Buffer.from('x')]));
  assert.equal((await blocks(['shot.png']))[1]!.type, 'image');
});

test('an image over the base64 limit is a text error naming the size, no image block', async () => {
  const raw = Math.floor((MAX_IMAGE_BASE64 / 4) * 3) + 3;
  writeFileSync(join(root, 'big.png'), Buffer.concat([PNG_1PX, Buffer.alloc(raw)]));
  const out = await blocks(['big.png']);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.type, 'text');
  const text = blocksText(out);
  assert.match(text, /^big\.png: skipped, image too large \(\d+(\.\d)?KB, \d+\.\dMB base64; the limit is 5MB\)$/);
});

test('globs listing images in paths mode stay paths only', async () => {
  writeFileSync(join(root, 'shot.png'), PNG_1PX);
  const out = await blocks(['*.png']);
  assert.deepEqual(out, [{ type: 'text', text: 'shot.png' }]);
});

test('PDFs and other binaries are skipped with what to do instead', async () => {
  writeFileSync(join(root, 'doc.pdf'), '%PDF-1.4\n1 0 obj\n');
  writeFileSync(join(root, 'noext'), '%PDF-1.7\nbody');
  writeFileSync(join(root, 'blob.bin'), Buffer.from([1, 2, 0, 3]));
  const out = await read(['doc.pdf', 'noext', 'blob.bin']);
  assert.ok(out.includes("doc.pdf: skipped, PDF (17B), not served; use Bash: pdftotext 'doc.pdf' -"));
  assert.ok(out.includes("noext: skipped, PDF (13B), not served; use Bash: pdftotext 'noext' -"));
  assert.ok(out.includes('blob.bin: skipped, binary file (4B), not served; use Bash tools'));
  assert.equal(await read(['doc.pdf', 'blob.bin']), await read(['doc.pdf', 'blob.bin']), 'skips are not stubbed: same text twice');
});

test('search() keeps returning text only when images are involved', async () => {
  writeFileSync(join(root, 'shot.png'), PNG_1PX);
  const out = await search({ patterns: ['shot.png', 'src/notes.md'] }, session, root);
  assert.ok(out.startsWith('shot.png (image/png'));
  assert.ok(out.includes('src/notes.md (2 lines'));
});

const numberedText = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} ${'x'.repeat(90)}\n`).join('');

test('past the output budget: files whole while they fit, the next cut at a line with the range to read next, the rest listed', async () => {
  writeFileSync(join(root, 'a.txt'), numberedText(300, 'a'));
  writeFileSync(join(root, 'b.txt'), numberedText(300, 'b'));
  writeFileSync(join(root, 'c.txt'), 'c\n');
  const patterns = ['a.txt', 'b.txt', 'c.txt', 'src/notes.md'];
  const out = await read(patterns);
  assert.ok(out.length <= MCP_OUTPUT_BUDGET, `${out.length}`);
  assert.ok(out.includes('\n300\ta 300 '), 'a.txt whole');
  const m = /\n\[lines (\d+)-300 not shown: output budget; read "b\.txt#\1-300"\]\n/.exec(out);
  assert.ok(m);
  const next = Number(m[1]);
  assert.ok(out.includes(`\n${next - 1}\tb ${next - 1} `) && !out.includes(`\n${next}\tb ${next} `), 'cut at a line boundary');
  assert.ok(out.endsWith('\n[+2 files not read: output budget; read them in another call]\nc.txt\nsrc/notes.md'));
  assert.equal(await search({ patterns }, new Session(), root), out, 'same files, same bytes in a new session');
  // Only what was shown counts as returned; the cut file counts as read for Edit like a range read, the listed ones do not.
  assert.equal(await read(`b.txt#1-${next - 1}`), `b.txt#1-${next - 1}: [unchanged since your last read]`);
  assert.match(await read(`b.txt#${next}-300`), new RegExp(`^b\\.txt \\(300 lines, [^\\n]*\\n${next}\\tb ${next} `));
  assert.equal((await edit([{ file_path: 'b.txt', old_string: 'b 1 x', new_string: 'b 1 y' }], session, root)).isError, false);
  assert.match((await edit([{ file_path: 'c.txt', old_string: 'c', new_string: 'd' }], session, root)).text, /not_in_session/);
});

test('regex results past the budget: cut at a line with the range to search again, and a regex search honors that range', async () => {
  const files = Array.from({ length: 12 }, (_, i) => `m${String(i).padStart(2, '0')}.txt`);
  for (const f of files) writeFileSync(join(root, f), numberedText(60, 'hit'));
  const out = await read(files, { contentRegex: 'hit' });
  assert.ok(out.length <= MCP_OUTPUT_BUDGET, `${out.length}`);
  const m = /\n\[lines (\d+)-60 not shown: output budget; search "(m\d\d\.txt)#\1-60" again\]\n\[\+(\d+) files with matches not shown: output budget; search them in another call\]\n/.exec(out);
  assert.ok(m, out.slice(-400));
  const [next, file, rest] = [Number(m[1]), m[2]!, Number(m[3])];
  assert.equal(rest, files.length - 1 - files.indexOf(file));
  assert.ok(out.endsWith(files.slice(files.indexOf(file) + 1).join('\n')), 'the files left out, by path');
  assert.equal(await search({ patterns: files, contentRegex: 'hit' }, new Session(), root), out, 'same bytes in a new session');
  const resumed = await read(`${file}#${next}-60`, { contentRegex: 'hit' });
  assert.match(resumed, new RegExp(`^${file} \\(${61 - next} match`));
  assert.ok(resumed.includes(`\n${next}\thit ${next} `) && !resumed.includes(`\n${next - 1}\thit`));
});

test('an outline past the budget is cut at a symbol with the range to outline next', async () => {
  writeFileSync(join(root, 'many.ts'), Array.from({ length: 3000 }, (_, i) => `export function fn${i + 1}(): number { return ${i}; }\n`).join(''));
  const out = await read('many.ts', { summary: true });
  assert.ok(out.length <= MCP_OUTPUT_BUDGET, `${out.length}`);
  const m = /\n\[outline of lines (\d+)-3000 not shown: output budget; read "many\.ts#\1-3000" with summary: true\]$/.exec(out);
  assert.ok(m, out.slice(-300));
  const next = Number(m[1]);
  const resumed = (await read(`many.ts#${next}-3000`, { summary: true })).split('\n');
  assert.match(resumed[1]!, new RegExp(`^${next}-${next} `));
  assert.equal(await search({ patterns: ['many.ts'], summary: true }, new Session(), root), out);
});

test('images count against the budget: the ones that do not fit ask for a call of their own', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `i${i + 1}.png`);
  for (const n of names) writeFileSync(join(root, n), PNG_1PX);
  const out = await blocks(names);
  const images = out.filter((b) => b.type === 'image').length;
  const text = blocksText(out);
  assert.ok(text.length + images * IMAGE_BUDGET_CHARS <= MCP_OUTPUT_BUDGET);
  assert.equal(images, 6);
  assert.ok(text.endsWith('i7.png: image not shown: output budget; read it alone with Search({ patterns: "i7.png" })\ni8.png: image not shown: output budget; read it alone with Search({ patterns: "i8.png" })'));
  assert.equal((await blocks(['i8.png']))[1]!.type, 'image', 'alone it fits');
  assert.deepEqual(await searchBlocks({ patterns: names }, new Session(), root), out, 'same bytes in a new session');
});

test('glob listings past the budget say how many paths were left out', async () => {
  mkdirSync(join(root, 'd'));
  for (let i = 0; i < 10; i++) writeFileSync(join(root, 'd', `f${i}.txt`), '');
  const budget = new Budget(100, 0);
  const text = blocksText(await searchBlocks({ patterns: ['d/*.txt'] }, session, root, undefined, budget));
  assert.ok(text.length <= 100, `${text.length}`);
  assert.match(text, /^(d\/f\d\.txt\n){4}\[\+6 paths not listed: output budget; narrow the patterns\]$/);
});

const sizeless = (s: string): string => s.replace(/, \d+B\):/g, ', xB):');

test('a #symbol reads that symbol like a range read: header with its lines, stub on re-read, same key as the range', async () => {
  const out = await read('src/store.ts#helper');
  assert.equal(sizeless(out), ['src/store.ts#helper (lines 13-15 of 15, xB):', '13\texport function helper(a: number): number {', '14\t  return a + 1;', '15\t}'].join('\n'));
  assert.equal(await read('src/store.ts#helper'), 'src/store.ts#helper (lines 13-15): [unchanged since your last read]');
  assert.equal(await read('src/store.ts#13-15'), 'src/store.ts#13-15: [unchanged since your last read]', 'same session key as the range');
  assert.equal(await search({ patterns: ['src/store.ts#helper'] }, new Session(), root), out, 'same bytes in a new session');
  // Class members by name path or by their own name; several symbols of one file in one call.
  const two = await read(['src/store.ts#Store.get', 'src/store.ts#set']);
  assert.ok(two.includes('src/store.ts#Store.get (lines 4-6 of 15') && two.includes('5\t    return this.map.get(key);'), two);
  assert.ok(two.includes('src/store.ts#set (lines 8-10 of 15') && two.includes('9\t    this.map.set(key, value);'), two);
  // The symbol read counts as read for Edit.
  assert.equal((await edit([{ file_path: 'src/store.ts', old_string: 'a + 1', new_string: 'a + 2' }], session, root)).isError, false);
});

test('a #symbol that names several symbols lists them by range; an unknown one lists the top-level symbols and is not a read', async () => {
  writeFileSync(join(root, 'src', 'two.ts'), 'class A {\n  get() {}\n}\nclass B {\n  get() {}\n}\n');
  assert.equal(await read('src/two.ts#get'), ['src/two.ts#get: 2 symbols match; use one by its line range:', '  "src/two.ts#2-2" get() {}', '  "src/two.ts#5-5" get() {}'].join('\n'));
  assert.ok((await read('src/two.ts#B.get')).includes('5\t  get() {}'));
  const unknown = await read('src/store.ts#nope');
  assert.equal(unknown, 'src/store.ts#nope: no symbol "nope"; top-level symbols: Store 3-11, helper 13-15 (full outline: summary: true)');
  assert.equal(await read('src/store.ts#nope'), unknown, 'errors are not stubbed');
  assert.match((await edit([{ file_path: 'src/store.ts', old_string: 'a + 1', new_string: 'a + 2' }], session, root)).text, /not_in_session/);
  assert.equal(await read('src/notes.md#intro'), 'src/notes.md#intro: no outline for this file type; address it by lines, like "src/notes.md#1-200"');
});

test('#symbol paths: a file named with # keeps reading whole, a glob gets an error, ranges keep their meaning', async () => {
  writeFileSync(join(root, 'src', 'notes#draft'), 'draft text\n');
  assert.ok((await read('src/notes#draft')).startsWith('src/notes#draft (1 lines'));
  assert.equal(await read('src/*.ts#helper'), 'src/*.ts#helper: a "#symbol" works on one file path, not on a glob; find the symbol with contentRegex');
  const mixed = await read(['src/*.ts#helper', 'src/notes.md']);
  assert.ok(mixed.startsWith('src/*.ts#helper: a "#symbol"') && mixed.includes('src/notes.md (2 lines'), mixed);
  assert.ok((await read('src/store.ts#13')).startsWith('src/store.ts (15 lines'));
});

test('a #symbol scopes summary and contentRegex to its lines', async () => {
  const outline = await read('src/store.ts#Store', { summary: true });
  assert.equal(sizeless(outline.replace(/\d+B\)/, 'xB)')), ['src/store.ts (15 lines, xB) outline:', '3-11 export class Store', '  4-6 get(key: string)', '  8-10 set(key: string, value: number)'].join('\n'));
  const grep = await read('src/store.ts#Store.set', { contentRegex: 'this\\.map' });
  assert.equal(grep.split('\n')[0], 'src/store.ts (1 match, 15 lines):');
  assert.ok(grep.includes('9\t    this.map.set(key, value);') && !grep.includes('5\t'), grep);
  assert.equal(await read('src/store.ts#nope', { contentRegex: 'x' }), ['src/store.ts#nope: no symbol "nope"; top-level symbols: Store 3-11, helper 13-15 (full outline: summary: true)', 'no matches for /x/ in 1 file(s)'].join('\n'));
});

test('Edit with file_path "#symbol" matches only inside that symbol; unknown or ambiguous symbols fail with the candidates', async () => {
  await read('src/store.ts');
  const scoped = await edit([{ file_path: 'src/store.ts#Store.set', old_string: 'this.map', new_string: 'this.m' }], session, root);
  assert.equal(scoped.text, 'src/store.ts#9-9 (modified, +1 -1 lines)');
  assert.ok(readFileSync(join(root, 'src', 'store.ts'), 'utf8').includes('return this.map.get(key);'));
  const nf = await edit([{ file_path: 'src/store.ts#helper', old_string: 'this.map', new_string: 'x' }], session, root);
  assert.match(nf.text, /\(not_found\)\n {2}old_string not found in helper \(lines 13-15\)\./);
  const unknown = await edit([{ file_path: 'src/store.ts#nope', old_string: 'a', new_string: 'b' }], session, root);
  assert.equal(unknown.text, '✗ src/store.ts (symbol_not_found)\n  src/store.ts#nope: no symbol "nope"; top-level symbols: Store 3-11, helper 13-15 (full outline: summary: true)\n0 applied · 1 failed.');
  // Creating a file whose name has a #suffix still creates it.
  assert.equal((await edit([{ file_path: 'src/notes.md#v2', new_string: 'x\n' }], session, root)).text, 'src/notes.md#v2 (created, 1 lines)');
});

test('Edit reports the syntax errors it introduced, leaves the edit applied, and skips errors that were already there', async () => {
  await read('src/store.ts');
  const clean = await edit([{ file_path: 'src/store.ts', old_string: 'a + 1', new_string: 'a + 2' }], session, root);
  assert.equal(clean.text, 'src/store.ts#14-14 (modified, +1 -1 lines)');
  const broken = await edit([{ file_path: 'src/store.ts', old_string: 'return a + 2;', new_string: 'return (a + 2;' }], session, root);
  assert.equal(broken.isError, false);
  assert.equal(
    broken.text,
    [
      'src/store.ts#14-14 (modified, +1 -1 lines)',
      '  syntax errors introduced by this edit (it is applied; fix them with another edit):',
      '  line 14: missing ")"',
      '  13\texport function helper(a: number): number {',
      '  14\t  return (a + 2;',
      '  15\t}',
    ].join('\n'),
  );
  assert.ok(readFileSync(join(root, 'src', 'store.ts'), 'utf8').includes('return (a + 2;'), 'not rolled back');
  // The old error moves down two lines: still not reported; a clean edit elsewhere reports nothing.
  const moved = await edit([{ file_path: 'src/store.ts', old_string: "import { x } from './x';", new_string: "import { x } from './x';\n\n// moved" }], session, root);
  assert.equal(moved.text, 'src/store.ts#1-3 (modified, +3 -1 lines)');
  const another = await edit([{ file_path: 'src/store.ts', old_string: 'get(key: string) {', new_string: 'get(key: string {' }], session, root);
  assert.match(another.text, /\n {2}line 6: missing "\)"\n {2}5\t/);
  assert.ok(!another.text.includes('line 16'), 'the error that was already there is left out');
  // Same files, same edit, same bytes.
  const again = mkdtempSync(join(tmpdir(), 'toonarrow-mcp-'));
  writeFileSync(join(again, 'a.ts'), SOURCE.replace('a + 1', 'a + 2'));
  const s2 = new Session();
  await search({ patterns: ['a.ts'] }, s2, again);
  const r2 = await edit([{ file_path: 'a.ts', old_string: 'return a + 2;', new_string: 'return (a + 2;' }], s2, again);
  assert.equal(r2.text, broken.text.replace('src/store.ts', 'a.ts'));
  // Unsupported languages are not parsed.
  await read('src/notes.md');
  assert.equal((await edit([{ file_path: 'src/notes.md', old_string: 'store things', new_string: 'store (things' }], session, root)).text, 'src/notes.md#2-2 (modified, +1 -1 lines)');
});

test('a stale Edit carries the current lines it was aimed at, recorded as a Search of them: the retry passes', async () => {
  await read('src/store.ts');
  writeFileSync(join(root, 'src', 'store.ts'), SOURCE.replace('a + 1', 'a + 9'));
  const stale = await edit([{ file_path: 'src/store.ts', old_string: 'return a + 9;', new_string: 'return a + 2;' }], session, root);
  assert.equal(stale.isError, true);
  assert.equal(
    sizeless(stale.text),
    [
      '✗ src/store.ts (stale)',
      '  file changed on disk since you read it; its current lines 9-15 follow and now count as read: retry the edit against them',
      'src/store.ts (15 lines, xB):',
      '9\t    this.map.set(key, value);',
      '10\t  }',
      '11\t}',
      '12\t',
      '13\texport function helper(a: number): number {',
      '14\t  return a + 9;',
      '15\t}',
      '0 applied · 1 failed.',
    ].join('\n'),
  );
  assert.equal(await read('src/store.ts#9-15'), 'src/store.ts#9-15: [unchanged since your last read]', 'returned like a Search of those lines');
  assert.equal((await edit([{ file_path: 'src/store.ts', old_string: 'return a + 9;', new_string: 'return a + 2;' }], session, root)).text, 'src/store.ts#14-14 (modified, +1 -1 lines)');
  // Same setup in a new session: same bytes.
  writeFileSync(join(root, 'src', 'store.ts'), SOURCE);
  const s2 = new Session();
  await search({ patterns: ['src/store.ts'] }, s2, root);
  writeFileSync(join(root, 'src', 'store.ts'), SOURCE.replace('a + 1', 'a + 9'));
  assert.equal((await edit([{ file_path: 'src/store.ts', old_string: 'return a + 9;', new_string: 'return a + 2;' }], s2, root)).text, stale.text);
});

test('a stale Edit shows a scoped symbol, the line of a vanished old_string, or only the re-read hint for a long file', async () => {
  await read('src/store.ts');
  writeFileSync(join(root, 'src', 'store.ts'), `// header\n${SOURCE}`);
  const sym = await edit([{ file_path: 'src/store.ts#Store.get', old_string: 'map.get', new_string: 'map.at' }], session, root);
  assert.match(sym.text, /its current lines 5-7 follow[^\n]*\nsrc\/store\.ts \(16 lines, \d+B\):\n5\t {2}get\(key: string\) \{\n6\t/);
  assert.match(sym.text, /\n7\t {2}\}\n\[lines 5-7 of 16; continue with "src\/store\.ts#8-16"\]\n0 applied · 1 failed\.$/);

  const long = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
  writeFileSync(join(root, 'long.txt'), `${long}\n`);
  await read('long.txt');
  writeFileSync(join(root, 'long.txt'), `${long.replace('line 100', 'line 100 changed')}\n`);
  const near = await edit([{ file_path: 'long.txt', old_string: 'line 100 old\nline 101', new_string: 'x' }], session, root);
  assert.match(near.text, /its current lines 96-106 follow/, 'the first distinctive line, found at 101');
  writeFileSync(join(root, 'long.txt'), `${long}\nmore\n`);
  const lost = await edit([{ file_path: 'long.txt', old_string: 'nowhere to be seen', new_string: 'x' }], session, root);
  assert.equal(lost.text, '✗ long.txt (stale)\n  file changed on disk since you read it; read it again with Search({ patterns: "long.txt" })\n0 applied · 1 failed.');
});
