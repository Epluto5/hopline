export type LanguageId = "python" | "javascript" | "typescript" | "tsx";

const BY_EXTENSION: Record<string, LanguageId> = {
  py: "python",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
};

export const MAX_FILE_BYTES = 1_000_000;

const IGNORED_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "vendor", "venv", "env",
  "__pycache__", "site-packages", "target",
]);

export function isIgnoredDir(name: string): boolean {
  return name.startsWith(".") || IGNORED_DIRS.has(name);
}

/** Files that say how imports find their targets, and which commands a project offers. */
export function isConfigFile(path: string): boolean {
  const parts = path.split("/");
  const name = parts.pop()!;
  return !parts.some(isIgnoredDir) && /^((package|[jt]sconfig(\.[\w-]+)*)\.json|pyproject\.toml|setup\.(cfg|py))$/.test(name);
}

/** The language to parse a path with, or null when the file should be skipped. */
export function languageFor(path: string): LanguageId | null {
  const parts = path.split("/");
  const name = parts.pop()!;
  if (parts.some(isIgnoredDir)) return null;
  if (/\.min\.\w+$|\.d\.[cm]?ts$/.test(name)) return null;
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension] : null;
}
