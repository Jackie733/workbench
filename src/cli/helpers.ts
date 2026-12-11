import * as path from "node:path";
import { canonicalRoot } from "../core/fs.ts";

export function resolveDefaultRoot(): string {
  return canonicalRoot(process.cwd());
}

export function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export function helpText(): string {
  return [
    "Workbench v7 — 对话驱动的异步多 Worktree 指挥台",
    "",
    "用法：wb <command> [options]",
    "",
    "常用命令：",
    "  wb start [--port 4318] [--host 127.0.0.1] [--no-open]   后台启动 Hub 并打开浏览器",
    "  wb stop                                                  停止后台 Hub",
    "  wb restart                                               重启后台 Hub",
    "  wb status                                                查看 Hub 运行状态",
    "  wb open                                                  打开 Web 工作台",
    "  wb serve [--hub] [--port 4318] [--host 127.0.0.1]       前台运行服务",
    "  wb init [--name <name>] [--privacy local|tracked]        初始化当前目录为 Workbench v7 项目",
    "  wb tasks [--scope open|closed|all] [--json]              列出当前项目任务",
    "  wb diagnose [--bundle [path]] [--days N] [--task <id>]   输出或导出脱敏离线诊断包（支持 --keep-home）",
    "  wb service install [--port 4318] [--host 127.0.0.1]      安装并启动本机常驻用户级服务",
    "  wb service status | start | stop | restart | password | uninstall  管理本机常驻用户级服务",
    "",
    "全局参数：",
    "  --root <path>    指定目标项目根目录",
    "  --json           以 JSON 格式输出",
    "  --help           显示帮助信息",
  ].join("\n");
}

export function resolveSafeSubPath(base: string, rel: string): string {
  return path.resolve(base, rel);
}
