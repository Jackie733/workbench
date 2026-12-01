/**
 * Classifies a `.workbench`-relative path for UI invalidation.
 *
 * Live run output (logs, traces, contexts, temporary screenshots) is streamed through the
 * executor event bus and must not trigger project-wide query refreshes. Requirement records
 * and project configuration still need to invalidate the matching display queries.
 */
export type WorkbenchWatchChange =
  | { kind: "project" }
  | { kind: "requirements"; requirementIds: string[] };

export function classifyWorkbenchWatchPath(input: string): WorkbenchWatchChange | null {
  const segments = input
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length === 0) return null;
  const baseName = segments[segments.length - 1]!;
  if (baseName === ".lock" || baseName.endsWith(".lock") || baseName.includes(".tmp-")) return null;
  // Temporary screenshots and live run artifacts are already carried by executor events.
  if (segments[0] === "tmp") return null;
  if (
    (segments[0] === "items" || segments[0] === "threads") &&
    segments.length >= 3 &&
    segments[2] === "runs"
  ) {
    return null;
  }
  if (segments[0] === "items" && segments.length >= 2) {
    return { kind: "requirements", requirementIds: [segments[1]!] };
  }
  // Project config, playbooks, thread records, and unknown paths keep the conservative scope.
  return { kind: "project" };
}

/** Merges every path observed in one debounce window into a single invalidation scope. */
export function mergeWorkbenchWatchPaths(paths: Iterable<string>): WorkbenchWatchChange | null {
  const requirementIds = new Set<string>();
  for (const path of paths) {
    const change = classifyWorkbenchWatchPath(path);
    if (!change) continue;
    if (change.kind === "project") return { kind: "project" };
    for (const id of change.requirementIds) requirementIds.add(id);
  }
  if (requirementIds.size === 0) return null;
  return { kind: "requirements", requirementIds: Array.from(requirementIds).sort() };
}
