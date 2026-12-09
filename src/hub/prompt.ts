import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { taskAttachmentsDir, attachmentFileName } from "../core/attachments.ts";
import { loadSkillPromptContent } from "../core/skills.ts";
import { readTaskPlanMarkdown, taskPlanPath } from "../core/task_store.ts";
import {
  type AttachmentMeta,
  type OutputLanguage,
  type ReviewFinding,
  type ReviewReport,
  type ReviewVerdict,
  type ReviewVerifiedCheck,
  type RunHandoffMode,
  type RunTraceEvent,
  type TaskChecksSnapshot,
  type TaskFileMention,
  type TaskMessage,
  type TaskMessageStepSummary,
  type TaskState,
} from "../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../core/validate.ts";

function languageDirective(lang?: OutputLanguage): string {
  if (lang === "en") return "Respond in English.";
  if (lang === "auto") return "Respond in the same language as the user's message.";
  return "请使用简体中文回复（代码与标识符保持原样）。";
}

function formatMentions(mentions?: TaskFileMention[]): string {
  if (!mentions || mentions.length === 0) return "";
  const lines = mentions.map((m) =>
    m.startLine
      ? `- \`${m.path}:${m.startLine}${m.endLine && m.endLine !== m.startLine ? `-${m.endLine}` : ""}\``
      : `- \`${m.path}\``,
  );
  return `### Referenced Files\n${lines.join("\n")}`;
}

function formatAttachments(projectRoot: string, taskId: string, attachments?: AttachmentMeta[]): string {
  if (!attachments || attachments.length === 0) return "";
  const dir = taskAttachmentsDir(projectRoot, taskId);
  const lines = attachments.map((a) => `- \`${path.join(dir, attachmentFileName(a))}\` (${a.name}, ${a.mimeType})`);
  return `### Attached Files\n${lines.join("\n")}`;
}

function formatRecentHistory(messages: TaskMessage[], afterMessageId?: string, maxChars = 12_000): string {
  let slice = messages;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m.id === afterMessageId);
    if (idx !== -1) {
      slice = messages.slice(idx + 1);
    }
  } else {
    slice = messages.slice(-14);
  }
  if (slice.length === 0) return "";

  const parts: string[] = [];
  for (const m of slice) {
    const speaker =
      m.role === "user"
        ? "User"
        : m.role === "reviewer"
          ? `Reviewer (${m.harness ?? "reviewer"}/${m.model ?? ""})`
          : m.role === "system"
            ? "System"
            : `Assistant (${m.harness ?? "lead"}/${m.model ?? ""})`;
    const body = m.text.length > 2400 ? `${m.text.slice(0, 1400)}\n…[truncated]…\n${m.text.slice(-800)}` : m.text;
    parts.push(`**${speaker}**:\n${body}`);
  }
  const combined = parts.join("\n\n---\n\n");
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

function isUserRequest(message: TaskMessage): boolean {
  return message.role === "user" && (!message.slashCommand || message.slashCommand === "plan");
}

function formatOriginalRequest(request: TaskMessage): string {
  return `### Original Task Request\n${clipHeadTailUtf8(request.text, 6000, 4000).text}`;
}

export function buildTurnPrompt(input: {
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  userText: string;
  mode: "auto" | "plan";
  handoffMode: RunHandoffMode;
  lastSyncedMessageId?: string;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  skillName?: string;
  outputLanguage?: OutputLanguage;
  /** Exclude the just-appended user message from history delta when building prompt. */
  excludeMessageId?: string;
}): string {
  const sections: string[] = [];
  const planFile = taskPlanPath(input.projectRoot, input.task.id);
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);

  // 1. Static role prefix (cache-friendly).
  if (input.mode === "plan") {
    sections.push(
      [
        `You are working inside Workbench task \`${input.task.id}\` in **Plan Mode**.`,
        `- Working directory: \`${input.codeRoot}\``,
        `- Project source and Git metadata are read-only. Do not modify source, run destructive commands, or run \`git push\`.`,
        `- Inspect the codebase as needed, align on requirements/architecture with the user, and write or update the optional plan document at \`${planFile}\` when producing a concrete plan.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n"),
    );
  } else {
    sections.push(
      [
        `You are working inside Workbench task \`${input.task.id}\` in an isolated workspace.`,
        `- Working directory: \`${input.codeRoot}\``,
        `- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly and run relevant checks/tests.`,
        `- Never run \`git push\`, never modify branches outside this worktree, and never touch \`.git/\` metadata directly.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n"),
    );
  }

  // 2. Portable SKILL.md injection (cross-harness uniform).
  if (input.skillName) {
    const loaded = loadSkillPromptContent(input.projectRoot, input.skillName);
    if (loaded) {
      sections.push(`### Active Skill: ${loaded.skill.name}\n${clipHeadTailUtf8(loaded.content, 8000, 4000).text}`);
    }
  }

  // 3. Optional plan.md pointer + excerpt.
  if (planContent && planContent.trim()) {
    const clipped = clipHeadTailUtf8(planContent.trim(), 4000, 2000).text;
    sections.push(`### Current Task Plan (\`${planFile}\`)\n${clipped}`);
  }

  // 4. Context continuity (WB-26 dual-layer delta or fresh handoff summary).
  const priorMessages = input.excludeMessageId
    ? input.task.messages.filter((m) => m.id !== input.excludeMessageId)
    : input.task.messages;

  if (input.handoffMode === "native_resume") {
    const delta = formatRecentHistory(priorMessages, input.lastSyncedMessageId, 8000);
    if (delta) {
      sections.push(`### New Conversation Context Since Your Last Turn\n${delta}`);
    }
  } else {
    if (input.task.compactedSummary) {
      sections.push(`### Compacted Prior Context\n${input.task.compactedSummary}`);
    }
    const originalRequest = priorMessages.find(isUserRequest);
    if (originalRequest) sections.push(formatOriginalRequest(originalRequest));
    const history = formatRecentHistory(
      originalRequest ? priorMessages.filter((message) => message !== originalRequest) : priorMessages,
      undefined,
      10_000,
    );
    if (history) {
      sections.push(`### Recent Conversation History\n${history}`);
    }
  }

  // 5. References & Attachments.
  const mentionBlock = formatMentions(input.mentions);
  if (mentionBlock) sections.push(mentionBlock);
  const attachBlock = formatAttachments(input.projectRoot, input.task.id, input.attachments);
  if (attachBlock) sections.push(attachBlock);

  // 6. Dynamic user message at the tail (maximizes prompt prefix caching).
  sections.push(`### User Message\n${input.userText}`);

  return sections.join("\n\n");
}

export function buildHealPrompt(input: {
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  checks: TaskChecksSnapshot;
  attempt: number;
  handoffMode: RunHandoffMode;
  outputLanguage?: OutputLanguage;
}): string {
  const failed = input.checks.results.filter((r) => !r.passed);
  const failureBlocks = failed
    .map((r) => {
      const clipped = clipHeadTailUtf8(r.outputPreview, 1500, 2500).text;
      return [
        `#### Failed Check: ${r.name} (\`${r.command}\`)`,
        `- Exit code: ${r.timedOut ? "TIMEOUT" : String(r.exitCode ?? "unknown")}`,
        "```text",
        clipped || "(no output)",
        "```",
      ].join("\n");
    })
    .join("\n\n");

  const strategyNote =
    input.attempt >= 2
      ? "This is retry attempt #2 in a fresh session. Step back, re-examine root causes from scratch, and avoid repeating the previous fix."
      : "Fix the root cause cleanly without weakening or skipping assertions, then re-verify.";

  return [
    `Automatic project checks failed after your recent edits in task \`${input.task.id}\` (\`${input.codeRoot}\`).`,
    strategyNote,
    languageDirective(input.outputLanguage),
    failureBlocks,
  ].join("\n\n");
}

export function buildReviewPrompt(input: {
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  diffText: string;
  changedFiles: string[];
  baselineHead: string | null;
  codeTreeHash: string | null;
  userFocus?: string;
  outputLanguage?: OutputLanguage;
}): string {
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const clippedDiff = clipHeadTailUtf8(input.diffText || "(no diff)", 24_000, 12_000).text;
  const userRequests = input.task.messages.filter(isUserRequest);
  const originalRequest = userRequests[0];
  const recentRequests = userRequests
    .slice(Math.max(1, userRequests.length - 4))
    .map((m) => clipHeadTailUtf8(m.text, 3000, 2000).text);
  const checks = input.task.latestChecks;

  const sections: string[] = [
    [
      `You are an independent heterogeneous **Code Reviewer** inspecting Workbench task \`${input.task.id}\` ("${input.task.title}").`,
      `- Workspace: \`${input.codeRoot}\` (read-only: DO NOT modify repository files or leave background processes running).`,
      `- Focus on real bugs, regressions, security issues, missing edge cases, and test validity. Avoid nitpicks.`,
      `- Trace confirmed issues through related callers and edge cases. A pre-existing issue that this task does not make worse must not affect the verdict.`,
      `- Recheck previous findings against the current code. For each remaining finding, give a concrete condition and observable impact.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n"),
  ];

  if (originalRequest) sections.push(formatOriginalRequest(originalRequest));
  if (recentRequests.length) {
    sections.push(`### Recent User Clarifications and Fix Requests\n${recentRequests.join("\n\n---\n\n")}`);
  }
  if (planContent?.trim()) {
    sections.push(`### Task Plan\n${clipHeadTailUtf8(planContent.trim(), 4000, 1500).text}`);
  }
  if (input.userFocus?.trim()) {
    sections.push(`### Specific Review Request\n${input.userFocus.trim()}`);
  }
  const previousFindings = input.task.latestReview?.findings;
  if (previousFindings?.length) {
    sections.push(`### Previous Findings to Recheck\n${previousFindings.map((f) => `- ${f.title}`).join("\n")}`);
  }
  if (input.codeTreeHash && checks?.codeTreeHash === input.codeTreeHash) {
    sections.push(
      `### Checks on This Code Snapshot (not proof of coverage)\n${checks.results.map((r) => `- ${r.name}: ${r.passed ? "passed" : "failed"}`).join("\n")}`,
    );
  }
  sections.push(
    `### Changed Files (${input.changedFiles.length})\n${input.changedFiles.slice(0, 60).map((f) => `- \`${f}\``).join("\n") || "(none)"}`,
  );
  const baseline = input.baselineHead ? ` (relative to \`${input.baselineHead}\`)` : "";
  sections.push(`### Worktree Diff${baseline}\n\`\`\`diff\n${clippedDiff}\n\`\`\``);
  sections.push(
    [
      "### Output Format",
      "Provide a concise review in Markdown, followed by a fenced `workbench-review` JSON block:",
      "```workbench-review",
      JSON.stringify(
        {
          verdict: "pass | concern | block",
          summary: "One-line conclusion",
          findings: [
            {
              id: "F-1",
              severity: "high | medium | low",
              title: "Short issue title",
              detail: "Why it matters",
              files: ["path/to/file.ts"],
              suggestion: "How to fix",
            },
          ],
        },
        null,
        2,
      ),
      "```",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

export function parseReviewReportFromReply(input: {
  replyText: string;
  reviewerHarness: string;
  reviewerModel: string;
  reviewedCodeTreeHash: string | null;
  reviewedCommit?: string;
  reviewerSessionId?: string;
}): ReviewReport {
  const raw = input.replyText.trim();
  const blockRe = /```workbench-review\s*\n([\s\S]*?)```/i;
  const match = blockRe.exec(raw);

  let verdict: ReviewVerdict = "pass";
  let summary = "";
  let findings: ReviewFinding[] | undefined;
  let verifiedChecks: ReviewVerifiedCheck[] | undefined;

  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      if (parsed.verdict === "pass" || parsed.verdict === "concern" || parsed.verdict === "block") {
        verdict = parsed.verdict;
      }
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        summary = sanitizeOutput(parsed.summary.trim(), 2000).text;
      }
      if (Array.isArray(parsed.findings)) {
        findings = parsed.findings
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item, idx) => ({
            id: typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 32) : `F-${idx + 1}`,
            severity:
              item.severity === "high" || item.severity === "medium" || item.severity === "low"
                ? item.severity
                : "medium",
            title: sanitizeOutput(String(item.title ?? "Review finding"), 300).text,
            ...(typeof item.detail === "string" && item.detail.trim()
              ? { detail: sanitizeOutput(item.detail.trim(), 2000).text }
              : {}),
            ...(Array.isArray(item.files)
              ? { files: item.files.filter((f): f is string => typeof f === "string").slice(0, 12) }
              : {}),
            ...(typeof item.suggestion === "string" && item.suggestion.trim()
              ? { suggestion: sanitizeOutput(item.suggestion.trim(), 1500).text }
              : {}),
          }));
      }
      if (Array.isArray(parsed.verifiedChecks)) {
        verifiedChecks = parsed.verifiedChecks
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item) => ({
            name: sanitizeOutput(String(item.name ?? item.criterionId ?? "check"), 160).text,
            status:
              item.status === "passed" || item.status === "failed" || item.status === "skipped"
                ? item.status
                : "skipped",
            ...(typeof item.method === "string" ? { method: sanitizeOutput(item.method, 300).text } : {}),
            ...(typeof item.evidence === "string" ? { evidence: sanitizeOutput(item.evidence, 600).text } : {}),
          }));
      }
    } catch {
      // Fall through to plain markdown fallback.
    }
  }

  const markdown = raw.replace(blockRe, "").trim() || raw || "已完成代码审查。";
  if (!summary) {
    const firstLine = markdown.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "已完成代码审查";
    summary = sanitizeOutput(firstLine.replace(/^#+\s*/, "").trim(), 400).text;
    if (!match) {
      if (/\bblock\b|严重缺陷|阻塞/i.test(markdown)) verdict = "block";
      else if (/\bconcern\b|潜在风险|建议修改/i.test(markdown)) verdict = "concern";
    }
  }

  return {
    id: `rev-${randomBytes(4).toString("hex")}`,
    reviewerHarness: input.reviewerHarness,
    reviewerModel: input.reviewerModel,
    verdict,
    summary,
    markdown,
    ...(findings && findings.length > 0 ? { findings } : {}),
    ...(verifiedChecks && verifiedChecks.length > 0 ? { verifiedChecks } : {}),
    reviewedCodeTreeHash: input.reviewedCodeTreeHash,
    ...(input.reviewedCommit ? { reviewedCommit: input.reviewedCommit } : {}),
    ...(input.reviewerSessionId ? { reviewerSessionId: input.reviewerSessionId } : {}),
    reviewedAt: Date.now(),
  };
}

export function summarizeTraceSteps(events: readonly RunTraceEvent[]): TaskMessageStepSummary | undefined {
  let readFiles = 0;
  const editedSet = new Set<string>();
  let commandsRun = 0;
  let commandsFailed = 0;
  let totalTools = 0;
  let thinkingCount = 0;

  for (const ev of events) {
    if (ev.type === "thinking") {
      thinkingCount += 1;
    } else if (ev.type === "tool.start") {
      totalTools += 1;
      if (ev.category === "read" || ev.category === "search") {
        readFiles += 1;
      } else if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) editedSet.add(f);
      } else if (ev.category === "bash") {
        commandsRun += 1;
      }
    } else if (ev.type === "tool.end") {
      if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) editedSet.add(f);
      }
      if (ev.category === "bash" && ev.isError) {
        commandsFailed += 1;
      }
    }
  }

  if (totalTools === 0 && thinkingCount === 0) return undefined;
  return {
    ...(thinkingCount > 0 ? { thinkingMs: thinkingCount * 1500 } : {}),
    readFiles,
    editedFiles: Array.from(editedSet).slice(0, 20),
    commandsRun,
    commandsFailed,
    totalTools,
  };
}
