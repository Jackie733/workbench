import * as fs from "node:fs";
import * as path from "node:path";
import { readBoundedText, resolveSafePath } from "../core/fs.ts";
import { observeGitChanges, type GitObservation } from "../core/git.ts";
import { isUiRelatedRequirement } from "../core/engine.ts";
import type { RequirementDetail } from "../core/types.ts";
import { sanitizeOutput } from "../core/validate.ts";
import { detectTestTamperingSignals } from "../core/validity.ts";

export interface DesignContextManifest {
  files: string[];
  symbols: string[];
}

export type ReviewExecutionMode = "skip" | "static_fast" | "active_full";

export interface DiffRiskAssessment {
  mode: ReviewExecutionMode;
  fileCount: number;
  changedLines: number;
  highRiskPaths: string[];
  tamperingSignals: string[];
  uiRelated: boolean;
  reason: string;
}

const SKIP_REVIEW_MAX_FILES = 3;
const SKIP_REVIEW_MAX_LINES = 120;
const STATIC_REVIEW_MAX_FILES = 12;
const STATIC_REVIEW_MAX_LINES = 600;

const HIGH_RISK_PATH_RE =
  /(?:^|\/)(?:auth|security|crypto|secret|token|oauth|jwt|rbac|acl|permission|approval|migration|schema|sql|prisma|dockerfile|docker-compose|\.github\/workflows|package\.json|bun\.lock|cargo\.toml|go\.mod|tsconfig\.json|core\/(?:engine|store|validity|fs|sandbox|worktree)|approval_broker)(?:[/.]|$)/i;

const REPO_FILE_PATH_RE =
  /`((?:src|tests|test|lib|app|packages|scripts|docs|config|server|client|web|api|cmd|internal|pkg)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,10})(?::\d+(?:-\d+)?)?`/g;

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|woff2?|ttf|otf|mp4|mov|wasm|sqlite|db|bin|exe|dylib|so)$/i;

/**
 * Extracts target repository file paths and key symbols from an optional ```workbench-context JSON block
 * inside design.md, falling back to backtick-quoted repo paths referenced in the design prose.
 */
export function extractDesignContextManifest(designMarkdown: string): DesignContextManifest {
  if (!designMarkdown || !designMarkdown.trim()) {
    return { files: [], symbols: [] };
  }

  const files: string[] = [];
  const symbols: string[] = [];
  const seenFiles = new Set<string>();
  const seenSymbols = new Set<string>();

  const pushFile = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/:\d+(?:-\d+)?$/, "")
      .replace(/#.*$/, "");
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..")) return;
    if (cleaned.startsWith(".workbench/") || cleaned.startsWith(".git/") || cleaned.startsWith("node_modules/")) return;
    if (BINARY_EXT_RE.test(cleaned)) return;
    if (seenFiles.has(cleaned) || files.length >= 10) return;
    seenFiles.add(cleaned);
    files.push(cleaned);
  };

  const pushSymbol = (raw: string) => {
    const cleaned = raw.trim().slice(0, 80);
    if (!cleaned || seenSymbols.has(cleaned) || symbols.length >= 12) return;
    seenSymbols.add(cleaned);
    symbols.push(cleaned);
  };

  const blockMatch = /```workbench-context\s*\r?\n([\s\S]*?)```/m.exec(designMarkdown);
  if (blockMatch) {
    try {
      const parsed = JSON.parse(blockMatch[1]!.trim()) as {
        files?: unknown;
        targetFiles?: unknown;
        referenceFiles?: unknown;
        symbols?: unknown;
      };
      const rawFiles = [
        ...(Array.isArray(parsed.files) ? parsed.files : []),
        ...(Array.isArray(parsed.targetFiles) ? parsed.targetFiles : []),
        ...(Array.isArray(parsed.referenceFiles) ? parsed.referenceFiles : []),
      ];
      for (const item of rawFiles) {
        if (typeof item === "string") pushFile(item);
      }
      if (Array.isArray(parsed.symbols)) {
        for (const sym of parsed.symbols) {
          if (typeof sym === "string") pushSymbol(sym);
        }
      }
    } catch {
      // Ignore malformed optional block and fall back to path extraction.
    }
  }

  for (const match of designMarkdown.matchAll(REPO_FILE_PATH_RE)) {
    if (match[1]) pushFile(match[1]);
  }

  return { files, symbols };
}

/**
 * Builds a bounded, read-only code context pack from target files referenced in design.md
 * so coding agents can begin editing on Turn 1 without burning 5-10 exploration turns.
 */
export function buildTargetCodeContextPack(
  codeRoot: string,
  designMarkdown: string,
  options: { maxTotalBytes?: number; maxPerFileBytes?: number; maxFiles?: number } = {},
): { markdown: string; includedFiles: string[] } {
  const maxTotalBytes = options.maxTotalBytes ?? 5120;
  const maxPerFileBytes = options.maxPerFileBytes ?? 1400;
  const maxFiles = options.maxFiles ?? 5;

  const manifest = extractDesignContextManifest(designMarkdown);
  if (manifest.files.length === 0) {
    return { markdown: "", includedFiles: [] };
  }

  const sections: string[] = [];
  const includedFiles: string[] = [];
  let usedBytes = 0;

  for (const relPath of manifest.files) {
    if (includedFiles.length >= maxFiles || usedBytes >= maxTotalBytes - 200) break;
    let fullPath: string;
    try {
      fullPath = resolveSafePath(codeRoot, relPath);
    } catch {
      continue;
    }
    try {
      if (!fs.existsSync(fullPath)) continue;
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) continue;
      const raw = readBoundedText(fullPath, maxPerFileBytes + 256);
      if (!raw.trim()) continue;
      const remaining = Math.min(maxPerFileBytes, maxTotalBytes - usedBytes - 120);
      if (remaining < 180) break;
      const clipped = sanitizeOutput(raw.trimEnd(), remaining);
      const ext = path.extname(relPath).replace(/^\./, "") || "text";
      const header = `#### \`${relPath}\`${clipped.truncated ? " (excerpt)" : ""}`;
      const block = `${header}\n\`\`\`${ext}\n${clipped.text}\n\`\`\``;
      const blockBytes = Buffer.byteLength(block, "utf8");
      if (usedBytes + blockBytes > maxTotalBytes && sections.length > 0) break;
      sections.push(block);
      includedFiles.push(relPath);
      usedBytes += blockBytes + 2;
    } catch {
      // Skip unreadable files safely.
    }
  }

  if (sections.length === 0) {
    return { markdown: "", includedFiles: [] };
  }

  const symbolLine =
    manifest.symbols.length > 0 ? `- **Key Symbols**: ${manifest.symbols.map((s) => `\`${s}\``).join(", ")}\n\n` : "";
  return {
    markdown: `${symbolLine}${sections.join("\n\n")}`,
    includedFiles,
  };
}

/**
 * Counts added + deleted content lines in a unified git diff (excluding +++ / --- headers).
 */
export function countDiffChangedLines(diffText: string): number {
  if (!diffText) return 0;
  let count = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) count += 1;
  }
  return count;
}

/**
 * Extracts the concise `## 人类速览` / `## Human Summary` section from design.md when available,
 * falling back to the top portion of design.md.
 */
export function extractDesignSummaryExcerpt(designMarkdown: string, maxBytes = 2048): string {
  const trimmed = designMarkdown.trim();
  if (!trimmed) return "";
  const summaryMatch = /(?:^|\n)(##\s+(?:人类速览|Human Summary)[^\n]*\n[\s\S]*?)(?=\n##\s+|$)/i.exec(trimmed);
  const candidate = summaryMatch?.[1]?.trim() || trimmed;
  return sanitizeOutput(candidate, maxBytes).text;
}

/**
 * Deterministically assesses diff risk to choose between:
 * - "skip": tiny, low-risk, dedicated-test-verified changes in Turbo mode (saves an entire reviewer LLM run)
 * - "static_fast": small/medium non-UI changes with passing automated checks (1-turn inlined diff review, no temp server boot)
 * - "active_full": UI changes, SOTA tier, large diffs, high-risk paths, or test tampering signals
 */
export async function assessDiffRiskForReview(
  codeRoot: string,
  detail: RequirementDetail,
  options: {
    gitChanges?: GitObservation;
    allowSkip?: boolean;
  } = {},
): Promise<DiffRiskAssessment> {
  const gitChanges =
    options.gitChanges ??
    (await observeGitChanges(codeRoot, {
      sinceHead: detail.state.baseline?.head ?? null,
      maxDiffBytes: 64 * 1024,
    }));

  const filePaths = gitChanges.files.map((f) => f.path);
  const fileCount = filePaths.length;
  const changedLines = countDiffChangedLines(gitChanges.diff);
  const highRiskPaths = filePaths.filter((p) => HIGH_RISK_PATH_RE.test(p));
  const tamperingSignals = detectTestTamperingSignals(gitChanges.files, gitChanges.diff);
  const uiRelated = await isUiRelatedRequirement(detail.state, codeRoot, gitChanges.files);

  const hasDedicatedAutomatedTest =
    !detail.validity.baselineOnlyWarning &&
    detail.validity.coverage.items.some(
      (item) =>
        item.criterion.required &&
        Boolean(item.criterion.command?.trim()) &&
        item.criterion.systemInjected !== true &&
        item.state === "passed",
    );

  // Escalate to active_full whenever real runtime/security/UI/tampering/SOTA risk exists.
  if (tamperingSignals.length > 0) {
    return {
      mode: "active_full",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: `检测到测试完整性信号（${tamperingSignals.join("；")}），需完整主动审查`,
    };
  }
  if (detail.state.tier === "sota") {
    return {
      mode: "active_full",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: "SOTA 旗舰档需求需完整主动审查",
    };
  }
  if (uiRelated) {
    return {
      mode: "active_full",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: "涉及 UI 变更，保留主动实测审查",
    };
  }
  if (highRiskPaths.length > 0) {
    return {
      mode: "active_full",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: `触及高风险核心路径（${highRiskPaths.slice(0, 3).join("、")}），需完整审查`,
    };
  }
  if (gitChanges.diffTruncated || fileCount > STATIC_REVIEW_MAX_FILES || changedLines > STATIC_REVIEW_MAX_LINES) {
    return {
      mode: "active_full",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: `改动规模较大（${fileCount} 文件 / ${changedLines} 行），需完整审查`,
    };
  }

  // Tier 0: Turbo safe skip — tiny, low-risk, dedicated-test-verified diff with zero tampering signals.
  if (
    options.allowSkip === true &&
    fileCount > 0 &&
    fileCount <= SKIP_REVIEW_MAX_FILES &&
    changedLines <= SKIP_REVIEW_MAX_LINES &&
    hasDedicatedAutomatedTest &&
    detail.state.kind !== "bug"
  ) {
    return {
      mode: "skip",
      fileCount,
      changedLines,
      highRiskPaths,
      tamperingSignals,
      uiRelated,
      reason: `小改动（${fileCount} 文件 / ${changedLines} 行）已通过专属自动验证且无高风险信号`,
    };
  }

  // Tier 1: Lightweight static diff review (inlined diff + spec, 1-2 turns, no redundant server/test boot).
  return {
    mode: "static_fast",
    fileCount,
    changedLines,
    highRiskPaths,
    tamperingSignals,
    uiRelated,
    reason: `中小型非 UI 改动（${fileCount} 文件 / ${changedLines} 行），自动化测试已全绿，采用轻量静态直投审查`,
  };
}
