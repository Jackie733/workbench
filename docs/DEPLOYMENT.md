# 用户级部署与访问检查

Workbench 是单机多项目 Hub，使用当前用户的源码、Git 仓库、Agent CLI 及认证目录；所有项目操作均在 Hub 所在机器执行，WSL2 或其他机器各自部署独立 Hub。macOS 使用 LaunchAgent，Linux 和 WSL2 使用 `systemd --user`；不安装系统服务、不使用 sudo、不启用 linger、不创建 Windows 计划任务，也不提供原生 Windows Bun 服务。Hub 默认只监听 `127.0.0.1:4318`；显式以 `wb service install --host 0.0.0.0` 安装才启用局域网访问，并以访问密码保护（见 §3）。

macOS 已用 Bun 1.4.4 完成隔离部署验收：生产依赖冻结安装、完整 deploy 脚本、真实 launchd 安装/状态/幂等安装/启停/重启/崩溃恢复/卸载；卸载保留项目及 Hub 数据。HTTP health/HTML/JS/CSS、WebSocket `/ws?role=ui`、真实 stdio MCP initialize/tools/list/wb_list 均通过，Chromium 实际加载 Web 并添加切换项目。Linux 主机可访问用户级 systemd，但 Bun 下载超时，未完成运行验收；WSL2、Windows 客户端、重新登录及重启恢复未验证，需按文末流程验收。Hub 健康不等于外部模型执行成功。

## 1. 准备

- 安装 Git 和建议的当前稳定版 Bun，确认 `git --version`、`bun --version` 可运行。不在部署脚本中下载 Bun、升级系统或拉取 Git。
- 将源码放在该用户可读、长期保留的固定绝对路径；不要部署后移动或删除源码、依赖、Bun。服务启动仍会构建 Web 资源，不能只保留静态页面。
- 在同一用户下安装并登录所需 Agent CLI，先在终端确认能使用。安装不会修改外部 CLI 登录状态。服务不继承交互 shell 的临时环境、API key 或 shell 初始化文件；持久环境只有 HOME、安装时的 PATH、WORKBENCH_HUB_DIR，以及在安装时捕获的标准代理变量（见下）。PATH 只保留绝对目录并包含 Bun 所在目录。
- `wb service install` 会从执行安装的当前 shell 捕获 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及对应小写形式共 8 个标准代理变量，写入 systemd/launchd 服务定义，使 Hub 及其启动的 Agent CLI 子进程走系统代理。其余变量（包括 API key）仍绝不落盘。含代理变量的定义文件权限为 `0600`（代理 URL 可能内嵌凭据）；未设置任何代理变量时，服务定义与旧版本逐字节一致，不会触发无意义的重装。
- 确认端口空闲；冲突会报错，不会自动换端口。部署已有 Hub 时，若改用新端口，会先检查新端口，再停止任何服务。若已有未托管 Hub，先用 `wb stop` 停止；不要自动终止仍在执行任务的进程。
- 实测 Bun 1.4.4 通过 `bun install --production --frozen-lockfile` 及上述运行时检查；旧系统 Bun 1.0.0 的冻结安装失败。1.4.4 是本次测试版本，不是最低兼容版本声明，建议使用当前稳定版。实际部署和验收请记录所用版本；若 `--frozen-lockfile` 报锁文件格式不支持，升级 Bun，不要删除锁文件绕过检查。临时下载运行时仅用于此次隔离验证，不是部署脚本的行为。

### macOS

在已登录的图形用户会话运行安装；需要可访问的 `launchctl gui/<uid>` 会话。服务定义位于 `~/Library/LaunchAgents/com.workbench.hub-<hash>.plist`，下次登录自动加载。退出登录后不承诺继续运行。

### Linux

需要 systemd 及可用的用户会话总线。先运行：

```sh
systemctl --user show-environment
```

失败时先修复用户会话；脚本不会创建总线或启用 linger。unit 位于 `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/workbench-hub-<hash>.service`；如设置 XDG_CONFIG_HOME，必须使用绝对路径。用户服务随用户会话启动，不承诺注销后或无人登录时运行。

### WSL2

在 Linux 发行版内部安装，建议源码与业务仓库位于 Linux 文件系统，而不是 `/mnt/c`。前提见 [Microsoft：在 WSL 中使用 systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd)。确认 WSL2 和版本支持 systemd；必要时由用户手动在发行版 `/etc/wsl.conf` 配置：

```ini
[boot]
systemd=true
```

保存所有发行版中的工作后，在 Windows 运行 `wsl --shutdown`，再进入发行版。该命令会停止所有发行版。检查 `systemctl --user show-environment` 可达后再部署；仅看到 PID 1 是 systemd 不足以证明用户会话可用。安装脚本不修改 `/etc/wsl.conf`。

systemd 服务本身不保证 WSL 实例持续存活。Windows 重启后仍需启动目标发行版及用户会话；不承诺 Windows 开机即自动可用。

## 2. 安装 → 状态 → 检查 → Web

在固定源码根执行（所有尖括号路径均需替换为真实绝对路径）：

```sh
bun run deploy --port 4318
wb service status
```

首次部署依次执行冻结生产依赖安装、`bun link`、用户服务安装和健康检查。已有安装时，`deploy` 先停止托管 Hub，再刷新依赖并启动一次；未指定的 host/port 沿用安装记录，首次默认 `127.0.0.1:4318`。`--host` 可用回环、通配地址、局域网 IP 或本机主机名。只安装服务可用 `wb service install --port 4318`；同配置、已健康时它不重启。`deploy` 只更新 Hub，源码可以是非 Git 快照。

部署不会拉取源码、删除 lockfile、清理数据或重置密码。

服务的工作目录及 Hub `--root` 固定为当前用户 HOME，不会把源码仓库自动当作业务项目，安装不透传 WORKBENCH_ROOT。先准备一个已有的、已初始化项目；新项目可以这样初始化：

```sh
wb --root /absolute/path/to/project init
bun run deploy:check --url http://127.0.0.1:4318 --root /absolute/path/to/project
wb open
```

`init` 用于需要初始化的 Git 项目，已有业务项目无需重建。也可先在 Web 左栏添加项目。浏览器访问 `http://127.0.0.1:4318`；自定义端口时使用实际 URL。

Hub 重启后，左栏项目列表无需等待 Agent CLI 枚举模型。模型选择器可先使用上次成功的目录；安装、升级 CLI 或切换登录账号后，如果缺少新模型，可在项目设置中手动刷新模型目录。目录未更新不会改变已明确选择的运行目标。

`deploy:check` 不启动 Hub，不隐式使用 cwd、不初始化或修改项目。`--root` 必填；省略 `--url` 时读取当前 hubDir 的健康 daemon 记录。检查分别输出 HTTP/WS/MCP PASS/FAIL，任一失败退出非零：

- `/api/health` 的 Hub 标识、健康和 PID；匹配本地记录 URL 时核验 PID。Hub root 是 HOME，不要求等于 MCP 项目 root。
- `/`、`/app.js`、`/styles.css` 的真实应用入口、内容类型与非空内容，不接受后端 fallback 页面。
- `/ws?role=ui` 建立连接后关闭，不触发任务。
- 独立启动真实 stdio MCP，initialize、initialized、tools/list，再调用 `wb_list`（scope=all）；检查五个现有工具与可解析的非错误结果。未初始化项目会失败并给出指引。

## 3. 局域网访问与访问密码

默认安装只监听 loopback，CLI、MCP 与部署检查等本机同用户客户端无需登录。需要从局域网其他设备访问时，重新安装并显式绑定：

```sh
wb service install --port 4318 --host 0.0.0.0
wb service status
```

- 首次以非 loopback 地址安装会生成访问密码并在终端显示。忘记密码时，在 Hub 所在机器运行 `wb service password` 生成新密码。旧密码立即失效，已登录的浏览器可以继续使用。
- 凭据保存在 `<hubDir>/auth.json`（文件 `0600`，目录 `0700`），只存 scrypt 哈希与 session secret，绝不写入服务定义、日志或项目数据。
- 浏览器访问 `http://<Hub 地址>:4318`，在登录页输入密码；会话 Cookie 有效期 30 天。脚本使用 `Authorization: Bearer <密码>`。非 loopback 请求缺少凭据返回未授权，连续 5 次登录失败锁定 60 秒。
- 修改 host/port 会停止并重写托管配置再启动，可能中断正在执行的任务。
- 无论是否 loopback，Hub 都拒绝来自其他来源的浏览器请求：`/ws`、`/ws/terminal` 握手与带 `Origin` 的 `/api` 请求必须与访问地址同源（同一主机的其他端口也算其他来源，例如 Agent 启动的开发预览页）；缺少 `Origin` 的非 GET 请求若带 `Sec-Fetch-Site: cross-site/same-site` 同样拒绝，返回 `403 forbidden`。CLI 与脚本不发送这些头，不受影响。反向代理改写了 `Host` 时，用 `WORKBENCH_ALLOW_ORIGINS=https://wb.example.com`（逗号分隔）放行对外地址。
- Worktree 持久化终端（`/ws/terminal` 与 `/api/tasks/:id/terminals`）默认仅允许本机 loopback 访问；即使已启用局域网访问密码，非本机客户端仍会被拒绝（`403`），只有在本机全局设置中显式开启 `terminal.allowRemote` 后才放行已登录的局域网终端连接。
- 故障排查可离线执行 `wb diagnose --bundle [输出路径]`（支持 `--days N`、`--task <id>`、`--keep-home`），自动对 Bearer/API Key/JWT/URL 凭据/Webhook/Home 路径脱敏并严格限制诊断包在 4 MiB 以内，绝不导出 `auth.json` 凭据值。
- 不要以绑定 `0.0.0.0` 作为本地访问故障的回退；共享网络中应同时用系统防火墙限制来源。

## 4. 生命周期、日志与命名空间

```sh
wb service start
wb service stop
wb service restart
wb service status
# 既有命令也遵循服务所有权：
wb start
wb open
wb stop
wb restart
wb status
```

安装后，既有 start/open/stop/restart 由服务管理器处理，不再另起 detached Hub 或直接给托管 PID 发停止信号。open 仅在健康后打开浏览器；start/open 保留当前项目注册语义。显式传入不同端口或非 loopback host 会报错，需重新安装配置。`wb status` 保留 Hub 信息并增加 service 状态；`wb service status` 的 installed、active（管理器状态）、healthy（运行时探针）是不同事实，查询不会启动服务。需要机器可读结果可加全局 `--json`。

macOS stop 使用 bootout，避免 KeepAlive 立即拉回；保留 plist，下次登录仍会自动加载。Linux stop 不取消 enable，下次用户会话仍可启动。缺失或损坏的安装配置、丢失定义、管理器不可达均应诊断为错误，不回退到伪装的后台部署。

默认 hubDir 为 `~/.workbench-hub`。自定义时，在部署、CLI、检查、MCP 客户端中始终使用同一个绝对目录，例如：

```sh
export WORKBENCH_HUB_DIR="$HOME/.workbench-hub-personal"
bun run deploy --port 14318
wb service status
bun run deploy:check --root /absolute/path/to/project
```

服务 ID 的 hash 来自规范绝对 hubDir，不同目录有不同服务，但端口仍须不同。`service.json` 是安装记录（权限 0600），`daemon.json` 仅是运行发现记录，不能证明已安装。不要手工改 PID 或复制记录冒充运行状态。未知来源的同名服务文件不会被覆盖或删除。

日志：

- macOS：`<hubDir>/service.log`（stdout/stderr）。
- Linux/WSL：从 `wb service status` 取得 id，再执行 `journalctl --user -u <id> -f`。
- 未托管后台 Hub：`<hubDir>/hub.log`。

## 5. 更新、改配置与卸载

### 从含远程节点的旧版本升级

升级源码前，在**每个曾安装节点服务的主机**（包括独立 WSL2 发行版、Linux 和 macOS）使用旧版 CLI 执行：

```sh
wb node uninstall
```

`wb stop` 只停止 Hub，不卸载独立节点服务。必须先卸载节点服务再更新其源码；新版已不支持 `wb node`，遗留 systemd / LaunchAgent 仍可能被启用并反复拉起失败进程。自定义 `WORKBENCH_HUB_DIR` 的安装需要在相同环境下逐一卸载。

如果已升级而无法执行该命令，优先在独立目录保留或取回升级前版本，以原用户、原 `WORKBENCH_HUB_DIR` 运行 `bun /path/to/old-workbench/src/cli/index.ts node uninstall`，不要回退正在工作的 Hub 源码。没有可用旧版时，按 `<hubDir>/node-service.json` 中的 `manager`、`id`、`definitionPath` 清理：

- Linux / WSL2：确认定义文件带有 `Workbench managed remote node; schemaVersion=1` 标记，执行 `systemctl --user disable --now <id>`，删除该 `definitionPath`，再执行 `systemctl --user daemon-reload`。旧服务名形如 `workbench-node-<hash>.service`。
- macOS：确认 plist 带有同一归属标记，执行 `launchctl bootout gui/$(id -u) <definitionPath>`，确认已卸载后删除该 plist。旧 Label 形如 `com.workbench.node-<hash>`，默认文件在 `~/Library/LaunchAgents/`。已卸载的服务不必再次 bootout。

安装记录丢失时，先在用户服务目录中检查上述名称和归属标记，再核对其启动命令、源码路径及 hubDir；不要用通配符批量删除服务或终止不明 PID。确认服务已停止且不会重启后，可清理该 hubDir 的 `node-service.json`、`node.json`、`node-runtime.json`、`node-management/`、`management-operations.json` 和不再需要的节点日志；不要删除整个 hubDir、本地项目数据、认证或 Hub 服务记录。曾用旧版 `wb node start` 启动的非托管进程，也应以旧版 `wb node stop` 停止，或核对启动命令后手动停止。

### 更新当前 Hub

更新源码前先保存任务并停止服务，再在同一个固定源码目录更新：

```sh
wb stop
# 在固定源码目录审查并执行自己的源码更新操作
bun run deploy
wb service status
bun run deploy:check --root /absolute/path/to/project
```

`wb service install` 在同配置、已健康时不重启，已停止时启动。`bun run deploy` 会重新启动 Hub，但沿用已安装的 Bun、PATH 和代理设置。需变更 Bun、源码路径、PATH 或代理时，在正确环境下显式运行 `wb service install` 并保留所需的 `--host`/`--port`。加载失败会保留可诊断的安装记录；先看状态和日志，不要手工删除记录再启动另一个 Hub。

代理变量是安装时快照：先在安装 shell 中导出新的代理（大小写按所用 Agent CLI 的习惯），再重新运行安装：

```sh
export https_proxy=http://127.0.0.1:20890 http_proxy=http://127.0.0.1:20890
export all_proxy=socks5://127.0.0.1:20890 no_proxy=localhost,127.0.0.1
wb service install --port 4318
wb service status
```

若使用 `~/.zshrc` 中的 `proxy_on` 等函数，请先进入交互式 shell 启用代理，再在该 shell 内执行安装；`sudo`、`systemctl --user set-environment` 或修改全局服务环境不是本工具的部署方式。

```sh
wb service install --port 14318
wb service uninstall
```

卸载仅停用并移除本应用拥有的定义与安装记录；保留项目、`.workbench/`、hubDir 数据、认证、日志、源码及依赖。重复卸载应安全；部分失败不代表卸载成功，检查返回错误和管理器状态。

备份项目 `.workbench/` 及 hubDir 前先停服务，避免复制到不一致状态。恢复时保留业务数据，但不要复用旧 `daemon.json` 中的 PID 或另一机器的 service.json/服务定义；在目标用户和机器重新安装服务，并重新验证。不要删除外部 CLI 认证目录。

### 主动选择前台运行

没有可用服务管理器时安装会明确失败。用户可主动选用以下前台方式，但这不是已安装的用户服务：

```sh
bun run src/cli/index.ts serve --hub --host 127.0.0.1 --port 4318 --root "$HOME"
```

保持终端存活；不要在已托管同一 Hub 时另开此前台进程。未安装服务时，`wb start`/`wb open` 仍提供原有未托管后台模式。普通 `serve` 默认也监听 `127.0.0.1:4318`，以保证重启后浏览器 origin 不变、同一仓库的筛选偏好可恢复；确需随机端口时显式传入 `--port 0`。

### Gitee 企业工作项筛选

Gitee 集成只使用企业访问令牌：在 Hub 进程环境中提供 `GITEE_ENT_MCP_ACCESS_TOKEN`，即可读取完整工作项状态、完整项目列表，使用“我是协作者”筛选，导入工作项正文，并创建、更新和同步 PR。状态和项目筛选在服务端查询，列表按需加载后续页；没有匹配工作项的选项仍然可选。账号的企业访问权限仍由 Gitee 校验。

Gitee 不再使用私人令牌，也没有可写入界面保存的令牌。令牌只由后端读取，不下发浏览器、不写入 hub.json 或服务定义；缺失或授权失败会显示明确错误，不会退回不完整的旧接口。

注意：在终端 `export` 变量不会让已经运行的 Hub 或用户服务自动继承它。前台运行时从同一环境启动；托管服务需要在其实际运行环境中单独提供该变量。Workbench 的服务安装不会捕获或写入此令牌，勿将其提交到仓库或写入启动参数、日志。

## 6. MCP 客户端与 Windows 边界

MCP 是客户端按需启动的独立 **stdio** 子进程，不是 Hub HTTP 服务；不存在 `/mcp` 网络入口。服务和客户端应使用相同用户、认证及 hubDir，但 MCP 的 `--root` 必须指向业务项目。

macOS/Linux/WSL 内客户端示例（将 Bun、CLI、项目换成真实绝对路径，不能依赖客户端 GUI 的 PATH 或 cwd）：

```json
{
  "mcpServers": {
    "workbench": {
      "command": "/absolute/path/to/bun",
      "args": ["run", "/absolute/path/to/workbench/src/cli/index.ts", "mcp", "--root", "/absolute/path/to/project"]
    }
  }
}
```

自定义 hubDir 可按客户端支持的 `env` 字段设置 `WORKBENCH_HUB_DIR`；不要将 API key 写进服务配置。WSL 内客户端直接使用 Linux Bun，不要再套 wsl.exe。

Windows 原生客户端使用参数数组直接启动 WSL，无需 PowerShell 转发器：

```json
{
  "mcpServers": {
    "workbench": {
      "command": "wsl.exe",
      "args": ["-d", "Ubuntu", "--exec", "/home/alice/.bun/bin/bun", "run", "/home/alice/code/workbench/src/cli/index.ts", "mcp", "--root", "/home/alice/code/project"]
    }
  }
}
```

必须与安装服务使用同一发行版及用户。非默认用户在 `--exec` 前添加 `"-u", "alice"`。所有 Bun、CLI、项目路径都是 Linux 路径，不使用 Windows 盘符。自定义 hubDir 示例：

```json
{
  "mcpServers": {
    "workbench": {
      "command": "wsl.exe",
      "args": ["-d", "Ubuntu", "-u", "alice", "--exec", "/usr/bin/env", "WORKBENCH_HUB_DIR=/home/alice/.workbench-hub-personal", "/home/alice/.bun/bin/bun", "run", "/home/alice/code/workbench/src/cli/index.ts", "mcp", "--root", "/home/alice/code/project"]
    }
  }
}
```

Windows 浏览器 HTTP/WebSocket 依赖 WSL2 localhost forwarding 及实际网络配置。在 PowerShell 检查：

```powershell
Invoke-RestMethod http://localhost:4318/api/health
```

再打开 `http://localhost:4318`，确认 Web 真实加载和 WebSocket 已连接。连接失败应检查发行版是否启动、用户服务是否 active/healthy、端口及 WSL 网络配置；不要以绑定 `0.0.0.0` 作为故障回退。登录、自动启动或网络测试失败不能标记为“已支持成功”。

## 7. 目标机器验收清单

使用空闲端口（如 14318）、独立临时 hubDir 和临时 Git 项目，所有命令明确传入同一 WORKBENCH_HUB_DIR，不操作用户原有服务：

1. 记录平台、Bun 版本；初始化临时项目，deploy → service status，确认 installed/active/healthy 全 true，再运行 deploy:check，逐项 PASS。
2. 浏览器确认实际 Web 而非 fallback，能添加/切换项目且 WebSocket 已连接；不必触发付费 Agent 任务。
3. `wb stop` 后至少等 6 秒，确认端口仍不可达；`wb open` 通过管理器恢复且只有一个 Hub；restart 后恢复健康。
4. 重复 install，确认健康 PID 不变。仅对专用测试 Hub 注入崩溃，确认管理器自动恢复；不要对真实任务进程操作。
5. macOS/Linux 重新登录后检查恢复；WSL 在 Windows 重启并重新进入该用户会话后检查。WSL 还需从 Windows 跑 HTTP 探针、浏览器及实际 MCP 客户端 initialize/tools/list/wb_list。
6. uninstall 后确认管理器不再注册且端口关闭，项目和 Hub 数据仍在，再清理自己创建的临时资源。

必须分别记录 macOS、真实 Linux systemd user 会话及真实 WSL2 的结果。无 systemd 容器或注入的管理器测试不能替代实机验收；不可达环境应标记“未验证”，不能宣称跨平台运行已证实。
