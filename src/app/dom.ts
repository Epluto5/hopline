type Child = Node | string | null | false | undefined;

/** Create an element. Text is always set as text, so names from source code can't inject markup. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children.filter((c): c is Node | string => !!c || c === ""));
  return element;
}

export const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export const plural = (n: number, word: string) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
