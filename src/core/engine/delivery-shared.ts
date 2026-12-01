import { WorkbenchError } from "../errors.ts";
import { getGitRemoteUrl } from "../git.ts";
import { detectGitRemoteProvider, type GiteeApiDeps } from "../gitee.ts";
import type { GitHubCommandDeps } from "../github.ts";
import type { GitRemoteProvider, ProjectMetadata } from "../types.ts";
import { isSafeText } from "../validate.ts";

export function buildSuggestedCommitMessage(
  id: string,
  title: string,
  specMarkdown?: string,
  files?: string[],
): string {
  const cleanTitle = title.replace(/[\r\n]+/g, " ").trim().slice(0, 72) || "complete requirement";
  const subject = `feat(${id.toLowerCase()}): ${cleanTitle}`;
  if (!specMarkdown?.trim() && (!files || files.length === 0)) {
    return subject;
  }
  const bodyLines: string[] = [];
  if (specMarkdown?.trim()) {
    const firstPara = specMarkdown
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("```"));
    if (firstPara && firstPara !== cleanTitle) {
      bodyLines.push(firstPara.slice(0, 180));
    }
  }
  if (files && files.length > 0) {
    const previewFiles = files.slice(0, 8).join(", ");
    const suffix = files.length > 8 ? ` (+${files.length - 8} more)` : "";
    bodyLines.push(`Changed files (${files.length}): ${previewFiles}${suffix}`);
  }
  return bodyLines.length > 0 ? `${subject}\n\n${bodyLines.join("\n")}` : subject;
}

export function normalizeDeliveryFiles(files: string[]): string[] {
  if (!Array.isArray(files) || files.length === 0) {
    throw new WorkbenchError("invalid_input", "请至少选择 1 个要提交的文件");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    if (typeof raw !== "string") {
      throw new WorkbenchError("invalid_input", "交付文件路径必须是字符串");
    }
    const trimmed = raw.trim();
    if (
      !trimmed ||
      !isSafeText(trimmed, 4096) ||
      trimmed.startsWith("/") ||
      trimmed.split("/").includes("..") ||
      trimmed === ".workbench" ||
      trimmed.startsWith(".workbench/") ||
      trimmed === ".omp/workbench" ||
      trimmed.startsWith(".omp/workbench/")
    ) {
      throw new WorkbenchError("invalid_input", `非法或不予提交的路径: ${raw}`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return unique;
}

export type DeliveryCommandDeps = GitHubCommandDeps & {
  giteeDeps?: GiteeApiDeps;
  giteeToken?: string | null;
};

export async function resolveProjectRemoteProvider(
  base: string,
  projectMeta: ProjectMetadata,
  deps?: DeliveryCommandDeps,
): Promise<GitRemoteProvider | null> {
  if (projectMeta.gitee?.repo || projectMeta.gitee?.enterprise) return "gitee";
  if (projectMeta.github?.repo) return "github";
  const remoteUrl = deps?.giteeDeps?.getRemoteUrl
    ? await deps.giteeDeps.getRemoteUrl(base)
    : deps?.getRemoteUrl
      ? await deps.getRemoteUrl(base)
      : await getGitRemoteUrl(base);
  const detected = detectGitRemoteProvider(remoteUrl);
  if (detected) return detected;
  if (projectMeta.gitee) return "gitee";
  return null;
}
