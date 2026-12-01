# REQ-041 全入口处理清单与调用点记录

本记录对应设计文档「全入口处理清单」，逐类列出实际改动位置、补拉边界与保留行为、验证用例及结果。验证命令与统计见文末。所有写入路径均通过 `src/web/api.ts::requestJson` 统一接入 `applyApiMutation`（响应完整字段直接写入 TanStack Query 缓存），无入口再调用无范围的全量失效。

## 1. 创建需求/Bug、GitHub/Gitee 导入

- 处理位置：`src/web/queries/requirement_submissions.ts`（`submitNewRequirement`、`submitImportGitHubIssue`、`submitImportGiteeIssue`）；响应合并由 `src/web/queries/updates.ts::applyApiMutation` 与 `applyRequirementResult` 完成。
- 处理方式：响应 `detail` 与增量 `summary` 直接写详情缓存并合并已缓存列表（按 ID 去重、按服务端 `updatedAt`/ID 次序排序、按既有作用域过滤）；成功后立即提示，不再等待列表补拉。直接创建不再 `setSelectedId`/`setWorkspaceTab`，保持当前选择与页签（REQ-037）；导入仍保留导航，且仅在原项目、原弹窗实例仍有效时执行。
- 补拉边界：项目统计、Hub 快照、可选沙盒按需定向刷新；自动启动 Agent 使用请求发起时捕获的项目 ID。
- 验证：`tests/web/query_updates.test.ts`（直接创建保留选择/页签、重复提交只发送一次、切换项目后的迟到创建写回原项目、旧节点缺少摘要时仅标记本项目列表补拉）；`tests/web/ui_update_latency_browser.test.ts`（需求与 Bug 创建在额外 GET 阻塞时列表已出现、选择与页签保持、连续点击只提交一次；导入后导航到对应需求）。

## 2. 拆分

- 处理位置：`src/web/components/modals/RequirementLifecycleModals.tsx`（`submitSpawn`）；响应投影见 `src/server/project_api/shared.ts::withUiSummaries`（`parentSummary`、`createdSummaries`）。
- 处理方式：应用返回的父项与全部子项详情/摘要，逐项按 ID 去重写入，避免只刷新当前项。
- 补拉边界：父子详情与当前项目列表直接由响应覆盖；不触发其他项目查询。
- 验证：`tests/web/query_updates.test.ts`（拆分多实体结果逐项更新且不影响当前选择）；浏览器用例「导入保留导航、拆分逐项出现，讨论及设置直接更新」。

## 3. 批准、快通道、档位、打回、验收、取消/重开

- 处理位置：`src/web/queries/requirement_navigation.ts`（`handleBannerAction`）、`src/web/components/workspace/InlineDecisionCard.tsx`（`handleDirectApprove`）、`src/web/queries/requirement_execution.ts`（`setRequirementTierAction`）、`src/web/queries/requirement_submissions.ts`（`submitAcceptance`、`submitAcceptOverride`、`submitRevisePlan`、`submitFeedback`、`submitLifecycle`）。
- 处理方式：使用响应详情与摘要直接提交状态与后续按钮；保留运行锁（`guardRequirementRunLock`）与版本冲突处理；主操作提示不等统计。验收后打开交付仅在原项目、原需求仍选中且无其他弹窗时执行。
- 补拉边界：运行、统计、Hub 快照按实际副作用定向刷新；门禁、代码快照与 GitHub 同步语义未改动。
- 验证：`tests/web/query_updates.test.ts`（两类验收响应在任何补拉前提交状态、档位/验证/证据结果直接提交详情、运行取消响应不提前结束运行）；`tests/web/run_lock.test.ts`；浏览器「普通/接受风险后的验收无需补拉即可更新状态和后续按钮」。

## 4. 规范、方案、决策、人工检查

- 处理位置：`src/web/components/workspace/SpecDesignTab.tsx`（`saveSpec`、`saveDesign`、`toggleDesignDiff`）、`src/web/components/workspace/InlineDecisionCard.tsx`（`persistDrafts`、`handleDirectApprove`）、`src/web/components/workspace/CriteriaCoverageSection.tsx` 与 `ManualChecksChecklistCard.tsx`（人工检查）、`src/web/components/modals/RequirementMiscModals.tsx`。
- 处理方式：使用返回详情直接提交；清草稿只在原项目、原需求且草稿内容仍为本次提交版本时执行，避免覆盖新输入；设计比较所需历史版本按需定向读取。
- 补拉边界：历史、覆盖率附属信息有缺口时定向补拉详情，不刷新其他项目。
- 验证：`tests/web/query_updates.test.ts`（验证、证据及档位结果直接提交详情）；浏览器用例「导入…讨论及设置直接更新」。

## 5. 批注、附件、截图、交接材料

- 处理位置：`src/web/queries/requirement_submissions.ts`（`submitAnnotation`、`resolveAnnotationAction`、`deleteAnnotationAction`）、`src/web/components/AttachmentPicker.tsx`、`src/web/components/workspace/SpecDesignTab.tsx`（附件增删）、`src/web/queries/requirement_execution.ts`（`captureUiScreenshots`、`uploadScenarioScreenshots`）、`src/web/queries/requirement_navigation.ts`（`openHandoff`）。
- 处理方式：已返回的详情/证据直接应用；上传与截图保留真实进度；失败保留草稿。附件上传结果仅在原项目、原弹窗实例仍有效时回填。
- 补拉边界：只刷新相关证据、差异或详情。
- 验证：`tests/web/query_updates.test.ts`（验证与证据结果直接提交详情）；浏览器「主操作失败保留草稿供重试」覆盖失败保留与重试路径。

## 6. 讨论创建、重命名、归档、删除、发送、提案单项/批量应用及忽略

- 处理位置：`src/web/queries/threads.ts`；响应转换见 `updates.ts::applyThreadResult`（复用 `ThreadSummary` 服务端投影）、`applyApiMutation` 讨论分支。
- 处理方式：复用返回讨论写详情缓存，用服务端讨论摘要更新列表；删除移除精确缓存并切换到下一讨论；提案应用逐项应用涉及需求的详情与摘要；批量结果按项显示成功/失败，Agent 启动失败单独提示，不把整批显示为失败。
- 补拉边界：提案涉及需求及父项逐项更新；讨论列表不整体重拉。
- 验证：`tests/web/query_updates.test.ts`（讨论摘要、归档和删除精确更新列表；拆分与提案多实体结果逐项更新）；浏览器「讨论…直接更新」。

## 7. Agent 启停、设计审查、验证

- 处理位置：`src/web/queries/requirement_execution.ts`（`triggerActiveRun`、`executeVerify`、`dispatchDesignReview`、`reviseFromDesignReview`）、`src/web/queries/threads.ts`（发送消息、取消运行、批注 `ask`）、`src/web/queries/runs.ts`（`hydrateRunLog`/`hydrateRunTrace`/`hydrateThreadRunTrace` 增加显式项目参数）。
- 处理方式：响应确认启动/取消请求；日志与增量继续写入流状态；`applyApiMutation` 对 `/run`、`/verify`、`/design-review`、`/cancel` 定向刷新所属需求运行记录、Hub 快照与统计；取消成功不等同运行终止，仍以服务端运行状态为准。
- 补拉边界：只刷新所属需求或讨论、运行记录及相关统计；单纯输出日志不触发重型查询。
- 验证：`tests/web/ws_query_scope.test.ts`（讨论运行结束不默认刷新需求，日志不发重型查询）；`tests/web/run_lock.test.ts`；浏览器「外部变更定向同步，断线重连只补偿一次」。

## 8. 沙盒创建、初始化、基线同步、冲突处理、应用、丢弃

- 处理位置：`src/web/components/WorkspaceSandbox.tsx`、`src/web/components/WorkspaceView.tsx`、`src/web/queries/requirement_execution.ts`（`syncSandboxBaseAction`、`dispatchSyncBaseWithAgent`）。
- 处理方式：应用详情及明确返回的沙盒结果；丢弃时明确写入 `sandbox: null`，漂移未知时清除旧结论；沙盒失败/忽略走同一响应契约。
- 补拉边界：项目沙盒列表、受影响需求的差异、交付预览与有效性按需定向刷新；共享代码变化时扩大到所属项目，不扩散到其他项目。
- 验证：`tests/web/query_updates.test.ts`（部分响应保留附属信息，明确删除沙盒不会沿用旧值）；`tests/server/ui_update_contract.test.ts`（文件分类含沙盒项目级变化）。

## 9. 本地合入、交付、PR/Issue 同步、状态核对

- 处理位置：`src/web/components/modals/DeliverModal.tsx`、`src/web/components/WorkspaceView.tsx`（`syncPrStatus`、`syncCompletion`）、`src/web/queries/requirement_navigation.ts`（`openDeliverModal`）。
- 处理方式：主结果（交付/合入响应中的详情与摘要）先确认并提示；交付预览独立加载且只在原项目与弹窗上下文有效时打开。保留 REQ-039 的交付数据更新：服务端交付广播与文件监听仍携带项目归属并刷新同一项目受影响数据；门禁、运行锁、GitHub 同步等待语义未变。
- 补拉边界：级联结果逐项刷新；改变共享主干时扩大刷新该项目受影响需求的详情、列表、差异与交付预览。
- 验证：`tests/web/query_updates.test.ts`（完成交付后按领域完成状态移入已完成列表，并保持搜索和排序规则）；浏览器「交付在补拉被阻塞时显示已完成，预览独立读取」。

## 10. 添加/移除/切换/初始化项目、项目元信息

- 处理位置：`src/web/components/modals/AddProjectModal.tsx`、`src/web/queries/hub.ts`（`initProjectSubmit`、`switchProject`、`cacheProjectActivation`）、`applyApiMutation` 的 `/api/hub/projects` 分支。
- 处理方式：可完整合并的返回值（`projects`、`activeProjectId`、`project`）直接写 Hub/项目缓存；移除时仅清理被移除项目缓存（`queryProjectId` 匹配），保留其他项目与全局资料；切换按既有加载策略读取目标项目，不刷新其他项目；注销仍清理会话数据。
- 补拉边界：移除的 Web 入口当前不存在（`api.removeHubProject` 已具备缓存清理契约，供后续入口复用）；元信息更新保留既有合并与 Hub 数据刷新。
- 验证：`tests/web/query_updates.test.ts`（移除项目只清除该项目缓存，保留另一个项目和全局资料）；浏览器「迟到响应与切换项目保留新项目弹窗和输入」。

## 11. 项目路由、偏好及模型发现

- 处理位置：`src/web/components/RoutingSettingsModal.tsx`（`saveRouting`、`saveSettings`、`refreshHarnesses`）、`applyApiMutation` 的 `/api/project/settings|init|routing` 与 `/api/hub/preferences|harnesses/refresh` 分支。
- 处理方式：复用设置响应更新项目资料与路由缓存；Hub 默认语言等继承配置变化时，对未覆盖 `outputLanguage` 的项目标记资料陈旧（`refreshQueries` 项目资料），不刷新需求正文和列表；模型发现响应直接合并 Hub 快照（仅当前节点）。
- 补拉边界：仅对应项目资料或 Hub 数据；认证查询不随普通数据事件刷新。
- 验证：`tests/web/query_updates.test.ts`（设置与定价只合并完整覆盖的字段）；浏览器「…设置直接更新」（项目名即时反映）。

## 12. 定价、清理记录、冷却清除

- 处理位置：`src/web/components/modals/ObservabilityPricingModal.tsx`（保存/清理记录）、`src/web/components/InsightsView.tsx`（`clearModelCooldown`，改用 `AsyncButton` 防重）、`applyApiMutation` 的 `/api/hub/insights/pricing`、`/prune`、`/api/hub/telemetry` 分支。
- 处理方式：定价响应直接更新定价缓存，成功提示不等统计；清理记录与冷却清除后定向刷新运行记录、统计和受影响的运行用量展示。
- 补拉边界：统计按筛选范围刷新；全局统计允许刷新，另一项目的专属统计不刷新（`matchesQueryImpact` 判断 `filter.projectId`）。
- 验证：`tests/web/query_updates.test.ts`（设置与定价只合并完整覆盖的字段）；`tests/web/ws_query_scope.test.ts`（统计过滤）。

## 13. 搜索、筛选、排序、选中、页签、查看日志、局部重试

- 处理位置：`src/web/app.tsx`、`HomeView`、查询与导航模块；`src/web/components/QueryRefreshNotice.tsx`（局部重试）；`src/web/components/workspace/DiffViewerPanel.tsx`（局部差异重试）。
- 处理方式：搜索/排序保留本地派生；已有缓存保持展示，按查询键加载所需资源；不因浏览动作全局刷新；显式重试只重试对应失败查询。项目首次加载保留现有骨架（`tests/web/loading_state_contract.test.ts`）。
- 补拉边界：仅活跃查询发请求；失败提示保留已有内容并提供该区域重试，不抛出主操作失败。
- 验证：`tests/web/ws_query_scope.test.ts`（后台失败反馈明确主操作已成功；被动事件失败不制造提示风暴）；浏览器「主操作失败保留草稿供重试；被动刷新失败保留内容并支持局部重试」。

## 14. WebSocket 首连/重连、节点状态、手动热重建、认证

- 处理位置：`src/web/queries/wsSync.ts`、`src/web/queries/event_updates.ts`、`src/web/queries/updates.ts::createQueryRefreshQueue`、`src/server/index.ts::broadcastUi`、`src/hub/node_bridge/client.ts`、`src/core/ui_changes.ts`。
- 处理方式：普通与重连共用一次活跃数据补偿（`compensateConnection`），不再分别全量失效；事件按 `projectId`/节点根目录归属与原因定位刷新；`agent.run.output`/`delta` 等日志事件不触发查询；运行结束按需求或讨论归属刷新；文件监听在本地与远端复用同一纯路径分类器（`classifyWorkbenchFile`/`mergeUiFileChanges`），60ms 窗口累积全部受影响需求和讨论，排除锁文件，日志追加免重型查询，未知文件与缺失文件名保守刷新所属项目。手动热重建、认证与节点升级保留原语义；登录成功后的全量失效作为认证边界保留。
- 补拉边界：无法定位归属的旧事件保守标记已缓存查询陈旧，仅活跃查询补拉；认证查询不随普通数据事件刷新。
- 验证：`tests/server/ui_update_contract.test.ts`（真实写接口摘要、广播归属与本地/远端分类一致，含真实远端转发）；`tests/web/ws_query_scope.test.ts`（精确查询键、根目录结合节点、混合文件通知、合并与尾随刷新、重连不重复补拉）；浏览器「外部变更定向同步，断线重连只补偿一次」。

## 验证结果

- `bun run typecheck`：通过。
- `bun test tests/core/requirement_summary.test.ts tests/core/completion.test.ts`：6 个用例通过。
- `bun test tests/web/query_updates.test.ts tests/web/ws_query_scope.test.ts`：23 个用例通过。
- `bun test tests/server/ui_update_contract.test.ts`：3 个用例通过。
- `bun test tests/web/loading_state_contract.test.ts tests/web/run_lock.test.ts tests/web/reload_ui.test.ts`：32 个用例通过。
- `bun test tests/web/ui_update_latency_browser.test.ts`：9 个用例真实执行、0 跳过、全部通过（Chromium 可用，未跳过）。
- 性能样本：`docs/validation/REQ-041-ui-update-samples.json`（创建、验收、讨论、交付、设置各 5 次优化前后同条件采样，含各端点请求数；另含本地 Git 快照、需求读取与 GitHub 替身同步耗时）。

## 已知边界

- 响应前成本（Git 快照、需求文件读取、GitHub 同步等待）按设计不在本轮削减；性能样本单独记录了这些分段的耗时。
- 本轮修复了 `api.ts` 引入刷新队列后的模块循环依赖（`ApiClientError` 抽至 `src/web/api_error.ts`），避免 `reload_ui` 等测试在多文件组合下因 TDZ 报错。
- 全仓回归 `bun run test` 为可选项，由工作台验收统一执行。
