import type { SourceFile } from "../core/analyze";
import { readHunks, type FilePatch } from "../core/diff";
import { isConfigFile, isIgnoredDir, languageFor, MAX_FILE_BYTES } from "../core/languages";
import { plural } from "./dom";

/** A change to show on the map: a pull request, a commit or a diff. */
export interface ChangeSet {
  title: string;
  /** Who made it, and where. */
  detail: string;
  url?: string;
  patches: FilePatch[];
}

export interface Project {
  name: string;
  files: SourceFile[];
  /** Anything left out that the user should know about. */
  note?: string;
  change?: ChangeSet;
}

type Progress = (message: string) => void;

const MAX_FILES = 5000;
const MAX_REPO_FILES = 1500;

/** Code, and the settings that tell where imports lead. */
const isWanted = (path: string) => !!languageFor(path) || isConfigFile(path);

function describeSkipped(tooMany: number, tooBig: number): string | undefined {
  const parts = [];
  if (tooMany > 0) parts.push(`${plural(tooMany, "file")} over the limit`);
  if (tooBig > 0) parts.push(`${plural(tooBig, "file")} larger than 1 MB`);
  return parts.length ? `Left out ${parts.join(" and ")}.` : undefined;
}

async function readFiles(name: string, entries: { path: string; file: File }[]): Promise<Project> {
  const small = entries.filter((e) => e.file.size <= MAX_FILE_BYTES);
  const kept = small.slice(0, MAX_FILES);
  const files = await Promise.all(kept.map(async ({ path, file }) => ({ path, text: await file.text() })));
  return { name, files, note: describeSkipped(small.length - kept.length, entries.length - small.length) };
}

interface DirectoryHandle {
  kind: "directory";
  name: string;
  values(): AsyncIterable<DirectoryHandle | { kind: "file"; name: string; getFile(): Promise<File> }>;
}

type PickerWindow = Window & { showDirectoryPicker?: () => Promise<DirectoryHandle> };

export const canPickFolder = () => !!(window as PickerWindow).showDirectoryPicker;

/** Returns null when the user cancels. */
export async function pickFolder(progress: Progress): Promise<Project | null> {
  let root: DirectoryHandle;
  try {
    root = await (window as PickerWindow).showDirectoryPicker!();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
  const entries: { path: string; file: File }[] = [];
  async function walk(dir: DirectoryHandle, prefix: string) {
    for await (const entry of dir.values()) {
      if (entry.kind === "directory") {
        if (!isIgnoredDir(entry.name)) await walk(entry, `${prefix}${entry.name}/`);
      } else if (isWanted(prefix + entry.name)) {
        entries.push({ path: prefix + entry.name, file: await entry.getFile() });
        if (entries.length % 100 === 0) progress(`Found ${plural(entries.length, "file")}…`);
      }
    }
  }
  await walk(root, "");
  return readFiles(root.name, entries);
}

/** A folder that was dropped on the page. Null when it was something else. */
export async function droppedFolder(root: FileSystemEntry | null, progress: Progress): Promise<Project | null> {
  if (!root?.isDirectory) return null;
  const entries: { path: string; file: File }[] = [];
  async function walk(dir: FileSystemDirectoryEntry, prefix: string) {
    const reader = dir.createReader();
    // Each read gives up to 100 entries, until there are none left.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const entry of batch) {
        const path = prefix + entry.name;
        if (entry.isDirectory) {
          if (!isIgnoredDir(entry.name)) await walk(entry as FileSystemDirectoryEntry, `${path}/`);
        } else if (isWanted(path)) {
          entries.push({ path, file: await new Promise((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) });
          if (entries.length % 100 === 0) progress(`Found ${plural(entries.length, "file")}…`);
        }
      }
    }
  }
  await walk(root as FileSystemDirectoryEntry, "");
  return readFiles(root.name, entries);
}

/** For browsers without a folder picker: files from `<input webkitdirectory>`. */
export function fromFileInput(list: FileList): Promise<Project> {
  const all = [...list];
  const name = all[0]?.webkitRelativePath.split("/")[0] ?? "Folder";
  const entries = all
    .map((file) => ({ path: file.webkitRelativePath.split("/").slice(1).join("/"), file }))
    .filter((e) => isWanted(e.path));
  return readFiles(name, entries);
}

/** Which change of a repository to show: pull request 12, or a commit. */
export interface ChangeRef {
  repo: string;
  kind: "pull" | "commit";
  id: string;
}

/** GitHub has no owner or repository called `.` or `..`, and in an address those lead somewhere else. */
const isRepo = (name: string) => !name.split("/").some((part) => /^\.+$/.test(part));

/** Accepts the address of a pull request or a commit, `owner/repo#12`, or `owner/repo@1a2b3c4`. */
export function parseChange(input: string): ChangeRef | null {
  const text = input.trim();
  const [, repo, page, id] = text.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(pull|commit)\/(\w+)(?:[/?#.].*)?$/)
    ?? text.match(/^([\w.-]+\/[\w.-]+)([#@])(\w+)$/) ?? [];
  if (!repo || !isRepo(repo)) return null;
  const kind = page === "pull" || page === "#" ? "pull" : "commit";
  return (kind === "pull" ? /^\d+$/ : /^[0-9a-f]{7,40}$/i).test(id) ? { repo, kind, id } : null;
}

/** Accepts `owner/repo` or a github.com address. */
export function parseRepo(input: string): string | null {
  const match = input.trim().match(/^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/);
  const repo = match ? `${match[1]}/${match[2]}` : null;
  return repo && isRepo(repo) ? repo : null;
}

async function githubJson<T>(path: string, missing = "GitHub has no public repository with that name."): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${path}`);
  if (response.status === 404 || response.status === 422) throw new Error(missing);
  if (response.status === 403 || response.status === 429) {
    throw new Error("GitHub limits how many repositories you can load per hour. Try again later, or open a folder.");
  }
  if (!response.ok) throw new Error(`GitHub answered with an error (${response.status}).`);
  return response.json() as Promise<T>;
}

/** Downloads the code of a public GitHub repository, so it can be drawn on the map. */
export async function loadRepo(repo: string, progress: Progress): Promise<Project> {
  progress(`Looking up ${repo}…`);
  const { default_branch: branch } = await githubJson<{ default_branch: string }>(repo);
  return download(repo, branch, progress);
}

interface GithubFile {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
}

const fromGithub = ({ filename: path, previous_filename: from, status, patch }: GithubFile): FilePatch => ({
  path, ...(from && status === "renamed" && { from }), how: status === "added" || status === "copied" ? "added" : status === "removed" ? "deleted" : "edited",
  hunks: readHunks((patch ?? "").split("\n")),
  // GitHub leaves out the patch of a very large file, and of one that was only renamed.
  ...(patch === undefined && status === "modified" && { isPartial: true }),
});

const MAX_PAGES = 10;

/** Downloads a repository as it is after a pull request or a commit, along with what that changes. */
export async function loadChange({ repo, kind, id }: ChangeRef, progress: Progress): Promise<Project> {
  progress(`Looking up ${kind === "pull" ? `pull request ${id}` : `commit ${id.slice(0, 7)}`} of ${repo}…`);
  const url = `https://github.com/${repo}/${kind}/${id}`;
  const missing = `GitHub has no ${kind === "pull" ? "pull request" : "commit"} like that in a public repository.`;
  if (kind === "commit") {
    const { sha, commit, files } = await githubJson<{ sha: string; commit: { message: string; author: { name: string } }; files: GithubFile[] }>(
      `${repo}/commits/${id}`, missing);
    const change = { title: commit.message.split("\n")[0], detail: `Commit ${sha.slice(0, 7)} by ${commit.author.name}`, url, patches: files.map(fromGithub) };
    return { ...await download(repo, sha, progress), change };
  }
  const { title, user, head, changed_files: total } = await githubJson<{ title: string; user: { login: string } | null; head: { sha: string }; changed_files: number }>(
    `${repo}/pulls/${id}`, missing);
  const pages = Math.min(MAX_PAGES, Math.ceil(total / 100));
  const files = (await Promise.all(Array.from({ length: pages }, (_, i) => githubJson<GithubFile[]>(`${repo}/pulls/${id}/files?per_page=100&page=${i + 1}`)))).flat();
  const project = await download(repo, head.sha, progress);
  const cut = total > files.length ? `Showing ${files.length} of the ${total} files that it changes.` : "";
  return {
    ...project, note: [project.note, cut].filter(Boolean).join(" ") || undefined,
    change: { title, detail: `Pull request ${id}${user ? ` by ${user.login}` : ""}`, url, patches: files.map(fromGithub) },
  };
}

/** `ref` is a branch or a commit. */
async function download(repo: string, ref: string, progress: Progress): Promise<Project> {
  const { tree, truncated } = await githubJson<{
    tree: { path: string; type: string; size?: number }[];
    truncated: boolean;
  }>(`${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);

  const code = tree.filter((e) => e.type === "blob" && isWanted(e.path));
  const small = code.filter((e) => (e.size ?? 0) <= MAX_FILE_BYTES);
  const kept = small.slice(0, MAX_REPO_FILES);
  const files: SourceFile[] = [];
  let failed = 0;
  let next = 0;
  async function worker() {
    while (next < kept.length) {
      const { path } = kept[next++];
      const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
      const response = await fetch(url).catch(() => null);
      if (response?.ok) files.push({ path, text: await response.text() });
      else failed++;
      progress(`Downloading ${repo}: ${files.length} of ${kept.length} files`);
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker));
  const notes = [
    describeSkipped(small.length - kept.length, code.length - small.length),
    truncated && "GitHub returned only part of this very large repository.",
    failed > 0 && `${plural(failed, "file")} failed to download.`,
  ].filter(Boolean);
  return { name: repo, files, note: notes.join(" ") || undefined };
}
