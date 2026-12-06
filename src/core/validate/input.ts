import { WorkbenchError } from "../errors.ts";
import { CONTROL_CHARS, LONE_SURROGATE, isRecord, isSafeText, TOKEN_ID_RE, isSafeInt } from "./primitives.ts";
import { MAX_TITLE_CHARS, MAX_REASON_CHARS, MAX_CRITERIA, MAX_SPEC_BYTES, MAX_DESIGN_BYTES, MAX_HANDOFF_BYTES } from "../types/shared.ts";
import type { CriterionInput, Criterion, CriterionKind, DecisionItem, DecisionOption } from "../types/requirement.ts";

/** Derives a clean single-line title from raw goal markdown if the user omitted a title. */
export function deriveTitleFromGoal(goal: string): string {
  const firstNonEmpty =
    goal
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstNonEmpty) {
    throw new WorkbenchError("invalid_input", "需求目标不能为空");
  }
  const chars = Array.from(firstNonEmpty);
  return chars.length <= 60 ? firstNonEmpty : `${chars.slice(0, 57).join("").trimEnd()}...`;
}

export function normalizeTitle(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (!clean) {
    throw new WorkbenchError("invalid_input", "需求标题不能为空");
  }
  const chars = Array.from(clean);
  if (chars.length > MAX_TITLE_CHARS || CONTROL_CHARS.test(clean) || LONE_SURROGATE.test(clean)) {
    throw new WorkbenchError("invalid_input", `需求标题无效或超过 ${MAX_TITLE_CHARS} 字符`);
  }
  return clean;
}

export function normalizeReason(reason: string, label = "原因"): string {
  const clean = reason.trim();
  if (!clean) {
    throw new WorkbenchError("invalid_input", `${label}不能为空`);
  }
  if (Array.from(clean).length > MAX_REASON_CHARS || CONTROL_CHARS.test(clean) || LONE_SURROGATE.test(clean)) {
    throw new WorkbenchError("invalid_input", `${label}无效或超过 ${MAX_REASON_CHARS} 字符`);
  }
  return clean;
}

export function normalizeCriteria(inputs: CriterionInput[]): Criterion[] {
  if (!Array.isArray(inputs) || inputs.length > MAX_CRITERIA) {
    throw new WorkbenchError("invalid_input", `验收条件数量不能超过 ${MAX_CRITERIA} 条`);
  }
  const usedIds = new Set<string>();
  const result: Criterion[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const raw = inputs[i] as unknown as Record<string, unknown>;
    if (!isRecord(raw) || !isSafeText(raw.description, 1000)) {
      throw new WorkbenchError("invalid_input", `第 ${i + 1} 条验收条件描述无效`);
    }
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `AC-${i + 1}`;
    if (!TOKEN_ID_RE.test(id)) {
      throw new WorkbenchError("invalid_input", `验收条件 ID 格式无效: ${id}`);
    }
    if (usedIds.has(id)) {
      throw new WorkbenchError("invalid_input", `验收条件 ID 重复: ${id}`);
    }
    usedIds.add(id);
    const rawKind =
      raw.kind === "manual" || raw.type === "manual" || raw.manual === true
        ? "manual"
        : raw.kind === "command" || raw.type === "command"
          ? "command"
          : undefined;
    const item: Criterion = {
      id,
      description: raw.description.trim(),
      required: raw.required === undefined ? true : Boolean(raw.required),
      ...(rawKind ? { kind: rawKind as CriterionKind } : {}),
    };
    if (rawKind !== "manual" && typeof raw.command === "string" && raw.command.trim().length > 0) {
      if (!isSafeText(raw.command, 512)) {
        throw new WorkbenchError("invalid_input", `验收条件 ${id} 的验证命令无效或过长`);
      }
      item.command = raw.command.trim();
    }
    if (typeof raw.steps === "string" && raw.steps.trim().length > 0) {
      if (!isSafeText(raw.steps, 1000)) {
        throw new WorkbenchError("invalid_input", `验收条件 ${id} 的人工检查步骤无效或过长`);
      }
      item.steps = raw.steps.trim();
      if (!item.kind && !item.command) {
        item.kind = "manual";
      }
    }
    if (raw.systemInjected === true) {
      item.systemInjected = true;
    }
    result.push(item);
  }
  return result;
}

export const MAX_DECISION_ITEMS = 12;

export function normalizeDecisionItems(inputs: unknown): DecisionItem[] {
  if (!Array.isArray(inputs) || inputs.length > MAX_DECISION_ITEMS) {
    throw new WorkbenchError("invalid_input", `待拍板决策数量不能超过 ${MAX_DECISION_ITEMS} 项`);
  }
  const usedIds = new Set<string>();
  const result: DecisionItem[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const raw = inputs[i];
    if (!isRecord(raw) || !isSafeText(raw.question, 600)) {
      throw new WorkbenchError("invalid_input", `第 ${i + 1} 项决策问题无效`);
    }
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `D-${i + 1}`;
    if (!TOKEN_ID_RE.test(id)) {
      throw new WorkbenchError("invalid_input", `决策 ID 格式无效: ${id}`);
    }
    if (usedIds.has(id)) {
      throw new WorkbenchError("invalid_input", `决策 ID 重复: ${id}`);
    }
    usedIds.add(id);

    if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 4) {
      throw new WorkbenchError("invalid_input", `决策 ${id} 必须提供 2 到 4 个选项`);
    }
    const usedOptIds = new Set<string>();
    const options: DecisionOption[] = [];
    for (let j = 0; j < raw.options.length; j++) {
      const opt = raw.options[j];
      if (!isRecord(opt) || !isSafeText(opt.label, 300)) {
        throw new WorkbenchError("invalid_input", `决策 ${id} 第 ${j + 1} 个选项标题无效`);
      }
      const optId = typeof opt.id === "string" && opt.id.trim() ? opt.id.trim() : `opt-${j + 1}`;
      if (!TOKEN_ID_RE.test(optId) || usedOptIds.has(optId)) {
        throw new WorkbenchError("invalid_input", `决策 ${id} 选项 ID 无效或重复: ${optId}`);
      }
      usedOptIds.add(optId);
      const option: DecisionOption = {
        id: optId,
        label: opt.label.trim(),
        ...(typeof opt.description === "string" && opt.description.trim()
          ? { description: sanitizeOutput(opt.description.trim(), 500).text.trim() }
          : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
      };
      options.push(option);
    }

    const selectedOptionId =
      typeof raw.selectedOptionId === "string" && raw.selectedOptionId.trim() && usedOptIds.has(raw.selectedOptionId.trim())
        ? raw.selectedOptionId.trim()
        : null;
    const customAnswer =
      typeof raw.customAnswer === "string" && raw.customAnswer.trim()
        ? sanitizeOutput(raw.customAnswer.trim(), 1000).text.trim()
        : null;
    result.push({
      id,
      question: raw.question.trim(),
      ...(typeof raw.context === "string" && raw.context.trim()
        ? { context: sanitizeOutput(raw.context.trim(), 600).text.trim() }
        : {}),
      options,
      ...(selectedOptionId ? { selectedOptionId } : {}),
      ...(customAnswer ? { customAnswer } : {}),
      ...(isSafeInt(raw.decidedAt, 0) ? { decidedAt: raw.decidedAt } : {}),
    });
  }
  return result;
}

export function validateMarkdownContent(
  content: string,
  kind: "spec" | "design" | "handoff",
  allowEmpty: boolean,
): string {
  const maxBytes =
    kind === "spec"
      ? MAX_SPEC_BYTES
      : kind === "design"
        ? MAX_DESIGN_BYTES
        : MAX_HANDOFF_BYTES;
  if (!isSafeText(content, maxBytes, allowEmpty)) {
    throw new WorkbenchError("invalid_input", `${kind}.md 内容无效或超出 ${maxBytes} 字节上限`);
  }
  return content;
}

/** Strips ANSI sequences, redacts common credentials, and truncates safely by UTF-8 byte limit. */
export function sanitizeOutput(raw: string, maxBytes: number): { text: string; truncated: boolean } {
  const cleaned = raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[PRIVATE KEY REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*[:=]\s*)[^\s,;'"`&]+/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})/g, "[CREDENTIAL REDACTED]");

  const bytes = Buffer.from(cleaned, "utf8");
  if (bytes.length <= maxBytes) {
    return { text: cleaned, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Redacts ANSI/credentials and clips oversized text using head + tail preservation
 * so both error headers and trailing summaries survive truncation.
 */
export function clipHeadTailUtf8(
  raw: string,
  headBytes: number,
  tailBytes: number,
  options?: { alreadySanitized?: boolean },
): { text: string; bytes: number; truncated: boolean } {
  const cleaned = options?.alreadySanitized ? raw : sanitizeOutput(raw, Number.MAX_SAFE_INTEGER).text;
  const buf = Buffer.from(cleaned, "utf8");
  const totalBytes = buf.length;
  const maxBytes = headBytes + tailBytes;
  if (totalBytes <= maxBytes) {
    return { text: cleaned, bytes: totalBytes, truncated: false };
  }
  const omitted = Math.max(0, totalBytes - maxBytes);
  const head = sliceUtf8Head(buf, headBytes).trimEnd();
  const tail = sliceUtf8Tail(buf, tailBytes).trimStart();
  const sep = `\n\n… [已截断中间 ${omitted} 字节，保留头 ${headBytes}B + 尾 ${tailBytes}B] …\n\n`;
  return {
    text: `${head}${sep}${tail}`,
    bytes: totalBytes,
    truncated: true,
  };
}
