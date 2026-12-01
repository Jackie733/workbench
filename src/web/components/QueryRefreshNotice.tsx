import { useSyncExternalStore } from "react";
import { queryClient } from "../queries/cache.ts";
import { matchesQueryImpact } from "../queries/updates.ts";
import { Alert, AlertAction, AlertDescription } from "./ui/alert.tsx";
import { AsyncButton } from "./ui/async-button.tsx";

const resourceNames: Record<string, string> = {
  requirement: "需求详情及运行信息", requirements: "需求列表", thread: "讨论", threads: "讨论列表",
  project: "项目资料", hub: "工作台信息", diff: "代码差异", delivery: "交付预览", github: "GitHub 状态", gitee: "Gitee 状态",
};

/** 保留已有数据，后台读取失败只提供该查询的重试，不改变主操作结果。 */
export function QueryRefreshNotice({ projectId }: { projectId: string | null }) {
  const cache = queryClient.getQueryCache();
  const failed = () => cache.findAll({ predicate: (q) => q.isActive() && q.state.status === "error" && matchesQueryImpact(q.queryKey, { projectId }) });
  useSyncExternalStore((notify) => cache.subscribe(notify), () => failed().map((q) => q.queryHash).sort().join("\n"), () => "");
  return failed().map((query) => (
    <Alert variant="error" key={query.queryHash} data-testid="query-refresh-error" className="mb-2">
      <AlertDescription>{resourceNames[String(query.queryKey[0])] ?? "相关数据"}刷新失败，已显示的内容仍然保留。</AlertDescription>
      <AlertAction>
        <AsyncButton size="xs" type="button" onAction={() => queryClient.refetchQueries({ queryKey: query.queryKey, exact: true }, { throwOnError: true })}>重试</AsyncButton>
      </AlertAction>
    </Alert>
  ));
}
