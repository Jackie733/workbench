import type { ChildProcess } from "node:child_process";
import { stripCliNoise } from "../stream_adapters.ts";
import type { RunDriverPlan } from "./registry.ts";
import type { DriverAttachOptions, RunDriverSession } from "./types.ts";

/**
 * 收敛三种驱动共用的「attach + stderr 清洗」接线。
 * 驱动自身负责接管 stdout 协议解析；finalize、锁与超时仍留在执行器。
 */
export function attachRunDriverSession(
  plan: RunDriverPlan,
  child: ChildProcess,
  options: DriverAttachOptions,
  hooks?: { onStderrText?(cleaned: string): void },
): RunDriverSession {
  const session = plan.driver.attach(child, options);
  child.stderr?.on("data", (buf: Buffer) => {
    if (buf.length > 0) options.onActivity();
    const cleaned = stripCliNoise(buf.toString("utf8"));
    if (cleaned.trim()) hooks?.onStderrText?.(cleaned);
  });
  return session;
}
