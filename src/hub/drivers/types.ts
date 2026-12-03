import type { ChildProcess } from "node:child_process";
import type { AgentAction, HarnessId, RunTokenUsage } from "../../core/types.ts";
import type { BuiltCommand } from "../harness_cmd.ts";
import type { PartialTraceEvent } from "../stream_adapters.ts";
import type { DiscoveredModel, HarnessInfo, ModelTarget } from "../types.ts";

export type SteerMode = "native_mid_turn" | "cancel_and_continue" | "none";

export type RunPermissionPolicy = "read_only" | "active_review" | "write";

export interface DriverCapabilities {
  steerMode: SteerMode;
  interactiveApproval: boolean;
  tokenStreaming: boolean;
  nativeResume: boolean;
}

export type RunDriverId = "codex_app_server" | "acp" | "headless_cli";

export interface DriverResolveContext {
  target: ModelTarget;
  action: AgentAction;
  structuredJsonEnabled: boolean;
  disableRpcStdio?: boolean;
  rpcFallbackHarnesses: ReadonlySet<HarnessId>;
  commandBuilderAvailable: boolean;
  targetHarnessInfo?: HarnessInfo;
  /** 现有 buildHarnessCommand / 自定义 commandBuilder 的产物，供 headless 兜底使用。 */
  built: BuiltCommand;
  resumedSessionId?: string;
  /** 与 buildHarnessCommand 同义：是否注入 harness 级全局技能 / 钩子隔离参数（默认 true）。 */
  isolateGlobalConfig?: boolean;
}

export interface DriverSpawn {
  command: string;
  args: string[];
  displayCommand: string;
  /** true 表示该驱动通过 stdin/stdout 走 JSON-RPC（ACP / Codex App Server）。 */
  stdioPipe: boolean;
}

export interface DriverAuthoritativeTotals {
  usage?: RunTokenUsage;
  costUsd?: number;
  turnsCount?: number;
}

export interface DriverAttachOptions {
  harness: HarnessId;
  cwd: string;
  prompt: string;
  model: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
  resumedSessionId?: string;
  readOnly: boolean;
  /** 运行权限档位；缺省按 readOnly 推导为 read_only / write。 */
  permissionPolicy?: RunPermissionPolicy;
  /** 已解析的目标模型能力信息，用于启动期与会话内模型 / 思考深度下发。 */
  targetModelInfo?: DiscoveredModel;
  structuredJsonEnabled: boolean;
  onActivity(): void;
  onSessionId(sessionId: string): void;
  onDelta(channel: "text" | "thinking", delta: string): void;
  onTraceEvent(event: PartialTraceEvent): void;
  /** 运行中的上下文用量通知（ACP usage_update / Codex tokenUsage），用于实时指标与峰值。 */
  onContextUsage?(update: { contextTokens?: number; usage?: RunTokenUsage }): void;
  onAuthoritativeTotals(totals: DriverAuthoritativeTotals): void;
  onReplyText(text: string): void;
  onDisplayText(text: string): void;
  onWarning(line: string): void;
  onEffectiveModel?(update: { model?: string; fallback?: boolean }): void;
}

export interface DriverRunResult {
  exitCode: number | null;
  sessionId?: string;
  errorMessage?: string;
  handshakeFailed?: boolean;
}

export interface RunDriverSession {
  readonly driverId: RunDriverId;
  readonly capabilities: DriverCapabilities;
  readonly done: Promise<DriverRunResult>;
  cancel(): void;
  /** 冲刷未换行的 stdout 缓冲与适配器尾部状态；必须幂等。 */
  flush(): void;
  /** headless 模式用于 finalize 兜底回复文本；协议驱动返回空串。 */
  readReplyTail(): string;
  /** 本轮只预留契约，不实现运行中引导。 */
  steer?(input: { text: string; steerId: string }): Promise<{ accepted: boolean; mode: SteerMode }>;
}

export interface HarnessRunDriver {
  readonly id: RunDriverId;
  capabilities(ctx: DriverResolveContext): DriverCapabilities;
  canHandle(ctx: DriverResolveContext): boolean;
  resolveSpawn(ctx: DriverResolveContext): DriverSpawn;
  attach(child: ChildProcess, options: DriverAttachOptions): RunDriverSession;
}
