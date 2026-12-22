import { expect, test } from "vitest";
import { highlight } from "../src/app/highlight";
import { focusLayout, forwardOrder, overviewLayout, uniqueLabels } from "../src/app/layout";
import { ProjectView } from "../src/app/state";
import { graphOf } from "./helpers";

const measure = (text: string) => text.length * 8;
const overlaps = (boxes: { x: number; y: number; w: number; h: number }[]) =>
  boxes.some((a, i) => boxes.slice(i + 1).some((b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2));

async function project(files: Record<string, string>) {
  return new ProjectView(await graphOf(files), Object.entries(files).map(([path, text]) => ({ path, text })));
}

test("puts callers left, callees right, and nothing on top of anything else", async () => {
  const view = await project({
    "a.py": "def one(): hub()\ndef two(): hub()\ndef hub():\n    x()\n    y()\n    hub()\ndef x(): one()\ndef y(): pass\n",
  });
  const { boxes, links } = focusLayout(view, "a.py#hub@3", 2, new Set(), measure);
  const at = (name: string) => boxes.find((b) => b.title === name)!;
  expect(at("two").x).toBeLessThan(at("hub").x);
  expect(at("y").x).toBeGreaterThan(at("hub").x);
  expect(overlaps(boxes)).toBe(false);
  expect(links.some((l) => l.from === l.to)).toBe(true);
});

test("folds long columns until they are expanded", async () => {
  const callers = Array.from({ length: 30 }, (_, i) => `def f${i}(): hub()\n`).join("");
  const view = await project({ "a.py": `${callers}def hub(): pass\n` });
  const folded = focusLayout(view, "a.py#hub@31", 1, new Set(), measure);
  expect(folded.boxes.map((b) => b.title)).toContain("20 more");
  expect(focusLayout(view, "a.py#hub@31", 1, new Set([-1]), measure).boxes).toHaveLength(31);
});

test("lays out files in cycles without overlap", async () => {
  const view = await project({
    "a.py": "from b import b\ndef a(): b()\n",
    "b.py": "from c import c\ndef b(): c()\n",
    "c.py": "from a import a\ndef c(): a()\n",
    "main.py": "from a import a\na()\n",
    "alone.py": "def z(): pass\n",
  });
  const layout = overviewLayout(view, 60, 800, measure);
  expect(layout.boxes).toHaveLength(4);
  expect(layout.total).toBe(5);
  expect(overlaps(layout.boxes)).toBe(false);
  expect(layout.boxes.find((b) => b.id === "main.py")!.y).toBe(Math.min(...layout.boxes.map((b) => b.y)));
});

test("orders callers before callees", () => {
  expect(forwardOrder(["c", "b", "a"], [{ from: "a", to: "b" }, { from: "b", to: "c" }])).toEqual(["a", "b", "c"]);
});

test("adds folders only to names that need them", () => {
  expect([...uniqueLabels(["x/app.py", "y/app.py", "x/db.py", "x/__init__.py"]).values()]).toEqual(["x/app.py", "y/app.py", "db.py", "x/__init__.py"]);
});

test("gives linked files different colors", async () => {
  const view = await project({ "a.py": "from b import b\nb()\n", "b.py": "def b(): pass\n" });
  expect(view.colorOf("a.py")).not.toBe(view.colorOf("b.py"));
});

test("highlighting keeps the text intact across lines", () => {
  const source = 'def f(self):\n    """two\n    lines"""\n    return x.type  # note\n';
  const lines = highlight(source, "python");
  expect(lines.map((l) => l.map((t) => t.text).join("")).join("\n")).toBe(source);
  expect(lines[2][0].kind).toBe("string");
  expect(lines[0][0]).toEqual({ text: "def", kind: "keyword" });
});
