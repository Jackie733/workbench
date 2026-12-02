import { WorkbenchError } from "../errors.ts";
import { atomicWriteJson, canonicalRoot, resolveSafePath, withProjectWriteLock } from "../fs.ts";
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
  isSafeText,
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
      if (patch.worktree.previewCommand !== undefined) {
        const cleanPreview = patch.worktree.previewCommand.trim();
        if (cleanPreview) mergedWt.previewCommand = cleanPreview;
        else delete mergedWt.previewCommand;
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
