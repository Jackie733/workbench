import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { stageUpload } from "../core/attachments.ts";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot, readBoundedText } from "../core/fs.ts";
import { resolveWorkbenchRootFromCwd } from "../core/sandbox.ts";

export function resolveDefaultRoot(): string {
  if (process.env.WORKBENCH_ROOT) {
    return canonicalRoot(process.env.WORKBENCH_ROOT);
  }
  const cwd = process.cwd();
  const sandboxMain = resolveWorkbenchRootFromCwd(cwd);
  if (sandboxMain) {
    return sandboxMain;
  }
  try {
    const gitTop = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (gitTop) return canonicalRoot(gitTop);
  } catch {
    // Fallback to cwd when not inside a git repo.
  }
  return canonicalRoot(cwd);
}

export function readValueOrFile(raw: string): string {
  if (!raw.startsWith("@") || raw.length === 1) return raw;
  const target = path.resolve(process.cwd(), raw.slice(1));
  return readBoundedText(target, 512 * 1024);
}

export function parseJsonValue<T>(raw: string, label: string): T {
  const text = readValueOrFile(raw);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new WorkbenchError("invalid_input", `${label} 不是合法的 JSON`);
  }
}

/** Reads a scenario screenshot manifest and resolves relative file paths against the manifest location. */
export function readScreenshotManifest(raw: string): Array<Record<string, unknown>> {
  const trimmed = raw.trim();
  let text = trimmed;
  let baseDir = process.cwd();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    const target = path.resolve(process.cwd(), trimmed.startsWith("@") ? trimmed.slice(1) : trimmed);
    text = readBoundedText(target, 512 * 1024);
    baseDir = path.dirname(target);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorkbenchError("invalid_input", "截图清单不是合法的 JSON");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { shots?: unknown }).shots)
      ? (parsed as { shots: unknown[] }).shots
      : null;
  if (!list) {
    throw new WorkbenchError("invalid_input", "截图清单必须是数组或包含 shots 数组的对象");
  }
  return list.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new WorkbenchError("invalid_input", "截图清单每项必须是对象");
    }
    const item = { ...(entry as Record<string, unknown>) };
    if (typeof item.file === "string" && item.file.trim() && !path.isAbsolute(item.file)) {
      item.file = path.resolve(baseDir, item.file);
    }
    return item;
  });
}

export function stageCliAttachments(paths: string[]): string[] {
  if (paths.length === 0) return [];
  const inputs = paths.map((raw) => {
    const target = path.resolve(process.cwd(), raw);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch {
      throw new WorkbenchError("invalid_input", `附件文件不存在: ${raw}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new WorkbenchError("invalid_input", `附件必须是普通文件: ${raw}`);
    }
    return { name: path.basename(target), bytes: fs.readFileSync(target) };
  });
  return stageUpload(inputs).map((meta) => meta.id);
}

export function printResult(data: unknown, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (typeof data === "string") {
    process.stdout.write(`${data}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export function helpText(): string {
  return [
    "Workbench CLI (wb) — Lightweight SDD + VDD Agent Workbench",
    "",
    "用法: wb [--root <path>] [--json] <command> [args]",
    "",
    "命令:",
    "  start [--port 4318] [--host 127.0.0.1]     启动全局常驻 Workbench Hub 守护进程",
    "  stop                                       停止全局 Workbench Hub 守护进程",
    "  restart [--port 4318]                      重启全局 Workbench Hub 守护进程",
    "  status                                     查看守护进程与已纳管项目状态",
    "  open                                       确保 Hub 运行并在浏览器打开工作台",
    "  service install [--port 4318] [--host <addr>] 安装并启动当前用户的原生 Hub 服务；--host 0.0.0.0 启用局域网访问",
    "  service start|stop|restart|status|password|uninstall 管理当前用户的原生 Hub 服务；password 重置局域网访问密码",
    "  node install --hub <url> [--token <pwd>] [--id <id>] [--name <name>]",
    "                                             安装远程节点自启后台服务（供 WSL2 接入主控 Hub）",
    "  node start|stop|restart|status|uninstall|connect 管理远程节点轻量桥接服务",
    "  node reconnect                             重连已配置的节点，按需输入当前 Hub 访问密码",
    "  init [--name <name>] [--local|--tracked]   初始化项目 .workbench/ 存储",
    "       [--lang <zh-CN|en|auto>]",
    "  config [--global] [--output-language <zh-CN|en|auto|inherit>]",
    "         [--github-repo <owner/repo>] [--auto-create-issue true|false]",
    "         [--fast-command <cmd>] [--full-command <cmd>]",
    "                                             查看或修改全局/项目输出语言、GitHub 与分层验证配置",
    "  github status | import <issueRef> | link-issue <REQ-ID> [issueRef]",
    "                                             GitHub 仓库探测、Issue 导入或关联",
    "  list [--scope active|done|cancelled|all|archived]   列出需求摘要（all/done 含历史归档；done 不代表均已交付）",
    "  get <REQ-ID> [--diff]                      查看需求详情与覆盖状态",
    "  create <goal|@file> [--title <title>] [--parent <REQ-ID>] [--sota] [--attach <文件路径> ...]",
    "                                             创建一条新需求（--attach 可重复，--sota 启用旗舰主程）",
    "  spawn <REQ-ID> [--fast-track]              从父需求的方案章节一键派生子需求",
    "  propose <REQ-ID> [--title] [--spec]        提交或更新规范、验收条件与技术方案",
    "                   [--design] [--criteria] [--summary] [--revision <n>]",
    "  screenshot <REQ-ID> [--label <text>]       采集 Workbench 通用页面巡检截图（8 张固定路由）",
    "  screenshot add <REQ-ID> --file <png> --label <text> [--phase before|after|state]",
    "               [--description <text>] [--viewport WxH] [--theme light|dark] [--url <path>]",
    "               [--criteria AC-1,AC-2]         提交需求场景截图（单图）",
    "  screenshot add <REQ-ID> --manifest <json|@file> 批量提交同一批次的多张场景截图",
    "  verify <REQ-ID> (--cmd <cmd> [--criteria AC-1,AC-2] | --all [--force]) [--timeout <ms>]",
    "                                             运行真实验证命令并记录不可变证据",
    "  review <REQ-ID> --verdict <pass|concern|block> --summary <text> [--body <md|@file>]",
    "                                             提交跨模型代码审查结论（不绕过人工验收）",
    "  mcp                                        启动标准 MCP Server (stdio)",
    "  serve [--hub] [--port <n>] [--host <addr>] 前台启动 HTTP/WS 服务与 Web UI",
    "",
    "注: 批准方案与最终验收只能由人类在 Web UI 界面完成，CLI 与 MCP 不提供审批绕过命令。",
  ].join("\n");
}
