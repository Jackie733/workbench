import { messages as shell } from "./zh-CN/shell.ts";
import { messages as workspace } from "./zh-CN/workspace.ts";
import { messages as collaboration } from "./zh-CN/collaboration.ts";
import { messages as integrations } from "./zh-CN/integrations.ts";
import { messages as observability } from "./zh-CN/observability.ts";

export const zhCN = {
  ...shell,
  ...workspace,
  ...collaboration,
  ...integrations,
  ...observability,
} as const;
