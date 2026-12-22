import { expect, test } from "vitest";
import { graphOf, links } from "./helpers";

test("links calls within a file, including code above the definition", async () => {
  const g = await graphOf({ "a.py": "def main():\n    helper()\n    print('x')\n\ndef helper():\n    pass\n\nmain()\n" });
  expect(links(g)).toEqual(["a.py -> a.py:main", "a.py:main -> a.py:helper"]);
  expect(g.edges[0].lines).toEqual([2]);
});

test("follows every import style", async () => {
  const g = await graphOf({
    "src/pkg/__init__.py": "from .core import run\n",
    "src/pkg/core.py": "def run(): pass\ndef stop(): pass\n",
    "src/pkg/sub/__init__.py": "",
    "src/pkg/sub/deep.py": "from ..core import stop as halt\ndef go(): halt()\n",
    "tests/test_it.py": [
      "from pkg import run, core", "import pkg.core", "import pkg.sub.deep as d", "from pkg.core import *",
      "def a(): run()", "def b(): core.stop()", "def c(): pkg.core.run()", "def e(): d.go()", "def f(): stop()",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "src/pkg/sub/deep.py:go -> src/pkg/core.py:stop",
    "tests/test_it.py:a -> src/pkg/core.py:run",
    "tests/test_it.py:b -> src/pkg/core.py:stop",
    "tests/test_it.py:c -> src/pkg/core.py:run",
    "tests/test_it.py:e -> src/pkg/sub/deep.py:go",
    "tests/test_it.py:f -> src/pkg/core.py:stop",
  ]);
});

test("does not mistake the standard library for a project file of the same name", async () => {
  const g = await graphOf({
    "pkg/__init__.py": "",
    "pkg/json.py": "def dumps(x): pass\n",
    "pkg/a.py": "import json\ndef f(): json.dumps(1)\n",
  });
  expect(links(g)).toEqual([]);
});

test("finds methods through self, inheritance, super and known types", async () => {
  const g = await graphOf({
    "db.py": "class Base:\n    def connect(self): pass\nclass Db(Base):\n    def fetch(self):\n        self.connect()\n    def connect(self):\n        super().connect()\n",
    "app.py": [
      "from db import Db",
      "class App:",
      "    def __init__(self):",
      "        self.db = Db()",
      "    def run(self):",
      "        self.db.fetch()",
      "def by_variable():",
      "    d = Db()",
      "    d.fetch()",
      "def by_annotation(d: 'Db | None', e: Db):",
      "    e.connect()",
      "def inline(): Db().fetch()",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "app.py:App.__init__ -> db.py:Db",
    "app.py:App.run -> db.py:Db.fetch",
    "app.py:by_annotation -> db.py:Db.connect",
    "app.py:by_variable -> db.py:Db",
    "app.py:by_variable -> db.py:Db.fetch",
    "app.py:inline -> db.py:Db",
    "app.py:inline -> db.py:Db.fetch",
    "db.py:Db.connect -> db.py:Base.connect",
    "db.py:Db.fetch -> db.py:Db.connect",
  ]);
});

test("a parameter hides a function with the same name", async () => {
  const g = await graphOf({ "a.py": "def parse(): pass\ndef f(parse):\n    parse()\n" });
  expect(links(g)).toEqual([]);
  expect([...g.unplaced.values()]).toEqual([[{ name: "parse", line: 3 }]]);
});

test("marks a link as a guess when only the method name matches", async () => {
  const g = await graphOf({
    "a.py": "class Report:\n    def publish(self): pass\n    def get(self): pass\ndef f(x):\n    x.publish()\n    x.get()\n",
  });
  expect(links(g)).toEqual(["a.py:f -> a.py:Report.publish ?"]);
});

test("does not guess between several methods with the same name", async () => {
  const g = await graphOf({
    "a.py": "class A:\n    def publish(self): pass\nclass B:\n    def publish(self): pass\ndef f(x): x.publish()\n",
  });
  expect(links(g)).toEqual([]);
  expect([...g.unplaced.values()].flat()).toEqual([{ name: "x.publish", line: 5 }]);
});

test("handles decorators, nesting, classmethods and circular imports", async () => {
  const g = await graphOf({
    "a.py": "from b import two\nfrom b import ghost\ndef wrap(f): return f\n@wrap\ndef one():\n    def inner(): two()\n    inner()\n    ghost()\n",
    "b.py": "from a import one, ghost\ndef two(): one()\nclass C:\n    @classmethod\n    def make(cls): return cls()\n    @staticmethod\n    def s(x): C.make()\n",
  });
  expect(links(g)).toEqual([
    "a.py -> a.py:wrap",
    "a.py:one -> a.py:one.inner",
    "a.py:one.inner -> b.py:two",
    "b.py:C.make -> b.py:C",
    "b.py:C.s -> b.py:C.make",
    "b.py:two -> a.py:one",
  ]);
});

test("survives a syntax error and reports the file", async () => {
  const g = await graphOf({ "a.py": "def ok(): pass\nok()\ndef broken(:\n" });
  expect(g.filesWithErrors).toEqual(["a.py"]);
  expect(links(g)).toContain("a.py -> a.py:ok");
});

test("links functions that are handed over instead of called", async () => {
  const g = await graphOf({
    "a.py": [
      "def save(): pass", "def load(): pass", "class Box:", "    @property", "    def size(self): return 1", "    def grow(self): show(self.size)", "    def go(self): pass", "    def wire(self):", "        self.hook = save", "        later(self.go, key=load)",
      "def wrap(f):", "    def inner(): f()", "    return inner", "again = save", "def f(save_all, items): again(); run(items)",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "a.py:Box.grow -> a.py:Box.size", "a.py:Box.wire -> a.py:Box.go", "a.py:Box.wire -> a.py:load", "a.py:Box.wire -> a.py:save", "a.py:f -> a.py:save", "a.py:wrap -> a.py:wrap.inner",
  ]);
  expect(g.edges.filter((e) => !e.handoff)).toHaveLength(2);
});
