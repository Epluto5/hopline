import { Language, Parser } from "web-tree-sitter";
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
    const tree = (await this.parser(language)).parse(file.text);
    if (!tree) return null;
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
