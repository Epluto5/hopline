import runtimeUrl from "web-tree-sitter/web-tree-sitter.wasm?url";
import javascriptUrl from "tree-sitter-javascript/tree-sitter-javascript.wasm?url";
import pythonUrl from "tree-sitter-python/tree-sitter-python.wasm?url";
import tsxUrl from "tree-sitter-typescript/tree-sitter-tsx.wasm?url";
import typescriptUrl from "tree-sitter-typescript/tree-sitter-typescript.wasm?url";
import { Analyzer } from "../core/analyze";
import type { LanguageId } from "../core/languages";
import { byId, plural } from "./dom";
import { example } from "./example";
import { canPickFolder, fromFileInput, loadRepo, parseRepo, pickFolder, type Project } from "./load";
import { CallMap, fontsReady } from "./map";
import { renderDetails, renderFiles, renderResults, renderSummary } from "./panels";
import { ProjectView } from "./state";
import "./fonts.css";
import "./style.css";

const GRAMMARS: Record<LanguageId, string> = {
  javascript: javascriptUrl, python: pythonUrl, tsx: tsxUrl, typescript: typescriptUrl,
};
const analyzer = new Analyzer({ runtime: runtimeUrl, grammar: (language) => GRAMMARS[language] });

const search = byId<HTMLInputElement>("search");
const results = byId("results");
const depth = byId<HTMLFieldSetElement>("depth");
const tests = byId<HTMLInputElement>("tests");
const status = byId("status");
const repoInput = byId<HTMLInputElement>("repo");

let view: ProjectView | null = null;
let projectName = "";
let selected: string | null = null;
let loading = 0;

const map = new CallMap(byId("canvas"), (id) => select(id));

function say(message: string, isError = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", isError);
}

const steps = () => Number(depth.querySelector<HTMLInputElement>("input:checked")!.value);

function draw() {
  if (!view) return;
  const empty = byId("empty");
  const legend = byId("legend");
  empty.hidden = true;
  renderFiles(byId("list"), view, selected, select);
  depth.hidden = !selected;
  byId("overview").ariaPressed = String(!selected);
  if (selected) {
    map.showFocus(view, selected, steps());
    renderDetails(byId("details"), view, selected, select);
    legend.textContent = "Calls run left to right. Dashed lines are likely, not certain.";
    return;
  }
  const { shown, total } = map.showOverview(view);
  renderSummary(byId("details"), view, projectName, select);
  legend.textContent = shown ? `Calls run downward.${shown < total ? ` Showing the ${shown} most connected of ${total} files.` : ""}` : "";
  if (!shown) {
    empty.textContent = total ? "No file here calls another. Pick one from the list."
      : view.graph.files.length ? "Only tests found. Turn on “Tests” to see them."
      : "No Python, JavaScript or TypeScript files found here.";
    empty.hidden = false;
  }
}

function showResults(open: boolean) {
  const query = search.value.trim();
  results.hidden = !open || !query || !view;
  search.ariaExpanded = String(!results.hidden);
  if (!results.hidden) renderResults(results, view!, query, select);
}

function select(id: string | null, remember = true) {
  if (!view || (id && !view.graph.defs.has(id))) return;
  selected = id;
  search.value = "";
  showResults(false);
  const def = id ? view.graph.defs.get(id)! : null;
  if (def && !view.shows(def)) tests.checked = view.includeTests = true;
  if (remember) history.pushState(null, "", id ? `#${encodeURIComponent(id)}` : location.pathname + location.search);
  draw();
  // Scroll only the list itself: on phones it is part of the page, which should start at the map.
  const list = byId("list");
  const current = list.querySelector<HTMLElement>("[aria-current=true]");
  if (current && list.scrollHeight > list.clientHeight) {
    const offset = current.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset > list.clientHeight - 40) list.scrollTop += offset - list.clientHeight / 2;
  }
  scrollTo({ top: 0 });
}

/** `search` replaces the address query, so a loaded GitHub repository can be shared as a link. */
async function open(load: () => Promise<Project | null>, address: string | null, start?: string) {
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
    view = new ProjectView(graph, project.files);
    view.includeTests = tests.checked;
    projectName = project.name;
    document.title = `${project.name} · Whocalls`;
    if (address !== null) history.pushState(null, "", location.pathname + address);
    search.value = "";
    repoInput.value = parseRepo(project.name) ?? "";
    say(project.note ?? "");
    const wanted = start ?? decodeURIComponent(location.hash.slice(1));
    select([...graph.defs.keys()].find((id) => id === wanted || id.startsWith(`${wanted}@`)) ?? null, false);
  } catch (error) {
    if (turn === loading) say(error instanceof Error ? error.message : "Something went wrong while loading.", true);
  }
}

function openRepo(input: string, address: string | null) {
  const repo = parseRepo(input);
  if (!repo) return say("Write the repository as owner/repo, for example pallets/flask.", true);
  repoInput.value = repo;
  void open(() => loadRepo(repo, say), address === null ? null : `?repo=${repo}`);
}

byId("open-folder").onclick = () => {
  if (canPickFolder()) void open(() => pickFolder(say), "");
  else byId("folder-input").click();
};
byId<HTMLInputElement>("folder-input").onchange = (event) => {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) {
    const reading = fromFileInput(input.files);
    void open(() => reading, "");
  }
  input.value = "";
};
byId("repo-form").onsubmit = (event) => {
  event.preventDefault();
  openRepo(repoInput.value, "");
};
byId("overview").onclick = () => select(null);
depth.onchange = draw;
byId("zoom-in").onclick = () => map.zoomBy(1.35);
byId("zoom-out").onclick = () => map.zoomBy(1 / 1.35);
byId("zoom-fit").onclick = () => map.fit();
search.oninput = () => showResults(true);
search.onfocus = () => showResults(true);
tests.onchange = () => {
  if (!view) return;
  view.includeTests = tests.checked;
  if (selected && !view.shows(view.graph.defs.get(selected)!)) selected = null;
  draw();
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
addEventListener("pointerdown", (event) => {
  if (!search.parentElement!.contains(event.target as Node)) showResults(false);
});
addEventListener("keydown", (event) => {
  if (event.key === "/" && !(event.target as HTMLElement).matches("input:not([type=radio], [type=checkbox])")) {
    event.preventDefault();
    search.focus();
  }
});
addEventListener("popstate", () => select(decodeURIComponent(location.hash.slice(1)) || null, false));

const repo = new URLSearchParams(location.search).get("repo");
if (repo) openRepo(repo, null);
else void open(async () => example, null, location.hash ? undefined : "app/panels.ts#renderDetails");
