# 权限、沙箱与原生审批

工作台将原生权限请求交给审批代理，并在命令请求中拒绝 Git push。权限边界由原生沙箱、必要的系统沙箱和产品规则共同落实。

## 三层职责

1. **物理边界（沙箱）**：限制写入范围、屏蔽宿主凭据目录。
   - Codex：使用原生沙箱（`read-only` / `workspace-write` / `danger-full-access`）。
   - 其余驱动（ACP 的 qodercn / opencode，以及 headless 的 agy / omp）：Hub 外层包裹 `bwrap`（Linux）或 `sandbox-exec`（macOS），可写范围为 Worktree、任务目录、`/tmp` 与各 CLI 状态目录；`~/.ssh` `~/.aws` `~/.gnupg` `~/.kube` `~/.netrc` 不可读。所需系统沙箱不可用时拒绝启动。Codex Review 使用原生只读沙箱并禁用提权审批，无需 Hub 外层沙箱。Codex Plan 和非完全放行的写入运行仍需外层沙箱，保护源码和共享 Git 元数据。共享 Git 元数据保持只读，由 Hub 在运行结束后通过现有 WIP 检查点流程提交变更。
   - 所有子进程注入 `GIT_CONFIG_COUNT` 做尽力而为的推送 URL 重写，保留仓库原有 hooks。审批代理独立拒绝收到的 Git push 请求，包括带 `--no-verify` 的请求。显式 `pushurl`、Git 配置覆盖、环境变量覆盖及无审批通道的执行路径仍可绕过 URL 重写，因此它不构成强制安全边界。
2. **交互审批**：何时询问由各 Agent 原生机制决定，工作台把原生请求透传为审批卡片（允许本次 / 本轮同类放行 / 本轮全部放行 / 拒绝），运行授权仅由 Broker 持有，按完整命令、路径、工作目录和原生输入匹配。Codex 与 ACP 均回传单次原生授权。
3. **产品不变量**（`src/hub/approval_broker.ts`）：审查运行不写源码、不等待人工；Plan 只能写任务目录；完全放行仍遵守 Plan 和推送限制；合入、Push、PR 的产品规则要求由人类触发。对具有网络和凭据访问权的无审批进程，这条规则仍缺少不可绕过的执行边界。

## 权限模式映射

| 模式 | Codex（app-server） | ACP 会话模式（qodercn / opencode） | Hub 系统沙箱 |
|---|---|---|---|
| 沙箱自动（默认） | `workspace-write` + `on-request` | 已沙箱：`yolo` / `build`；否则 `auto` | 启用 |
| 逐步确认 | `workspace-write` + `untrusted` | `default` / `build` | 启用 |
| 完全放行 | `danger-full-access` + `never` | `yolo` / `build` | 不启用 |
| Plan | `workspace-write`（任务目录）+ `never` | `plan` / `default` | 只读 |
| Review | `read-only` + `never` | `plan`，否则 `yolo`（只读沙箱内） | Codex 使用原生只读，其余驱动使用 Hub 只读沙箱 |

Headless 驱动没有双向审批通道，逐步确认会退化为沙箱自动。

定向验证：`bun test tests/hub/approval_broker.test.ts`。
