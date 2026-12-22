import { expect, test } from "vitest";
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
