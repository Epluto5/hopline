import { expect, test } from "vitest";
import { affectedBy, findRoutes, planTour } from "../src/app/journeys";
import { overviewLayout, routeLayout } from "../src/app/layout";
import { ProjectView } from "../src/app/state";
import { graphOf } from "./helpers";

const measure = (text: string) => text.length * 8;

async function project(files: Record<string, string>) {
  const view = new ProjectView(await graphOf(files), Object.entries(files).map(([path, text]) => ({ path, text })));
  return { view, id: (name: string) => [...view.graph.defs.values()].find((d) => d.qualname === name)!.id };
}

const files = {
  "main.py": "from b import left, right, lonely\ndef main():\n    left()\n    right()\n",
  "b.py": "from c import store\ndef left(): store()\ndef right(): store()\ndef lonely(): pass\n",
  "c.py": "def store():\n    x = 1\n    y = 2\n    log(x)\ndef log(x): pass\n",
  "test_c.py": "from c import store\ndef test_store(): store()\n",
};

test("counts steps to everything a change affects, and lights up its files", async () => {
  const { view, id } = await project(files);
  expect([...affectedBy(id("log"), view)].map(([n, step]) => `${view.graph.defs.get(n)!.name} ${step}`)).toEqual([
    "store 1", "left 2", "right 2", "test_store 2", "main 3",
  ]);
  const { boxes } = overviewLayout(view, { limit: 20, width: 800, measure, changed: [id("left")]});
  expect(boxes.map((b) => `${b.title} ${b.light}`).sort()).toEqual(["b.py source", "c.py dim", "main.py · 1 lit"]);
});

test("finds every shortest route, and none against the direction of calls", async () => {
  const { view, id } = await project(files);
  const routes = findRoutes(id("main"), id("log"), view);
  expect(routes.map((r) => r.map((e) => view.graph.defs.get(e.to)!.name).join(" "))).toEqual(["left store log", "right store log"]);
  expect(findRoutes(id("log"), id("main"), view)).toEqual([]);
});

test("turns a long route back without overlap", async () => {
  const names = Array.from({ length: 9 }, (_, i) => `step_number_${i}`);
  const { view, id } = await project({ "a.py": names.map((n, i) => `def ${n}(): ${names[i + 1] ? `${names[i + 1]}()` : "pass"}\n`).join("") });
  const [route] = findRoutes(id(names[0]), id(names[8]), view);
  const { boxes } = routeLayout(view, route, { width: 700, measure, narrow: false, title: (d) => d.name });
  expect(boxes).toHaveLength(9);
  expect(new Set(boxes.map((b) => b.y)).size).toBeGreaterThan(1);
  expect(Math.max(...boxes.map((b) => b.x + b.w / 2)) - Math.min(...boxes.map((b) => b.x - b.w / 2))).toBeLessThan(900);
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) expect(a.y !== b.y || Math.abs(a.x - b.x) >= (a.w + b.w) / 2).toBe(true);
  }
});

test("starts the tour where the work starts, and leaves out tests and examples", async () => {
  const { view } = await project({ ...files, "examples/demo.py": "from main import main\ndef run():\n    main()\n    main()\n" });
  const tour = planTour(view);
  expect(tour.map((s) => view.graph.defs.get(s.id)!.name)).toEqual(["main", "left", "right", "store", "log"]);
  expect(tour[0]).toMatchObject({ why: "start", count: 4, files: 2 });
  expect(planTour((await project({ "a.py": "x = 1\n" })).view)).toEqual([]);
});

test("starts at the file that loads the rest, and visits a separate server too", async () => {
  const { view } = await project({
    "web/main.js": 'import { App } from "./App";\nrender(App());\n',
    "web/App.js": 'const Home = lazy(() => import("./Home"));\nexport function App() { menu(); return Home; }\nfunction menu() { item(); item(); }\nfunction item() {}\n',
    "web/Home.js": "export default function Home() { title(); }\nfunction title() {}\n",
    "server/index.js": 'const routes = require("./routes");\nroutes.listen();\n',
    "server/routes.js": 'const { save } = require("./db");\nrouter.post("/", () => { save(); });\n',
    "server/db.js": "exports.save = () => { check(); };\nfunction check() {}\n",
  });
  const starts = planTour(view).filter((s) => s.why !== "shared").map((s) => `${s.why}: ${s.id} ${s.count}`);
  expect(starts).toEqual(["start: web/main.js 5", "second start: server/index.js 2"]);
});
