import * as fs from "node:fs";
import { WorkbenchError } from "../errors.ts";
import { atomicWriteFile, atomicWriteJson, canonicalRoot, resolveSafePath, withProjectWriteLock } from "../fs.ts";
import { normalizeOutputLanguage } from "../language.ts";
import { isProjectInitialized, readProject, initProject as storeInitProject } from "../store.ts";
import {
  WORKBENCH_DIR,
  type OutputLanguage,
  type PrivacyMode,
  type ProjectGiteeConfig,
  type ProjectGitHubConfig,
  type ProjectMetadata,
  type ProjectVerificationConfig,
  type ProjectWorktreeConfig,
  type RoutingConfig,
} from "../types.ts";
import {
  assertRequirementId,
  isSafeText,
  sanitizeOutput,
  validateGitBranchName,
  validateGiteeEnterpriseSlug,
  validateGiteeRepoSlug,
  validateGitHubRepoSlug,
  validateProjectMetadata,
  validateProjectRoutingConfig,
} from "../validate.ts";

export function getProjectStatus(root: string): { initialized: boolean; project: ProjectMetadata | null } {
  if (!isProjectInitialized(root)) {
    return { initialized: false, project: null };
  }
  return { initialized: true, project: readProject(root) };
}

export async function initProject(
  root: string,
  options: { name?: string; privacyMode?: PrivacyMode; outputLanguage?: OutputLanguage; routing?: RoutingConfig } = {},
): Promise<ProjectMetadata> {
  return storeInitProject(root, options);
}

export async function updateProjectConfig(
  root: string,
  patch: {
    name?: string;
    outputLanguage?: OutputLanguage | null;
    routing?: RoutingConfig | null;
    github?: ProjectGitHubConfig | null;
    gitee?: ProjectGiteeConfig | null;
    verification?: ProjectVerificationConfig | null;
    worktree?: ProjectWorktreeConfig | null;
  },
): Promise<ProjectMetadata> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const projectPath = resolveSafePath(base, `${WORKBENCH_DIR}/project.json`);
    const current = readProject(base);
    const next: ProjectMetadata = {
      ...current,
      updatedAt: Date.now(),
    };

    if (patch.name !== undefined) {
      const cleanName = patch.name.trim();
      if (!isSafeText(cleanName, 200)) {
        throw new WorkbenchError("invalid_input", "项目名称无效或过长");
      }
      next.name = cleanName;
    }

    if (patch.outputLanguage === null) {
      delete next.outputLanguage;
    } else if (patch.outputLanguage !== undefined) {
      const valid = normalizeOutputLanguage(patch.outputLanguage);
      if (!valid) {
        throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(patch.outputLanguage)}`);
      }
      next.outputLanguage = valid;
    }

    if (patch.routing === null) {
      delete next.routing;
    } else if (patch.routing !== undefined) {
      next.routing = validateProjectRoutingConfig(patch.routing);
    }

    if (patch.github === null) {
      delete next.github;
    } else if (patch.github !== undefined) {
      const mergedGh: ProjectGitHubConfig = { ...(current.github ?? {}) };
      if (patch.github.repo !== undefined) {
        const cleanRepo = patch.github.repo.trim();
        if (cleanRepo) mergedGh.repo = validateGitHubRepoSlug(cleanRepo);
        else delete mergedGh.repo;
      }
      if (patch.github.defaultBaseBranch !== undefined) {
        const cleanBranch = patch.github.defaultBaseBranch.trim();
        if (cleanBranch) mergedGh.defaultBaseBranch = validateGitBranchName(cleanBranch);
        else delete mergedGh.defaultBaseBranch;
      }
      if (patch.github.autoCreateIssue !== undefined) {
        mergedGh.autoCreateIssue = Boolean(patch.github.autoCreateIssue);
      }
      if (patch.github.autoSyncIssue !== undefined) {
        mergedGh.autoSyncIssue = Boolean(patch.github.autoSyncIssue);
      }
      if (Object.keys(mergedGh).length > 0) {
        next.github = mergedGh;
      } else {
        delete next.github;
      }
    }

    if (patch.gitee === null) {
      delete next.gitee;
    } else if (patch.gitee !== undefined) {
      const mergedGitee: ProjectGiteeConfig = { ...(current.gitee ?? {}) };
      if (patch.gitee.repo !== undefined) {
        const cleanRepo = patch.gitee.repo.trim();
        if (cleanRepo) mergedGitee.repo = validateGiteeRepoSlug(cleanRepo);
        else delete mergedGitee.repo;
      }
      if (patch.gitee.enterprise !== undefined) {
        const cleanEnt = patch.gitee.enterprise.trim();
        if (cleanEnt) mergedGitee.enterprise = validateGiteeEnterpriseSlug(cleanEnt);
        else delete mergedGitee.enterprise;
      }
      if (patch.gitee.defaultBaseBranch !== undefined) {
        const cleanBranch = patch.gitee.defaultBaseBranch.trim();
        if (cleanBranch) mergedGitee.defaultBaseBranch = validateGitBranchName(cleanBranch);
        else delete mergedGitee.defaultBaseBranch;
      }
      if (Object.keys(mergedGitee).length > 0) {
        next.gitee = mergedGitee;
      } else {
        delete next.gitee;
      }
    }

    if (patch.verification === null) {
      delete next.verification;
    } else if (patch.verification !== undefined) {
      const mergedVer: ProjectVerificationConfig = { ...(current.verification ?? {}) };
      if (patch.verification.fastCommand !== undefined) {
        const cleanFast = patch.verification.fastCommand.trim();
        if (cleanFast) mergedVer.fastCommand = cleanFast;
        else delete mergedVer.fastCommand;
      }
      if (patch.verification.fullCommand !== undefined) {
        const cleanFull = patch.verification.fullCommand.trim();
        if (cleanFull) mergedVer.fullCommand = cleanFull;
        else delete mergedVer.fullCommand;
      }
      if (patch.verification.autoScreenshots !== undefined) {
        mergedVer.autoScreenshots = Boolean(patch.verification.autoScreenshots);
      }
      if (Object.keys(mergedVer).length > 0) {
        next.verification = mergedVer;
      } else {
        delete next.verification;
      }
    }

    if (patch.worktree === null) {
      delete next.worktree;
    } else if (patch.worktree !== undefined) {
      const mergedWt: ProjectWorktreeConfig = { ...(current.worktree ?? {}) };
      if (patch.worktree.enabled !== undefined) {
        mergedWt.enabled = Boolean(patch.worktree.enabled);
      }
      if (patch.worktree.copyFiles !== undefined) {
        const cleaned = patch.worktree.copyFiles
          .map((f) => f.trim())
          .filter(Boolean)
          .slice(0, 64);
        if (cleaned.length > 0) mergedWt.copyFiles = Array.from(new Set(cleaned));
        else delete mergedWt.copyFiles;
      }
      if (patch.worktree.setupScript !== undefined) {
        const cleanScript = patch.worktree.setupScript.trim();
        if (cleanScript) mergedWt.setupScript = cleanScript;
        else delete mergedWt.setupScript;
      }
      if (Object.keys(mergedWt).length > 0) {
        next.worktree = mergedWt;
      } else {
        delete next.worktree;
      }
    }

    const validated = validateProjectMetadata(next);
    atomicWriteJson(projectPath, validated);
    return validated;
  });
}

const PLAYBOOK_REL_PATH = `${WORKBENCH_DIR}/playbook.md`;
const PLAYBOOK_MAX_BYTES = 16 * 1024;
const PLAYBOOK_HEADER = "# 项目经验法则（Project Playbook）\n\n> 由人工在打回修改、验收备注或审查解决时沉淀，后续 Agent 调度自动读取生效。\n";

export type PlaybookLessonSource = "reject" | "accept" | "review_block" | "manual";

/** WB-24 / FLOW §4.4: reads project-local `.workbench/playbook.md` without touching business code or Git. */
export function readProjectPlaybook(root: string): { markdown: string; lessons: string[]; path: string } {
  const base = canonicalRoot(root);
  const fullPath = resolveSafePath(base, PLAYBOOK_REL_PATH);
  if (!fs.existsSync(fullPath)) {
    return { markdown: "", lessons: [], path: PLAYBOOK_REL_PATH };
  }
  try {
    const raw = fs.readFileSync(fullPath, "utf8");
    const markdown = sanitizeOutput(raw, PLAYBOOK_MAX_BYTES).text;
    const lessons = markdown
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^-\s+/.test(l))
      .map((l) => l.replace(/^-\s+/, "").trim())
      .filter(Boolean);
    return { markdown, lessons, path: PLAYBOOK_REL_PATH };
  } catch {
    return { markdown: "", lessons: [], path: PLAYBOOK_REL_PATH };
  }
}

/**
 * WB-24 / FLOW §4.4: appends one concise project lesson to `.workbench/playbook.md`
 * atomically under the project lock. Never modifies source files, Git index, or code snapshot hashes.
 */
export async function appendProjectPlaybookLesson(
  root: string,
  input: {
    lesson: string;
    source?: PlaybookLessonSource;
    requirementId?: string;
  },
): Promise<{ added: boolean; line: string; totalLessons: number; markdown: string; path: string }> {
  const base = canonicalRoot(root);
  if (!isProjectInitialized(base)) {
    throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，无法记录经验法则");
  }
  const singleLine = sanitizeOutput(input.lesson.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim(), 480).text.trim();
  if (!singleLine) {
    throw new WorkbenchError("invalid_input", "项目经验内容不能为空");
  }
  const sourceTag =
    input.source === "reject"
      ? "打回沉淀"
      : input.source === "accept"
        ? "验收沉淀"
        : input.source === "review_block"
          ? "审查沉淀"
          : "工程规范";
  const reqIdClean = input.requirementId?.trim();
  const reqSuffix = reqIdClean ? ` (${assertRequirementId(reqIdClean)})` : "";
  const formatted = `- [${sourceTag}] ${singleLine}${reqSuffix}`;
  const normalizedNeedle = singleLine.toLowerCase();

  return withProjectWriteLock(base, () => {
    const fullPath = resolveSafePath(base, PLAYBOOK_REL_PATH);
    const existingRaw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
    const existingBullets = existingRaw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^-\s+/.test(l));

    const alreadyExists = existingBullets.some((b) =>
      b
        .replace(/^-\s+(?:\[[^\]]+\]\s*)?/, "")
        .replace(/\s*\(REQ-\d+\)\s*$/i, "")
        .trim()
        .toLowerCase() === normalizedNeedle,
    );
    if (alreadyExists) {
      const currentMd = existingRaw.trim() ? existingRaw : `${PLAYBOOK_HEADER}\n${existingBullets.join("\n")}\n`;
      return {
        added: false,
        line: formatted,
        totalLessons: existingBullets.length,
        markdown: currentMd,
        path: PLAYBOOK_REL_PATH,
      };
    }

    const nextBullets = [...existingBullets, formatted];
    // Trim oldest entries first if exceeding 16KB cap so newest lessons always survive.
    let nextMarkdown = `${PLAYBOOK_HEADER}\n${nextBullets.join("\n")}\n`;
    while (nextBullets.length > 1 && Buffer.byteLength(nextMarkdown, "utf8") > PLAYBOOK_MAX_BYTES) {
      nextBullets.shift();
      nextMarkdown = `${PLAYBOOK_HEADER}\n${nextBullets.join("\n")}\n`;
    }
    atomicWriteFile(fullPath, nextMarkdown);
    return {
      added: true,
      line: formatted,
      totalLessons: nextBullets.length,
      markdown: nextMarkdown,
      path: PLAYBOOK_REL_PATH,
    };
  });
}
