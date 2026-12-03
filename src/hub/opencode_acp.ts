import type { ChildProcess } from "node:child_process";
import { driveAcpProcess, type AcpHandle, type AcpSessionOptions } from "./drivers/acp_driver.ts";
import { OPENCODE_ACP_PROFILE } from "./drivers/acp_profiles.ts";

/**
 * 兼容门面：保留原有 OpenCode ACP 入口名，既有测试与调用无需改名。
 * 实际协议引擎已迁移到通用 ACP 驱动，OpenCode 仅作为声明式接入配置。
 */
export type OpencodeAcpSessionOptions = AcpSessionOptions;
export type OpencodeAcpHandle = AcpHandle;

export function driveOpencodeAcpProcess(
  child: ChildProcess,
  options: OpencodeAcpSessionOptions,
): OpencodeAcpHandle {
  return driveAcpProcess(child, options, OPENCODE_ACP_PROFILE);
}
