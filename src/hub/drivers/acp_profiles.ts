import type { AgentAction } from "../../core/types.ts";
import type { HarnessId } from "../types.ts";

export interface AcpHarnessProfile {
  harness: HarnessId;
  /** 展示名，如 "OpenCode ACP"；用于引擎就绪提示。 */
  displayName: string;
  /** 日志前缀，如 "opencode acp"；用于警告与错误信息，保持原文案。 */
  logName: string;
  defaultExecutable: string;
  spawnArgs: readonly string[];
  /** 本轮只允许 ask；子需求 2 扩至 design/implement/fix/review。 */
  supportedActions: readonly AgentAction[];
}

export const OPENCODE_ACP_PROFILE: AcpHarnessProfile = {
  harness: "opencode",
  displayName: "OpenCode ACP",
  logName: "opencode acp",
  defaultExecutable: "opencode",
  spawnArgs: ["acp"],
  supportedActions: ["ask"],
};

export const ACP_PROFILES: readonly AcpHarnessProfile[] = [OPENCODE_ACP_PROFILE];
