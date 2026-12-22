import type { Project } from "./load";

const sources = import.meta.glob<string>("../**/*.ts", { query: "?raw", import: "default", eager: true });

/** What the app shows first: its own source code. Vite leaves this file out of its own glob. */
export const example: Project = {
  name: "Whocalls",
  files: Object.entries(sources).map(([path, text]) => ({
    path: path.startsWith("./") ? path.replace("./", "app/") : path.replace("../", ""),
    text,
  })),
};
