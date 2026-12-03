import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';

/** Structural outline via web-tree-sitter (grammars from @vscode/tree-sitter-wasm). */

const require = createRequire(import.meta.url);
const WASM_DIR = dirname(require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter.js'));

const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.cs': 'c-sharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.h': 'cpp',
  '.php': 'php',
  '.rb': 'ruby',
  '.css': 'css',
  '.sh': 'bash',
  '.bash': 'bash',
};

interface TsNode {
  type: string;
  text: string;
  startPosition: { row: number };
  endPosition: { row: number };
  children: (TsNode | null)[];
  namedChildren: (TsNode | null)[];
  isMissing: boolean;
  hasError: boolean;
  childForFieldName(name: string): TsNode | null;
}

interface TsParser {
  setLanguage(lang: unknown): void;
  parse(text: string): { rootNode: TsNode; delete(): void } | null;
}

interface TsModule {
  Parser: { init(opts: { locateFile: (file: string) => string }): Promise<void>; new (): TsParser };
  Language: { load(path: string): Promise<unknown> };
}

export interface OutlineSymbol {
  /** 1-based inclusive lines. */
  start: number;
  end: number;
  depth: number;
  label: string;
  /** Name path for `file#Class.method` addressing (parent names joined by dots); absent when the node has no plain name. */
  path?: string;
}

let runtime: Promise<TsModule> | undefined;
const parsers = new Map<string, Promise<TsParser>>();

function parserFor(language: string): Promise<TsParser> {
  runtime ??= (async () => {
    const mod = require('@vscode/tree-sitter-wasm/wasm/tree-sitter.js') as TsModule;
    await mod.Parser.init({ locateFile: (file) => join(WASM_DIR, file) });
    return mod;
  })();
  let p = parsers.get(language);
  if (!p) {
    p = runtime.then(async (mod) => {
      const parser = new mod.Parser();
      parser.setLanguage(await mod.Language.load(join(WASM_DIR, `tree-sitter-${language}.wasm`)));
      return parser;
    });
    parsers.set(language, p);
  }
  return p;
}

const DECLARATION = /(^|_)(function|method|class|interface|enum|type_alias|type|struct|impl|trait|mod|module|namespace|constructor)(_declaration|_definition|_item|_signature|_spec)$/;
const CLASS_LIKE = /(class|interface|struct|impl|trait|mod|module|namespace|enum)/;
const FUNCTION_VALUE = new Set(['arrow_function', 'function_expression', 'function', 'class', 'generator_function']);
const MAX_SYMBOL_DEPTH = 2;

function label(node: TsNode): string {
  let first = node.text.split('\n', 1)[0]!.replace(/\s+/g, ' ');
  const arrow = first.indexOf(' => ');
  if (arrow >= 0) first = first.slice(0, arrow + 3);
  first = first.replace(/\s*[{:]\s*$/, '').trim();
  return first.length > 100 ? `${first.slice(0, 100)}…` : first;
}

/**
 * A declaration's plain name: its `name` field, following `declarator` fields (C/C++) or an impl's `type` (Rust), or
 * the name of a child spec (Go `type_declaration`). `Foo::bar` reads as `Foo.bar`.
 */
function nameOf(node: TsNode): string | undefined {
  let n = node;
  for (let i = 0; i < 4; i++) {
    const next = n.childForFieldName('name') ?? n.childForFieldName('declarator') ?? (n === node ? n.childForFieldName('type') : null);
    if (!next) break;
    n = next;
  }
  if (n === node) {
    const spec = node.namedChildren.find((c) => c?.childForFieldName('name'));
    if (!spec) return undefined;
    n = spec.childForFieldName('name')!;
  }
  const text = n.text.replace(/::/g, '.');
  return /^[\w$.~]{1,100}$/.test(text) ? text : undefined;
}

const pathOf = (parent: string, node: TsNode): string | undefined => {
  const name = nameOf(node);
  return name && (parent ? `${parent}.${name}` : name);
};

// Bodies that hold implementation details, skipped unless they are the body of a class-like symbol.
const BODY = /(statement_block|^block$|function_body|arguments|call_expression)/;

function collect(node: TsNode, depth: number, out: OutlineSymbol[], classBody = false, inherited = '', parent = ''): void {
  // Declarations wrapped in export_statement keep the keyword in their label.
  const prefix = node.type === 'export_statement' ? (/^export\s+default\b/.test(node.text) ? 'export default ' : 'export ') : inherited;
  for (const child of node.namedChildren) {
    if (!child) continue;
    const start = child.startPosition.row + 1;
    const end = child.endPosition.row + 1;
    if (DECLARATION.test(child.type)) {
      const path = pathOf(parent, child);
      out.push({ start, end, depth, label: prefix + label(child), ...(path && { path }) });
      // Members of classes/modules are listed; bodies of functions are not.
      if (depth + 1 < MAX_SYMBOL_DEPTH && CLASS_LIKE.test(child.type)) collect(child, depth + 1, out, true, '', path ?? parent);
    } else if (child.type === 'variable_declarator' && FUNCTION_VALUE.has(child.childForFieldName('value')?.type ?? '')) {
      const path = pathOf(parent, child);
      out.push({ start, end, depth, label: prefix + label(child), ...(path && { path }) });
    } else if (child.type === 'lexical_declaration' || child.type === 'variable_declaration') {
      collect(child, depth, out, false, prefix, parent);
    } else if (classBody || !BODY.test(child.type)) {
      collect(child, depth, out, false, '', parent);
    }
  }
}

export const outlineLanguage = (path: string): string | undefined => LANGUAGES[extname(path).toLowerCase()];

/** Returns undefined for unsupported languages. */
export async function outline(path: string, text: string): Promise<OutlineSymbol[] | undefined> {
  const language = outlineLanguage(path);
  if (!language) return undefined;
  const parser = await parserFor(language);
  const tree = parser.parse(text);
  if (!tree) return undefined;
  const symbols: OutlineSymbol[] = [];
  collect(tree.rootNode, 0, symbols);
  tree.delete();
  return symbols;
}

/** What a `#name.path` suffix names in a file: one symbol, several, none (with the top-level ones), or no outline. */
export type SymbolLookup = { found: OutlineSymbol } | { candidates: OutlineSymbol[] } | { topLevel: OutlineSymbol[] } | { unsupported: true };

/**
 * Finds `namePath` (`hello`, `Store.get`) among the outline symbols of a file: the symbols whose name path is exactly
 * it, otherwise those whose name path ends with it (`get` finds `Store.get`), as Serena's `find_symbol` does.
 */
export async function lookupSymbol(path: string, text: string, namePath: string): Promise<SymbolLookup> {
  const symbols = await outline(path, text).catch(() => undefined);
  if (!symbols) return { unsupported: true };
  let hits = symbols.filter((s) => s.path === namePath);
  if (!hits.length) hits = symbols.filter((s) => s.path?.endsWith(`.${namePath}`));
  if (hits.length === 1) return { found: hits[0]! };
  if (hits.length) return { candidates: hits };
  return { topLevel: symbols.filter((s) => s.depth === 0) };
}

const MAX_CANDIDATES = 10;
const MAX_TOP_LEVEL = 15;

/** Why `rel#namePath` names no single symbol, as lines (the first one says it, the others list what to read). */
export function symbolProblem(rel: string, namePath: string, lookup: Exclude<SymbolLookup, { found: OutlineSymbol }>): string[] {
  const at = `${rel}#${namePath}`;
  if ('unsupported' in lookup) return [`${at}: no outline for this file type; address it by lines, like "${rel}#1-200"`];
  if ('candidates' in lookup) {
    const shown = lookup.candidates.slice(0, MAX_CANDIDATES).map((s) => `  "${rel}#${s.start}-${s.end}" ${s.label}`);
    const more = lookup.candidates.length > shown.length ? [`  +${lookup.candidates.length - shown.length} more`] : [];
    return [`${at}: ${lookup.candidates.length} symbols match; use one by its line range:`, ...shown, ...more];
  }
  const names = lookup.topLevel.slice(0, MAX_TOP_LEVEL).map((s) => `${s.path ?? s.label} ${s.start}-${s.end}`);
  const more = lookup.topLevel.length > names.length ? `, +${lookup.topLevel.length - names.length} more` : '';
  const list = names.length ? `; top-level symbols: ${names.join(', ')}${more}` : '; the file has no symbols';
  return [`${at}: no symbol "${namePath}"${list} (full outline: summary: true)`];
}

/** A syntax error in a parse tree: its line and a key that identifies it when the lines around it move. */
export interface SyntaxIssue {
  line: number;
  message: string;
  key: string;
}

/**
 * The syntax errors tree-sitter finds in a file (ERROR nodes, outermost only, and MISSING nodes), in source order;
 * undefined for unsupported languages. The key pairs the error with the text of its line, so an edit that moves lines
 * keeps the old errors recognizable.
 */
export async function syntaxIssues(path: string, text: string): Promise<SyntaxIssue[] | undefined> {
  const language = outlineLanguage(path);
  if (!language) return undefined;
  const parser = await parserFor(language);
  const tree = parser.parse(text);
  if (!tree) return undefined;
  const lines = text.split('\n');
  const issues: SyntaxIssue[] = [];
  const visit = (node: TsNode): void => {
    if (node.type === 'ERROR' || node.isMissing) {
      const line = node.startPosition.row + 1;
      const message = node.isMissing ? `missing "${node.type}"` : 'syntax error';
      issues.push({ line, message, key: `${message}|${(lines[line - 1] ?? '').trim()}` });
      return;
    }
    if (!node.hasError) return;
    for (const child of node.children) if (child) visit(child);
  };
  visit(tree.rootNode);
  tree.delete();
  return issues;
}
