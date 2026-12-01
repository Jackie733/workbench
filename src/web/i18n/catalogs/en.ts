import { messages as shell } from "./en/shell.ts";
import { messages as workspace } from "./en/workspace.ts";
import { messages as collaboration } from "./en/collaboration.ts";
import { messages as integrations } from "./en/integrations.ts";
import { messages as observability } from "./en/observability.ts";

export const en = {
  ...shell,
  ...workspace,
  ...collaboration,
  ...integrations,
  ...observability,
};
