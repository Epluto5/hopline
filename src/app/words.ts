import type { Change } from "../core/diff";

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
  legendFolders: string;
  tests: string;
  depth: string;
  purpose: string;
  steps: string;
  callers: string;
  callees: string;
  noCallers: string;
  noCallees: string;
  moduleCallers: string;
  /** For a file: what is in it, who uses that, and what makes its own code run. */
  inside: string;
  usedByFiles: string;
  runsFrom: string;
  topLevel: string;
  likely: string;
  likelyHint: string;
  /** For a function that is handed over to be called later. */
  handoff: string;
  handoffHint: string;
  missed: string;
  missedHint: string;
  source: string;
  impact: string;
  busiest: string;
  /** Where the program uses files, the internet and so on. */
  outside: string;
  outsideHint: string;
  legendFocus: string;
  legendFiles: string;
  legendLikely: string;
  legendHandoff: string;
  legendImpact: string;
  route: string;
  routeIntro: string;
  noRoute: string;
  tour: string;
  tourIntro: string;
  changes: string;
  changesIntro: string;
  changedParts: string;
  affected: string;
  untested: string;
  legendChanges: string;
  diff: string;
  /** What happened to each function in a change. */
  how: Record<Change["how"], string>;
}

export const WORDS: Record<Level, Words> = {
  beginner: {
    search: "Find a piece",
    allFiles: "Whole program",
    legendFolders: "Boxes with an arrow are folders. Open one to see what is inside. Lines run from what asks for help to what gives it.",
    tests: "Checks",
    depth: "Steps away",
    purpose: "What it does",
    steps: "What happens, in order",
    callers: "Used by",
    callees: "Gets help from",
    noCallers: "Nothing we can see uses this directly. It may be where the program starts, or something else may trigger it.",
    noCallees: "We don’t see it ask any other piece for help.",
    moduleCallers: "This runs by itself when the file is opened.",
    inside: "What’s inside",
    usedByFiles: "Files that use it",
    runsFrom: "What starts its own code",
    topLevel: "Runs when the file opens",
    likely: "probably",
    likelyHint: "We matched this by its name, so it’s a good guess, not a certainty.",
    handoff: "handed over",
    handoffHint: "It isn’t used right here. It’s handed over, so something else can use it later.",
    missed: "Not sure about",
    missedHint: "These are used too, but we can’t tell exactly which piece each one means.",
    source: "The code itself",
    impact: "If someone changes this",
    busiest: "Most used pieces",
    outside: "Where it meets the outside world",
    outsideHint: "We recognise the common ways to do this. Less common ones may be missing.",
    legendFocus: "Arrows point from a piece to the ones that help it.",
    legendFiles: "Each box is a file. Files higher up use the ones below. Point at a file to see all its links.",
    legendLikely: "Dashed lines are good guesses.",
    legendHandoff: "Dotted lines are pieces handed over for later.",
    legendImpact: "Every line leads to the file that changes. Numbers count the pieces in each file that could be affected.",
    route: "Find a route",
    routeIntro: "See how one piece of the program leads to another.",
    noRoute: "Neither one leads to the other, as far as we can see.",
    tour: "Take the tour",
    tourIntro: "New here? See the pieces that matter most, one at a time.",
    changes: "What changed",
    changesIntro: "See what a change does, and what else could notice.",
    changedParts: "Changed pieces",
    affected: "Could be affected",
    untested: "No automatic check runs these",
    legendChanges: "Boxes in dark green hold the changes. Numbers count the other pieces in each file that could be affected.",
    diff: "What changed here",
    how: { changed: "changed", new: "new", removed: "removed", moved: "moved", renamed: "renamed" },
  },
  intermediate: {
    search: "Find a function or file",
    allFiles: "All files",
    legendFolders: "Stacked boxes are folders. Open one to look inside. Calls run downward, and only the strongest links are drawn.",
    tests: "Tests",
    depth: "Levels away",
    purpose: "What it does",
    steps: "Step by step",
    callers: "Called by",
    callees: "Calls",
    noCallers: "No callers found. It may be an entry point, a callback, or unused.",
    noCallees: "Nothing else in this project.",
    moduleCallers: "This code runs when the file is loaded.",
    inside: "What’s inside",
    usedByFiles: "Files that call it",
    runsFrom: "What runs its top-level code",
    topLevel: "Code outside functions",
    likely: "likely",
    likelyHint: "Linked by method name only: no other method in the project has this name.",
    handoff: "callback",
    handoffHint: "Passed along here, and called later by something else.",
    missed: "Couldn’t trace",
    missedHint: "These go through a variable, or several methods share the name.",
    source: "Source code",
    impact: "If you change this",
    busiest: "Most called functions",
    outside: "What it reaches outside the program",
    outsideHint: "Based on well-known functions and libraries. Others may be missing.",
    legendFocus: "Arrows point from caller to callee.",
    legendFiles: "Calls run downward. Point at a file to see its weaker links too.",
    legendLikely: "Dashed lines are likely, not certain.",
    legendHandoff: "Dotted lines are callbacks, called later.",
    legendImpact: "Every line leads to the file that changes. Numbers count the affected functions in each file.",
    route: "Find a route",
    routeIntro: "See the chain of calls that leads from one function to another.",
    noRoute: "No chain of calls connects them, as far as we can trace.",
    tour: "Take the tour",
    tourIntro: "New to this code? Start with the functions that matter most.",
    changes: "What changed",
    changesIntro: "See which functions a change edits, and what depends on them.",
    changedParts: "Changed functions",
    affected: "Could be affected",
    untested: "Not reached by any test",
    legendChanges: "Dark green files hold the changes. Numbers count the other functions in each file that could be affected.",
    diff: "What changed here",
    how: { changed: "changed", new: "new", removed: "removed", moved: "moved", renamed: "renamed" },
  },
  pro: {
    search: "Find a symbol or file",
    allFiles: "Module graph",
    legendFolders: "Stacked boxes: folders. Click to descend. Strongest edges only, hover for the rest.",
    tests: "Tests",
    depth: "Depth",
    purpose: "Signature",
    steps: "Control flow",
    callers: "Callers",
    callees: "Callees",
    noCallers: "No static callers. Entry point, callback, dynamic dispatch, or dead code.",
    noCallees: "No in-project callees.",
    moduleCallers: "Evaluated at import.",
    inside: "Definitions",
    usedByFiles: "Dependent files",
    runsFrom: "Module scope",
    topLevel: "Module scope",
    likely: "inferred",
    likelyHint: "Receiver type unknown; matched on a method name that is unique in the project.",
    handoff: "reference",
    handoffHint: "Passed by reference, not invoked here.",
    missed: "Unresolved calls",
    missedHint: "Dynamic receiver, or an ambiguous method name.",
    source: "Source",
    impact: "Blast radius",
    busiest: "Highest fan-in",
    outside: "Side effects",
    outsideHint: "Matched by well-known APIs, not exhaustive.",
    legendFocus: "Caller → callee.",
    legendFiles: "Layered by dependency, strongest edges only. Hover a file for all its edges.",
    legendLikely: "Dashed: inferred by method name.",
    legendHandoff: "Dotted: passed by reference.",
    legendImpact: "Edges lead to the changed file. Counts: transitive callers per file.",
    route: "Call path",
    routeIntro: "Shortest static call path between two symbols.",
    noRoute: "No static call path in either direction.",
    tour: "Tour",
    tourIntro: "Main entry point, then the highest fan-in across files.",
    changes: "Diff",
    changesIntro: "Changed symbols and their transitive callers.",
    changedParts: "Changed symbols",
    affected: "Transitive callers",
    untested: "No test reaches these",
    legendChanges: "Dark: files in the diff. Counts: transitive callers per file.",
    diff: "Diff",
    how: { changed: "M", new: "A", removed: "D", moved: "moved", renamed: "renamed" },
  },
};
