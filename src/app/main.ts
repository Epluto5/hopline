/** Starts the app: opens projects, keeps track of where you are, and tells the map and the panels what to show. */

import runtimeUrl from "web-tree-sitter/web-tree-sitter.wasm?url";
import javascriptUrl from "tree-sitter-javascript/tree-sitter-javascript.wasm?url";
import pythonUrl from "tree-sitter-python/tree-sitter-python.wasm?url";
import tsxUrl from "tree-sitter-typescript/tree-sitter-tsx.wasm?url";
import typescriptUrl from "tree-sitter-typescript/tree-sitter-typescript.wasm?url";
import { Analyzer } from "../core/analyze";
import { compare, matchVersions, readDiff } from "../core/diff";
import { languageFor, type LanguageId } from "../core/languages";
import { byId, h, plural } from "./dom";
import { example } from "./example";
import { titleOf } from "./explain";
import { findRoutes, planTour, type TourStop } from "./journeys";
import { keepFolder, keptFolder } from "./keep";
import { canPickFolder, droppedFolder, fromFileInput, loadChange, loadRepo, parseChange, parseRepo, pickFolder, type ChangeRef, type Project } from "./load";
import { CallMap, fontsReady } from "./map";
import { download, toPng } from "./picture";
import {
  folderSteps, moveThrough, renderChanges, renderDetails, renderFiles, renderImpact, renderResults, renderRoute, renderSummary, renderTour, renderTrail,
} from "./panels";
import { ProjectView, type Folder, type Mode, type ProjectChange } from "./state";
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
  mode: Mode;
}

/** The part of a place that an address can hold. */
interface Spot {
  trail: string[];
  mode: Mode;
}

interface OpenProject {
  view: ProjectView;
  name: string;
  source: Place["source"];
  /** For a pull request or a commit: the part of the address that says which. */
  ref: ChangeRef | null;
  tour: TourStop[];
}

const LEVEL_KEY = "hopline-level";
const STOP: Mode = { t: "stop" };
const CHANGES: Spot = { trail: [], mode: { t: "changes" } };
const EXAMPLE_START: Spot = { trail: ["app/load.ts#loadRepo"], mode: STOP };
const MAX_TRAIL = 8;

const search = byId<HTMLInputElement>("search");
const results = byId("results");
const depth = byId<HTMLFieldSetElement>("depth");
const grouping = byId<HTMLFieldSetElement>("grouping");
const tests = byId<HTMLInputElement>("tests");
const status = byId("status");
const repoInput = byId<HTMLInputElement>("repo");
const start = byId<HTMLDialogElement>("start");
const changeDialog = byId<HTMLDialogElement>("change");
const changeInput = byId<HTMLTextAreaElement>("change-input");

/** Every project opened since the page loaded, by its key in the browser history. */
const projects = new Map<string, OpenProject>();
let current = "";
let trail: string[] = [];
let mode: Mode = STOP;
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
/** Folders on the map have a path that ends in a slash. */
const map = new CallMap(byId("canvas"), (id) => (id.endsWith("/") ? show(null, { t: "folder", path: id }) : select(id)));

function say(message: string, isError = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", isError);
}

/** The folder to show when no function is chosen, or null to show files from all of them. */
function folderOnMap(view: ProjectView): Folder | null {
  if (mode.t === "files") return null;
  if (mode.t === "folder") return view.folder(mode.path) ?? null;
  return view.isLarge && view.tree().folders.length ? view.tree() : null;
}

const steps = () => Number(depth.querySelector<HTMLInputElement>("input:checked")!.value);

function draw() {
  const project = projects.get(current);
  if (!project) return;
  const { view, name, source } = project;
  const id = selected();
  const words = WORDS[level];
  const details = byId("details");
  const empty = byId("empty");
  const legend: string[] = [];
  const explainLines = ({ links }: { links: { certain: boolean; handoff?: boolean }[] }) => {
    legend.push(words.legendFocus);
    if (links.some((l) => !l.certain)) legend.push(words.legendLikely);
    if (links.some((l) => l.handoff)) legend.push(words.legendHandoff);
  };
  empty.hidden = true;
  depth.hidden = !id || !(mode.t === "stop" || mode.t === "tour");
  const isOverview = !id && mode.t !== "route" && mode.t !== "changes";
  byId("changes").ariaPressed = String(mode.t === "changes");
  grouping.hidden = !isOverview || !view.tree().folders.length;
  byId("overview").ariaPressed = String(isOverview);
  byId("route").ariaPressed = String(mode.t === "route");
  byId("tour").ariaPressed = String(mode.t === "tour");
  byId("tour").hidden = !project.tour.length;

  // The map goes first, because it decides which files get a color.
  if (mode.t === "route") {
    const { to, pick } = mode;
    const routes = id && to ? findRoutes(id, to, view) : [];
    if (routes.length) explainLines(map.showRoute(view, routes[pick] ?? routes[0], level));
    else if (id ?? to) explainLines(map.showFocus(view, (id ?? to)!, 1, level));
    else map.showFiles(view);
    const onlyBack = !!id && !!to && id !== to && !routes.length && findRoutes(to, id, view, 1).length > 0;
    renderRoute(details, view, { from: id, to, routes, pick: routes[pick] ? pick : 0, onlyBack }, level, select, show);
  } else if (mode.t === "changes") {
    const changed = [...view.changeOf.keys()].filter((id) => view.shows(view.graph.defs.get(id)!));
    const { shown, total } = map.showFiles(view, { changed });
    if (shown) legend.push(words.legendChanges);
    if (shown < total) legend.push(`Showing ${shown} of ${total} files.`);
    renderChanges(details, view, level, select, openChanges);
  } else if (id && mode.t === "impact") {
    const { shown, total } = map.showFiles(view, { changed: [id] });
    legend.push(words.legendImpact);
    if (shown < total) legend.push(`Showing ${shown} of ${total} files.`);
    renderImpact(details, view, id, level, select);
  } else if (id) {
    explainLines(map.showFocus(view, id, steps(), level));
    renderDetails(details, view, id, level, select, show);
    if (mode.t === "tour") renderTour(details, view, project.tour, mode.at, level, show, () => select(id));
  } else {
    const folder = folderOnMap(view);
    const isTop = !folder || folder === view.tree();
    const { shown, total } = map.showFiles(view, folder ? { folder, unit: level === "beginner" ? "piece" : "function" } : {});
    renderSummary(details, view, name, isTop ? null : folder, level, select, show, isTop && project.tour.length > 1);
    grouping.querySelector<HTMLInputElement>(`[value=${folder ? "folders" : "files"}]`)!.checked = true;
    if (shown) legend.push(folder ? words.legendFolders : words.legendFiles);
    if (shown && shown < total) legend.push(`Showing the ${shown} most connected of ${total}.`);
    if (!shown) {
      empty.replaceChildren(...(total ? ["No file here uses another. Pick one from the list."]
        : view.graph.files.length ? [`Only tests found. Turn on “${words.tests}” to see them.`]
        : [h("span", {}, "No code we can read here. Hopline reads Python, JavaScript and TypeScript."),
          h("button", { type: "button", className: "primary", onclick: openStart }, "Open another project")]));
      empty.hidden = false;
    }
  }
  byId("story").className = `story ${id && mode.t !== "route" ? view.lineOf(view.graph.defs.get(id)!.file) : "line-none"}${mode.t === "tour" ? " touring" : ""}`;
  byId("legend").textContent = legend.join(" ");
  const here = id ? view.graph.defs.get(id)!.file : mode.t === "folder" ? mode.path : null;
  renderFiles(byId("list"), view, id, here, level, select);
  renderTrail(byId("trail"), [
    { label: source === "example" ? `${name} (example project)` : name, go: () => select(null) },
    ...(mode.t === "folder" ? folderSteps(view, mode.path, show) : []),
    ...trail.map((stop) => ({ label: titleOf(view.graph.defs.get(stop)!, level), go: () => select(stop) })),
  ]);
}

function showResults(open: boolean) {
  const query = search.value.trim();
  const project = view();
  results.hidden = !open || !query || !project;
  search.ariaExpanded = String(!results.hidden);
  if (!results.hidden) renderResults(results, project!, query, level, select);
}

/** Ids are encoded, so `=` and `&` are free to mark the other modes. */
function address(): string {
  const { source, name, ref } = projects.get(current)!;
  const id = selected() ? encodeURIComponent(selected()!) : "";
  const hash = mode.t === "tour" ? `tour=${mode.at + 1}` : mode.t === "impact" ? `impact=${id}`
    : mode.t === "route" ? `route=${id}&${mode.to ? encodeURIComponent(mode.to) : ""}`
    : mode.t === "folder" ? `folder=${encodeURIComponent(mode.path)}` : mode.t === "files" ? "files=all" : mode.t === "changes" ? "changes=all" : id;
  return `${location.pathname}${source === "repo" ? `?repo=${name}${ref ? `&${ref.kind}=${ref.id}` : ""}` : ""}${hash ? `#${hash}` : ""}`;
}

/** Text from an address, which can be cut off or typed by hand. */
function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}

function readAddress(): Spot {
  const [, kind, rest] = location.hash.match(/^#(?:(tour|impact|route|folder|files|changes)=)?(.*)$/) ?? [];
  const [first = "", second = ""] = (rest ?? "").split("&").map(decode);
  if (kind === "folder") return { trail: [], mode: { t: "folder", path: first } };
  if (kind === "changes") return { trail: [], mode: { t: "changes" } };
  if (kind === "files") return { trail: [], mode: { t: "files" } };
  const trail = first && kind !== "tour" ? [first] : [];
  if (kind === "tour") return { trail, mode: { t: "tour", at: Math.max(0, Number(first) - 1 || 0) } };
  if (kind === "route") return { trail, mode: { t: "route", to: second || null, pick: 0 } };
  return { trail, mode: kind === "impact" ? { t: "impact" } : STOP };
}

/** Finds the functions of a spot in this project, and leaves out what isn't there. */
function locate({ view, tour }: OpenProject, spot: Spot): Spot {
  const trail = spot.trail.map((id) => findId(view, id)).filter((id) => id !== undefined);
  const { mode } = spot;
  if (mode.t === "tour") return tour[mode.at] ? { trail: [tour[mode.at].id], mode } : { trail, mode: STOP };
  if (mode.t === "route") return { trail, mode: { ...mode, to: (mode.to && findId(view, mode.to)) ?? null } };
  if (mode.t === "files" || (mode.t === "changes" && view.change)) return { trail: [], mode };
  if (mode.t === "folder") return { trail: [], mode: view.folder(mode.path) ? mode : STOP };
  return { trail, mode: trail.length ? mode : STOP };
}

/** Go to a spot in the current project. */
function visit(spot: Spot, remember: "push" | "replace" | "no") {
  const project = projects.get(current)!;
  ({ trail, mode } = locate(project, spot));
  const def = trail.length ? project.view.graph.defs.get(selected()!)! : null;
  if (def && !project.view.shows(def)) tests.checked = project.view.includeTests = true;
  if (remember !== "no") {
    const place: Place = { project: current, source: project.source, name: project.name, trail, mode };
    history[remember === "push" ? "pushState" : "replaceState"](place, "", address());
  }
  document.title = `${def ? `${def.name} · ` : ""}${project.name} · Hopline`;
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
  if (start.open) return;
  const missing = byId("details").querySelector<HTMLInputElement>(".picker .missing");
  if (missing && matchMedia("(hover: hover)").matches) missing.focus({ preventScroll: true });
  else if (usedKeyboard) byId("details").querySelector("h2")?.focus({ preventScroll: true });
}

const select = (id: string | null) => show(id, STOP);

function show(id: string | null, next: Mode) {
  if (!view()) return;
  say("");
  const seen = id ? trail.indexOf(id) : -1;
  // Going to a stop that is already on the trail goes back to it.
  visit({ trail: !id ? [] : seen >= 0 ? trail.slice(0, seen + 1) : [...trail, id].slice(-MAX_TRAIL), mode: next }, "push");
}

/** Resolves an id from an address, where line numbers may be left out. */
const findId = (project: ProjectView, wanted: string) =>
  [...project.graph.defs.keys()].find((id) => id === wanted || id.startsWith(`${wanted}@`));

async function open(source: Place["source"], load: () => Promise<Project | null>, wanted: Spot = { trail: [], mode: STOP }, remember: "push" | "replace" = "push", key?: string, ref: ChangeRef | null = null) {
  const turn = ++loading;
  try {
    const project = await load();
    if (!project || turn !== loading) return;
    say(`Reading ${plural(project.files.length, "file")}…`);
    const versions = project.change ? matchVersions(project.files, project.change.patches) : null;
    const files = versions?.files ?? project.files;
    const graph = await analyzer.analyze(files, (done, total) => {
      if (turn === loading) say(`Reading ${done} of ${total} files…`);
    });
    let change: ProjectChange | null = null;
    if (project.change && versions) {
      const { patches, ...about } = project.change;
      change = {
        ...about, changes: await compare(versions, (file) => analyzer.parse(file)), unknown: versions.unknown,
        otherFiles: patches.filter((p) => !languageFor(p.path)).length,
      };
    }
    await fontsReady();
    if (turn !== loading) return;
    current = key ?? `${performance.timeOrigin}-${turn}`;
    if (source === "folder" && !key) void keepFolder(current, project);
    const opened = new ProjectView(graph, files, change);
    opened.includeTests = tests.checked;
    projects.set(current, { view: opened, name: project.name, source, ref, tour: planTour(opened) });
    say(project.note ?? "");
    visit(wanted, remember);
  } catch (error) {
    if (turn === loading) say(error instanceof Error ? error.message : "Something went wrong while loading.", true);
  }
}

const openExample = (wanted = EXAMPLE_START, remember: "push" | "replace" = "push") =>
  open("example", async () => example, wanted, remember);
const openRepo = (repo: string, wanted?: Spot, remember: "push" | "replace" = "push") =>
  open("repo", () => loadRepo(repo, say), wanted, remember);
const openChange = (ref: ChangeRef, wanted: Spot = CHANGES, remember: "push" | "replace" = "push") =>
  open("repo", () => loadChange(ref, say), wanted, remember, undefined, ref);

/** Shows a change to the open project, or opens a pull request. Returns what is wrong with the input, if anything. */
function takeChange(input: string): string | null {
  const ref = parseChange(input);
  if (ref) {
    void openChange(ref);
    return null;
  }
  const patches = readDiff(input);
  if (!patches.length) return "That is neither a link to a pull request or a commit, nor a diff.";
  const project = projects.get(current);
  if (!project) return "Open the project that this diff belongs to first.";
  const { source: files } = project.view;
  const { before, added, deleted, unknown } = matchVersions(files, patches);
  if (!before.size && !added.length && !deleted.length) {
    return unknown.length ? `This diff doesn’t match the code in ${project.name}. Is it from another version?` : `None of the files in this diff are in ${project.name}.`;
  }
  const change = { title: "Your change", detail: `A diff of ${plural(patches.length, "file")}`, patches };
  void open("folder", async () => ({ name: project.name, files, change }), CHANGES);
  return null;
}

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
  for (const [id, text] of [["overview", words.allFiles], ["route", words.route], ["tour", words.tour], ["changes", words.changes]]) byId(id).querySelector("span")!.textContent = text;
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
for (const dialog of [start, changeDialog]) {
  dialog.querySelector<HTMLElement>(".close")!.onclick = () => dialog.close();
  dialog.onclick = (event) => {
    // The backdrop belongs to the dialog element itself.
    if (event.target === dialog) dialog.close();
  };
}
start.onclose = () => saveLevel();
byId("open-example").onclick = () => {
  start.close();
  const tour: Spot = { trail: [], mode: { t: "tour", at: 0 } };
  if (projects.get(current)?.source === "example") visit(tour, "push");
  else void openExample(tour);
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
  const ref = parseChange(repoInput.value);
  if (ref) {
    start.close();
    return void openChange(ref);
  }
  const repo = parseRepo(repoInput.value);
  byId("repo-error").textContent = repo ? "" : "Write it as owner/repo, or paste a github.com address.";
  if (!repo) return repoInput.focus();
  start.close();
  void openRepo(repo);
};
byId("overview").onclick = () => select(null);
byId("tour").onclick = () => show(null, { t: "tour", at: 0 });
byId("route").onclick = () => show(selected(), { t: "route", to: null, pick: 0 });
function openChanges() {
  byId("change-error").textContent = "";
  changeInput.value = "";
  changeDialog.showModal();
}
byId("changes").onclick = () => (view()?.change && mode.t !== "changes" ? show(null, CHANGES.mode) : openChanges());
const tryChange = (input: string) => {
  const problem = takeChange(input);
  byId("change-error").textContent = problem ?? "";
  if (problem) changeInput.focus();
  else changeDialog.close();
};
byId("change-form").onsubmit = (event) => {
  event.preventDefault();
  tryChange(changeInput.value);
};
byId("change-file").onclick = () => byId("change-file-input").click();
byId<HTMLInputElement>("change-file-input").onchange = async (event) => {
  const input = event.target as HTMLInputElement;
  const text = await input.files?.[0]?.text();
  input.value = "";
  if (text !== undefined) tryChange(text);
};
depth.onchange = draw;
grouping.onchange = () => show(null, grouping.querySelector<HTMLInputElement>(":checked")!.value === "files" ? { t: "files" } : { t: "folder", path: "" });
/** Names the picture after what is on the map, such as "flask, url for". */
const pictureTitle = () => [...byId("trail").querySelectorAll("button")].filter((_, i, all) => i === 0 || i === all.length - 1).map((b) => b.textContent!.replace(" (example project)", ""));
async function savePicture(how: "png" | "svg" | "copy") {
  byId("picture-menu").hidePopover();
  const [project, stop] = pictureTitle();
  const what = mode.t === "changes" ? view()!.change!.title : mode.t === "impact" ? `What a change to ${stop} affects` : mode.t === "route" ? "A route" : stop;
  try {
    const picture = map.picture([project, what].filter(Boolean).join(": "));
    if (!picture) return say("There is nothing on the map to save.", true);
    const name = `${[project, what].filter(Boolean).join(" ").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 80)}.${how}`;
    if (how === "svg") download(new Blob([(await picture).svg], { type: "image/svg+xml" }), name);
    else if (how === "png") download(await toPng(await picture), name);
    else {
      // Safari only allows copying when the promise is handed over right away.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": picture.then(toPng) })]);
      say("Copied. Paste it wherever you like.");
    }
  } catch {
    say(how === "copy" ? "This browser didn’t allow copying. Save the picture instead." : "The picture couldn’t be made.", true);
  }
}
for (const how of ["png", "svg", "copy"] as const) byId(`picture-${how}`).onclick = () => void savePicture(how);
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
  visit(stays ? { trail: visible, mode } : { trail: [], mode: STOP }, "replace");
};
search.parentElement!.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    showResults(false);
    search.blur();
  }
  moveThrough(event, search, results);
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
  if (event.key === "/" && !document.querySelector("dialog[open]") && !(event.target as HTMLElement).matches("textarea, input:not([type=radio], [type=checkbox])")) {
    event.preventDefault();
    search.focus();
  }
});

/** Drop a folder on the page to open it, or a diff to see it on the map. */
const isDrop = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");
addEventListener("dragover", (event) => {
  if (!isDrop(event)) return;
  event.preventDefault();
  document.body.classList.add("dropping");
});
addEventListener("dragleave", (event) => {
  // It also fires on the way from one part of the page to the next.
  if (!event.relatedTarget) document.body.classList.remove("dropping");
});
addEventListener("drop", async (event) => {
  if (!isDrop(event)) return;
  event.preventDefault();
  document.body.classList.remove("dropping");
  const [item] = event.dataTransfer!.items;
  // Both have to be asked for before anything else happens, or the browser takes them away.
  const entry = item.webkitGetAsEntry();
  const file = item.getAsFile();
  if (entry?.isDirectory) {
    start.close();
    return void open("folder", () => droppedFolder(entry, say));
  }
  const problem = file && /\.(diff|patch|txt)$/.test(file.name) ? takeChange(await file.text()) : "Drop a folder with code, or a diff file.";
  if (problem) say(problem, true);
  else {
    start.close();
    changeDialog.close();
  }
});

/** Opens the project that a history entry belongs to, if the browser can get to it again. */
async function restore(place: Place | null) {
  const wanted = place ?? readAddress();
  const query = new URLSearchParams(location.search);
  const repo = parseRepo(query.get("repo") ?? "");
  const ref = repo && parseChange(query.has("pull") ? `${repo}#${query.get("pull")}` : `${repo}@${query.get("commit")}`);
  if (ref) return openChange(ref, place || location.hash ? wanted : undefined, "replace");
  if (repo) return openRepo(repo, wanted, "replace");
  if (place?.source !== "folder") return openExample(place || location.hash ? wanted : undefined, "replace");
  const turn = ++loading;
  const kept = await keptFolder(place.project);
  if (turn !== loading) return;
  if (kept) return open("folder", async () => kept, place, "replace", place.project);
  await openExample(undefined, "replace");
  say(`Browsers can’t reopen a folder by themselves. Use “Open a project” to open ${place.name} again.`);
}

addEventListener("popstate", (event) => {
  const place = event.state as Place | null;
  say("");
  if (place && projects.has(place.project)) {
    loading++; // Drop anything that is still loading.
    current = place.project;
    projects.get(current)!.view.includeTests = tests.checked;
    visit(place, "no");
  } else if (!place && view()) {
    // The address was edited by hand.
    visit(readAddress(), "replace");
  } else void restore(place);
});

applyLevel();
const returning = savedLevel() || location.search || location.hash;
void restore(history.state as Place | null);
void keptFolder(); // Clears out an old copy.
if (!returning) openStart();
