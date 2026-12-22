import runtimeUrl from "web-tree-sitter/web-tree-sitter.wasm?url";
import javascriptUrl from "tree-sitter-javascript/tree-sitter-javascript.wasm?url";
import pythonUrl from "tree-sitter-python/tree-sitter-python.wasm?url";
import tsxUrl from "tree-sitter-typescript/tree-sitter-tsx.wasm?url";
import typescriptUrl from "tree-sitter-typescript/tree-sitter-typescript.wasm?url";
import { Analyzer } from "../core/analyze";
import type { LanguageId } from "../core/languages";
import { byId, plural } from "./dom";
import { canPickFolder, fromFileInput, loadRepo, parseRepo, pickFolder, type Project } from "./load";
import { CallMap } from "./map";
import { renderDetails, renderList, renderSummary } from "./panels";
import { ProjectView } from "./state";
import "./style.css";

const GRAMMARS: Record<LanguageId, string> = {
  javascript: javascriptUrl, python: pythonUrl, tsx: tsxUrl, typescript: typescriptUrl,
};
const analyzer = new Analyzer({ runtime: runtimeUrl, grammar: (language) => GRAMMARS[language] });

const search = byId<HTMLInputElement>("search");
const depth = byId<HTMLSelectElement>("depth");
const tests = byId<HTMLInputElement>("tests");
const status = byId("status");
const repoInput = byId<HTMLInputElement>("repo");

let view: ProjectView | null = null;
let selected: string | null = null;
let loading = 0;

const map = new CallMap(byId("canvas"), (id) => select(id));

function say(message: string, isError = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", isError);
}

function draw() {
  if (!view) return;
  const empty = byId("empty");
  empty.hidden = true;
  renderList(byId("list"), view, search.value.trim(), selected, select);
  byId("depth-label").hidden = !selected;
  byId("overview").ariaPressed = String(!selected);
  const legend = byId("legend");
  if (selected) {
    map.showFocus(view, selected, Number(depth.value));
    renderDetails(byId("details"), view, selected, select);
    legend.innerHTML = '<span class="in">Callers</span><span class="out">What it calls</span><span class="guess">Likely, by name</span>';
  } else {
    const { shown, total } = map.showOverview(view);
    renderSummary(byId("details"), view)(select);
    legend.textContent = `Arrows point to the file being called.${shown < total ? ` Showing the ${shown} most connected of ${total} files.` : ""}`;
    if (!shown) {
      legend.textContent = "";
      empty.textContent = total ? "No file here calls another. Pick one from the list." : view.graph.files.length ? "Only tests found. Turn on “Include tests” to see them." : "No Python, JavaScript or TypeScript files found here.";
      empty.hidden = false;
    }
  }
}

function select(id: string | null, remember = true) {
  if (!view || (id && !view.graph.defs.has(id))) return;
  selected = id;
  const def = id ? view.graph.defs.get(id)! : null;
  if (def && !view.shows(def)) tests.checked = view.includeTests = true;
  if (remember) history.pushState(null, "", id ? `#${encodeURIComponent(id)}` : location.pathname + location.search);
  draw();
  byId("list").querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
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
    if (turn !== loading) return;
    view = new ProjectView(graph, project.files);
    view.includeTests = tests.checked;
    const functions = [...graph.defs.values()].filter((d) => d.kind !== "module").length;
    byId("project").textContent = `${project.name} · ${plural(graph.files.length, "file")}, ${plural(functions, "function")}`;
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

/** The example is this app's own source code. */
async function example(): Promise<Project> {
  const sources = import.meta.glob<string>("../**/*.ts", { query: "?raw", import: "default", eager: true });
  const files = Object.entries(sources).map(([path, text]) => ({
    path: path.startsWith("./") ? path.replace("./", "app/") : path.replace("../", ""),
    text,
  }));
  return { name: "Example: Whocalls’ own code", files };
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
search.oninput = () => view && renderList(byId("list"), view, search.value.trim(), selected, select);
tests.onchange = () => {
  if (!view) return;
  view.includeTests = tests.checked;
  if (selected && !view.shows(view.graph.defs.get(selected)!)) selected = null;
  draw();
};
search.onkeydown = (event) => {
  if (event.key === "Enter") byId("list").querySelector<HTMLButtonElement>("button.row")?.click();
};
addEventListener("keydown", (event) => {
  if (event.key === "/" && !(event.target as HTMLElement).matches("input, select")) {
    event.preventDefault();
    search.focus();
  }
});
addEventListener("popstate", () => select(decodeURIComponent(location.hash.slice(1)) || null, false));

const repo = new URLSearchParams(location.search).get("repo");
if (repo) openRepo(repo, null);
else void open(example, null, location.hash ? undefined : "core/resolve.ts#buildGraph");
