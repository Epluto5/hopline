import { expect, test } from "vitest";
import { isTestFile } from "../src/core/resolve";
import { graphOf, links } from "./helpers";

test("follows ES module imports, renames and re-exports", async () => {
  const g = await graphOf({
    "src/index.ts": 'export { load as fetchAll } from "./api.js";\nexport * from "./util";\n',
    "src/api.ts": "export function load() {}\nexport default function main() { load(); }\n",
    "src/util/index.ts": "export const clean = (x: string) => x;\n",
    "src/app.ts": [
      'import main, { load as get } from "./api";',
      'import * as lib from "./index";',
      'import { clean } from "@/util";',
      "export function run() { main(); get(); lib.fetchAll(); lib.clean(''); }",
      "export const other = () => clean('');",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "src/api.ts:main -> src/api.ts:load",
    "src/app.ts:other -> src/util/index.ts:clean",
    "src/app.ts:run -> src/api.ts:load",
    "src/app.ts:run -> src/api.ts:main",
    "src/app.ts:run -> src/util/index.ts:clean",
  ]);
});

test("follows CommonJS", async () => {
  const g = await graphOf({
    "a.js": "function one() {}\nfunction two() {}\nmodule.exports = { one, second: two, three() {} };\n",
    "b.js": "module.exports = function make() {};\n",
    "c.js": "exports.go = function () {};\n",
    "d.js": 'const a = require("./a");\nconst { second: s, three } = require("./a");\nconst make = require("./b");\nconst { go } = require("./c");\nfunction f() { a.one(); s(); three(); make(); go(); }\n',
  });
  expect(links(g)).toEqual([
    "d.js:f -> a.js:exports.three",
    "d.js:f -> a.js:one",
    "d.js:f -> a.js:two",
    "d.js:f -> b.js:make",
    "d.js:f -> c.js:go",
  ]);
});

test("resolves this, super, fields and typed constructor parameters", async () => {
  const g = await graphOf({
    "db.ts": "export class Base { open() {} }\nexport class Db extends Base {\n  constructor() { super(); }\n  query() { this.open(); [1].map(() => this.close()); }\n  close = () => { super.open(); };\n}\n",
    "app.ts": 'import { Db } from "./db";\nclass App {\n  private own = new Db();\n  constructor(private db: Db, other: Db) { this.o = other; }\n  run() { this.db.query(); this.own.close(); this.o.open(); }\n}\nfunction f(d: Db | null) { d!.query(); new Db().close(); }\n',
  });
  expect(links(g)).toEqual([
    "app.ts:App -> db.ts:Db",
    "app.ts:App.run -> db.ts:Base.open",
    "app.ts:App.run -> db.ts:Db.close",
    "app.ts:App.run -> db.ts:Db.query",
    "app.ts:f -> db.ts:Db",
    "app.ts:f -> db.ts:Db.close",
    "app.ts:f -> db.ts:Db.query",
    "db.ts:Db.close -> db.ts:Base.open",
    "db.ts:Db.constructor -> db.ts:Base",
    "db.ts:Db.query -> db.ts:Base.open",
    "db.ts:Db.query -> db.ts:Db.close",
  ]);
});

test("treats JSX components as calls and looks through memo", async () => {
  const g = await graphOf({
    "Row.tsx": "import { memo } from 'react';\nexport const Row = memo(({ n }: { n: number }) => <li>{n}</li>);\n",
    "List.tsx": "import { Row } from './Row';\nexport default function List() { return <ul>{[1].map((n) => <Row n={n} />)}</ul>; }\n",
  });
  expect(links(g)).toEqual(["List.tsx:List -> Row.tsx:Row"]);
});

test("handles object methods, prototypes and shadowing", async () => {
  const g = await graphOf({
    "a.js": [
      "const api = { load() {}, save: () => api.load() };",
      "function Old() {}",
      "Old.prototype.go = function () { this.stop(); };",
      "Old.prototype.stop = function () {};",
      "function f({ load }) { load(); api.save(); }",
      "function load() {}",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "a.js:Old.go -> a.js:Old.stop",
    "a.js:api.save -> a.js:api.load",
    "a.js:f -> a.js:api.save",
  ]);
});

test("follows functions attached to objects, chained exports and forwarded modules", async () => {
  const g = await graphOf({
    "index.js": 'module.exports = require("./lib/main");\n',
    "lib/main.js": 'var app = require("./app");\nexports = module.exports = create;\nfunction create() { app.use(); }\nexports.extra = function () {};\n',
    "lib/app.js": "var app = exports = module.exports = {};\napp.use = app.mount = function use() { app.set(); };\napp.set = function () {};\n",
    "test/a.js": 'var lib = require("..");\nfunction f() { lib(); lib.extra(); }\n',
  });
  expect(links(g)).toEqual([
    "lib/app.js:app.mount -> lib/app.js:app.set",
    "lib/main.js:create -> lib/app.js:app.mount",
    "test/a.js:f -> lib/main.js:create",
    "test/a.js:f -> lib/main.js:extra",
  ]);
});

test("does not link project code to look-alike helpers in tests", async () => {
  const g = await graphOf({
    "a.js": "function f(x) { x.publish(); }\n",
    "test/b.js": "class Fake { publish() {} }\nfunction g(x) { x.publish(); }\n",
  });
  expect(links(g)).toEqual(["test/b.js:g -> test/b.js:Fake.publish ?"]);
});

test("links functions that are handed over instead of called", async () => {
  const g = await graphOf({
    "a.tsx": [
      "function save() {}",
      "function load() {}",
      "function pick() {}",
      "class Box { go() {} wire() { on(this.go); later(this.go.bind(this)); } }",
      "function setup(button: any, name: string) { button.onclick = save; on('x', load, name); return pick; }",
      "function View() { return <a onClick={save}>{name}</a>; }",
      "function both() { on(save); save(); }",
      "function now() { save.call(null); }",
    ].join("\n"),
    "b.js": "function one() {}\nmodule.exports = { one };\n",
  });
  const shown = links(g);
  expect(shown).toEqual([
    "a.tsx:Box.wire -> a.tsx:Box.go", "a.tsx:View -> a.tsx:save", "a.tsx:both -> a.tsx:save", "a.tsx:now -> a.tsx:save",
    "a.tsx:setup -> a.tsx:load", "a.tsx:setup -> a.tsx:pick", "a.tsx:setup -> a.tsx:save",
  ]);
  const calls = g.edges.filter((e) => !e.handoff).map((e) => g.defs.get(e.from)!.name);
  expect(calls.sort()).toEqual(["both", "now"]);
});

test("follows other names for a function, and objects that list functions", async () => {
  const g = await graphOf({
    "a.js": "function save() {}\nfunction load() {}\nconst api = { load, put: save };\nconst store = api.put;\nfunction f() { api.load(); store(); }\n",
  });
  expect(g.edges.filter((e) => !e.handoff).map((e) => g.defs.get(e.to)!.name).sort()).toEqual(["load", "save"]);
});

test("follows tsconfig paths and packages in the same repository", async () => {
  const g = await graphOf({
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", /* note */ "paths": { "#ui/*": ["web/ui/*"], "http": ["web/http//x.ts"], }, }, }',
    "web/ui/box.ts": "export function box() {}\n",
    "packages/core/package.json": '{ "name": "@me/core", "exports": { ".": { "import": "./dist/index.mjs" }, "./*": "./dist/*.js" }, "imports": { "#in/*": "./src/inner/*.js" } }',
    "packages/core/src/index.ts": 'export { deep } from "#in/deep";\nexport function core() {}\n',
    "packages/core/src/inner/deep.ts": "export function deep() {}\n",
    "packages/core/src/extra.ts": "export function extra() {}\n",
    "packages/app/main.ts": [
      'import { box } from "#ui/box";',
      'import { core, deep } from "@me/core";',
      'import { extra } from "@me/core/extra";',
      'import { other } from "@me/core-other";',
      "function run() { box(); core(); deep(); extra(); other(); }",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "packages/app/main.ts:run -> packages/core/src/extra.ts:extra",
    "packages/app/main.ts:run -> packages/core/src/index.ts:core",
    "packages/app/main.ts:run -> packages/core/src/inner/deep.ts:deep",
    "packages/app/main.ts:run -> web/ui/box.ts:box",
  ]);
});

test("follows modules that are loaded inside the code", async () => {
  const g = await graphOf({
    "db.js": "exports.save = () => {};\nexports.load = () => {};\nmodule.exports.close = () => {};\n",
    "page.js": "export default function Page() {}\nexport function Extra() {}\n",
    "app.js": [
      'function a() { require("./db").save(); }',
      'function b() { const { load: get } = require("./db"); get(); }',
      "let db;",
      'function c() { db = db || require("./db"); }',
      'function d() { db ??= require("./db"); db.close(); }',
      'async function e() { (await import("./db")).save(); }',
      'const f = () => import("./db").then(({ load }) => load());',
      'const Page = lazy(() => import("./page"));',
      'const Extra = lazy(() => import("./page").then((m) => ({ default: m.Extra })));',
      'const save = require("./db").save;',
      "function g() { save(); }",
      'const lazyDb = () => require("./db");',
      "function h() { lazyDb().save(); const it = lazyDb(); it.close(); lazyDb().other().load(); }",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "app.js -> page.js:Extra",
    "app.js -> page.js:Page",
    "app.js:a -> db.js:save",
    "app.js:b -> db.js:load",
    "app.js:d -> db.js:close",
    "app.js:e -> db.js:save",
    "app.js:f -> db.js:load",
    "app.js:g -> db.js:save",
    "app.js:h -> app.js:lazyDb",
    "app.js:h -> db.js:close",
    "app.js:h -> db.js:save",
  ]);
  expect(g.imports.get("app.js")!.sort()).toEqual(["db.js", "page.js"]);
});

test("sees through wrappers around a function", async () => {
  const g = await graphOf({
    "a.js": [
      "const move = db.transaction((id) => { log(id); });",
      "function run() { move.immediate(1); later(); }",
      "const later = debounce(log, 100);",
      "async function read() { const rows = await db.transaction(async (tx) => { log(tx); }); rows(); }",
      "function log() {}",
    ].join("\n"),
  });
  expect(links(g)).toEqual(["a.js -> a.js:log", "a.js:move -> a.js:log", "a.js:read -> a.js:log", "a.js:run -> a.js:log", "a.js:run -> a.js:move"]);
});

test("guesses only when the object could be there", async () => {
  const g = await graphOf({
    "web/main.js": 'import { client } from "./client";\nfunction show(it) { it.refresh(); it.reload(); }\n',
    "web/client.js": "export const client = { refresh() {} };\n",
    "server.js": [
      'const express = require("express");',
      "const router = express.Router();",
      "router.refresh();",
      "express.Router().refresh();",
      '"text".refresh();',
      "function handle(it) { it.refresh(); }",
    ].join("\n"),
  });
  expect(links(g)).toEqual(["web/main.js:show -> web/client.js:client.refresh ?"]);
});

test("recognizes tests by their names", () => {
  for (const path of ["a/x.unit.js", "x.spec.ts", "e2e/login.js", "x-test.js", "test.js", "test-login.mjs", "tests/a.py"]) expect(isTestFile(path), path).toBe(true);
  for (const path of ["contest.js", "latest.ts", "unit.js", "testing.py", "attest/a.js"]) expect(isTestFile(path), path).toBe(false);
});

test("knows what a function makes and returns", async () => {
  const g = await graphOf({
    "store.js": [
      "module.exports = function makeStore() {",
      "  function load() { helpers.log(); }",
      "  if (x) { list.map((i) => { return i; }); }",
      "  return { load, save() { load(); }, inner: { wipe() {} } };",
      "};",
      "const helpers = { log() {} };",
      "module.exports.helpers = helpers;",
    ].join("\n"),
    "shape.js": "class Shape { area() {} }\nmodule.exports = Shape;\n",
    "app.js": [
      'const makeStore = require("./store");',
      'const Shape = require("./shape");',
      "class Square extends Shape { size() { this.area(); } }",
      "const store = makeStore();",
      "function a() { store.save(); store.inner.wipe(); }",
      "function b() { const { load: get } = makeStore(); get(); }",
      "function c() { new Shape().area(); }",
      "const greeter = (word) => (name) => print(word, name);",
      "const hello = greeter('hi');",
      "function d() { hello('you'); }",
      "function print() {}",
      "const wrapper = { size(it) { it.size(); } };",
    ].join("\n"),
  });
  expect(links(g)).toEqual([
    "app.js -> store.js:makeStore",
    "app.js -> app.js:greeter",
    "app.js:Square.size -> shape.js:Shape.area",
    "app.js:a -> store.js:makeStore.inner.wipe",
    "app.js:a -> store.js:makeStore.save",
    "app.js:b -> store.js:makeStore",
    "app.js:b -> store.js:makeStore.load",
    "app.js:c -> shape.js:Shape",
    "app.js:c -> shape.js:Shape.area",
    "app.js:d -> app.js:greeter",
    "app.js:greeter -> app.js:print",
    "app.js:wrapper.size -> app.js:Square.size ?",
    "store.js:makeStore -> store.js:makeStore.load",
    "store.js:makeStore.load -> store.js:helpers.log",
    "store.js:makeStore.save -> store.js:makeStore.load",
  ].sort());
});

test("reads interfaces without semicolons, where a member can start with <", async () => {
  const graph = await graphOf({
    "a.ts": "interface Box<in out T> { value: T }\ninterface Make {\n  (name: string): Box<string>\n\n  /** With options. */\n  <T>(name: string, value: T): Box<T>\n}\nfunction one() { two(); }\nfunction two() {}\n",
  });
  expect(graph.filesWithErrors).toEqual([]);
  expect(links(graph)).toEqual(["a.ts:one -> a.ts:two"]);
});
