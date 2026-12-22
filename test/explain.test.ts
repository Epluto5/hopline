import { expect, test } from "vitest";
import { explain, plainWords, reachOf } from "../src/app/explain";
import { ProjectView } from "../src/app/state";
import type { Level } from "../src/app/words";
import { graphOf } from "./helpers";

const source = `
def url_for(endpoint, *, _external: bool = False) -> str:
    """Generate a URL to the given endpoint. It has **options**.
    """
    a = 1
    b = 2
    if not endpoint:
        raise ValueError("no endpoint given")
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
    "Gets “a” and “b” ready.",
    "If “endpoint” is not set, stops with an error: “no endpoint given”.",
    "Goes through “parts” one by one, with help from “clean up”.",
    "Gives back the result, with help from “build”.",
  ]);
  expect(beginner.impact).toEqual({ figures: [[1, "piece uses it"], [1, "more down the line"], [1, "check guards it"]], note: "" });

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
  expect(explain(find("clean_up"), view, "beginner")).toMatchObject({ origin: "name", lead: "Judging by its name, it cleans up." });
  expect(plainWords("parseHTMLFile_now")).toBe("parse html file now");
  expect(plainWords("loadGitHubRepo")).toBe("load github repo");
});

test("explains code without comments from the code itself", async () => {
  const files = {
    "shop.jsx": `
import { readFile } from "node:fs/promises";
import { spawn } from "./gate";
export async function prices({ shop, day }, opts) {
  const cache = [];
  if (!shop || day === "Sunday" || opts.strict) return null;
  const res = await fetch(shop.url);
  if (res.status > 400) { throw new Error(\`No prices for \${shop.name}\`); }
  cache.forEach((p) => tidy(p));
  spawn();
  return { total: 1, items: cache };
}
function tidy(row) { row.price = 2; }
export async function report(name) { return prices(await readFile(name), {}); }
const Cart = ({ rows }) => <ul>{rows}</ul>;
const isOpen = (shop) => shop.open;
`,
  };
  const view = new ProjectView(await graphOf(files), Object.entries(files).map(([path, text]) => ({ path, text })));
  const at = (name: string, level: Level) => explain([...view.graph.defs.values()].find((d) => d.name === name)!, view, level);

  const prices = at("prices", "beginner");
  expect(prices).toMatchObject({ origin: "code", lead: "Going by the code, it uses the internet." });
  expect(prices.details).toEqual([
    "You give it “shop”, “day” and “options”.", "When it’s done, it gives you back a bundle with “total” and “items”, or nothing.",
    "It can wait for slow things, such as the internet, without freezing everything else.",
  ]);
  expect(prices.steps.map((s) => s.text)).toEqual([
    "Gets “cache” ready.",
    "If “shop” is not set, “day” is “Sunday”, or “strict” is set, finishes here.",
    "Works out “response”, using the internet.",
    "If “status” is more than 400, stops with an error: “No prices for …”.",
    "Goes through “cache” one by one, with help from “tidy”.",
    "Gives back a bundle with “total” and “items”.",
  ]);
  expect(at("prices", "intermediate").steps[1].text).toBe('If `!shop || day === "Sunday" || opts.strict`, returns early.');
  expect(at("prices", "pro").details).toContain("Touches the network (`fetch`).");
  expect(at("tidy", "beginner").lead).toBe("Going by the code, it changes “price”.");
  expect(at("report", "beginner").details).toContain("It works with files on the computer. Through its helpers, it also uses the internet.");
  expect(at("Cart", "beginner").lead).toBe("Judging by its name, it draws the “cart” part of the screen.");
  expect(at("isOpen", "beginner").details[1]).toBe("When it’s done, it gives you back yes or no.");
});

test("counts indirect callers once and tests apart", async () => {
  const { view, find } = await setup();
  expect(reachOf(find("build"), view)).toEqual({ direct: 1, indirect: 2, tests: 1, files: 1 });
});

test("says what a file without a comment holds, and when a function is empty", async () => {
  const { view } = await setup();
  const file = [...view.graph.defs.values()].find((d) => d.id === "a.py")!;
  expect(explain(file, view, "intermediate").lead).toBe("Going by the code, it holds `url_for`, `build` and `clean_up`, among others.");
  const empty = await graphOf({ "b.py": "def zorb(): pass\n" });
  const other = new ProjectView(empty, []);
  expect(explain([...empty.defs.values()].find((d) => d.name === "zorb")!, other, "beginner").lead).toBe("Going by the code, it does nothing by itself, because it’s empty.");
});
