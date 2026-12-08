import { WorkbenchError } from "../core/errors.ts";
import { initProject, listTasks } from "../core/engine.ts";
import { normalizeOutputLanguage } from "../core/language.ts";
import { discoverHarnesses } from "../hub/discovery.ts";
import { isAutoRegistrableProjectRoot, registerHubProject } from "../hub/registry.ts";
import { buildInitialProjectRouting } from "../hub/routing.ts";
import { ensureAuthCredentials, isLoopbackBind, resetAuthPassword } from "../server/auth.ts";
import { startWorkbenchServer } from "../server/index.ts";
import { resolveForegroundServePort, type ParsedArgs } from "./args.ts";
import { getDaemonStatus, lanUrlFor, openUrlInBrowser, startDaemon, stopDaemon } from "./daemon.ts";
import { printJson } from "./helpers.ts";
import type * as userService from "./service.ts";

function printResult(value: unknown, asJson: boolean): void {
  if (asJson) {
    printJson(value);
  } else if (typeof value === "string") {
    process.stdout.write(`${value}\n`);
  } else {
    printJson(value);
  }
}

export async function executeCliCommand(
  parsed: ParsedArgs,
  root: string,
  asJson: boolean,
  services: Pick<typeof userService, "readServiceInstallation" | "installUserService" | "controlUserService">,
): Promise<number> {
  const { command, positionals, flags } = parsed;

  switch (command) {
    case "init": {
      const name = typeof flags.get("name") === "string" ? (flags.get("name") as string) : undefined;
      const privacy = flags.get("privacy") === "tracked" ? "tracked" : "local";
      const outputLanguage =
        typeof flags.get("lang") === "string" ? normalizeOutputLanguage(flags.get("lang") as string) : undefined;
      const harnesses = await discoverHarnesses();
      const project = await initProject(root, {
        name,
        privacyMode: privacy,
        outputLanguage,
        routing: buildInitialProjectRouting(harnesses),
      });
      if (asJson) printJson({ project });
      else process.stdout.write(`已初始化 Workbench v7 项目：${project.name} (${root})\n`);
      return 0;
    }

    case "tasks":
    case "list": {
      const scope =
        flags.get("scope") === "closed" || flags.get("scope") === "all"
          ? (flags.get("scope") as "closed" | "all")
          : "open";
      const items = listTasks(root, { scope });
      if (asJson) {
        printJson({ items });
      } else if (items.length === 0) {
        process.stdout.write("暂无任务。\n");
      } else {
        for (const item of items) {
          const diff =
            item.diffStats.filesChanged > 0
              ? ` (+${item.diffStats.additions} -${item.diffStats.deletions})`
              : "";
          process.stdout.write(`[${item.derivedStatus}] ${item.id}  ${item.title}${diff}\n`);
        }
      }
      return 0;
    }

    case "service": {
      const action = positionals[0];
      if (!action || !["install", "uninstall", "start", "stop", "restart", "status", "password"].includes(action) || positionals.length !== 1) {
        throw new WorkbenchError("invalid_input", "用法: wb service install [--port <1..65535>] [--host <addr>] | start | stop | restart | status | password | uninstall");
      }
      for (const flag of flags.keys()) {
        if (flag !== "json" && flag !== "root" && !(action === "install" && (flag === "port" || flag === "host"))) {
          throw new WorkbenchError("invalid_input", `未知服务参数: --${flag}`);
        }
      }
      if (action === "password") {
        const { password } = resetAuthPassword();
        if (asJson) {
          printJson({ password });
        } else {
          process.stdout.write(`已生成新的局域网访问密码：\n\n  ${password}\n\n请妥善保存；浏览器登录或使用 Authorization: Bearer 访问时输入此密码即可。\n`);
        }
        return 0;
      }
      const portFlag = flags.get("port");
      if (portFlag !== undefined && (typeof portFlag !== "string" || !/^\d+$/.test(portFlag) || Number(portFlag) < 1 || Number(portFlag) > 65535)) {
        throw new WorkbenchError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      const hostFlag = flags.get("host");
      if (hostFlag !== undefined && (typeof hostFlag !== "string" || !hostFlag.trim())) {
        throw new WorkbenchError("invalid_input", `无效监听地址: ${String(hostFlag)}`);
      }
      const preCreds =
        action === "install" && typeof hostFlag === "string" && !isLoopbackBind(hostFlag.trim())
          ? ensureAuthCredentials()
          : null;
      const result = action === "install"
        ? await services.installUserService({
            ...(typeof portFlag === "string" ? { port: Number(portFlag) } : {}),
            ...(typeof hostFlag === "string" ? { host: hostFlag.trim() } : {}),
          })
        : await services.controlUserService(action as "start" | "stop" | "restart" | "status" | "uninstall");
      printResult(preCreds?.password ? { ...result, generatedPassword: preCreds.password } : result, asJson);
      return 0;
    }

    case "start": {
      const installation = services.readServiceInstallation();
      const portFlag = flags.get("port");
      const hostFlag = flags.get("host");
      const expectedHost = installation?.host ?? "127.0.0.1";
      const port = typeof portFlag === "string" ? Number(portFlag) : installation?.port ?? 4318;
      const hostname = typeof hostFlag === "string" ? hostFlag : expectedHost;
      if ((portFlag !== undefined && typeof portFlag !== "string") || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new WorkbenchError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      if (installation && (port !== installation.port || hostname !== expectedHost || hostFlag === true)) {
        throw new WorkbenchError(
          "invalid_input",
          `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 wb service install --port <端口> --host <地址> 修改安装配置`,
        );
      }
      const maybeGitOrWb = isAutoRegistrableProjectRoot(root);
      if (maybeGitOrWb) {
        registerHubProject(root, { activate: true });
      }
      if (installation) {
        const service = await services.controlUserService("start");
        const daemon = await getDaemonStatus();
        printResult({ ...daemon.info, started: service.healthy, service }, asJson);
        return 0;
      }
      const creds = !isLoopbackBind(hostname) ? ensureAuthCredentials() : null;
      const res = await startDaemon({
        port,
        hostname,
        registerRoot: maybeGitOrWb ? root : undefined,
      });
      const lanUrl = lanUrlFor(hostname, res.info.port);
      printResult({ ...res.info, started: res.started, ...(lanUrl ? { lanUrl } : {}), ...(creds?.password ? { generatedPassword: creds.password } : {}) }, asJson);
      return 0;
    }

    case "stop": {
      if (services.readServiceInstallation()) {
        printResult(await services.controlUserService("stop"), asJson);
        return 0;
      }
      printResult(await stopDaemon(), asJson);
      return 0;
    }

    case "restart": {
      const installation = services.readServiceInstallation();
      const portFlag = flags.get("port");
      const hostFlag = flags.get("host");
      const expectedHost = installation?.host ?? "127.0.0.1";
      const port = typeof portFlag === "string" ? Number(portFlag) : installation?.port ?? 4318;
      const hostname = typeof hostFlag === "string" ? hostFlag : expectedHost;
      if ((portFlag !== undefined && typeof portFlag !== "string") || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new WorkbenchError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      if (installation) {
        if (port !== installation.port || hostname !== expectedHost || hostFlag === true) {
          throw new WorkbenchError(
            "invalid_input",
            `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 wb service install --port <端口> --host <地址> 修改安装配置`,
          );
        }
        const service = await services.controlUserService("restart");
        const daemon = await getDaemonStatus();
        printResult({ ...daemon.info, restarted: true, service }, asJson);
        return 0;
      }
      await stopDaemon();
      const res = await startDaemon({ port, hostname });
      printResult({ ...res.info, restarted: true }, asJson);
      return 0;
    }

    case "status": {
      const service = services.readServiceInstallation() ? await services.controlUserService("status") : null;
      const status = await getDaemonStatus();
      printResult({ ...status, service }, asJson);
      return 0;
    }

    case "open": {
      const installation = services.readServiceInstallation();
      if (installation) {
        const expectedHost = installation.host ?? "127.0.0.1";
        const portFlag = flags.get("port");
        const hostFlag = flags.get("host");
        if ((portFlag !== undefined && (typeof portFlag !== "string" || Number(portFlag) !== installation.port)) || (hostFlag !== undefined && hostFlag !== expectedHost)) {
          throw new WorkbenchError(
            "invalid_input",
            `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 wb service install --port <端口> --host <地址> 修改安装配置`,
          );
        }
      }
      const maybeGitOrWb = isAutoRegistrableProjectRoot(root);
      if (maybeGitOrWb) {
        registerHubProject(root, { activate: true });
      }
      if (installation) {
        const service = await services.controlUserService("start");
        if (!service.healthy || !service.url) throw new WorkbenchError("execution_failed", "用户服务未通过健康检查，不能打开 Web");
        const localOpenUrl = service.url.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
        openUrlInBrowser(localOpenUrl);
        printResult({ url: service.url, service }, asJson);
        return 0;
      }
      const res = await startDaemon({ registerRoot: maybeGitOrWb ? root : undefined });
      openUrlInBrowser(res.info.url);
      printResult({ url: res.info.url, pid: res.info.pid }, asJson);
      return 0;
    }

    case "serve": {
      const hubMode = flags.get("hub") === true;
      const host = typeof flags.get("host") === "string" ? (flags.get("host") as string) : "127.0.0.1";
      const port = resolveForegroundServePort(flags.get("port"));
      const handle = await startWorkbenchServer({ root, port, hostname: host, hubMode });
      process.stdout.write(`Workbench ${hubMode ? "Hub" : "Server"} listening at ${handle.url}\n`);
      const shutdown = () => {
        handle.stop();
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      await new Promise(() => {});
      return 0;
    }

    default:
      throw new WorkbenchError("invalid_input", `未知命令: ${command}（运行 wb --help 查看可用命令）`);
  }
}
