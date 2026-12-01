import { QueryObserver } from "@tanstack/react-query";
// 仅测试构建暴露状态检查入口；生产入口与生产包均不导入本文件。
import "../../src/web/app.tsx";
import { api, setApiProjectScope } from "../../src/web/api.ts";
import { queryClient, queryKeys } from "../../src/web/queries/client.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";
import { useDraftStore } from "../../src/web/stores/draftStore.ts";
import { submitNewRequirement, submitImportGitHubIssue, submitAcceptance, submitAcceptOverride } from "../../src/web/queries/requirement_submissions.ts";
import { renameProjectThread } from "../../src/web/queries/threads.ts";
Object.assign(window, { __wb: { api, setApiProjectScope, queryClient, queryKeys, QueryObserver, ui: useUiStore, drafts: useDraftStore, submitNewRequirement, submitImportGitHubIssue, submitAcceptance, submitAcceptOverride, renameProjectThread } });
