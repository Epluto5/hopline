import { expect, test } from "vitest";
import { planTour } from "../src/app/journeys";
import { ProjectView } from "../src/app/state";
import { graphOf, links } from "./helpers";

const linksOf = async (files: Record<string, string>) => links(await graphOf(files));

test("follows Python values through types, lists, results and properties", async () => {
  expect(await linksOf({
    "a.py": `class Engine:
    def start(self): pass

class Car:
    @property
    def engine(self) -> "Engine":
        return Engine()

def garage() -> list[Car]:
    return []

def drive():
    for car in garage():
        car.engine.start()

def check(thing):
    if isinstance(thing, Engine):
        thing.start()
`,
  })).toEqual([
    "a.py:Car.engine -> a.py:Engine",
    "a.py:check -> a.py:Engine.start",
    "a.py:drive -> a.py:Car.engine",
    "a.py:drive -> a.py:Engine.start",
    "a.py:drive -> a.py:garage",
  ]);
});

test("reading a stored value doesn't count as running the property that it came from", async () => {
  expect(await linksOf({
    "a.py": `class Out:
    @property
    def null(self): return 1

class Env:
    def __init__(self, out: Out):
        self.target = out.null

def use(env: Env):
    print(env.target)
`,
  })).toEqual(["a.py:Env.__init__ -> a.py:Out.null"]);
});

test("links every function in a small table of functions, and none from a large one", async () => {
  const table = (n: number) => ({
    "a.py": `${Array.from({ length: n }, (_, i) => `def f${i}(): pass\n`).join("")}TABLE = {${Array.from({ length: n }, (_, i) => `"${i}": f${i}`).join(", ")}}\ndef run(key):\n    TABLE[key]()\n`,
  });
  const fromRun = (all: string[]) => all.filter((l) => l.startsWith("a.py:run "));
  expect(fromRun(await linksOf(table(3)))).toHaveLength(3);
  expect(fromRun(await linksOf(table(30)))).toEqual([]);
});

test("follows JavaScript values through comments with types, callbacks and spread objects", async () => {
  expect(await linksOf({
    "store.js": "export class Store {\n  save() {}\n}\n",
    "tools.js": "const checks = { email() {} };\nexport const z = { ...checks, name() {} };\n",
    "main.js": `import { Store } from "./store.js";
import { z } from "./tools.js";
/** @param {Store[]} stores */
function all(stores) {
  stores.forEach((store) => store.save());
  z.email();
}
`,
  })).toEqual(["main.js:all -> store.js:Store.save", "main.js:all -> tools.js:checks.email"]);
});

test("reads a list of exports with a comment in it", async () => {
  expect(await linksOf({
    "a.js": "function one() {}\nexport {\n  // the only one\n  one,\n};\n",
    "b.js": 'import { one } from "./a.js";\nfunction two() { one(); }\n',
  })).toEqual(["b.js:two -> a.js:one"]);
});

test("starts the tour at the command that the project installs", async () => {
  const files = {
    "pyproject.toml": '[project.scripts]\ntool = "tool.cli:entry"\n',
    "tool/cli.py": "from tool.work import work\ndef entry(): work()\n",
    "tool/work.py": "def work(): step()\ndef step(): pass\ndef other():\n    work()\n    step()\n    last()\ndef last(): pass\n",
  };
  const graph = await graphOf(files);
  expect(graph.commands).toEqual(["tool/cli.py#entry@2"]);
  const view = new ProjectView(graph, Object.entries(files).map(([path, text]) => ({ path, text })));
  expect(planTour(view)[0].id).toBe("tool/cli.py#entry@2");
});

test("says where code reaches out of the program", async () => {
  const graph = await graphOf({
    "a.py": "import requests\ndef get(url):\n    return requests.get(url)\ndef read(path):\n    with open(path) as f:\n        return f.read()\ndef plain(open):\n    open()\n",
  });
  const touches = (name: string) => [...graph.defs.values()].find((d) => d.name === name)!.touches?.map((t) => t.kind) ?? [];
  expect(touches("get")).toEqual(["network"]);
  expect(touches("read")).toContain("files");
  expect(touches("plain")).toEqual([]);
});

test("looks through every base class before deciding that a method comes from a library", async () => {
  expect(await linksOf({
    "a.py": "from typing import Protocol\nclass Mixin(Protocol): pass\nclass App:\n    def run(self): pass\nclass Proxy(Mixin, App): pass\ncurrent: Proxy = make()\ndef go(): current.run()\n",
  })).toContain("a.py:go -> a.py:App.run");
});
