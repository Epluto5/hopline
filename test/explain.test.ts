import { expect, test } from "vitest";
import { explain, plainWords, reachOf } from "../src/app/explain";
import { ProjectView } from "../src/app/state";
import { graphOf } from "./helpers";

const source = `
def url_for(endpoint, *, _external: bool = False) -> str:
    """Generate a URL to the given endpoint. It has **options**.
    """
    a = 1
    b = 2
    if not endpoint:
        raise ValueError("x")
    for part in parts:
        clean_up(part)
    return build(a)
def build(a): return a
def clean_up(p): pass
def login(): url_for("x")
def main(): login()
`;

async function setup() {
  const files = { "a.py": source, "test_a.py": "from a import url_for\ndef test_it(): url_for('a')\n" };
  const view = new ProjectView(await graphOf(files), Object.entries(files).map(([path, text]) => ({ path, text })));
  return { view, find: (name: string) => [...view.graph.defs.values()].find((d) => d.name === name)! };
}

test("explains the same function differently at each level", async () => {
  const { view, find } = await setup();
  const def = find("url_for");
  const beginner = explain(def, view, "beginner");
  expect(beginner).toMatchObject({ lead: "Generate a URL to the given endpoint.", origin: "author" });
  expect(beginner.details).toEqual(["You give it “endpoint”, and you can add one optional extra.", "When it’s done, it gives you back text."]);
  expect(beginner.steps.map((s) => s.text)).toEqual([
    "Works out “a” and “b”.",
    "Checks that all is well, and stops with an error if not.",
    "Goes through “parts” one by one, with help from “clean up”.",
    "Gives back the result, with help from “build”.",
  ]);
  expect(beginner.impact).toBe("1 piece uses it directly, and 1 more further along the line. They could be affected. 1 automatic check would help catch a mistake.");

  const intermediate = explain(def, view, "intermediate");
  expect(intermediate.details).toEqual([
    "Takes 1 required parameter (`endpoint`) and 1 optional (`_external`).", "Returns `str`.", "Has 1 condition and 1 loop. Can raise `ValueError`.",
  ]);

  const pro = explain(def, view, "pro");
  expect(pro.signature).toBe("url_for(endpoint, *, _external: bool = False) -> str");
  expect(pro.metrics).toContainEqual(["Complexity", "3"]);
  expect(pro.steps).toEqual([]);
});

test("says when a description is only a guess from the name", async () => {
  const { view, find } = await setup();
  expect(explain(find("clean_up"), view, "beginner")).toMatchObject({ origin: "none", lead: "The author left no note about this one." });
  expect(plainWords("parseHTMLFile_now")).toBe("parse html file now");
});

test("counts indirect callers once and tests apart", async () => {
  const { view, find } = await setup();
  expect(reachOf(find("build"), view)).toEqual({ direct: 1, indirect: 2, tests: 1, files: 1 });
});
