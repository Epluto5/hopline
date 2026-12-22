import type { SourceFile } from "../core/analyze";
import { isConfigFile, isIgnoredDir, languageFor, MAX_FILE_BYTES } from "../core/languages";
import { plural } from "./dom";

export interface Project {
  name: string;
  files: SourceFile[];
  /** Anything left out that the user should know about. */
  note?: string;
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

/** For browsers without a folder picker: files from `<input webkitdirectory>`. */
export function fromFileInput(list: FileList): Promise<Project> {
  const all = [...list];
  const name = all[0]?.webkitRelativePath.split("/")[0] ?? "Folder";
  const entries = all
    .map((file) => ({ path: file.webkitRelativePath.split("/").slice(1).join("/"), file }))
    .filter((e) => isWanted(e.path));
  return readFiles(name, entries);
}

/** Accepts `owner/repo` or a github.com address. */
export function parseRepo(input: string): string | null {
  const match = input.trim().match(/^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

async function githubJson<T>(path: string): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${path}`);
  if (response.status === 404) throw new Error("GitHub has no public repository with that name.");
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
  const { tree, truncated } = await githubJson<{
    tree: { path: string; type: string; size?: number }[];
    truncated: boolean;
  }>(`${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);

  const code = tree.filter((e) => e.type === "blob" && isWanted(e.path));
  const small = code.filter((e) => (e.size ?? 0) <= MAX_FILE_BYTES);
  const kept = small.slice(0, MAX_REPO_FILES);
  const files: SourceFile[] = [];
  let failed = 0;
  let next = 0;
  async function worker() {
    while (next < kept.length) {
      const { path } = kept[next++];
      const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${path.split("/").map(encodeURIComponent).join("/")}`;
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
