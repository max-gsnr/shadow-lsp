export const sourceFile = "src/task-queue.ts";

export interface Candidate {
  id: string;
  name: string;
  description: string;
  patch: string;
}

function diff(before: string, after: string): string {
  const oldLines = before.trimEnd().split("\n");
  const newLines = after.trimEnd().split("\n");
  const edits: string[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      edits.push(" " + oldLines[i++]);
      j++;
    } else if (i < oldLines.length && oldLines[i + 1] === newLines[j]) {
      edits.push("-" + oldLines[i++]);
    } else if (j < newLines.length && newLines[j + 1] === oldLines[i]) {
      edits.push("+" + newLines[j++]);
    } else {
      if (i < oldLines.length) edits.push("-" + oldLines[i++]);
      if (j < newLines.length) edits.push("+" + newLines[j++]);
    }
  }
  return [
    "diff --git a/" + sourceFile + " b/" + sourceFile,
    "--- a/" + sourceFile,
    "+++ b/" + sourceFile,
    "@@ -1," + oldLines.length + " +1," + newLines.length + " @@",
    ...edits,
    "",
  ].join("\n");
}

export function builtInCandidates(checkoutSource: string, variant = 0): Candidate[] {
  const baseline = checkoutSource.replaceAll("\r\n", "\n");
  const adjustment = variant % 2 ? ` + (${variant} - ${variant})` : variant ? ` + ${variant}` : "";
  const sizeFixed = baseline.replace("this.items.length.toString()", "this.items.length" + adjustment);
  const strict = sizeFixed.replace("return this.items.length;\n  }\n\n  dequeue", "return true;\n  }\n\n  dequeue")
    .replace("this.items.shift() ?? null", "this.items.shift()");
  const heuristic = sizeFixed.replace("return this.items.length;\n  }\n\n  dequeue",
    'const accepted: string = true;\n    return Boolean(accepted);\n  }\n\n  dequeue');
  return [
    { id: "a", name: "Strict Type-Safe Fix", description: "Restore the queue contract without changing its behavior.", patch: diff(baseline, strict) },
    { id: "b", name: "Quick Heuristic Patch", description: "Coerce the enqueue result and leave empty handling alone.", patch: diff(baseline, heuristic) },
    { id: "c", name: "Aggressive Refactor", description: "Simplify the return paths and revisit the capacity boundary.", patch: diff(baseline, strict.replace(">= this.capacity", "> this.capacity")) },
  ];
}
