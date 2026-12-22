export type Level = "beginner" | "intermediate" | "pro";

export const LEVELS: { id: Level; name: string; hint: string; sample: string }[] = [
  { id: "beginner", name: "Beginner", hint: "I don’t write code", sample: "You give it a page name, and it gives you back a web address." },
  { id: "intermediate", name: "Intermediate", hint: "I know the basics", sample: "Takes 1 required parameter and returns a string." },
  { id: "pro", name: "Pro", hint: "I write code for a living", sample: "(endpoint: str, **values) -> str, complexity 1" },
];

/** Every interface word that changes with the reader's level. */
export interface Words {
  search: string;
  allFiles: string;
  tests: string;
  depth: string;
  purpose: string;
  steps: string;
  callers: string;
  callees: string;
  noCallers: string;
  noCallees: string;
  moduleCallers: string;
  topLevel: string;
  likely: string;
  likelyHint: string;
  missed: string;
  missedHint: string;
  source: string;
  impact: string;
  busiest: string;
  legendFocus: string;
  legendFiles: string;
}

export const WORDS: Record<Level, Words> = {
  beginner: {
    search: "Find a piece of the program",
    allFiles: "Whole program",
    tests: "Checks",
    depth: "Steps away",
    purpose: "What it does",
    steps: "What happens, in order",
    callers: "Used by",
    callees: "Gets help from",
    noCallers: "Nothing we can see uses this directly. It may be where the program starts, or something else may trigger it.",
    noCallees: "It does the whole job by itself.",
    moduleCallers: "This runs by itself when the file is opened.",
    topLevel: "Runs when the file opens",
    likely: "probably",
    likelyHint: "We matched this by its name, so it’s a good guess, not a certainty.",
    missed: "Not sure about",
    missedHint: "These are used too, but we can’t tell exactly which piece each one means.",
    source: "The code itself",
    impact: "If someone changes this",
    busiest: "Most used pieces",
    legendFocus: "Arrows point from a piece to the ones that help it.",
    legendFiles: "Each box is a file. Files higher up use the ones below. Point at a file to see all its links.",
  },
  intermediate: {
    search: "Find a function or file",
    allFiles: "All files",
    tests: "Tests",
    depth: "Levels away",
    purpose: "What it does",
    steps: "Step by step",
    callers: "Called by",
    callees: "Calls",
    noCallers: "No callers found. It may be an entry point, a callback, or unused.",
    noCallees: "Nothing else in this project.",
    moduleCallers: "This code runs when the file is loaded.",
    topLevel: "Code outside functions",
    likely: "likely",
    likelyHint: "Linked by method name only: no other method in the project has this name.",
    missed: "Couldn’t trace",
    missedHint: "These go through a variable, or several methods share the name.",
    source: "Source code",
    impact: "If you change this",
    busiest: "Most called functions",
    legendFocus: "Arrows point from caller to callee. Dashed lines are likely, not certain.",
    legendFiles: "Calls run downward. Only the strongest links are drawn. Point at a file to see the rest.",
  },
  pro: {
    search: "Find a symbol or file",
    allFiles: "Module graph",
    tests: "Tests",
    depth: "Depth",
    purpose: "Signature",
    steps: "Control flow",
    callers: "Callers",
    callees: "Callees",
    noCallers: "No static callers. Entry point, callback, dynamic dispatch, or dead code.",
    noCallees: "No in-project callees.",
    moduleCallers: "Evaluated at import.",
    topLevel: "Module scope",
    likely: "inferred",
    likelyHint: "Receiver type unknown; matched on a method name that is unique in the project.",
    missed: "Unresolved calls",
    missedHint: "Dynamic receiver, or an ambiguous method name.",
    source: "Source",
    impact: "Blast radius",
    busiest: "Highest fan-in",
    legendFocus: "Caller → callee. Dashed: inferred by method name.",
    legendFiles: "Layered by dependency, strongest edges only. Hover a file for all its edges.",
  },
};
