import * as path from "node:path";
import { attachmentFileName, formatAttachmentSize } from "../core/attachments.ts";
import { getVerificationEvidence } from "../core/engine.ts";
import { buildOutputLanguageDirective, buildResumeLanguageReminder, type ResolvedOutputLanguage } from "../core/language.ts";
import { resolveCodeRoot } from "../core/sandbox.ts";
import { WORKBENCH_DIR, type AgentAction, type AgentRunRecord, type AttachmentMeta, type ProjectThread, type RequirementDetail, type RequirementSummary, type RunHandoffMode } from "../core/types.ts";
import { sanitizeOutput } from "../core/validate.ts";
import { extractDesignSummaryExcerpt } from "./context_pack.ts";
import type { ConflictHandoffContext } from "./handoff.ts";

export interface PromptBuildInput {
  action: AgentAction;
  root?: string;
  requirementId?: string;
  message?: string;
  anchor?: string;
  mode?: "ask" | "refine";
  resolveConflict?: boolean;
  conflictContext?: ConflictHandoffContext;
}

export interface PromptBuildOptions {
  resumedSession?: boolean;
  /** True when `implement` directly reuses the healthy `design` native session in Turbo mode. */
  resumedFromDesign?: boolean;
  /** Active code directory when `resumedFromDesign` switches from main repo to isolated worktree. */
  resumedCodeRoot?: string;
  /** Pre-loaded bounded target code context pack extracted from design.md for Turn-1 coding start. */
  targetCodeContextPack?: string;
  /** Review execution tier (`static_fast` skips redundant server/test boot when tests already passed). */
  reviewMode?: "static_fast" | "active_full";
  /** Pre-inlined unified git diff for coding reviews so small/medium reviews converge in 1-2 turns. */
  inlinedDiff?: string;
  outputLanguage?: ResolvedOutputLanguage;
  fastCommand?: string | null;
  fullCommand?: string | null;
  /** Spec hash from the resumed run; when different from current, prompts agent to re-read spec.md/design.md. */
  previousSpecHash?: string | null;
  /** Prior reviewed commit SHA when performing an exact incremental re-review (`fromCommit..HEAD`). */
  incrementalReviewFromCommit?: string | null;
  /** Intervening runs executed by other models since this native session last synced (WB-26). */
  crossModelDeltaRuns?: AgentRunRecord[];
  /** Intervening discussions recorded since this native session last synced (WB-26). */
  crossModelDeltaDiscussions?: RequirementDetail["state"]["discussions"];
}

export const MAX_REQ_DELTA_RUNS = 6;
export const MAX_REQ_DELTA_DISCUSSIONS = 6;
export const MAX_REQ_DELTA_CHARS = 1800;
export const MAX_THREAD_DELTA_MESSAGES = 12;
export const MAX_THREAD_DELTA_BYTES = 5500;

export function formatRequirementDeltaBlock(
  deltaRuns: AgentRunRecord[],
  deltaDiscussions: RequirementDetail["state"]["discussions"] | undefined,
  isEn: boolean,
): { text: string; fits: boolean } {
  const safeDiscussions = deltaDiscussions ?? [];
  if (deltaRuns.length === 0 && safeDiscussions.length === 0) {
    return { text: "", fits: true };
  }
  const deltaLines: string[] = [
    isEn
      ? "**Cross-Model Activity Since Your Last Turn (Delta)**:"
      : "**自你上次运行以来的跨模型执行增量**：",
  ];
  for (const r of deltaRuns) {
    const codeFlag = r.codeChanged ? (isEn ? " (code changed)" : "（代码已改动）") : "";
    const commitFlag = r.wipCommitHash ? ` @ ${r.wipCommitHash.slice(0, 7)}` : "";
    const errFlag = r.errorSummary ? `: ${sanitizeOutput(r.errorSummary, 160).text}` : "";
    deltaLines.push(`- [${r.action}] ${r.harness}/${r.model} → ${r.status}${codeFlag}${commitFlag}${errFlag}`);
  }
  for (const d of safeDiscussions) {
    const anchor = d.anchor ? `[${d.anchor}] ` : "";
    const modeTag = d.kind === "steer" ? "steer" : d.mode;
    const body = d.kind === "steer"
      ? d.message
      : sanitizeOutput(d.message.replace(/\s+/g, " ").trim(), 220).text;
    deltaLines.push(`- (${d.actor}/${modeTag}) ${anchor}${body}`);
  }
  const text = deltaLines.join("\n");
  const fits =
    deltaRuns.length <= MAX_REQ_DELTA_RUNS &&
    safeDiscussions.length <= MAX_REQ_DELTA_DISCUSSIONS &&
    text.length <= MAX_REQ_DELTA_CHARS;
  return { text, fits };
}

/** Builds a concise, high-signal continuation context for native session resume. */
export function buildCompactResumeContext(
  detail: RequirementDetail,
  input: PromptBuildInput,
  outputLanguage: ResolvedOutputLanguage,
  options: {
    resumedFromDesign?: boolean;
    resumedCodeRoot?: string;
    previousSpecHash?: string | null;
    crossModelDeltaRuns?: AgentRunRecord[];
    crossModelDeltaDiscussions?: RequirementDetail["state"]["discussions"];
  } = {},
): string {
  const { state, validity } = detail;
  const itemDirHint = `${WORKBENCH_DIR}/items/${state.id}`;
  const isEn = outputLanguage === "en";
  const parts: string[] = [
    isEn
      ? `- **Stage**: \`${state.stage}\` | **Rev**: ${state.revision} (native session resume; latest brief at \`${itemDirHint}/handoff.md\`)`
      : `- **当前阶段**：\`${state.stage}\` | **版本**：rev ${state.revision}（当前为同会话原生续接，最新上下文指引见 \`${itemDirHint}/handoff.md\`）`,
    buildResumeLanguageReminder(outputLanguage),
  ];

  if (options.resumedFromDesign) {
    const cwdHint = options.resumedCodeRoot
      ? isEn
        ? ` Active working directory is \`${options.resumedCodeRoot}\` — edit files ONLY under this directory.`
        : ` 当前隔离工作目录为 \`${options.resumedCodeRoot}\`，请仅在此目录内修改代码。`
      : "";
    parts.push(
      isEn
        ? `- **Design Approved (Reusing Design Session)**: The human approved the design you just authored. Implement directly without re-reading unchanged files.${cwdHint}`
        : `- **方案已批准（复用设计会话）**：人类已批准你刚撰写的方案，可直接开始编码实现，无需重复读取未变更源码。${cwdHint}`,
    );
    if (state.humanDecisions && state.humanDecisions.length > 0) {
      parts.push(isEn ? "**Adopted Human Decisions (Authoritative)**:" : "**人类已采纳决策（权威裁决）**：");
      for (const dec of state.humanDecisions) {
        parts.push(`- **${dec.id}** ${dec.question} → **${dec.answer}**`);
      }
    }
  }

  if (options.previousSpecHash && options.previousSpecHash !== state.specHash) {
    parts.push(
      isEn
        ? `- **Document Updated**: \`${itemDirHint}/spec.md\` or criteria changed since your last turn; re-read \`${itemDirHint}/spec.md\` and \`${itemDirHint}/design.md\` before editing.`
        : `- **规范/方案已更新**：自上次运行以来需求规范或验收条件有变更，请先重读 \`${itemDirHint}/spec.md\` 与 \`${itemDirHint}/design.md\`。`,
    );
  }

  if (input.resolveConflict && input.conflictContext) {
    const cc = input.conflictContext;
    parts.push(
      isEn
        ? `- **Conflict Sync**: branch \`${cc.branch}\` is behind \`${cc.targetRef ?? cc.mainHead.slice(0, 7)}\` by ${cc.behindCount} commits; conflicting files: ${cc.conflictFiles.map((f) => `\`${f}\``).join(", ")}`
        : `- **冲突同步任务**：分支 \`${cc.branch}\` 落后 \`${cc.targetRef ?? cc.mainHead.slice(0, 7)}\` 共 ${cc.behindCount} 个提交；冲突文件：${cc.conflictFiles.map((f) => `\`${f}\``).join("、")}`,
    );
  }

  const failedEvs = [...validity.verifications]
    .reverse()
    .filter((v) => v.effectiveState === "failed")
    .slice(0, 3);
  if (failedEvs.length > 0) {
    const perExcerptChars = Math.max(600, Math.floor(2000 / failedEvs.length));
    for (const failedEv of failedEvs) {
      let excerpt = failedEv.record.outputPreview ?? "";
      if (input.root) {
        try {
          const full = getVerificationEvidence(input.root, state.id, failedEv.record.id);
          if (full.log.trim()) {
            excerpt = full.log.trim().slice(-perExcerptChars);
          }
        } catch {
          // Fallback to head+tail outputPreview.
        }
      }
      parts.push(
        isEn
          ? `- **Failed Verification**: \`${failedEv.record.command}\` (exit ${failedEv.record.exitCode}, full log \`${itemDirHint}/${failedEv.record.outputPath}\`)`
          : `- **最新失败验证**：\`${failedEv.record.command}\`（退出码 ${failedEv.record.exitCode}，完整日志 \`${itemDirHint}/${failedEv.record.outputPath}\`）`,
      );
      if (excerpt.trim()) {
        parts.push("```text");
        parts.push(sanitizeOutput(excerpt.trim().slice(-perExcerptChars), perExcerptChars).text);
        parts.push("```");
      }
    }
  }

  const emittedReview = Boolean(
    state.reviewReport && (state.reviewReport.verdict !== "pass" || input.action === "fix"),
  );
  if (emittedReview && state.reviewReport) {
    const rev = state.reviewReport;
    parts.push(
      isEn
        ? `- **Latest Cross-Model Review (${rev.verdict} / ${validity.reviewValidity.effectiveState})**: ${rev.summary}`
        : `- **最新跨模型审查（${rev.verdict} / ${validity.reviewValidity.effectiveState}）**：${rev.summary}`,
    );
    if (rev.findings && rev.findings.length > 0) {
      for (const f of rev.findings.slice(0, 10)) {
        const loc = f.files && f.files.length > 0 ? ` (${f.files.join(", ")})` : "";
        const detailHint = f.detail ? `：${f.detail}` : "";
        const fixHint = f.suggestion ? ` → ${isEn ? "Suggestion" : "建议"}: ${f.suggestion}` : "";
        parts.push(`  - [${f.severity}] \`${f.id}\` ${f.title}${loc}${detailHint}${fixHint}`);
      }
    }
  }

  const feedback = state.lastFeedback?.trim() ?? "";
  const extraMsg = input.message?.trim() ?? "";
  const reviewSummary = emittedReview ? state.reviewReport?.summary?.trim() ?? "" : "";
  const extraDuplicatesReview = Boolean(
    extraMsg && reviewSummary && extraMsg.includes(reviewSummary),
  );
  if (feedback && !(reviewSummary && feedback === reviewSummary)) {
    parts.push(isEn ? `- **Latest Feedback**: ${feedback}` : `- **最新打回意见**：${feedback}`);
  }
  if (
    extraMsg &&
    input.action !== "ask" &&
    extraMsg !== feedback &&
    !feedback.includes(extraMsg) &&
    !extraDuplicatesReview
  ) {
    parts.push(isEn ? `- **Additional Instruction**: ${extraMsg}` : `- **本次追加指令**：${extraMsg}`);
  }

  if (state.attachments && state.attachments.length > 0 && input.root) {
    const codeRoot = resolveCodeRoot(input.root, state.id);
    const attLines = state.attachments.slice(0, 6).map((meta) => {
      let fileName = meta.id;
      try {
        fileName = attachmentFileName(meta);
      } catch {
        // Fallback to ID.
      }
      const absPath = path.join(codeRoot, WORKBENCH_DIR, "items", state.id, "attachments", fileName);
      return `\`${absPath}\` (${meta.name}, ${formatAttachmentSize(meta.size)})`;
    });
    parts.push(isEn ? `- **Attachments**: ${attLines.join(", ")}` : `- **附件清单**：${attLines.join("、")}`);
  }

  const pendingNotes = (state.discussions ?? []).filter((d) => !d.resolved);
  const pendingIds = new Set(pendingNotes.slice(-6).map((d) => d.id));
  const deltaRuns = options.crossModelDeltaRuns ?? [];
  const deltaDiscussions = (options.crossModelDeltaDiscussions ?? []).filter((d) => !pendingIds.has(d.id));
  const deltaBlock = formatRequirementDeltaBlock(deltaRuns, deltaDiscussions, isEn);
  if (deltaBlock.text) {
    parts.push(deltaBlock.text.slice(0, MAX_REQ_DELTA_CHARS));
  }

  if (pendingNotes.length > 0) {
    parts.push(isEn ? "**Unresolved Annotations**:" : "**待处理批注/讨论**：");
    for (const d of pendingNotes.slice(-6)) {
      parts.push(`- (${d.actor}/${d.mode}) ${d.anchor ? `[${d.anchor}] ` : ""}${d.message}`);
    }
  }
  return parts.join("\n");
}

/**
 * Single unified prompt builder for Hub Executor CLI runs.
 * Gives agents native file-read/edit freedom while keeping Workbench's deterministic gates in the host.
 */
export function buildExecutionPrompt(
  detail: RequirementDetail,
  handoffMarkdown: string,
  input: PromptBuildInput,
  options: PromptBuildOptions = {},
): string {
  const reqId = detail.state.id;
  const itemDirHint = `${WORKBENCH_DIR}/items/${reqId}`;
  const lang: ResolvedOutputLanguage = options.outputLanguage ?? "zh-CN";
  const isEn = lang === "en";
  const fastVerifyHint = options.fastCommand
    ? `\`${options.fastCommand}\` ${isEn ? "or lightweight checks" : "或相关轻量检查"}`
    : isEn
      ? "lightweight type/lint checks"
      : "轻量类型/语法检查";

  if (input.action === "ask") {
    const hasDesign = Boolean(detail.designMarkdown.trim());
    const unresolvedCount = (detail.state.discussions ?? []).filter(
      (d) => d.actor === "human" && d.mode === "refine" && (!d.kind || d.kind === "annotation") && !d.resolved,
    ).length;
    const compactAskContext = isEn
      ? [
          `- **Requirement**: ${reqId} (${detail.state.title}) | **Stage**: \`${detail.state.stage}\` | **Track**: \`${detail.state.track}\``,
          `- **On-demand references (read ONLY if needed)**: \`${itemDirHint}/spec.md\`, \`${itemDirHint}/design.md\` (${hasDesign ? "drafted" : "not drafted yet"}), \`${itemDirHint}/handoff.md\`${unresolvedCount > 0 ? ` (${unresolvedCount} pending annotation(s))` : ""}`,
        ].join("\n")
      : [
          `- **需求**：${reqId}（${detail.state.title}）| **阶段**：\`${detail.state.stage}\` | **轨道**：\`${detail.state.track}\``,
          `- **按需参考位置（仅在需要时查阅）**：\`${itemDirHint}/spec.md\`、\`${itemDirHint}/design.md\`（${hasDesign ? "已起草" : "尚未起草"}）、\`${itemDirHint}/handoff.md\`${unresolvedCount > 0 ? `（含待处理批注 ${unresolvedCount} 条）` : ""}`,
        ].join("\n");

    const askDelta = options.resumedSession
      ? formatRequirementDeltaBlock(
          options.crossModelDeltaRuns ?? [],
          options.crossModelDeltaDiscussions ?? [],
          isEn,
        ).text
      : "";
    return (
      isEn
        ? [
            `You are in read-only Q&A discussion mode for requirement ${reqId} (${detail.state.title}).`,
            "- Perform read-only exploration at most; NEVER modify repository files or requirement state.",
            "- Match your response depth and tool usage to the user's message: for greetings (e.g. 'hi', 'hello'), small talk, status checks, or general conceptual questions that do not require inspecting files, reply concisely and naturally WITHOUT reading files, running commands, or summarizing the requirement unprompted.",
            "- Only read the minimal necessary files on demand when the user's specific question requires verifying requirement docs or source code, and stay tightly focused on what was asked.",
            buildOutputLanguageDirective(lang, "ask"),
            "",
            ...(options.resumedSession
              ? [
                  `(Native session resume; on-demand context brief at \`${itemDirHint}/handoff.md\`)`,
                  ...(askDelta ? ["", askDelta.slice(0, MAX_REQ_DELTA_CHARS)] : []),
                ]
              : [compactAskContext]),
            "",
            input.anchor ? `Anchor: ${input.anchor}` : "",
            `Question: ${input.message?.trim() || "Explain the core design approach and main risks."}`,
          ]
        : [
            `你当前处于「只读问答探讨」模式，关联工作台需求 ${reqId}（${detail.state.title}）。`,
            "- 严格保持只读：严禁修改任何仓库文件或需求状态。",
            "- 按问题意图自适应回答深度与工具调用：若用户只是打招呼（如 hi / 你好）、寒暄或提问无需查代码的常规问题，请直接简明自然地回复，不要主动读取文件、运行命令或长篇大论分析需求内容。",
            "- 仅当用户问题确实需要核对需求文档或源码细节时，再按需只读查阅最相关的文件，并紧扣问题本身作答。",
            buildOutputLanguageDirective(lang, "ask"),
            "",
            ...(options.resumedSession
              ? [
                  `（同会话原生续接；按需上下文简报位于 \`${itemDirHint}/handoff.md\`）`,
                  ...(askDelta ? ["", askDelta.slice(0, MAX_REQ_DELTA_CHARS)] : []),
                ]
              : [compactAskContext]),
            "",
            input.anchor ? `提问锚点：${input.anchor}` : "",
            `用户问题：${input.message?.trim() || "请解释当前技术方案的核心思路与风险点。"}`,
          ]
    )
      .filter(Boolean)
      .join("\n");
  }

  if (input.action === "review") {
    // WB-22 / FLOW §1.3: independent heterogeneous design review when stage === "planning" and design exists
    if (detail.state.stage === "planning" && detail.state.designHash !== "") {
      const hasOriginalGoal = Boolean(
        detail.state.originalGoal?.trim() && detail.state.originalGoal.trim() !== detail.specMarkdown.trim(),
      );
      const specInline = detail.specMarkdown.trim().slice(0, 4096);
      const designInline = detail.designMarkdown.trim().slice(0, 8192);
      return (
        isEn
          ? [
              `Act as an independent Cross-Model Design Reviewer performing a read-only architecture & plan review for ${reqId} (${detail.state.title}).`,
              "",
              "Design Review Guidelines:",
              `1. Inspect \`${itemDirHint}/spec.md\`, \`${itemDirHint}/design.md\`, declared acceptance criteria, and any adopted human decisions (inlined below).`,
              "2. Do NOT modify any repository files. Focus on alignment with original user intent, missing critical edge cases, public contract/migration risks, and over-engineering.",
              "3. Distinguish severities: `block` only for confirmed architectural flaws, contract breakages, security/data-loss risks, or direct misalignment with the goal; `concern` for trade-offs worth human attention; `low` for minor suggestions (return `pass` when sound).",
              "",
              buildOutputLanguageDirective(lang, "review"),
              "",
              "Append a structured JSON verdict block at the end of your response:",
              '```json\n{"verdict":"pass"|"concern"|"block","summary":"One-sentence core design review summary in English","findings":[{"id":"DF-1","severity":"high"|"medium"|"low","title":"Short design issue title","detail":"Concrete risk or misalignment","suggestion":"Actionable design adjustment"}]}\n```',
              "",
              ...(hasOriginalGoal ? ["### Original User Goal (read-only)", "```markdown", detail.state.originalGoal!.trim().slice(0, 2048), "```", ""] : []),
              ...(specInline ? [`### Spec (\`${itemDirHint}/spec.md\`)`, "```markdown", specInline, "```", ""] : []),
              ...(designInline ? [`### Design (\`${itemDirHint}/design.md\`)`, "```markdown", designInline, "```", ""] : []),
              handoffMarkdown,
            ]
          : [
              `请作为独立异构方案评审者（Cross-Model Design Reviewer），对工作台需求 ${reqId}（${detail.state.title}）的技术方案执行只读评审。`,
              "",
              "方案评审要求：",
              `1. 核对 \`${itemDirHint}/spec.md\`、\`${itemDirHint}/design.md\`、验收条件与人类已采纳决策（正文已内联如下），可按需只读查看相关源码验证假设。`,
              "2. 严禁修改任何仓库文件或提交提案。聚焦真实架构漏洞、与原始需求偏离、公共契约/数据安全风险、关键边界遗漏及过度设计。",
              "3. 严格区分严重度：`block` 仅用于确定性架构缺陷、契约破坏、数据/安全风险或明显偏离原始目标；`concern` 用于值得人类权衡的风险点；非关键建议放 `findings`（`low`）并直接给 `pass`。",
              "",
              buildOutputLanguageDirective(lang, "review"),
              "",
              "请在输出末尾附上一个结构化结论 JSON 块：",
              '```json\n{"verdict":"pass"|"concern"|"block","summary":"用简体中文写出的一句话方案评审核心结论","findings":[{"id":"DF-1","severity":"high"|"medium"|"low","title":"简明方案问题","detail":"具体风险或偏离点","suggestion":"可执行的方案修订建议"}]}\n```',
              "",
              ...(hasOriginalGoal ? ["### 人类原始需求原话（只读参考）", "```markdown", detail.state.originalGoal!.trim().slice(0, 2048), "```", ""] : []),
              ...(specInline ? [`### 需求规范（\`${itemDirHint}/spec.md\`）`, "```markdown", specInline, "```", ""] : []),
              ...(designInline ? [`### 技术方案（\`${itemDirHint}/design.md\`）`, "```markdown", designInline, "```", ""] : []),
              handoffMarkdown,
            ]
      )
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");
    }

    const isReReview = Boolean(detail.state.reviewReport && detail.state.reviewReport.verdict !== "pass");
    const incCommit = options.incrementalReviewFromCommit?.trim() || null;
    const isStaticFast = options.reviewMode === "static_fast";
    const incHintEn = incCommit
      ? ` Focus first on the exact incremental diff since your prior review (\`git diff ${incCommit.slice(0, 7)}..HEAD\`, also summarized below) and verify each prior blocking finding plus adjacent behavior for regressions.`
      : "";
    const incHintZh = incCommit
      ? ` 请优先核查自上轮审查以来的精确增量 Diff（\`git diff ${incCommit.slice(0, 7)}..HEAD\`，下文已附摘要），逐条确认上轮阻塞项是否已附回归验证并关闭，同时检查本次改动触及的相邻行为是否回归。`
      : "";
    const reReviewRuleEn = isReReview
      ? `5. Re-review convergence: first verify whether every item in the prior review checklist was resolved with regression coverage/evidence and whether the fix introduced any regression.${incHintEn} Do NOT expand scope beyond \`spec.md\` or raise new \`block\` verdicts for speculative edge cases outside the requirement; put non-essential suggestions under \`low\` and return \`pass\` once prior blockers are closed with no confirmed regressions.`
      : "";
    const reReviewRuleZh = isReReview
      ? `5. 复审收敛原则：优先逐条核验「上轮审查问题清单」是否已修复并提供回归用例或可复现验证证据，以及本次修复是否引入新回归。${incHintZh} 严禁在复审中脱离 \`spec.md\` 范围不断拔高要求或为极端边界场景新增 \`block\`。非必需优化放 \`low\` 建议，若上轮阻塞项已关闭且无新增确定性缺陷，请直接给 \`pass\`。`
      : "";

    const reviewInlineParts: string[] = [];
    if (!options.resumedSession && !incCommit) {
      const specSnippet = sanitizeOutput(detail.specMarkdown.trim(), 3072);
      if (specSnippet.text) {
        reviewInlineParts.push(
          isEn ? `### Inlined Spec (\`${itemDirHint}/spec.md\`)` : `### 已内联需求规范（\`${itemDirHint}/spec.md\`）`,
          "```markdown",
          specSnippet.text,
          "```",
          "",
        );
      }
      const designExcerpt = extractDesignSummaryExcerpt(detail.designMarkdown, 2048);
      if (designExcerpt) {
        reviewInlineParts.push(
          isEn ? `### Design Summary (\`${itemDirHint}/design.md\`)` : `### 技术方案速览（\`${itemDirHint}/design.md\`）`,
          "```markdown",
          designExcerpt,
          "```",
          "",
        );
      }
      if (options.inlinedDiff?.trim()) {
        const diffClipped = sanitizeOutput(options.inlinedDiff.trim(), 16 * 1024);
        reviewInlineParts.push(
          isEn
            ? `### Inlined Git Diff${diffClipped.truncated ? " (truncated; run `git diff` for remainder)" : " (complete)"}`
            : `### 已内联 Git Diff${diffClipped.truncated ? "（已截断，如需其余内容可运行 git diff）" : "（完整差异）"}`,
          "```diff",
          diffClipped.text,
          "```",
          "",
        );
      }
    }

    const reviewGuideline2En = isStaticFast
      ? "2. Fast Static Review Mode: all required automated checks already passed and the spec, design summary, and diff are inlined below. Converge in 1–2 turns directly from the inlined materials WITHOUT booting ephemeral servers or re-running passing test suites; only read extra source files on demand when verifying a suspected real bug."
      : `2. Reuse matching verification logs under \`${itemDirHint}/evidence/\` first; keep review concise and time-boxed. Only when key automated checks are missing/stale/skipped, or when runtime/UI behavior genuinely cannot be verified from existing passing tests and diff, run ${fastVerifyHint} or a minimal synchronous check — do NOT author large ad-hoc server harnesses when existing targeted tests already passed.`;
    const reviewGuideline2Zh = isStaticFast
      ? "2. 轻量静态直投模式：必需自动化检查已全部通过，且规范、方案速览与代码 Diff 已内联在下文。请直接基于内联材料在 1–2 轮内快速收敛给出高信噪比审查结论，**无需启动临时服务或重跑已通过的测试套件**；仅在发现疑似确定性缺陷且需核实上下文时再按需只读查阅源码。"
      : `2. 优先复用匹配证据并保持审查精炼克制：先核验 \`${itemDirHint}/evidence/\` 中与当前代码快照一致的验证日志；仅当关键自动化证据缺失、过期、被跳过，或存在单靠代码与已通过定向测试无法判断的运行态疑点时，才在同一命令内同步运行${fastVerifyHint}或最小化实测，禁止在已有定向测试通过时再从零编写大型临时服务脚本。`;

    return (
      isEn
        ? [
            `Act as an independent Cross-Model Reviewer performing a read-only Code Review for ${reqId} (${detail.state.title}).`,
            "",
            "Review Guidelines:",
            `1. Inspect \`${itemDirHint}/spec.md\`, \`${itemDirHint}/design.md\`, actual Git Diff (inlined below when available, or \`wb_get({ id: "${reqId}", includeDiff: true })\`), and verification evidence.`,
            reviewGuideline2En,
            "3. Repository files MUST stay read-only (`git diff` untouched) and do NOT leave background commands (`&` / `run_in_background`) or orphan servers running. Any ephemeral server or browser process started during active verification MUST be stopped within the same command before exit (e.g. `trap 'kill $PID 2>/dev/null || true' EXIT`). If `$WORKBENCH_SCREENSHOT_OUT_DIR` is set, save UI verification screenshots (`*.png`/`*.jpg`) there to attach them automatically to `screenshots/evidence`. Focus on real bugs, missing requirements, security issues, or test tampering.",
            "4. Distinguish severities strictly within `spec.md` scope: `block` only for confirmed functional bugs, data/security risks, or unmet automated criteria (for every `block` finding, include minimal reproduction and expected behavior in `detail`/`suggestion`). Manual verification items (`kind: \"manual\"`) are checked by a human AFTER review — seeing them `unverified` during code review is normal and MUST NEVER be marked `block` or `high`. Out-of-scope architecture or non-goal items excluded by `spec.md` MUST NEVER receive `block` (at most `low` advisory findings); use `pass` when acceptable. Report every verified or skipped criterion in `verifiedChecks`.",
            reReviewRuleEn,
            "",
            buildOutputLanguageDirective(lang, "review"),
            "",
            "Append a structured JSON verdict block at the end of your response:",
            '```json\n{"verdict":"pass"|"concern"|"block","summary":"One-sentence core review summary in English","findings":[{"id":"F-1","severity":"high"|"medium"|"low","title":"Short issue title","detail":"Minimal reproduction and expected behavior","criterionIds":["AC-1"],"files":["src/path.ts:10"],"suggestion":"Concrete fix"}],"verifiedChecks":[{"criterionId":"AC-1","status":"passed"|"failed"|"skipped","method":"Command / HTTP / Browser check","evidence":"Observed exit code, HTTP status, or skip reason"}]}\n```',
            "",
            ...reviewInlineParts,
            handoffMarkdown || `Authoritative files: \`${itemDirHint}/spec.md\`, \`${itemDirHint}/design.md\`, \`${itemDirHint}/evidence/\`.`,
          ]
        : [
            `请作为独立代码审查者（Cross-Model Reviewer）对工作台需求 ${reqId}（${detail.state.title}）执行只读 Code Review（${isStaticFast ? "轻量静态直投" : "Active Code Review · 静态审查 + 自包含运行态主动核验"}）。`,
            "",
            "审查要求：",
            `1. 核对 \`${itemDirHint}/spec.md\`、\`${itemDirHint}/design.md\`、实际 Git Diff（下文已按需内联，必要时可调用 \`wb_get({ id: "${reqId}", includeDiff: true })\`）与验收证据。`,
            reviewGuideline2Zh,
            "3. 禁止修改任何仓库代码，禁止在后台运行命令（如 `&` 或 `run_in_background`）或遗留孤儿进程/等待外部通知；主动启动的临时服务与浏览器必须在同一命令退出前清理回收（例如使用 `trap 'kill $PID 2>/dev/null || true' EXIT`）。如环境变量 `$WORKBENCH_SCREENSHOT_OUT_DIR` 已设置，可将页面实测截图（`*.png`/`*.jpg`）写入该目录以便自动收录到 `screenshots/evidence`。聚焦真实问题：实现是否满足需求、是否存在功能/安全缺陷、是否存在删改或跳过测试的迹象。",
            "4. 严格结合 `spec.md` 范围区分严重度：`block` 仅用于确定性功能故障、数据/安全风险或必需自动化验收条件未满足（每条阻塞项请在 `detail`/`suggestion` 中附上最小复现与预期行为）。标注为 `kind: \"manual\"` 的人工核验项由人类在代码审查之后手动核验，审查时处于 `unverified` 属正常状态，严禁将其列为 `block` 或 `high`；超出 `spec.md` 范围或非目标的系统架构建议也严禁打 `block`（最多放 `low` 建议）；若达标直接给 `pass`。请在 `verifiedChecks` 中逐项记录你已核验或跳过的验收条件结果。",
            reReviewRuleZh,
            "",
            buildOutputLanguageDirective(lang, "review"),
            "",
            "请在输出末尾附上一个结构化结论 JSON 块：",
            '```json\n{"verdict":"pass"|"concern"|"block","summary":"用简体中文写出的一句话核心审查结论","findings":[{"id":"F-1","severity":"high"|"medium"|"low","title":"简明问题描述","detail":"最小复现与预期行为","criterionIds":["AC-1"],"files":["src/path.ts:10"],"suggestion":"具体修复建议"}],"verifiedChecks":[{"criterionId":"AC-1","status":"passed"|"failed"|"skipped","method":"运行的命令 / 接口 / 浏览器检查","evidence":"观测到的退出码、状态码或跳过原因"}]}\n```',
            "",
            ...reviewInlineParts,
            handoffMarkdown || `权威文件：\`${itemDirHint}/spec.md\`、\`${itemDirHint}/design.md\`、\`${itemDirHint}/evidence/\`。`,
          ]
    )
      .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
      .join("\n");
  }

  if (input.action === "design") {
    const inlineSpecText = sanitizeOutput(detail.specMarkdown.trim(), 6144);
    const hasOriginalDiff = Boolean(
      detail.state.originalGoal?.trim() &&
        detail.state.originalGoal.trim() !== detail.specMarkdown.trim(),
    );
    const inlinedSpecBlock = !options.resumedSession
      ? [
          ...(hasOriginalDiff
            ? [
                isEn ? "### Original Human Request (Read-Only Reference)" : "### 人类原始需求原话（只读参考）",
                "```markdown",
                sanitizeOutput(detail.state.originalGoal!.trim(), 2048).text,
                "```",
                "",
              ]
            : []),
          isEn
            ? `### Inlined Specification (\`${itemDirHint}/spec.md\`)`
            : `### 已内联需求规范全文（\`${itemDirHint}/spec.md\`）`,
          "```markdown",
          inlineSpecText.text || (isEn ? "(empty)" : "（空）"),
          "```",
          ...(inlineSpecText.truncated
            ? [
                isEn
                  ? `> Truncated above; read \`${itemDirHint}/spec.md\` from disk if you need the remainder.`
                  : `> 上文已截断；如需后半部分请直接读取磁盘 \`${itemDirHint}/spec.md\`。`,
              ]
            : []),
        ].join("\n")
      : "";

    const contextBlock = options.resumedSession
      ? buildCompactResumeContext(detail, input, lang, {
          previousSpecHash: options.previousSpecHash,
          crossModelDeltaRuns: options.crossModelDeltaRuns,
          crossModelDeltaDiscussions: options.crossModelDeltaDiscussions,
        })
      : handoffMarkdown || (isEn ? `Read \`${itemDirHint}/spec.md\` and inspect the codebase.` : `请直接读取 \`${itemDirHint}/spec.md\` 并结合仓库现状调研。`);
    return (
      isEn
        ? [
            `Produce the specification refinement and technical design for ${reqId} (${detail.state.title}).`,
            "",
            "Workflow:",
            `1. The full \`spec.md\`, latest feedback, and unresolved annotations are already inlined below — do NOT run \`wb --help\` or \`wb get\`. Inspect only relevant source files (avoid redundant exploration or running full test suites); lightweight read-only checks are allowed.`,
            `2. Separate audiences cleanly between \`${itemDirHint}/spec.md\` and \`${itemDirHint}/design.md\`:`,
            `   - \`spec.md\` (for humans): write a plain-language behavior contract — current behavior vs. expected visible behavior after the change, explicit non-goals, and key boundaries/trade-offs; do NOT dump internal file paths, function names, or low-level type jargon into \`spec.md\`.`,
            `   - \`design.md\` (for coding & review agents): MUST begin at the top with a short \`## Human Summary\` section (3–5 concise plain-language bullets: core approach, user/system impact scope, key risks), followed by the technical implementation plan (adapt detail to complexity; skip boilerplate).`,
            "3. Append verifiable acceptance criteria in a fenced `workbench-criteria` JSON block at the end of `design.md`: ALL objectively verifiable behavior (logic, state transitions, API contracts, DOM interactions, persistence) MUST be automated via `command` checks (fast typecheck/lint + targeted unit/integration/headless browser tests). Do NOT put slow full-repository E2E suites in `required: true` unless the change alters shared core infrastructure across the whole repo (mark optional full-repo regression as `\"required\": false`). Strictly restrict `\"kind\":\"manual\"` to purely subjective visual/UX judgment or unmockable external environments, default it to `\"required\":false` unless explicitly requested by the human, and briefly state why it cannot be automated:",
            '```workbench-criteria\n[{"id":"AC-1","description":"Core behavior passes targeted test","required":true,"command":"bun test tests/feature.test.ts"},{"id":"AC-2","description":"Subjective visual polish check (optional; cannot be automated cleanly)","required":false,"kind":"manual","steps":"Open workspace page and verify visual alignment"}]\n```',
            "4. ONLY when genuine product trade-offs or irreversible architectural forks require human sign-off (NEVER for obvious consistency tweaks where one best practice is clear — apply the obvious choice directly and summarize it in `design.md`), append an optional `workbench-decisions` JSON block (2-4 options per item, marking one `recommended: true`); when pending decisions exist, you may defer criteria until resolved:",
            '```workbench-decisions\n[{"id":"D-1","question":"Choose storage strategy?","options":[{"id":"opt-a","label":"SQLite local file","description":"Zero external dependency","recommended":true},{"id":"opt-b","label":"JSON file","description":"Simpler diff"}]}]\n```',
            "5. Optional context pack: list exact target files/symbols to edit in `design.md` (backtick paths or a `workbench-context` JSON block `{\"files\":[\"src/...\"],\"symbols\":[\"fn\"]}`) so the coding phase can pre-load them on Turn 1. Design only in this turn — do NOT edit business source code. End the turn once design.md is written; Workbench will automatically sync and submit it for human approval.",
            "",
            buildOutputLanguageDirective(lang, "plan"),
            "",
            inlinedSpecBlock,
            "",
            contextBlock,
          ]
        : [
            `请完成工作台需求 ${reqId}（${detail.state.title}）的规范整理与技术方案设计。`,
            "",
            "工作方式：",
            `1. 下文已直接内联 \`spec.md\` 全文、最新打回意见与未解决批注，无需执行 \`wb --help\` 或 \`wb get\` 反复回读；仅精准调研相关源码（避免无关探索或跑全量耗时测试），可按需运行只读测试或检查命令复现定位。`,
            `2. 严格区分 \`${itemDirHint}/spec.md\` 与 \`${itemDirHint}/design.md\` 的受众：`,
            `   - \`spec.md\`（面向人类）：用大白话写清行为契约——「改前现状 → 改后用户可见变化」、明确不做什么（Non-goals）及关键边界/取舍；不要在 \`spec.md\` 堆砌内部文件路径、函数名或底层类型术语。`,
            `   - \`design.md\`（面向编码 Agent 与评审者）：顶部必须先写简短的 \`## 人类速览\`（3–5 条精炼人话要点：核心实现思路、影响范围、关键风险），其后再写给研发 Agent 看的技术方案（按复杂度自适应详略，无需凑固定模板章节）。`,
            "3. 在 `design.md` 末尾附带 `workbench-criteria` JSON 代码块声明验收条件：凡是可客观判定的行为（逻辑、状态流转、接口契约、DOM 交互、持久化）必须写成自动化 `command` 检查（优先选用快速 typecheck/lint 与本需求定向单测/集成/无头浏览器脚本；普通需求勿将耗时全仓 E2E 设为 `required: true`，必要时可设为 `\"required\": false`）。`\"kind\":\"manual\"` 严格限于纯主观视觉/交互手感或无法模拟的外部真实环境，默认设为 `\"required\":false`（除非人类明确要求必需），并在描述/步骤中简述无法自动化的原因：",
            '```workbench-criteria\n[{"id":"AC-1","description":"核心逻辑定向测试通过","required":true,"command":"bun test tests/feature.test.ts"},{"id":"AC-2","description":"主观视觉与交互手感复核（可选；纯主观体验无法自动化）","required":false,"kind":"manual","steps":"打开工作区页面检查视觉层次与交互手感"}]\n```',
            "4. 仅当存在真正需要人类拍板的产品取舍或不可逆架构分叉时，才在 `design.md` 末尾附带可选 `workbench-decisions` JSON 代码块（每题 2-4 个选项并标出 `recommended: true`；存在待拍板决策时可暂缓补齐验收条件）；对于显而易见的一致性统一或最佳工程实践，直接采纳并在方案中说明即可，**不要为了微小细节出决策题打断人类**：",
            '```workbench-decisions\n[{"id":"D-1","question":"数据持久化选型？","options":[{"id":"opt-a","label":"本地 JSON 文件","description":"零外部依赖、易于审计","recommended":true},{"id":"opt-b","label":"SQLite 数据库","description":"查询更强"}]}]\n```',
            "5. 可选上下文清单：在 `design.md` 中用反引号标明待改文件路径（或附带 `workbench-context` JSON 块 `{\"files\":[\"src/...\"],\"symbols\":[\"fn\"]}`），编码阶段将自动预装目标源码减少重复探索。本轮仅完成设计方案，不要修改业务源码或进入编码实施；方案写完后直接结束本轮，工作台将自动同步文件并提交人类审阅批准。",
            "",
            buildOutputLanguageDirective(lang, "plan"),
            "",
            inlinedSpecBlock,
            "",
            contextBlock,
          ]
    )
      .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
      .join("\n");
  }

  // "implement" | "fix"
  const hasReviewToFix = Boolean(detail.state.reviewReport && detail.state.reviewReport.verdict !== "pass");
  const isCurrentReview = detail.validity.reviewValidity.effectiveState === "current";
  const hasHumanFeedback = Boolean(detail.state.lastFeedback) || Boolean(input.message?.trim());
  const isFastTrack = detail.state.track === "fast_track";
  const isBug = detail.state.kind === "bug";

  let objectiveLine: string;
  if (isEn) {
    if (input.action === "fix" && input.resolveConflict) {
      objectiveLine = `Resolve the merge conflict between ${reqId}'s sandbox branch and the target base branch, preserving both sides' valid changes, then end the turn so Workbench can run verification.`;
    } else if (input.action === "fix") {
      objectiveLine =
        hasReviewToFix && isCurrentReview
          ? `Address each cross-model review finding and failing verification for ${reqId}, adding a regression test or reproducible verification evidence for every blocking finding.`
          : `Diagnose and fix the failing checks or human feedback for ${reqId}.`;
    } else if (isBug) {
      objectiveLine = `Reproduce, root-cause, write a regression test, and minimally fix Bug ${reqId} (${detail.state.title}) in this single session.`;
    } else if (isFastTrack) {
      objectiveLine = `Implement ${reqId} (${detail.state.title}) via fast-track and add necessary tests.`;
    } else {
      objectiveLine = `Implement ${reqId} (${detail.state.title}) according to the approved specification and design, with necessary tests.`;
    }
  } else {
    if (input.action === "fix" && input.resolveConflict) {
      objectiveLine = `请仅解决 ${reqId} 沙箱分支与目标主干的合并冲突：安全暂存未提交业务改动、合并主干并保留双方正确逻辑，完成后直接结束本轮，工作台将自动运行验证。`;
    } else if (input.action === "fix") {
      if (hasReviewToFix && isCurrentReview) {
        objectiveLine = `请结合「待处理反馈与审查意见」及「失败与运行现场」，逐条修复 ${reqId} 的阻塞项，并为每条阻塞问题补充覆盖该复现的回归用例或可复现验证证据。`;
      } else if (hasReviewToFix && hasHumanFeedback) {
        objectiveLine = `请优先落实「待处理反馈与审查意见」中的人类最新指令（历史过期审查意见仅供参考），修复 ${reqId} 的问题。`;
      } else {
        objectiveLine = `请结合「待处理反馈与审查意见」或「失败与运行现场」，诊断并修复 ${reqId} 当前失败或未达标的问题。`;
      }
    } else if (isBug) {
      objectiveLine = `请在当前单会话内完成 Bug ${reqId}（${detail.state.title}）的复现定位、编写覆盖根因的回归测试与最小化修复。`;
    } else if (isFastTrack) {
      objectiveLine = `请依据需求规范（快速通道）完成 ${reqId}（${detail.state.title}）的代码实现与必要测试。`;
    } else {
      objectiveLine = `请依据已批准的规范与技术方案完成 ${reqId}（${detail.state.title}）的代码实现与必要测试。`;
    }
  }

  const contextBlock = options.resumedSession
    ? buildCompactResumeContext(detail, input, lang, {
        resumedFromDesign: options.resumedFromDesign,
        resumedCodeRoot: options.resumedCodeRoot,
        previousSpecHash: options.previousSpecHash,
        crossModelDeltaRuns: options.crossModelDeltaRuns,
        crossModelDeltaDiscussions: options.crossModelDeltaDiscussions,
      })
    : handoffMarkdown || (isEn
        ? `Read \`${itemDirHint}/spec.md\`${detail.designMarkdown.trim() ? ` and \`${itemDirHint}/design.md\`` : ""}.`
        : `请直接读取 \`${itemDirHint}/spec.md\`${detail.designMarkdown.trim() ? ` 与 \`${itemDirHint}/design.md\`` : ""}。`);

  // L1 Context Direct Injection: inline spec.md, design.md, and target code context pack on fresh implement/fix
  // so the coding agent edits on Turn 1 instead of wasting 5-10 exploration turns re-reading docs & hunting files.
  const codingInlineParts: string[] = [];
  if (!options.resumedSession) {
    const specInline = sanitizeOutput(detail.specMarkdown.trim(), 4096);
    if (specInline.text) {
      codingInlineParts.push(
        isEn ? `### Inlined Spec (\`${itemDirHint}/spec.md\`)` : `### 已内联需求规范（\`${itemDirHint}/spec.md\`）`,
        "```markdown",
        specInline.text,
        "```",
        ...(specInline.truncated
          ? [isEn ? `> Truncated; read \`${itemDirHint}/spec.md\` if needed.` : `> 上文已截断；如需全文可读取 \`${itemDirHint}/spec.md\`。`]
          : []),
        "",
      );
    }
    const designInline = sanitizeOutput(detail.designMarkdown.trim(), 6144);
    if (designInline.text) {
      codingInlineParts.push(
        isEn ? `### Inlined Design (\`${itemDirHint}/design.md\`)` : `### 已内联技术方案（\`${itemDirHint}/design.md\`）`,
        "```markdown",
        designInline.text,
        "```",
        ...(designInline.truncated
          ? [isEn ? `> Truncated; read \`${itemDirHint}/design.md\` if needed.` : `> 上文已截断；如需全文可读取 \`${itemDirHint}/design.md\`。`]
          : []),
        "",
      );
    }
    if (options.targetCodeContextPack?.trim()) {
      codingInlineParts.push(
        isEn ? "### Pre-Loaded Target Code Context (from design.md)" : "### 预装目标代码上下文（自动提取自 design.md）",
        options.targetCodeContextPack.trim(),
        "",
      );
    }
  }

  const bugRuleEn = isBug
    ? `4. Bug closure rules: append a regression test criterion covering this bug via \`wb bug-criteria ${reqId} --criteria '[{"id":"AC-REG-1","description":"...","command":"...","required":true}]'\` (append-only — NEVER delete or weaken existing criteria). If you cannot reproduce the bug or fixing it requires public contract/architecture changes, do NOT guess or switch stage — output a \`\`\`workbench-pause\\n{"reason":"..."}\\n\`\`\` block and exit cleanly so a human can decide.`
    : "";
  const bugRuleZh = isBug
    ? `4. Bug 闭环规则：请为该 Bug 补充覆盖根因的回归测试，并通过 \`wb bug-criteria ${reqId} --criteria '[{"id":"AC-REG-1","description":"...","command":"...","required":true}]'\`「只增不删」追加回归测试验收条件（严禁删除或削弱已有条件）。若无法复现或修复涉及公共契约/架构变更，切勿臆测或擅自切换阶段，请在输出末尾附带 \`\`\`workbench-pause\\n{"reason":"具体阻塞原因"}\\n\`\`\` 代码块并结束本轮，由人类决定补充信息或转常规方案流程。`
    : "";

  const screenshotHint =
    detail.state.uiRelated === true
      ? isEn
        ? `${isBug ? "5" : "4"}. This requirement is UI-related. While running browser tests or a targeted render script, capture 2–4 PNG screenshots that best prove this change (target interaction state, loading/error state, light/dark or narrow viewport, or before/after pairs). Either write them to \`$WORKBENCH_SCREENSHOT_OUT_DIR\` (an optional \`manifest.json\` can declare label/phase/description) or run \`wb screenshot add ${reqId} --file <png> --label "<scene>" [--phase before|after|state]\` / \`--manifest <json>\`. Workbench archives them after automated commands pass; it no longer substitutes unrelated fixed pages for requirement evidence.`
        : `${isBug ? "5" : "4"}. 本需求涉及 UI。请在浏览器测试或定向渲染脚本中，截取 2–4 张最能证明本次改动的 PNG 场景图（如目标交互态、加载/错误态、亮/暗色或窄屏、改动前后对照）。可直接写入 \`$WORKBENCH_SCREENSHOT_OUT_DIR\`（可选 \`manifest.json\` 声明 label/phase/description），或运行 \`wb screenshot add ${reqId} --file <png> --label "<场景>" [--phase before|after|state]\` / \`--manifest <json>\`。工作台会在自动化验收命令通过后归档为需求场景截图，不再用无关固定页面冒充改动证据。`
      : "";

  const hasDesign = Boolean(detail.designMarkdown.trim());
  const specUnchangedOnResume = Boolean(
    options.resumedSession &&
      (!options.previousSpecHash || options.previousSpecHash === detail.state.specHash),
  );
  const fullCmd = options.fullCommand?.trim() || null;
  const hasDistinctFullCmd = Boolean(fullCmd && fullCmd !== options.fastCommand?.trim());

  const hasDecisions = Boolean(detail.state.humanDecisions && detail.state.humanDecisions.length > 0);
  const decisionRuleEn = hasDecisions
    ? "Treat the human-adopted decisions in the brief as authoritative — do NOT contradict or re-open them."
    : "";
  const decisionRuleZh = hasDecisions
    ? "简报中「人类已采纳决策」为最高权威裁决，请严格遵守，勿擅自推翻。"
    : "";

  const step1En = specUnchangedOnResume
    ? `1. You are resuming the same session and the spec is unchanged; go straight to the target files and feedback (re-read \`${itemDirHint}/spec.md\`${hasDesign ? ` or \`${itemDirHint}/design.md\`` : ""} only if needed).${decisionRuleEn ? ` ${decisionRuleEn}` : ""}`
    : `1. \`${itemDirHint}/spec.md\`${hasDesign ? ` and \`${itemDirHint}/design.md\`` : ""} are already inlined below — go straight to implementing target files (only re-read from disk if truncated).${decisionRuleEn ? ` ${decisionRuleEn}` : ""}`;
  const step1Zh = specUnchangedOnResume
    ? `1. 当前为同会话续接且规范未变，无需重读全文，直接聚焦目标文件与反馈修改（需核对细节时再按需读取 \`${itemDirHint}/spec.md\`${hasDesign ? ` 或 \`${itemDirHint}/design.md\`` : ""}）。${decisionRuleZh}`
    : `1. 下文已直接内联 \`${itemDirHint}/spec.md\`${hasDesign ? ` 与 \`${itemDirHint}/design.md\`` : ""}（及关键目标代码片段），无需重复通读磁盘文档，直接聚焦目标文件实施修改（仅截断时按需补读）。${decisionRuleZh}`;

  const scopeGuardEn =
    input.action === "fix"
      ? " Do NOT modify unrelated existing tests or unrelated source modules just to work around flaky/baseline failures outside `spec.md` scope; report them and end the turn."
      : "";
  const scopeGuardZh =
    input.action === "fix"
      ? " 严禁为了凑全绿而修改与 `spec.md` 无关的存量测试或无关业务模块；若发现仅由无关测试超时或基线故障导致，请直接说明原因并结束本轮。"
      : "";

  const step2En = hasDistinctFullCmd
    ? `2. Modify only code and tests relevant to this requirement; run ${fastVerifyHint} and targeted tests for your changes locally, and do NOT run \`wb verify ${reqId} --all\`, unrelated test suites, the slow full suite (\`${fullCmd}\`), or create ad-hoc \`/tmp\` git worktrees inside this turn — Workbench runs post-gate verification automatically on exit.${scopeGuardEn}`
    : `2. Modify only code and tests relevant to this requirement, and run fast or targeted checks for your touched files locally; do NOT run unrelated heavy test suites or create ad-hoc \`/tmp\` git worktrees.${scopeGuardEn}`;
  const step2Zh = hasDistinctFullCmd
    ? `2. 只改动与本需求相关的代码与测试；本地验证只需运行${fastVerifyHint}及本次新增/相关的定向测试，禁止在本轮内执行 \`wb verify ${reqId} --all\` 或耗时的全量测试（\`${fullCmd}\`），亦禁止运行无关测试套件或私建 \`/tmp\` 临时 git worktree，工作台会在你退出后统一执行并记录验收证据。${scopeGuardZh}`
    : `2. 只改动与本需求相关的代码与测试，并仅在本地运行快速检查或本次改动相关的定向测试；禁止运行无关重型测试套件或私建 \`/tmp\` 临时 git worktree。${scopeGuardZh}`;

  return (
    isEn
      ? [
          objectiveLine,
          "",
          "Workflow:",
          step1En,
          step2En,
          "3. End the turn once done — Workbench will automatically run required verification commands, collect scenario screenshots if you staged UI evidence, and dispatch blind review on pass (or hand failures back to you for auto-heal).",
          bugRuleEn,
          screenshotHint,
          "",
          buildOutputLanguageDirective(lang, "plan"),
          "",
          ...codingInlineParts,
          contextBlock,
        ]
      : [
          objectiveLine,
          "",
          "工作方式：",
          step1Zh,
          step2Zh,
          "3. 完成后直接结束本轮即可——工作台会在你退出后自动执行必需验收命令，全部通过则自动触发独立审查与人工验收，若有失败会自动把报错交回给你继续修复（勿在后台留下未结束命令或等待人工确认；批准与最终验收仅由人类在工作台触发）。",
          bugRuleZh,
          screenshotHint,
          "",
          buildOutputLanguageDirective(lang, "plan"),
          "",
          ...codingInlineParts,
          contextBlock,
        ]
  )
    .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
    .join("\n");
}

export interface ProjectThreadPromptInput {
  root: string;
  projectName: string;
  thread: ProjectThread;
  priorMessages: ProjectThread["messages"];
  /** Missing ledger messages from other models since this provider session last synced (WB-26). */
  deltaMessages?: ProjectThread["messages"];
  message: string;
  focusedReq?: RequirementDetail | null;
  /** 用户通过 @REQ-xxx 显式引用的需求详情列表。 */
  referencedReqs?: RequirementDetail[];
  /** 需求专属会话中，仅包含直接父/子血缘关系的关联需求摘要，不引入无关项目需求。 */
  relatedFamilyReqs?: RequirementSummary[];
  anchor?: string;
  requirements?: RequirementSummary[];
  handoffMode: RunHandoffMode;
  outputLanguage: ResolvedOutputLanguage;
  /** 本轮已落盘的用户消息 ID 与附件清单，用于提示词按需只读注入。 */
  currentMessageId?: string;
  currentAttachments?: AttachmentMeta[];
}

function buildCompactProjectOverview(
  requirements: RequirementSummary[],
  isEn: boolean,
): string {
  const sorted = [...requirements].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40);
  if (sorted.length === 0) {
    return isEn
      ? "- **Requirements**: None yet (empty project)."
      : "- **需求概览**：当前暂无需求（空项目，可直接探讨并提议创建需求）。";
  }
  const lines = sorted.map((r) => {
    const comp = r.completion?.status ?? r.stage;
    const kind = r.kind ?? "feature";
    return `  - ${r.id} | ${r.stage} | ${kind} | ${r.tier} | ${comp} | ${r.title}`;
  });
  const intro = isEn
    ? `- **Requirements Index** (${sorted.length}/${requirements.length}, read \`.workbench/items/<REQ-ID>/spec.md\` or \`design.md\` on demand ONLY when needed):`
    : `- **需求概览索引**（展示 ${sorted.length}/${requirements.length} 条；仅在需要核对细节时按需读取 \`.workbench/items/<REQ-ID>/spec.md\` 与 \`design.md\`）：`;
  return [intro, ...lines].join("\n").slice(0, 2600);
}

function formatThreadHistoryLine(m: ProjectThread["messages"][number], isEn: boolean): string {
  const role =
    m.actor === "human"
      ? m.source === "steer"
        ? isEn
          ? "User [in-flight steer]"
          : "用户 [运行中引导]"
        : isEn
          ? "User"
          : "用户"
      : `${m.harness ?? "Agent"}${m.model ? `/${m.model}` : ""}`;
  const focus = m.focusedReqId ? ` [${m.focusedReqId}]` : "";
  const body = m.source === "steer"
    ? m.message
    : m.message.replace(/\s+/g, " ").trim().slice(0, 600);
  const attachmentNames = (m.attachments ?? []).map((a) => a.name);
  const attachmentPart =
    attachmentNames.length > 0
      ? isEn
        ? `[attachments: ${attachmentNames.join(", ")}]`
        : `[附件: ${attachmentNames.join("、")}]`
      : "";
  const subject = body ? `${body}${attachmentPart ? ` ${attachmentPart}` : ""}` : attachmentPart;
  const actNotes = (m.actions ?? []).map((a) => `${a.kind}:${a.status}${a.result?.requirementId ? `(${a.result.requirementId})` : ""}`);
  const actSuffix = actNotes.length > 0 ? ` {actions: ${actNotes.join(", ")}}` : "";
  return `- ${role}${focus}: ${subject}${actSuffix}`;
}

function threadAttachmentAbsolutePath(
  root: string,
  threadId: string,
  messageId: string,
  meta: AttachmentMeta,
): string {
  return path.join(
    root,
    WORKBENCH_DIR,
    "threads",
    threadId,
    "attachments",
    messageId,
    attachmentFileName(meta),
  );
}

function buildHistoricalAttachmentPathBlock(
  messages: ProjectThread["messages"],
  root: string,
  threadId: string,
  isEn: boolean,
  excludedIds: Set<string>,
  currentMessageId?: string,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (let i = messages.length - 1; i >= 0 && lines.length < 8; i -= 1) {
    const message = messages[i]!;
    if (message.id === currentMessageId) continue;
    for (const meta of message.attachments ?? []) {
      if (excludedIds.has(meta.id) || seen.has(meta.id)) continue;
      seen.add(meta.id);
      const absPath = threadAttachmentAbsolutePath(root, threadId, message.id, meta);
      lines.push(
        isEn
          ? `- \`${meta.name}\` (${meta.mimeType}, ${formatAttachmentSize(meta.size)}): \`${absPath}\``
          : `- \`${meta.name}\`（${meta.mimeType}，${formatAttachmentSize(meta.size)}）：\`${absPath}\``,
      );
      if (lines.length >= 8) break;
    }
  }
  if (lines.length === 0) return "";
  return [
    isEn
      ? "**Historical Message Attachments (read-only on demand; never modify)**:"
      : "**历史消息附件路径（按需只读查看，严禁修改任何文件）**：",
    ...lines,
  ].join("\n");
}

function buildCurrentAttachmentsBlock(
  root: string,
  threadId: string,
  messageId: string,
  attachments: AttachmentMeta[],
  isEn: boolean,
): string {
  const lines = attachments.map((meta) => {
    const absPath = threadAttachmentAbsolutePath(root, threadId, messageId, meta);
    return isEn
      ? `  - \`${meta.name}\` (${meta.mimeType}, ${formatAttachmentSize(meta.size)}): \`${absPath}\``
      : `  - \`${meta.name}\`（${meta.mimeType}，${formatAttachmentSize(meta.size)}）：\`${absPath}\``;
  });
  return [
    isEn
      ? "- **Attachments in This Message (read-only on demand; NEVER modify any file)**:"
      : "- **本轮消息附件（按需只读查看，严禁修改任何文件）**：",
    isEn
      ? "  - Inspect these attachments read-only only when needed to answer (view images directly; search logs/text read-only; parse pdf/zip read-only if necessary). Never write back to the repository or `.workbench/`."
      : "  - 仅在回答需要时按需只读查看以下附件（图片可直接读取查看；日志/文本可只读检索；pdf/zip 可在只读前提下解析，切勿写回仓库或 `.workbench/`）：",
    ...lines,
  ].join("\n");
}

export function doesThreadDeltaFit(messages: ProjectThread["messages"], isEn: boolean): boolean {
  if (messages.length === 0) return true;
  if (messages.length > MAX_THREAD_DELTA_MESSAGES) return false;
  let usedBytes = 0;
  for (const m of messages) {
    usedBytes += Buffer.byteLength(formatThreadHistoryLine(m, isEn), "utf8");
    if (usedBytes > MAX_THREAD_DELTA_BYTES) return false;
  }
  return true;
}

function buildThreadHistorySummary(
  messages: ProjectThread["messages"],
  isEn: boolean,
  options: {
    isDelta?: boolean;
    root?: string;
    threadId?: string;
    currentMessageId?: string;
    currentAttachments?: AttachmentMeta[];
  } = {},
): string {
  if (messages.length === 0) return "";
  const isDelta = Boolean(options.isDelta);
  const recent = messages.slice(isDelta ? -MAX_THREAD_DELTA_MESSAGES : -10);
  const lines: string[] = [
    isDelta
      ? isEn
        ? "**Cross-Model Conversation Delta Since Your Last Turn**:"
        : "**自你上次运行以来的跨模型对话增量**："
      : isEn
        ? "**Prior Conversation Summary (model handoff)**:"
        : "**历史对话上下文摘要（切换模型接力）**：",
  ];
  // 摘要可能因条数或字节预算省略引导，原文引用必须位于预算循环之外。
  if (!isDelta && options.root && options.threadId && messages.some((m) => m.source === "steer")) {
    const ledgerPath = path.join(options.root, WORKBENCH_DIR, "threads", options.threadId, "thread.json");
    lines.push(isEn
      ? `Read all in-flight steering verbatim (including line breaks) from \`${ledgerPath}\`, messages with source="steer"; the summary below may be incomplete.`
      : `请从 \`${ledgerPath}\` 的 messages 中完整读取 source="steer" 的运行中引导原文（保留换行）；下方摘要可能省略内容。`);
  }
  const included: ProjectThread["messages"] = [];
  let usedBytes = 0;
  for (const m of recent) {
    const line = formatThreadHistoryLine(m, isEn);
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + lineBytes > MAX_THREAD_DELTA_BYTES) break;
    lines.push(line);
    included.push(m);
    usedBytes += lineBytes;
  }
  if (options.root && options.threadId) {
    const excluded = new Set((options.currentAttachments ?? []).map((a) => a.id));
    const pathBlock = buildHistoricalAttachmentPathBlock(
      included,
      options.root,
      options.threadId,
      isEn,
      excluded,
      options.currentMessageId,
    );
    if (pathBlock) lines.push("", pathBlock);
  }
  return lines.join("\n");
}

function formatRequirementPointerLine(
  root: string,
  req: RequirementDetail,
  label: string,
  isEn: boolean,
): string {
  const itemHint = `${WORKBENCH_DIR}/items/${req.state.id}`;
  const codeRoot = resolveCodeRoot(root, req.state.id);
  const sandboxHint =
    codeRoot !== root
      ? isEn
        ? ` | Worktree: \`${codeRoot}\``
        : ` | 工作树：\`${codeRoot}\``
      : "";
  const hasDesign = Boolean(req.designMarkdown.trim());
  return isEn
    ? `- **${label}**: ${req.state.id} (${req.state.title}) | Stage: \`${req.state.stage}\` | Track: \`${req.state.track}\` | Docs: \`${itemHint}/spec.md\`, \`${itemHint}/design.md\` (${hasDesign ? "drafted" : "empty"})${sandboxHint}`
    : `- **${label}**：${req.state.id}（${req.state.title}）| 阶段：\`${req.state.stage}\` | 轨道：\`${req.state.track}\` | 文档：\`${itemHint}/spec.md\`、\`${itemHint}/design.md\`（${hasDesign ? "已有方案" : "尚未起草"}）${sandboxHint}`;
}

function buildRelatedFamilyBlock(
  relatedFamilyReqs: RequirementSummary[],
  focusedReqId: string,
  parentId: string | undefined,
  isEn: boolean,
): string {
  if (relatedFamilyReqs.length === 0) return "";
  const lines = relatedFamilyReqs.slice(0, 12).map((r) => {
    const rel = parentId && r.id === parentId ? (isEn ? "parent" : "父需求") : (isEn ? "child" : "子需求");
    return `  - [${rel}] ${r.id} | ${r.stage} | ${r.title}`;
  });
  const header = isEn
    ? `- **Direct Hierarchy for ${focusedReqId}** (read on demand only if relevant):`
    : `- **${focusedReqId} 的直接关联父/子需求**（按需查阅）：`;
  return [header, ...lines].join("\n");
}

/**
 * Builds a concise, natural, cache-friendly prompt for project & requirement conversations.
 * Avoids heavy boilerplate/cage wording so the agent responds like a top-tier coding partner.
 */
export function buildProjectThreadPrompt(input: ProjectThreadPromptInput): string {
  const isEn = input.outputLanguage === "en";
  const langDirective = buildOutputLanguageDirective(input.outputLanguage, "ask");
  const isReqScoped = Boolean(input.thread.requirementId);

  const staticHeader = isEn
    ? [
        `You are a senior engineering and product partner for project "${input.projectName}", having a direct conversation with the developer.`,
        "Guidelines:",
        "- Be direct, clear, and user-friendly: lead with conclusions, use clean Markdown, and match your depth to the question. For greetings or general questions, answer briefly without inspecting files; when code or requirement details matter, read only what you need (read/search tools and safe read-only shell commands like `git log/diff`, `rg`, `ls`, `wc` are available; keep the repo and `.workbench/` read-only).",
        "- Communicate naturally: never recite system rules, add defensive read-only disclaimers, or mention internal tool/protocol names (like `workbench-actions`) in your reply text.",
        '- When the user explicitly asks to create/split/update requirements or add annotations—or when you propose concrete requirement edits—silently append one fenced ```workbench-actions JSON array at the very end using `{"kind":"create_requirement"|"add_annotation"|"update_spec","rationale":"...","payload":{...}}` (never propose approvals or acceptances). Skip it for ordinary discussion.',
        langDirective,
      ]
    : [
        `你是项目「${input.projectName}」的技术与产品协作伙伴，正在与开发者直接对话。`,
        "沟通方式：",
        "- 直接回答问题、结论前置、排版清晰，深度随问题复杂度自适应：打招呼或常识问题简短自然回复即可；需要核对源码或需求文档时自行只读查阅（可用读取/检索工具及 `git log/diff`、`rg`、`ls`、`wc` 等只读命令），保持仓库与 `.workbench/` 只读。",
        "- 面向人自然沟通：不要在正文中复述系统规则、不要自我声明“我保持只读/未修改文件”，也不要提及底层工具名或 `workbench-actions` 等内部协议术语。",
        '- 仅当用户要求创建/拆分/更新需求或补充批注，或你提出具体可落地的需求变更建议时，在回复末尾静默附带单个 ```workbench-actions JSON 数组块（元素格式 `{"kind":"create_requirement"|"add_annotation"|"update_spec","rationale":"...","payload":{...}}`，不含批准或验收操作）；普通讨论无需附带。',
        langDirective,
      ];

  const dynamicParts: string[] = [];
  if (input.handoffMode === "native_resume") {
    dynamicParts.push(
      isEn
        ? `- Native session resume active. ${buildResumeLanguageReminder(input.outputLanguage)}`
        : `- 当前为同会话原生续接。${buildResumeLanguageReminder(input.outputLanguage)}`,
    );
    if (input.deltaMessages && input.deltaMessages.length > 0) {
      const deltaBlock = buildThreadHistorySummary(input.deltaMessages, isEn, {
        isDelta: true,
        root: input.root,
        threadId: input.thread.id,
        currentMessageId: input.currentMessageId,
        currentAttachments: input.currentAttachments,
      });
      if (deltaBlock) dynamicParts.push(deltaBlock);
    }
  } else {
    // 需求专属会话不注入全项目无关需求列表；仅项目级自由会话在首轮/接力时附带轻量项目索引。
    if (!isReqScoped) {
      dynamicParts.push(buildCompactProjectOverview(input.requirements ?? [], isEn));
    }
    if (input.handoffMode === "fresh_handoff" && input.priorMessages.length > 0) {
      const historyBlock = buildThreadHistorySummary(input.priorMessages, isEn, {
        root: input.root,
        threadId: input.thread.id,
        currentMessageId: input.currentMessageId,
        currentAttachments: input.currentAttachments,
      });
      if (historyBlock) dynamicParts.push(historyBlock);
    }
  }

  if (input.focusedReq) {
    dynamicParts.push(
      formatRequirementPointerLine(
        input.root,
        input.focusedReq,
        isEn ? "Currently Focused Requirement" : "当前聚焦需求",
        isEn,
      ),
    );
    const familyBlock = buildRelatedFamilyBlock(
      input.relatedFamilyReqs ?? [],
      input.focusedReq.state.id,
      input.focusedReq.state.parentId,
      isEn,
    );
    if (familyBlock) dynamicParts.push(familyBlock);
  }

  if (input.referencedReqs && input.referencedReqs.length > 0) {
    for (const refReq of input.referencedReqs) {
      dynamicParts.push(
        formatRequirementPointerLine(
          input.root,
          refReq,
          isEn ? "Referenced Requirement" : "引用需求",
          isEn,
        ),
      );
    }
  }

  if (input.anchor?.trim()) {
    dynamicParts.push(isEn ? `Anchor: ${input.anchor.trim()}` : `提问锚点：${input.anchor.trim()}`);
  }

  const currentAttachments = input.currentAttachments ?? [];
  if (input.currentMessageId && currentAttachments.length > 0) {
    dynamicParts.push(
      buildCurrentAttachmentsBlock(
        input.root,
        input.thread.id,
        input.currentMessageId,
        currentAttachments,
        isEn,
      ),
    );
  }

  const trimmedMessage = input.message.trim();
  if (!trimmedMessage && currentAttachments.length > 0) {
    dynamicParts.push(
      isEn
        ? "User message: (The user sent attachments without additional text; inspect the attached files read-only on demand and respond.)"
        : "用户消息：（用户仅发送了附件，未附带文字；请结合上方附件按需只读查看并回复）",
    );
  } else {
    dynamicParts.push(isEn ? `User message: ${trimmedMessage}` : `用户消息：${trimmedMessage}`);
  }

  return [...staticHeader, "", ...dynamicParts].filter((line, idx, arr) => !(line === "" && arr[idx - 1] === "")).join("\n");
}
