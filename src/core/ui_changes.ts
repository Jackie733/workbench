/** 两种传输共用文件变更分类；只描述影响范围，不读取项目状态。 */
export interface UiFileChanges {
  requirementIds: string[];
  threadIds: string[];
  areas: Array<"requirement" | "requirements" | "runs" | "thread" | "threads" | "project" | "sandboxes" | "diff" | "delivery">;
  projectWide?: boolean;
}

export function classifyWorkbenchFile(filename: string | null | undefined, eventType = "change"): UiFileChanges | null {
  const file = filename?.replaceAll("\\", "/");
  if (file && (file === ".lock" || file.endsWith("/.lock"))) return null;
  // Atomic writes stage `<target>.tmp-<uuid>` before rename; never let temp files
  // fall through to the catch-all `projectWide: true` invalidation storm.
  if (file && /\.tmp-[A-Za-z0-9-]+$/.test(file)) return null;
  // Live run output is streamed by the executor; creating or appending it must not
  // invalidate project queries, even when the platform reports the create as "rename".
  if (file && /\.(log|events\.jsonl)$/.test(file)) return null;
  if (file && file.startsWith("tmp/")) return null;
  if (file === "project.json") return { requirementIds: [], threadIds: [], areas: ["project", "sandboxes"] };
  const item = /^items\/(REQ-\d{3,})\/(.+)$/.exec(file ?? "");
  if (item) {
    const id = item[1]!;
    const rel = item[2]!;
    if (/^(state\.json|spec\.md|design\.md|handoff\.md|acceptance[^/]*\.json)$/.test(rel) || /^(evidence|screenshots|attachments|history|snapshots)\//.test(rel)) {
      return { requirementIds: [id], threadIds: [], areas: ["requirement", "requirements"] };
    }
    if (/^runs\/.*\.json$/.test(rel)) return { requirementIds: [id], threadIds: [], areas: ["requirement", "requirements", "runs"] };
  }
  const thread = /^threads\/(thr-[a-z0-9]+)\/(thread\.json|runs\/.*\.json)$/.exec(file ?? "");
  if (thread) return { requirementIds: [], threadIds: [thread[1]!], areas: ["thread", "threads"] };
  if (file === "threads/index.json") return { requirementIds: [], threadIds: [], areas: ["threads"] };
  if (file && /sandbox|worktree/.test(file)) return { requirementIds: [], threadIds: [], areas: ["sandboxes", "requirement", "requirements", "diff", "delivery"], projectWide: true };
  return { requirementIds: [], threadIds: [], areas: [], projectWide: true };
}

export function mergeUiFileChanges(a: UiFileChanges | undefined, b: UiFileChanges): UiFileChanges {
  return {
    requirementIds: [...new Set([...(a?.requirementIds ?? []), ...b.requirementIds])],
    threadIds: [...new Set([...(a?.threadIds ?? []), ...b.threadIds])],
    areas: [...new Set([...(a?.areas ?? []), ...b.areas])],
    ...(a?.projectWide || b.projectWide ? { projectWide: true } : {}),
  };
}
