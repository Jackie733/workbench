import type { DriverResolveContext } from "./types.ts";

/**
 * 集中表达原先 `rpcStdioAllowed` 的四个否定条件：结构化输出已开启、
 * 未被强制关闭、未使用自定义命令构建器、且该 harness 未进入握手失败降级集合。
 */
export function rpcEligible(ctx: DriverResolveContext): boolean {
  return (
    ctx.structuredJsonEnabled &&
    !ctx.disableRpcStdio &&
    !ctx.commandBuilderAvailable &&
    !ctx.rpcFallbackHarnesses.has(ctx.target.harness)
  );
}
