import type { AgentAction, ModelTarget } from "../../core/types.ts";
import { resolveQoderModelSelection } from "../harness_cmd.ts";
import type { DiscoveredModel, HarnessId } from "../types.ts";

export interface AcpConfigSelection {
  model?: string;
  reasoningEffort?: string;
}

export interface AcpHarnessProfile {
  harness: HarnessId;
  /** 展示名，如 "OpenCode ACP"；用于引擎就绪提示。 */
  displayName: string;
  /** 日志前缀，如 "opencode acp"；用于警告与错误信息，保持原文案。 */
  logName: string;
  defaultExecutable: string;
  spawnArgs: readonly string[];
  /** 协议驱动适用的 Action；主力 CLI 覆盖全部五个阶段。 */
  supportedActions: readonly AgentAction[];
  /** 启动期模型 / 思考深度参数；opencode 不声明，改走会话配置。 */
  launchModelArgs?(target: ModelTarget, modelInfo?: DiscoveredModel): string[];
  /** 会话建立后 config option 的选择；缺省取目标原值。 */
  resolveConfigSelection?(target: ModelTarget, modelInfo?: DiscoveredModel): AcpConfigSelection;
}

const ALL_ACTIONS: readonly AgentAction[] = ["ask", "design", "implement", "fix", "review"];

export const OPENCODE_ACP_PROFILE: AcpHarnessProfile = {
  harness: "opencode",
  displayName: "OpenCode ACP",
  logName: "opencode acp",
  defaultExecutable: "opencode",
  spawnArgs: ["acp"],
  supportedActions: ALL_ACTIONS,
};

export const QODERCN_ACP_PROFILE: AcpHarnessProfile = {
  harness: "qodercn",
  displayName: "Qoder CN ACP",
  logName: "qodercn acp",
  defaultExecutable: "qodercn",
  spawnArgs: ["--acp"],
  supportedActions: ALL_ACTIONS,
  launchModelArgs: (target, modelInfo) => {
    const selection = resolveQoderModelSelection(target.model, target.reasoningEffort, modelInfo);
    return [
      ...(selection.launchModel ? ["-m", selection.launchModel] : []),
      ...(selection.launchEffort ? ["--reasoning-effort", selection.launchEffort] : []),
    ];
  },
  resolveConfigSelection: (target, modelInfo) => {
    const selection = resolveQoderModelSelection(target.model, target.reasoningEffort, modelInfo);
    return {
      ...(selection.launchModel ? { model: selection.launchModel } : {}),
      ...(selection.launchEffort ? { reasoningEffort: selection.launchEffort } : {}),
    };
  },
};

export const ACP_PROFILES: readonly AcpHarnessProfile[] = [OPENCODE_ACP_PROFILE, QODERCN_ACP_PROFILE];
