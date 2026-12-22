export interface Token {
  text: string;
  kind: "" | "comment" | "string" | "keyword" | "number" | "name";
}

const KEYWORDS = {
  python: "and as assert async await break class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield None True False self cls",
  javascript: "abstract as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while yield",
};

const PATTERNS = {
  python: /(?<comment>#.*)|(?<string>[rbfuRBFU]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?))|(?<number>\b\d[\w.]*)|(?<name>[A-Za-z_]\w*)/g,
  javascript: /(?<comment>\/\/.*|\/\*[\s\S]*?(?:\*\/|$))|(?<string>`(?:\\.|[^`\\])*`?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)|(?<number>\b\d[\w.]*)|(?<name>[A-Za-z_$][\w$]*)/g,
};

const WORDS = {
  python: new Set(KEYWORDS.python.split(" ")),
  javascript: new Set(KEYWORDS.javascript.split(" ")),
};

/** Splits source code into colored pieces, line by line. It aims to look right, not to be a full parser. */
export function highlight(source: string, language: "python" | "javascript"): Token[][] {
  const lines: Token[][] = [[]];
  const push = (text: string, kind: Token["kind"]) => {
    text.split("\n").forEach((part, i) => {
      if (i) lines.push([]);
      if (part) lines[lines.length - 1].push({ text: part, kind });
    });
  };
  let last = 0;
  for (const match of source.matchAll(PATTERNS[language])) {
    push(source.slice(last, match.index), "");
    const kind = Object.keys(match.groups!).find((k) => match.groups![k] !== undefined) as Token["kind"];
    // `obj.type` is a property, not the keyword.
    const isKeyword = kind === "name" && WORDS[language].has(match[0]) && source[match.index - 1] !== ".";
    push(match[0], isKeyword ? "keyword" : kind);
    last = match.index + match[0].length;
  }
  push(source.slice(last), "");
  return lines;
}
