import { expect, test } from "vitest";
import { highlight } from "../src/app/highlight";
import { assignTracks, focusLayout, forwardOrder, overviewLayout, settleRow, type Layout } from "../src/app/layout";
import { ProjectView, uniqueLabels } from "../src/app/state";
import type { Def } from "../src/core/model";
import { graphOf } from "./helpers";

const measure = (text: string) => text.length * 8;
const overlaps = (boxes: { x: number; y: number; w: number; h: number }[]) =>
  boxes.some((a, i) => boxes.slice(i + 1).some((b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2));

const options = { depth: 1, expanded: new Set<number>(), title: (def: Def) => def.name, measure, narrow: false };

/** Whether any main line runs through a station that it doesn't belong to. */
const crossesStation = ({ boxes, links }: Layout) => links.some((l) => l.style === "main" && l.points.slice(1).some(([x2, y2], i) => {
  const [x1, y1] = l.points[i];
  return boxes.some((b) => b.id !== l.from && b.id !== l.to
    && Math.max(x1, x2) > b.x - b.w / 2 && Math.min(x1, x2) < b.x + b.w / 2 && Math.max(y1, y2) > b.y - b.h / 2 && Math.min(y1, y2) < b.y + b.h / 2);
}));

async function project(files: Record<string, string>) {
  return new ProjectView(await graphOf(files), Object.entries(files).map(([path, text]) => ({ path, text })));
}

test("puts callers left, callees right, and nothing on top of anything else", async () => {
  const view = await project({
    "a.py": "def one(): hub()\ndef two(): hub()\ndef hub():\n    x()\n    y()\n    hub()\ndef x(): one()\ndef y(): pass\n",
  });
  const { boxes, links } = focusLayout(view, "a.py#hub@3", { ...options, depth: 2 });
  const at = (name: string) => boxes.find((b) => b.title === name)!;
  expect(at("two").x).toBeLessThan(at("hub").x);
  expect(at("y").x).toBeGreaterThan(at("hub").x);
  expect(overlaps(boxes)).toBe(false);
  expect(links.some((l) => l.from === l.to)).toBe(true);
});

test("folds long columns until they are expanded", async () => {
  const callers = Array.from({ length: 30 }, (_, i) => `def f${i}(): hub()\n`).join("");
  const view = await project({ "a.py": `${callers}def hub(): pass\n` });
  const folded = focusLayout(view, "a.py#hub@31", options);
  expect(folded.boxes.map((b) => b.title)).toContain("20 more");
  expect(focusLayout(view, "a.py#hub@31", { ...options, expanded: new Set([-1]) }).boxes).toHaveLength(31);
});

test("lays out files in cycles without overlap", async () => {
  const view = await project({
    "a.py": "from b import b\ndef a(): b()\n",
    "b.py": "from c import c\ndef b(): c()\n",
    "c.py": "from a import a\ndef c(): a()\n",
    "main.py": "from a import a\na()\n",
    "alone.py": "def z(): pass\n",
  });
  const layout = overviewLayout(view, { limit: 60, width: 800, measure });
  expect(layout.boxes).toHaveLength(4);
  expect(layout.total).toBe(5);
  expect(overlaps(layout.boxes)).toBe(false);
  expect(crossesStation(layout)).toBe(false);
  expect(layout.boxes.find((b) => b.id === "main.py")!.y).toBe(Math.min(...layout.boxes.map((b) => b.y)));
});

test("orders callers before callees", () => {
  expect(forwardOrder(["c", "b", "a"], [{ from: "a", to: "b" }, { from: "b", to: "c" }])).toEqual(["a", "b", "c"]);
});

test("adds folders only to names that need them", () => {
  expect([...uniqueLabels(["x/app.py", "y/app.py", "x/db.py", "x/__init__.py"]).values()]).toEqual(["x/app.py", "y/app.py", "db.py", "x/__init__.py"]);
});

test("stacks callers above and callees below on a narrow screen", async () => {
  const view = await project({ "a.py": "def one(): hub()\ndef hub(): x()\ndef x(): pass\n" });
  const { boxes } = focusLayout(view, "a.py#hub@2", { ...options, narrow: true });
  expect([...boxes].sort((a, b) => a.y - b.y).map((b) => b.title)).toEqual(["one", "hub", "x"]);
  expect(overlaps(boxes)).toBe(false);
});

test("settles a row without overlap, and keeps parallel lines apart", () => {
  expect(settleRow([0, 0, 100], [10, 10, 10], 10)).toEqual([-10, 10, 100]);
  expect(assignTracks([[0, 100], [10, 20], [300, 400]])).toEqual([1, 0, 0]);
});

test("gives files on the map different colors, and the rest a neutral one", async () => {
  const view = await project(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}.py`, `from f0 import a\na()\ndef a(): pass\n`])));
  const files = view.files();
  view.paint(files);
  const lines = files.map((f) => view.lineOf(f));
  expect(new Set(lines).size).toBe(10);
  expect(lines[10]).toBe("line-none");
});

test("finds names without knowing how they are spelled", async () => {
  const view = await project({ "a.py": 'def url_for(): pass\ndef build_url_forms():\n    """Makes a form."""\n' });
  expect(view.search("url for", 5).map((d) => d.name)).toEqual(["url_for", "build_url_forms"]);
  expect(view.search("form build", 5).map((d) => d.name)).toEqual(["build_url_forms"]);
  expect(view.search("makes a", 5).map((d) => d.name)).toEqual(["build_url_forms"]);
});

test("ranks a method above functions that only live near it", async () => {
  const view = await project({ "reply.py": "class Reply:\n    def send(self): pass\ndef go():\n    def send(): pass\ndef cb(): pass\n" });
  expect(view.search("reply send", 5).map((d) => d.qualname)).toEqual(["Reply.send", "go.send"]);
});

test("highlighting keeps the text intact across lines", () => {
  const source = 'def f(self):\n    """two\n    lines"""\n    return x.type  # note\n';
  const lines = highlight(source, "python");
  expect(lines.map((l) => l.map((t) => t.text).join("")).join("\n")).toBe(source);
  expect(lines[2][0].kind).toBe("string");
  expect(lines[0][0]).toEqual({ text: "def", kind: "keyword" });
});

test("sorts files into folders, and shows how the folders use each other", async () => {
  const view = await project({
    "src/app/main.py": "from src.core.db import load\nfrom src.app.page import draw\ndef run():\n    load()\n    draw()\n",
    "src/app/page.py": "def draw(): pass\n",
    "src/core/db.py": "from src.core.io.disk import read\ndef load(): read()\n",
    "src/core/io/disk.py": "def read(): pass\n",
    "src/setup.py": "x = 1\n",
  });
  const tree = view.tree();
  expect(tree.path).toBe("src/");
  expect(tree.folders.map((f) => [f.path, f.size])).toEqual([["src/app/", 2], ["src/core/", 2]]);
  expect(view.foldersTo("src/core/io/disk.py").map((f) => f.path)).toEqual(["src/core/", "src/core/io/"]);
  expect(view.folder("src/nowhere/")).toBeUndefined();

  const { boxes, links } = overviewLayout(view, { limit: 20, width: 800, measure, folder: tree });
  expect(boxes.map((b) => `${b.kind} ${b.title}, ${b.subtitle}`).sort()).toEqual(["file setup.py, 0 functions", "folder app, 2 files", "folder core, 2 files"]);
  expect(links.map((l) => `${l.from} ${l.to}`)).toEqual(["src/app/ src/core/"]);
  expect(overlaps(boxes)).toBe(false);

  const { uses, usedBy } = view.around(view.folder("src/core/")!);
  expect([[...uses], [...usedBy]]).toEqual([[], [["src/app/", 1]]]);
});

test("finds the closest matches when nothing has every word", async () => {
  const view = await project({ "a.py": "def send_mail(): pass\ndef collect_messages(): pass\n" });
  expect(view.search("send letter", 9).map((d) => d.name)).toEqual(["send_mail"]);
  expect(view.search("banana split", 9)).toEqual([]);
});
