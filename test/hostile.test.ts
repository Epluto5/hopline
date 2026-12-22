import { expect, test } from "vitest";
import { explain, plainWords } from "../src/app/explain";
import { ProjectView } from "../src/app/state";
import { LEVELS } from "../src/app/words";
import { languageFor } from "../src/core/languages";
import { analyzer } from "./helpers";

const many = (text: string, times: number) => text.repeat(times);

/** Reads and explains files, and gives back the map with the time it took. */
async function read(files: Record<string, string>) {
  const list = Object.entries(files).map(([path, text]) => ({ path, text }));
  const start = performance.now();
  const graph = await analyzer.analyze(list);
  const view = new ProjectView(graph, list);
  for (const def of graph.defs.values()) for (const { id } of LEVELS) explain(def, view, id);
  return { graph, ms: performance.now() - start };
}

test("comments made to hold up the page are read quickly", async () => {
  const { graph, ms } = await read({
    "rows.js": `${many("// a: b\n", 15_000)}function f() {}`,
    "spaces.js": `/* ${many(" ", 60_000)}x */ function f() {}`,
    "links.js": `/* ${many("{@link ", 30_000)}${many("](", 30_000)}x */ function f() {}`,
    "rules.js": `/* ${many("-", 60_000)}x */ function f() {}`,
    "doc.py": `def f():\n  '''${many(":a", 30_000)}${many(":a:`<", 30_000)}'''\n`,
  });
  expect(ms).toBeLessThan(5000);
  expect([...graph.defs.values()].filter((d) => d.name === "f")).toHaveLength(5);
});

test("a file that keeps the parser busy is given up on, and the next one is still read", async () => {
  const { graph, ms } = await read({ "a.ts": `${many("/* a\n", 30_000)}interface A {`, "b.ts": "export function after() {}" });
  expect(ms).toBeLessThan(12_000);
  expect(graph.filesWithErrors).toEqual(["a.ts"]);
  expect(graph.defs.has("b.ts#after@1")).toBe(true);
}, 20_000);

test("deep nesting doesn't stop the rest", async () => {
  const { graph } = await read({
    "a.ts": `type A = ${many("Array<", 50_000)}`, "b.py": `x = ${many("(", 100_000)}`, "c.js": `${many("function f() {", 3000)}${many("}", 3000)}`, "d.js": "function fine() {}",
  });
  expect(graph.defs.has("d.js#fine@1")).toBe(true);
});

test("names that JavaScript itself uses are only names", async () => {
  expect(languageFor("a.constructor")).toBeNull();
  expect(languageFor("b.__proto__")).toBeNull();
  const { graph } = await read({
    "a.js": "function __proto__() { toString(); }\nfunction toString() { hasOwnProperty(); }\nfunction hasOwnProperty() {}",
    "package.json": '{ "name": "__proto__", "exports": { "./*": 5, "__proto__": null }, "imports": 7, "bin": [1] }',
  });
  expect(graph.edges.map((e) => `${e.from} ${e.to}`)).toContain("a.js#__proto__@1 a.js#toString@2");
  expect(plainWords(many("A", 200_000)).length).toBeLessThan(1000);
});
