import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Analyzer } from "../src/core/analyze";
import type { CodeGraph } from "../src/core/model";

const require = createRequire(import.meta.url);
const GRAMMARS = {
  python: "tree-sitter-python/tree-sitter-python.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
};

export const analyzer = new Analyzer({
  runtime: require.resolve("web-tree-sitter/web-tree-sitter.wasm"),
  grammar: (language) => new Uint8Array(readFileSync(require.resolve(GRAMMARS[language]))),
});

export async function graphOf(files: Record<string, string>): Promise<CodeGraph> {
  return analyzer.analyze(Object.entries(files).map(([path, text]) => ({ path, text })));
}

/** Links as "a.py:caller -> b.py:callee", with "?" after guesses. */
export function links(graph: CodeGraph): string[] {
  const show = (id: string) => {
    const def = graph.defs.get(id)!;
    return def.kind === "module" ? def.file : `${def.file}:${def.qualname}`;
  };
  return graph.edges.map((e) => `${show(e.from)} -> ${show(e.to)}${e.certain ? "" : " ?"}`).sort();
}
