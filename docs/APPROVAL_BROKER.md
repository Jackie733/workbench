# 审批仲裁与四层权限执行边界

工作台采用四层正交权限体系，同时覆盖 Headless CLI、ACP 与 Codex App Server：

1. **Layer 1 · 隔离与 OS 沙箱底座**：编码默认在独立 Git Worktree 沙箱运行；对无双向审批通道的 `headless_cli` 驱动，macOS 下自动以 `sandbox-exec`（Seatbelt）、Linux 下自动以 `bwrap`（Bubblewrap）锁定写边界并屏蔽宿主凭据目录（可通过 `WORKBENCH_DISABLE_OS_SANDBOX=1` 关闭）。
2. **Layer 2 · 启动期物理裁剪**：所有 Agent 子进程统一注入 `GIT_CONFIG_COUNT` 禁推规则（物理封死 `git push` 到任意远端）与本机 `NO_PROXY`（保证本地桥接与预览请求不误走代理），并自动注入已探测到的本机浏览器环境。
3. **Layer 3 · 自治档位与协议仲裁**：支持项目级 `routing.autonomyMode`（默认 `sandbox_auto`）：
   - `sandbox_auto`（默认）：L0 硬红线始终静默拒绝；Worktree/沙箱内常规开发、构建、测试命令（含 `cd`、`export`、`printenv`、`bun -e`、heredoc、单层 `{a,b}`、`grep -E` 与本机浏览器/工具链只读缓存）零弹窗放行；仅对破坏性操作或越界访问请求人类确认，并支持 `allow_all_for_run`（本轮全信任，仍严守 L0 硬红线）。
   - `full_auto`（全托管免打扰）：绝不挂起等待人类；未放行的高危/越界操作直接返回拒绝理由由模型自调整。
   - `cautious`（严格审慎）：对非白名单命令逐条询问确认。
4. **Layer 4 · 产品主权边界**：批准、最终验收、合入主干与 Push/PR 始终仅由人类在核心引擎边界触发；后台只读 `review` 不阻塞人类直接验收（验收成功后自动终止进行中的只读审查）。

---

## 协议桥接与实现细节

REQ-051 的仲裁器负责权限决策，驱动负责在执行前提交完整请求并将结果反馈给 Agent。运行内授权不持久化，二级（L0）拒绝始终优先（含主权命令、`~/.ssh` / `~/.aws` / `~/.gnupg` / `~/.kube` / `~/.netrc` 等宿主凭据路径、`.git` 篡改及只读/主动审查源码写入）。

Codex 的原生按需审批不会覆盖沙箱允许的操作，因此驱动额外注入同步 PreToolUse 钩子。运行独占的本地桥接把命令、补丁目标和执行目录交给仲裁器，保留 workspace-write / read-only 沙箱与 on-request 原生审批；桥接请求强制绕过代理，异常返回明确拒绝，结束时关闭桥接服务。

钩子的信任仅绑定本次运行生成的精确声明哈希，不跳过其他钩子的信任检查，也不写用户配置。当前身份算法对齐 Codex 0.172；发出任务前通过 hooks/list 核对声明、哈希、启用和信任状态。版本不兼容、钩子被策略禁用或检查接口不可用时终止运行，不降级到无仲裁的驱动。后续升级 Codex 时需运行真实驱动回归确认兼容性。

路径的数量与文本截断仅用于卡片展示。策略检查完整路径列表、全部命令段及其风险集合；允许同类和并发联动结算都要求每项适用风险已获准。读取白名单也必须先依据实际执行目录展开路径与符号链接（静态 `$HOME` 与单层无嵌套 `{a,b}` 确定性展开；非递归 `rm` 仅规范化父目录而不跟随末尾软链）；动态目标及无法解释的参数进入人工审批。

命令重定向目标在解析时按请求的实际执行目录归一化，后续各级策略只使用该绝对路径，允许范围始终由运行上下文决定。主动审查的移动命令同时检查源路径和目标路径（含目标目录选项），源码移入截图目录也必须由二级策略硬拒绝。

默认遍历当前目录的读取命令必须将该目录纳入范围校验，包括 ls、tree、find、fd、rg 和递归 grep。搜索表达式与文件路径分开解析；正则和 glob 筛选表达式不作为访问路径，表达式文件、搜索目录及其符号链接仍需校验。无法解释的选项和动态路径继续交由人工审批。

PreToolUse 的拒绝理由通过 permissionDecisionReason 进入模型上下文。原生 Codex 审批保留 decline 回包，并经 turn/steer 补充理由；ACP 保留标准拒绝回包，并在当前回合结束后通过下一轮 session/prompt 传达理由。

定向验证：`bun test tests/hub/approval_regressions.test.ts tests/hub/autonomy_and_sandbox.test.ts`。

协议依据：[Codex 钩子文档](https://learn.chatgpt.com/docs/hooks#pretooluse)。
