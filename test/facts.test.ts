import { expect, test } from "vitest";
import { graphOf } from "./helpers";

async function facts(path: string, source: string, name: string) {
  const g = await graphOf({ [path]: source });
  return [...g.defs.values()].find((d) => d.name === name)!;
}

test("reads a Python function", async () => {
  const def = await facts("a.py", `
async def load(path, *, retries: int = 3, **options) -> "Data | None":
    """Load the :class:\`~app.Data\` file
    from \`path\`.

    More detail.
    """
    import os
    result = None
    if not path:
        raise ValueError("no path")
    for item in items:
        if item and path: pass
    def inner():
        while True: raise KeyError
    return result
`, "load");
  expect(def.doc).toBe("Load the app.Data file from path.");
  expect(def.facts).toMatchObject({
    isAsync: true, isGenerator: false, returnsValue: true, branches: 2, loops: 1, complexity: 5, raises: ["ValueError"],
    returns: '"Data | None"',
  });
  expect(def.facts!.params).toEqual([
    { name: "path", optional: false, rest: false },
    { name: "retries", type: "int", fallback: "3", optional: true, rest: false },
    { name: "options", optional: false, rest: true },
  ]);
  expect(def.facts!.steps.map((s) => s.kind)).toEqual(["set", "check", "repeat", "define", "return"]);
  expect(def.facts!.steps[1].ends).toBe("error");
  expect(def.facts!.steps[2].subject).toEqual(["items"]);
});

test("reads JavaScript comments, defaults and arrows", async () => {
  const source = `
/**
 * Adds {@link Item things} up.
 * @param a first
 */
export const add = ({ a, b }: Props, c = 2, d?: string, ...rest: number[]): number => a + b + c;

let x = 1; // not about f
function f() { throw new TypeError("no"); }
// Short note
// on two lines.
class Box { put(x) { if (x) return; } }
`;
  const add = await facts("a.ts", source, "add");
  expect(add.doc).toBe("Adds Item things up.");
  expect(add.facts!.params.map((p) => [p.name, p.optional, p.rest])).toEqual([["options", false, false], ["c", true, false], ["d", true, false], ["rest", false, true]]);
  expect(add.facts).toMatchObject({ returns: "number", returnsValue: true });
  const f = await facts("a.ts", source, "f");
  expect(f.doc).toBeUndefined();
  expect(f.facts!.raises).toEqual(["TypeError"]);
  expect((await facts("a.ts", source, "Box")).doc).toBe("Short note on two lines.");
  expect((await facts("a.ts", source, "put")).facts).toMatchObject({ returnsValue: false, branches: 1 });
});

test("skips overload stubs and follows walrus assignments", async () => {
  const g = await graphOf({
    "a.py": "from typing import overload\n@overload\ndef f(a: int): ...\n@overload\ndef f(a: str): ...\ndef f(a): pass\nclass App:\n    def go(self): pass\ndef r():\n    if (ctx := var.get(None)) is not None:\n        return ctx.app.go()\n",
  });
  expect([...g.defs.values()].filter((d) => d.name === "f")).toHaveLength(1);
  expect(g.edges.map((e) => [e.to.split("#")[1], e.certain])).toEqual([["App.go@8", false]]);
});

test("tidies up comments", async () => {
  const g = await graphOf({
    "a.js": '// ---- Tickets ----------\n// Draws one.\nfunction ticket() {}\n\n/** save — Stores it, e.g. "A". Then more. */\nfunction save() {}\n',
  });
  expect([...g.defs.values()].slice(1).map((d) => d.doc)).toEqual(["Draws one.", 'Stores it, e.g. "A". Then more.']);
});
