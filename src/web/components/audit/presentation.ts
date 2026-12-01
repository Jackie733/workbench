import type { AgentRunRecord } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";

export function mapRunToneToBadge(tone: "info" | "success" | "warning" | "danger" | "neutral") {
  if (tone === "danger") return "error" as const;
  if (tone === "neutral") return "secondary" as const;
  return tone;
}

export function handoffModeLabel(language: UiLanguage, mode?: AgentRunRecord["handoffMode"]): string {
  if (mode === "native_resume") return t(language, "audit.handoff.nativeResume");
  if (mode === "fresh_handoff") return t(language, "audit.handoff.freshHandoff");
  return t(language, "audit.handoff.firstRun");
}
