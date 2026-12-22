import { Language, Parser, type Node, type Tree } from "web-tree-sitter";
import { FileBuilder } from "./builder";
import { parseJavaScript } from "./javascript";
import { isConfigFile, languageFor, type LanguageId } from "./languages";
import { settleTouches } from "./meaning";
import type { CodeGraph, ParsedFile } from "./model";
import { parsePython } from "./python";
import { buildGraph } from "./resolve";

export interface SourceFile {
  path: string;
  text: string;
}

export interface GrammarSource {
  /** Location of web-tree-sitter.wasm. */
  runtime: string;
  grammar(language: LanguageId): string | Uint8Array | Promise<Uint8Array>;
}

/** Ends a line with a semicolon when the next line of code starts with `<`. Goes over each line once, however odd the file is. */
function closeMembers(text: string): string {
  const lines = text.split("\n");
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      while (i < lines.length && !lines[i].includes("*/")) i++;
      if (lines[i]?.trim().endsWith("*/")) continue;
      last = -1;
      continue;
    }
    if (line.startsWith("<") && last >= 0) lines[last] = `${lines[last].trimEnd()};`;
    last = /[\w>\])}]$/.test(line) ? i : -1;
  }
  return lines.join("\n");
}

/** `in` and `out` in front of a type parameter, which the parser doesn't know. */
const VARIANCE = /((?:^|[<,])[ \t]*)(in[ \t]+out|in|out)(?=[ \t]+[\w$]+(?:[ \t]+extends\b|[ \t]*[,=>]))/gm;

/** How long one file may take. Real code needs far less, but a file can be made to keep the parser busy for minutes. */
const MAX_PARSE_MS = 4000;

/** Null when the file takes too long. */
function parseInTime(parser: Parser, text: string): Tree | null {
  const end = performance.now() + MAX_PARSE_MS;
  // The parser stops when this returns true, which its types don't mention.
  const tree = parser.parse(text, null, { progressCallback: () => performance.now() > end });
  // Without this, the next file would continue where this one stopped.
  if (!tree) parser.reset();
  return tree;
}

/** How much of the text the parser couldn't read. */
function unread(node: Node): number {
  if (!node.hasError) return 0;
  if (node.type === "ERROR") return node.endIndex - node.startIndex;
  return node.children.reduce((sum, child) => sum + unread(child), node.isMissing ? 1 : 0);
}

/**
 * The parser trips over some TypeScript that is fine. In an interface without semicolons, for one, it reads a member
 * that starts with `<` as part of the type before it. Then try again with simpler text, where every line stays in place.
 */
function parseAgain(parser: Parser, text: string, tree: Tree): Tree {
  const simpler = closeMembers(text).replace(VARIANCE, (_, before: string, words: string) => before + " ".repeat(words.length));
  const other = simpler === text ? null : parseInTime(parser, simpler);
  if (!other) return tree;
  let isBetter = false;
  try {
    isBetter = unread(other.rootNode) < unread(tree.rootNode);
  } catch {
    // Nested too deep to compare.
  }
  const [worse, better] = isBetter ? [tree, other] : [other, tree];
  worse.delete();
  return better;
}

export class Analyzer {
  private ready: Promise<void> | null = null;
  private readonly parsers = new Map<LanguageId, Promise<Parser>>();

  constructor(private readonly source: GrammarSource) {}

  private parser(language: LanguageId): Promise<Parser> {
    let parser = this.parsers.get(language);
    if (!parser) {
      parser = (async () => {
        await (this.ready ??= Parser.init({ locateFile: () => this.source.runtime }));
        const grammar = await Language.load(await this.source.grammar(language));
        return new Parser().setLanguage(grammar);
      })();
      this.parsers.set(language, parser);
    }
    return parser;
  }

  async parse(file: SourceFile): Promise<ParsedFile | null> {
    const language = languageFor(file.path);
    if (!language) return null;
    const parser = await this.parser(language);
    let tree = parseInTime(parser, file.text);
    const isRead = !!tree;
    // A file that takes too long still gets its place on the map, as one that we couldn't read.
    tree ??= parser.parse("");
    if (!tree) return null;
    if (tree.rootNode.hasError && language.startsWith("t")) tree = parseAgain(parser, file.text, tree);
    try {
      const isPython = language === "python";
      const walk = isPython ? parsePython : parseJavaScript;
      let parsed: ParsedFile;
      try {
        parsed = walk(file.path, tree.rootNode);
        if (!isRead) parsed.hasSyntaxErrors = true;
      } catch {
        // One file with code that we don't know how to read shouldn't keep the rest from opening.
        parsed = new FileBuilder(file.path, tree.rootNode, isPython ? "python" : "javascript").file;
        parsed.hasSyntaxErrors = true;
      }
      settleTouches(parsed, isPython ? "python" : "javascript");
      return parsed;
    } finally {
      tree.delete();
    }
  }

  /** Reads every file, then works out which functions call each other. */
  async analyze(files: SourceFile[], onProgress?: (done: number, total: number) => void): Promise<CodeGraph> {
    const parsed: ParsedFile[] = [];
    let lastPause = performance.now();
    for (const [i, file] of files.entries()) {
      const result = await this.parse(file);
      if (result) parsed.push(result);
      // Let the page repaint during long runs.
      if (onProgress && performance.now() - lastPause > 50) {
        onProgress(i + 1, files.length);
        await new Promise((resolve) => setTimeout(resolve));
        lastPause = performance.now();
      }
    }
    return buildGraph(parsed, files.filter((f) => isConfigFile(f.path)));
  }
}
