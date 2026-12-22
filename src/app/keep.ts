import type { Project } from "./load";

/** How long a copy stays in the browser. */
const MAX_AGE = 24 * 60 * 60 * 1000;

interface Kept {
  key: string;
  time: number;
  project: Project;
}

function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("hopline", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("folder");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction("folder", mode);
      const request = action(transaction.objectStore("folder"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.addEventListener("complete", () => db.close());
    };
  });
}

/** Keeps the last opened folder in this browser, because a page can't read a folder again by itself after a reload. */
export async function keepFolder(key: string, project: Project): Promise<void> {
  try {
    await run("readwrite", (store) => store.put({ key, time: Date.now(), project } satisfies Kept, "last"));
  } catch {
    // Storage can be off or full. Then a reload asks for the folder again.
  }
}

/** The folder that was opened under this key, if it is still here. Old copies are deleted. */
export async function keptFolder(key?: string): Promise<Project | null> {
  try {
    const kept: Kept | undefined = await run("readonly", (store) => store.get("last"));
    if (kept && Date.now() - kept.time > MAX_AGE) {
      await run("readwrite", (store) => store.delete("last"));
      return null;
    }
    return kept && kept.key === key ? kept.project : null;
  } catch {
    return null;
  }
}
