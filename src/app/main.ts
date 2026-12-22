import runtimeUrl from "web-tree-sitter/web-tree-sitter.wasm?url";
import javascriptUrl from "tree-sitter-javascript/tree-sitter-javascript.wasm?url";
import pythonUrl from "tree-sitter-python/tree-sitter-python.wasm?url";
import tsxUrl from "tree-sitter-typescript/tree-sitter-tsx.wasm?url";
import typescriptUrl from "tree-sitter-typescript/tree-sitter-typescript.wasm?url";
import { Analyzer } from "../core/analyze";
import type { LanguageId } from "../core/languages";
import { byId, h, plural } from "./dom";
import { example } from "./example";
import { canPickFolder, fromFileInput, loadRepo, parseRepo, pickFolder, type Project } from "./load";
import { CallMap, fontsReady } from "./map";
import { renderDetails, renderFiles, renderResults, renderSummary, renderTrail } from "./panels";
import { ProjectView } from "./state";
import { LEVELS, WORDS, type Level } from "./words";
import "./fonts.css";
import "./style.css";

const GRAMMARS: Record<LanguageId, string> = {
  javascript: javascriptUrl, python: pythonUrl, tsx: tsxUrl, typescript: typescriptUrl,
};
const analyzer = new Analyzer({ runtime: runtimeUrl, grammar: (language) => GRAMMARS[language] });

/** Kept in the browser history, so that Back works across stops and across projects. */
interface Place {
  project: string;
  source: "example" | "folder" | "repo";
  name: string;
  trail: string[];
}

interface OpenProject {
  view: ProjectView;
  name: string;
  source: Place["source"];
}

const LEVEL_KEY = "whocalls-level";
const EXAMPLE_START = "app/load.ts#loadRepo";
const MAX_TRAIL = 8;

const search = byId<HTMLInputElement>("search");
const results = byId("results");
const depth = byId<HTMLFieldSetElement>("depth");
const tests = byId<HTMLInputElement>("tests");
const status = byId("status");
const repoInput = byId<HTMLInputElement>("repo");
const start = byId<HTMLDialogElement>("start");

/** Every project opened since the page loaded, by its key in the browser history. */
const projects = new Map<string, OpenProject>();
let current = "";
let trail: string[] = [];
let loading = 0;
let usedKeyboard = false;

const savedLevel = () => {
  try {
    return LEVELS.find((l) => l.id === localStorage.getItem(LEVEL_KEY))?.id;
  } catch {
    return undefined; // Storage can be turned off.
  }
};
let level: Level = savedLevel() ?? "beginner";

const view = () => projects.get(current)?.view ?? null;
const selected = () => trail[trail.length - 1] ?? null;
const map = new CallMap(byId("canvas"), (id) => select(id));

function say(message: string, isError = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", isError);
}

const steps = () => Number(depth.querySelector<HTMLInputElement>("input:checked")!.value);

function draw() {
  const project = projects.get(current);
  if (!project) return;
  const { view, name, source } = project;
  const id = selected();
  const words = WORDS[level];
  const empty = byId("empty");
  let legend = id ? words.legendFocus : words.legendFiles;
  empty.hidden = true;
  depth.hidden = !id;
  byId("overview").ariaPressed = String(!id);
  // The map goes first, because it decides which files get a color.
  if (id) {
    map.showFocus(view, id, steps(), level);
    renderDetails(byId("details"), view, id, level, select);
  } else {
    const { shown, total } = map.showOverview(view);
    renderSummary(byId("details"), view, name, level, select);
    if (shown < total) legend += ` Showing the ${shown} most connected of ${total}.`;
    if (!shown) {
      legend = "";
      empty.replaceChildren(...(total ? ["No file here uses another. Pick one from the list."]
        : view.graph.files.length ? [`Only tests found. Turn on “${words.tests}” to see them.`]
        : [h("span", {}, "No code we can read here. Whocalls reads Python, JavaScript and TypeScript."),
          h("button", { type: "button", className: "primary", onclick: openStart }, "Open another project")]));
      empty.hidden = false;
    }
  }
  byId("legend").textContent = legend;
  renderFiles(byId("list"), view, id, level, select);
  renderTrail(byId("trail"), view, source === "example" ? `${name} (example project)` : name, trail, level, select);
}

function showResults(open: boolean) {
  const query = search.value.trim();
  const project = view();
  results.hidden = !open || !query || !project;
  search.ariaExpanded = String(!results.hidden);
  if (!results.hidden) renderResults(results, project!, query, level, select);
}

function address(): string {
  const { source, name } = projects.get(current)!;
  const id = selected();
  return `${location.pathname}${source === "repo" ? `?repo=${name}` : ""}${id ? `#${encodeURIComponent(id)}` : ""}`;
}

/** Show a trail of stops in the current project. */
function visit(next: string[], remember: "push" | "replace" | "no") {
  const project = projects.get(current)!;
  trail = next.filter((id) => project.view.graph.defs.has(id));
  const def = trail.length ? project.view.graph.defs.get(selected()!)! : null;
  if (def && !project.view.shows(def)) tests.checked = project.view.includeTests = true;
  if (remember !== "no") {
    const place: Place = { project: current, source: project.source, name: project.name, trail };
    history[remember === "push" ? "pushState" : "replaceState"](place, "", address());
  }
  document.title = `${def ? `${def.name} · ` : ""}${project.name} · Whocalls`;
  search.value = "";
  showResults(false);
  draw();
  // Scroll only the list itself: on phones it is part of the page, which should start at the map.
  const list = byId("list");
  const item = list.querySelector<HTMLElement>("[aria-current=true]");
  if (!item) list.scrollTop = 0;
  else if (list.scrollHeight > list.clientHeight) {
    const offset = item.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset > list.clientHeight - 40) list.scrollTop += offset - list.clientHeight / 2;
  }
  scrollTo({ top: 0 });
  if (usedKeyboard && !start.open) byId("details").querySelector("h2")?.focus({ preventScroll: true });
}

function select(id: string | null) {
  if (!view()) return;
  say("");
  const seen = id ? trail.indexOf(id) : -1;
  // Going to a stop that is already on the trail goes back to it.
  visit(!id ? [] : seen >= 0 ? trail.slice(0, seen + 1) : [...trail, id].slice(-MAX_TRAIL), "push");
}

/** Resolves an id from an address, where line numbers may be left out. */
const findId = (project: ProjectView, wanted: string) =>
  [...project.graph.defs.keys()].find((id) => id === wanted || id.startsWith(`${wanted}@`));

async function open(source: Place["source"], load: () => Promise<Project | null>, wanted: string[] = [], remember: "push" | "replace" = "push") {
  const turn = ++loading;
  try {
    const project = await load();
    if (!project || turn !== loading) return;
    say(`Reading ${plural(project.files.length, "file")}…`);
    const graph = await analyzer.analyze(project.files, (done, total) => {
      if (turn === loading) say(`Reading ${done} of ${total} files…`);
    });
    await fontsReady();
    if (turn !== loading) return;
    current = `${performance.timeOrigin}-${turn}`;
    const opened = new ProjectView(graph, project.files);
    opened.includeTests = tests.checked;
    projects.set(current, { view: opened, name: project.name, source });
    say(project.note ?? "");
    visit(wanted.map((id) => findId(opened, id)).filter((id) => id !== undefined), remember);
  } catch (error) {
    if (turn === loading) say(error instanceof Error ? error.message : "Something went wrong while loading.", true);
  }
}

const openExample = (wanted = [EXAMPLE_START], remember: "push" | "replace" = "push") =>
  open("example", async () => example, wanted, remember);
const openRepo = (repo: string, wanted: string[] = [], remember: "push" | "replace" = "push") =>
  open("repo", () => loadRepo(repo, say), wanted, remember);

function saveLevel() {
  try {
    localStorage.setItem(LEVEL_KEY, level);
  } catch {
    // Without storage, the choice lasts until the page closes.
  }
}

function setLevel(next: Level) {
  level = next;
  saveLevel();
  applyLevel();
  draw();
}

function applyLevel() {
  const words = WORDS[level];
  search.placeholder = search.ariaLabel = words.search;
  byId("overview").textContent = words.allFiles;
  byId("tests-label").textContent = words.tests;
  byId("depth-label").textContent = words.depth;
  for (const input of document.querySelectorAll<HTMLInputElement>(".levels input, .level-cards input")) input.checked = input.value === level;
}

const levelInput = (group: string, value: Level) => h("input", { type: "radio", name: group, value, onchange: () => setLevel(value) });
byId("level").append(...LEVELS.map((l) => h("label", { title: l.hint }, levelInput("level", l.id), h("span", {}, l.name))));
byId("start-level").append(...LEVELS.map((l) =>
  h("label", {}, levelInput("start-level", l.id), h("span", {}, h("b", {}, l.name), h("small", {}, l.hint), h("q", {}, l.sample)))));

function openStart() {
  byId("repo-error").textContent = "";
  start.showModal();
}

byId("open").onclick = openStart;
byId("start-close").onclick = () => start.close();
start.onclick = (event) => {
  // The backdrop belongs to the dialog element itself.
  if (event.target === start) start.close();
};
start.onclose = () => saveLevel();
byId("open-example").onclick = () => {
  start.close();
  if (projects.get(current)?.source !== "example") void openExample();
};
byId("open-folder").onclick = () => {
  if (!canPickFolder()) return byId("folder-input").click();
  start.close();
  void open("folder", () => pickFolder(say));
};
byId<HTMLInputElement>("folder-input").onchange = (event) => {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) {
    const reading = fromFileInput(input.files);
    start.close();
    void open("folder", () => reading);
  }
  input.value = "";
};
byId("repo-form").onsubmit = (event) => {
  event.preventDefault();
  const repo = parseRepo(repoInput.value);
  byId("repo-error").textContent = repo ? "" : "Write it as owner/repo, or paste a github.com address.";
  if (!repo) return repoInput.focus();
  start.close();
  void openRepo(repo);
};
byId("overview").onclick = () => select(null);
depth.onchange = draw;
byId("zoom-in").onclick = () => map.zoomBy(1.35);
byId("zoom-out").onclick = () => map.zoomBy(1 / 1.35);
byId("zoom-fit").onclick = () => map.fit();
search.oninput = () => showResults(true);
search.onfocus = () => showResults(true);
tests.onchange = () => {
  const project = view();
  if (!project) return;
  project.includeTests = tests.checked;
  const visible = trail.filter((id) => project.shows(project.graph.defs.get(id)!));
  const stays = visible.includes(selected()!);
  visit(stays ? visible : [], "replace");
};
/** Arrow keys move through the results, starting from the search box. */
byId("search").parentElement!.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    showResults(false);
    search.blur();
  }
  const items = [...results.querySelectorAll<HTMLButtonElement>("button")];
  if (event.key === "Enter" && event.target === search) items[0]?.click();
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const next = items.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowDown" ? 1 : -1);
  (next < 0 ? search : items[next])?.focus();
});
search.parentElement!.addEventListener("focusout", (event) => {
  if (event.relatedTarget && !search.parentElement!.contains(event.relatedTarget as Node)) showResults(false);
});
addEventListener("pointerdown", (event) => {
  usedKeyboard = false;
  if (!search.parentElement!.contains(event.target as Node)) showResults(false);
});
addEventListener("keydown", () => (usedKeyboard = true), { capture: true });
addEventListener("keydown", (event) => {
  if (event.key === "/" && !start.open && !(event.target as HTMLElement).matches("input:not([type=radio], [type=checkbox])")) {
    event.preventDefault();
    search.focus();
  }
});

/** Opens the project that a history entry belongs to, if the browser can get to it again. */
function restore(place: Place | null) {
  const hash = decodeURIComponent(location.hash.slice(1));
  const wanted = place?.trail.length ? place.trail : hash ? [hash] : [];
  const repo = parseRepo(new URLSearchParams(location.search).get("repo") ?? "");
  if (repo) return openRepo(repo, wanted, "replace");
  if (place?.source !== "folder") return openExample(place || hash ? wanted : undefined, "replace");
  return openExample(undefined, "replace").then(() =>
    say(`Browsers can’t reopen a folder by themselves. Use “Open project” to open ${place.name} again.`));
}

addEventListener("popstate", (event) => {
  const place = event.state as Place | null;
  say("");
  if (place && projects.has(place.project)) {
    loading++; // Drop anything that is still loading.
    current = place.project;
    projects.get(current)!.view.includeTests = tests.checked;
    visit(place.trail, "no");
  } else if (!place && view()) {
    // The address was edited by hand.
    const id = findId(view()!, decodeURIComponent(location.hash.slice(1)));
    visit(id ? [id] : [], "replace");
  } else void restore(place);
});

applyLevel();
const returning = savedLevel() || location.search || location.hash;
void restore(history.state as Place | null);
if (!returning) openStart();
