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

/** A line that ends a type, and, after any comments, one that starts with `<`. */
const OPEN_MEMBER = /([\w>\])}])(?=[ \t]*\n(?:[ \t]*(?:\/\/.*|\/\*(?:[^*]|\*(?!\/))*\*\/)?[ \t]*\n)*[ \t]*<)/g;

/** `in` and `out` in front of a type parameter, which the parser doesn't know. */
const VARIANCE = /((?:^|[<,])[ \t]*)(in[ \t]+out|in|out)(?=[ \t]+[\w$]+(?:[ \t]+extends\b|[ \t]*[,=>]))/gm;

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
  const simpler = text.replace(OPEN_MEMBER, "$1;").replace(VARIANCE, (_, before: string, words: string) => before + " ".repeat(words.length));
  const other = simpler === text ? null : parser.parse(simpler);
  if (!other) return tree;
  const [worse, better] = unread(other.rootNode) < unread(tree.rootNode) ? [tree, other] : [other, tree];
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
    let tree = parser.parse(file.text);
    if (!tree) return null;
    if (tree.rootNode.hasError && language.startsWith("t")) tree = parseAgain(parser, file.text, tree);
    try {
      const isPython = language === "python";
      const walk = isPython ? parsePython : parseJavaScript;
      let parsed: ParsedFile;
      try {
        parsed = walk(file.path, tree.rootNode);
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
