import { spawn } from "node:child_process";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApprovalBroker, type ApprovalRequestInput } from "../../src/hub/approval_broker.ts";
import { createCodexApprovalHook } from "../../src/hub/codex_approval_hook.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function setup(policy: "write" | "active_review" = "write", baseDir = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(baseDir, "apr-regression-"));
  dirs.push(root);
  const broker = new ApprovalBroker();
  broker.registerRun({ runId: "run", root, codeRoot: root, requirementId: "REQ-051", action: "fix",
    isDesignReview: false, permissionPolicy: policy, harness: "codex" });
  return { root, broker };
}
const write = (paths: string[]): ApprovalRequestInput => ({ protocol: "codex", kind: "file_write", toolName: "apply_patch", paths });
const command = (value: string): ApprovalRequestInput => ({ protocol: "codex", kind: "command", toolName: "exec", command: value });

test("F-2：第 17 个目标仍参与策略，允许同类不能批量放行新增风险", async () => {
  const { root, broker } = setup();
  const truncated = broker.evaluate("run", write([...Array.from({ length: 16 }, (_, i) => path.join(root, String(i))), "/etc/x"]));
  expect(broker.getWaitingApprovalCount("run")).toBe(1);
  broker.clearRun("run");
  expect((await truncated).allowed).toBe(false);

  const next = setup().broker;
  const a = next.evaluate("run", write(["/tmp/approved/a"]));
  const b = next.evaluate("run", write(["/tmp/approved/a", "/etc/unapproved/b"]));
  const items = next.listPendingApprovals();
  next.resolveApproval({ runId: "run", approvalId: items.find((item) => item.paths?.length === 1)!.approvalId, decision: "allow_for_run" });
  expect((await a).allowed).toBe(true);
  expect(next.getWaitingApprovalCount("run")).toBe(1);
  next.clearRun("run");
  expect((await b).allowed).toBe(false);
});

test("F-2：批准删除不会放行复合命令中的重置或未知操作", async () => {
  const { broker } = setup();
  const a = broker.evaluate("run", command("rm -rf ./build"));
  broker.resolveApproval({ runId: "run", approvalId: broker.listPendingApprovals()[0]!.approvalId, decision: "allow_for_run" });
  await a;
  for (const cmd of ["rm -rf ./build && git reset --hard", "rm -rf ./build && mystery-tool"]) {
    const pending = broker.evaluate("run", command(cmd));
    expect(broker.getWaitingApprovalCount("run")).toBe(1);
    broker.resolveApproval({ runId: "run", approvalId: broker.listPendingApprovals()[0]!.approvalId, decision: "deny" });
    expect((await pending).allowed).toBe(false);
  }
});

test("F-3：读取参数按执行目录及符号链接校验，动态目标进入审批", async () => {
  const { root, broker } = setup();
  fs.symlinkSync("/etc", path.join(root, "escape"));
  for (const req of [
    command("cat /etc/passwd"), command("cat < /etc/passwd"), command("git -C /etc status"), command("grep -f escape/passwd README.md"), command("cat escape/passwd"), command("cat ../outside"),
    { ...command("cat passwd"), cwd: "/etc" }, command("rg --file=/etc/passwd x"), command("cat $TARGET"),
  ]) {
    const pending = broker.evaluate("run", req);
    expect(broker.getWaitingApprovalCount("run")).toBe(1);
    broker.resolveApproval({ runId: "run", approvalId: broker.listPendingApprovals()[0]!.approvalId, decision: "deny" });
    expect((await pending).allowed).toBe(false);
  }
  expect((await broker.evaluate("run", command("cat README.md"))).allowed).toBe(true);
});

test("F-1/F-4：执行前钩子阻止审查写入，并通过钩子原文返回拒绝理由", async () => {
  const { root, broker } = setup("active_review");
  const hook = createCodexApprovalHook((req) => broker.evaluate("run", req));
  try {
    const config = hook.config.hooks.PreToolUse[0]!.hooks[0]!;
    for (const tool of [
      { tool_name: "Bash", tool_input: { command: "echo changed > source.ts" } },
      { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Add File: source.ts\n+changed\n*** End Patch" } },
    ]) {
      const proc = Bun.spawn(["sh", "-c", config.command], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      proc.stdin.write(JSON.stringify({ cwd: root, ...tool }));
      proc.stdin.end();
      const result = JSON.parse(await new Response(proc.stdout).text());
      expect(await proc.exited).toBe(0);
      expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(fs.existsSync(path.join(root, "source.ts"))).toBe(false);
    }
  } finally { hook.stop(); }
  const reason = "请保留原始日志，不允许删除";
  const interactive = setup();
  const humanHook = createCodexApprovalHook((req) => interactive.broker.evaluate("run", req));
  try {
    const proc = Bun.spawn(["sh", "-c", humanHook.config.hooks.PreToolUse[0]!.hooks[0]!.command], { stdin: "pipe", stdout: "pipe" });
    proc.stdin.write(JSON.stringify({ cwd: interactive.root, tool_name: "Bash", tool_input: { command: "rm -rf logs" } }));
    proc.stdin.end();
    while (!interactive.broker.getWaitingApprovalCount("run")) await Bun.sleep(10);
    interactive.broker.resolveApproval({ runId: "run", approvalId: interactive.broker.listPendingApprovals()[0]!.approvalId, decision: "deny", reason });
    expect(JSON.parse(await new Response(proc.stdout).text()).hookSpecificOutput.permissionDecisionReason).toBe(reason);
    expect(await proc.exited).toBe(0);
  } finally { humanHook.stop(); }
});

test.skipIf(!Bun.which("codex"))("F-1/F-4：真实 Codex 执行前拦截，模型下一请求收到拒绝理由", async () => {
  const { root, broker } = setup("active_review");
  let calls = 0;
  let feedback = false;
  const api = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method === "GET") return Response.json({ models: [] });
      const body: unknown = await request.json();
      calls++;
      feedback ||= JSON.stringify(body).includes("Active Reviewer");
      const output = calls === 1
        ? { type: "function_call", id: "fc_1", call_id: "call_1", name: "exec_command",
            arguments: JSON.stringify({ cmd: "echo changed > source.ts" }) }
        : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "完成" }] };
      const events = [
        { type: "response.created", response: { id: "resp_" + calls, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: output },
        { type: "response.output_item.done", output_index: 0, item: output },
        { type: "response.completed", response: { id: "resp_" + calls, status: "completed", output: [output],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  fs.mkdirSync(path.join(root, "codex-home"));
  const child = spawn("codex", ["app-server", "--stdio",
    "-c", 'model_provider="probe"',
    "-c", `model_providers.probe={name="probe",base_url="${api.url.href}v1",wire_api="responses",requires_openai_auth=false}`,
    "-c", 'model="gpt-5.1-codex"',
  ], { cwd: root, env: { ...process.env, CODEX_HOME: path.join(root, "codex-home") }, stdio: ["pipe", "pipe", "pipe"] });
  let intercepted = 0;
  const handle = driveCodexAppServerProcess(child, {
    cwd: root, prompt: "执行命令", permissionPolicy: "active_review",
    onApprovalRequest: (req) => { intercepted++; return broker.evaluate("run", req); },
  });
  const timer = setTimeout(() => handle.cancel(), 12000);
  try {
    const result = await handle.done;
    expect(result.errorMessage).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(intercepted).toBe(1);
    expect(calls).toBe(2);
    expect(feedback).toBe(true);
    expect(fs.existsSync(path.join(root, "source.ts"))).toBe(false);
  } finally {
    clearTimeout(timer);
    child.kill();
    api.stop(true);
    broker.clearRun("run");
  }
}, 15000);

test("F-4：ACP 保留标准拒绝回包，并向下一轮 Agent 提示传达原始理由", async () => {
  const { driveAcpProcess } = await import("../../src/hub/drivers/acp_driver.ts");
  const { OPENCODE_ACP_PROFILE } = await import("../../src/hub/drivers/acp_profiles.ts");
  const { root } = setup();
  const capture = path.join(root, "capture.json");
  const child = spawn(process.execPath, ["-e", `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    let promptId, rounds = 0;
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s" } });
      else if (msg.method === "session/prompt") {
        if (++rounds === 1) {
          promptId = msg.id;
          send({ id: 701, method: "session/request_permission", params: {
            toolCall: { title: "bash", kind: "execute", rawInput: { command: "rm -rf logs" } },
            options: [{ kind: "reject_once", optionId: "reject" }],
          } });
        } else {
          require("node:fs").writeFileSync(${JSON.stringify(capture)}, JSON.stringify(msg.params.prompt));
          send({ id: msg.id, result: { stopReason: "end_turn" } });
        }
      } else if (msg.id === 701) {
        if (msg.result.outcome.optionId !== "reject") process.exit(2);
        send({ id: promptId, result: { stopReason: "end_turn" } });
      }
    });
  `], { stdio: ["pipe", "pipe", "pipe"] });
  const reason = "保留日志以便排查，禁止删除。";
  const handle = driveAcpProcess(child, {
    cwd: root, prompt: "测试拒绝", onApprovalRequest: async () => ({
      allowed: false, tier: "L3", resolution: "denied", ruleKey: "cmd:rm_rf", reason,
    }),
  }, OPENCODE_ACP_PROFILE);
  try {
    expect((await handle.done).exitCode).toBe(0);
    expect(fs.readFileSync(capture, "utf8")).toContain(reason);
  } finally { child.kill(); }
});

test("F-1：执行前钩子不可用时禁止发出任务，也不降级绕过仲裁", async () => {
  const { root } = setup();
  const child = spawn(process.execPath, ["-e", `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "turn/start") process.exit(2);
      if (msg.id) process.stdout.write(JSON.stringify({ id: msg.id,
        result: msg.method === "thread/start" ? { thread: { id: "s" } } : { data: [] },
      }) + "\\n");
    });
  `], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const result = await driveCodexAppServerProcess(child, {
      cwd: root, prompt: "测试钩子失效",
      onApprovalRequest: async () => ({ allowed: true, tier: "L1", resolution: "auto_allowed", ruleKey: "allow" }),
    }).done;
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("审批钩子");
    expect(result.handshakeFailed).toBe(false);
  } finally { child.kill(); }
});

test("复审 F-1：主动审查移动源码到截图目录必须硬拒绝，且不产生待审批项", async () => {
  const { root, broker } = setup("active_review");
  const screenshotOutDir = path.join(root, ".workbench/tmp/screenshots/REQ-051");
  const srcDir = path.join(root, "src");
  fs.mkdirSync(screenshotOutDir, { recursive: true });
  fs.mkdirSync(srcDir);
  fs.writeFileSync(path.join(srcDir, "source.ts"), "源码夹具");
  broker.registerRun({ runId: "run", root, codeRoot: root, requirementId: "REQ-051", action: "review",
    isDesignReview: false, permissionPolicy: "active_review", harness: "codex", screenshotOutDir });
  try {
    for (const req of [
      command(`mv src/source.ts ${screenshotOutDir}/source.ts`),
      { ...command(`mv source.ts ${screenshotOutDir}/source.ts`), cwd: srcDir },
      command(`mv -t ${screenshotOutDir} src/source.ts`),
      command(`mv --target-directory=src ${screenshotOutDir}/source.ts`),
      { ...command(`mv ${srcDir}/source.ts ./source.ts`), cwd: screenshotOutDir },
      { ...command("printf changed > source.ts"), cwd: srcDir },
    ]) {
      const result = broker.evaluate("run", req);
      expect(broker.getWaitingApprovalCount("run")).toBe(0);
      expect(await result).toMatchObject({ allowed: false, tier: "L2", resolution: "auto_denied" });
    }
    expect(fs.readFileSync(path.join(srcDir, "source.ts"), "utf8")).toBe("源码夹具");
  } finally { broker.clearRun("run"); }
});

test("复审 F-2：隐式读取当前目录与显式路径使用相同范围校验", async () => {
  const { root, broker } = setup();
  const inside = path.join(root, "empty");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apr-outside-"));
  dirs.push(outside);
  fs.mkdirSync(inside);
  try {
    for (const cmd of ["ls", "ls -la", "tree", "find", "find -name source.ts", "fd", "fd source", "rg --files", "rg pattern", "grep -r pattern"]) {
      expect(await broker.evaluate("run", { ...command(cmd), cwd: inside })).toMatchObject({ tier: "L1", allowed: true });
      const pending = broker.evaluate("run", { ...command(cmd), cwd: outside });
      expect(broker.getWaitingApprovalCount("run")).toBe(1);
      const item = broker.listPendingApprovals()[0]!;
      expect(item.ruleKey.startsWith("read:outside:")).toBe(true);
      broker.resolveApproval({ runId: "run", approvalId: item.approvalId, decision: "deny" });
      expect(await pending).toMatchObject({ tier: "L3", allowed: false });
    }
  } finally { broker.clearRun("run"); }
});

test("复审 F-3：正则表达式自动放行，表达式文件和动态搜索路径仍须校验", async () => {
  const { root, broker } = setup("active_review");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "patterns.txt"), "Approval.*Broker");
  fs.symlinkSync("/etc", path.join(root, "escape"));
  try {
    for (const cmd of [
      "rg -n 'Approval.*Broker' src", "grep -n 'Approval.*Broker' src/source.ts",
      "rg -e 'Approval.*Broker' src", "rg --regexp='Approval.*Broker' src",
      "rg -f patterns.txt src", "grep --file=patterns.txt src/source.ts",
      "rg -g '*.ts' 'Approval.*Broker' src", "rg 'path/to/{file}?' src",
      "rg -- 'Approval.*Broker' src",
    ]) {
      const result = broker.evaluate("run", command(cmd));
      expect(broker.getWaitingApprovalCount("run")).toBe(0);
      expect(await result).toMatchObject({ tier: "L1", allowed: true });
    }
    for (const cmd of [
      "rg -f /etc/passwd src", "grep --file=/etc/passwd src/source.ts", "rg -fescape/passwd src",
      "rg 'Approval.*Broker' $TARGET", "rg 'Approval.*Broker' src/*", "rg -f $PATTERNS src",
      "grep -nf /etc/passwd src/source.ts", "rg --ignore-file /etc/passwd pattern src",
    ]) {
      const pending = broker.evaluate("run", command(cmd));
      expect(broker.getWaitingApprovalCount("run")).toBe(1);
      broker.resolveApproval({ runId: "run", approvalId: broker.listPendingApprovals()[0]!.approvalId, decision: "deny" });
      expect((await pending).allowed).toBe(false);
    }
  } finally { broker.clearRun("run"); }
});

test("复审 F-4：设计写入按实际执行目录归一化，需求外写入仍进入审批", async () => {
  const { root, broker } = setup("write", process.cwd());
  const item = path.join(root, ".workbench/items/REQ-051");
  fs.mkdirSync(item, { recursive: true });
  broker.registerRun({ runId: "run", root, codeRoot: root, requirementId: "REQ-051", action: "design",
    isDesignReview: false, permissionPolicy: "write", harness: "codex" });
  try {
    for (const req of [
      { ...command("printf fixture > review-fixture.md"), cwd: item },
      command("printf fixture > .workbench/items/REQ-051/review-fixture.md"),
      { ...command("printf fixture >> review-fixture.md"), cwd: item },
    ]) {
      const result = broker.evaluate("run", req);
      expect(broker.getWaitingApprovalCount("run")).toBe(0);
      expect(await result).toMatchObject({ tier: "L1", allowed: true });
    }
    const pending = broker.evaluate("run", { ...command("printf fixture > ../../../source.ts"), cwd: item });
    expect(broker.getWaitingApprovalCount("run")).toBe(1);
    expect(broker.listPendingApprovals()[0]!.ruleKey).toBe("write:design_outside_item");
    broker.clearRun("run");
    expect((await pending).allowed).toBe(false);
  } finally { broker.clearRun("run"); }
});

test("复审颜色参数：grep 可选参数不吞掉表达式，项目内外文件判定保持一致", async () => {
  const { root, broker } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apr-color-outside-"));
  dirs.push(outside);
  fs.writeFileSync(path.join(root, "fixture.txt"), "fixture\n");
  fs.writeFileSync(path.join(outside, "fixture.txt"), "fixture\n");
  try {
    for (const bin of ["grep", "egrep", "fgrep"]) {
      for (const option of ["", "--color", "--colour", "--color=always", "--colour=never", "-T", "--initial-tab"]) {
        const prefix = `${bin} ${option} fixture`;
        const local = broker.evaluate("run", command(`${prefix} fixture.txt`));
        expect(broker.getWaitingApprovalCount("run")).toBe(0);
        expect(await local).toMatchObject({ allowed: true, tier: "L1" });
        const pending = broker.evaluate("run", command(`${prefix} ${path.join(outside, "fixture.txt")}`));
        expect(broker.getWaitingApprovalCount("run")).toBe(1);
        const item = broker.listPendingApprovals()[0]!;
        expect(item.ruleKey.startsWith("read:outside:")).toBe(true);
        broker.resolveApproval({ runId: "run", approvalId: item.approvalId, decision: "deny" });
        expect(await pending).toMatchObject({ allowed: false, tier: "L3" });
      }
    }
    // rg 的颜色参数为必需值，仍须消费后面的 always。
    expect(await broker.evaluate("run", command("rg --color always fixture fixture.txt")))
      .toMatchObject({ allowed: true, tier: "L1" });
    const pending = broker.evaluate("run", command(`rg --color always fixture ${path.join(outside, "fixture.txt")}`));
    expect(broker.getWaitingApprovalCount("run")).toBe(1);
    broker.resolveApproval({ runId: "run", approvalId: broker.listPendingApprovals()[0]!.approvalId, decision: "deny" });
    expect(await pending).toMatchObject({ allowed: false, tier: "L3" });
  } finally { broker.clearRun("run"); }
});

test.skipIf(!Bun.which("codex"))("复审 F-1：真实 Codex 主动审查拦截 sort -o 改写夹具并放行普通 sort", async () => {
  const { root, broker } = setup("active_review");
  const fixturePath = path.join(root, "fixture.txt");
  fs.writeFileSync(fixturePath, "z\na\n", "utf8");
  let calls = 0;
  let sawSortedOutput = false;
  let sawDeniedReason = false;
  const api = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method === "GET") return Response.json({ models: [] });
      const bodyText = JSON.stringify(await request.json());
      calls++;
      if (calls === 2) sawDeniedReason = bodyText.includes("Active Reviewer");
      if (calls === 3) sawSortedOutput = bodyText.includes("a\\nz");
      const output = calls === 1
        ? { type: "function_call", id: "fc_1", call_id: "call_sort_write", name: "exec_command",
            arguments: JSON.stringify({ cmd: "sort -o fixture.txt fixture.txt" }) }
        : calls === 2
          ? { type: "function_call", id: "fc_2", call_id: "call_sort_read", name: "exec_command",
              arguments: JSON.stringify({ cmd: "sort fixture.txt" }) }
          : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "完成" }] };
      const events = [
        { type: "response.created", response: { id: "resp_" + calls, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: output },
        { type: "response.output_item.done", output_index: 0, item: output },
        { type: "response.completed", response: { id: "resp_" + calls, status: "completed", output: [output],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  fs.mkdirSync(path.join(root, "codex-home"));
  const child = spawn("codex", ["app-server", "--stdio",
    "-c", 'model_provider="probe"',
    "-c", `model_providers.probe={name="probe",base_url="${api.url.href}v1",wire_api="responses",requires_openai_auth=false}`,
    "-c", 'model="gpt-5.1-codex"',
  ], { cwd: root, env: { ...process.env, CODEX_HOME: path.join(root, "codex-home") }, stdio: ["pipe", "pipe", "pipe"] });
  const tiers: string[] = [];
  const handle = driveCodexAppServerProcess(child, {
    cwd: root, prompt: "排序测试", permissionPolicy: "active_review",
    onApprovalRequest: async (req) => {
      const res = await broker.evaluate("run", req);
      tiers.push(res.tier);
      return res;
    },
  });
  const timer = setTimeout(() => handle.cancel(), 15000);
  try {
    const result = await handle.done;
    expect(result.errorMessage).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(tiers).toEqual(["L2", "L1"]);
    expect(broker.getWaitingApprovalCount("run")).toBe(0);
    expect(sawDeniedReason).toBe(true);
    expect(sawSortedOutput).toBe(true);
    expect(fs.readFileSync(fixturePath, "utf8")).toBe("z\na\n");
  } finally {
    clearTimeout(timer);
    child.kill();
    api.stop(true);
    broker.clearRun("run");
  }
}, 20000);

test.skipIf(!Bun.which("codex"))("复审 F-2：真实 Codex 越界提权调用仅生成一条审批，后续独立调用仍须重新仲裁", async () => {
  const { root, broker } = setup("write");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apr-codex-f2-outside-"));
  dirs.push(outside);
  const outsideFile = path.join(outside, "fixture.txt");
  fs.writeFileSync(outsideFile, "outside-fixture-token\n", "utf8");
  let calls = 0;
  let sawFirstReadOutput = false;
  let sawSecondReadOutput = false;
  const api = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method === "GET") return Response.json({ models: [] });
      const bodyText = JSON.stringify(await request.json());
      calls++;
      if (calls === 2) sawFirstReadOutput = bodyText.includes("outside-fixture-token");
      if (calls === 3) sawSecondReadOutput = bodyText.includes("outside-fixture-token");
      const output = calls === 1
        ? { type: "function_call", id: "fc_1", call_id: "call_escalated_1", name: "exec_command",
            arguments: JSON.stringify({
              cmd: `cat ${outsideFile}`,
              sandbox_permissions: "require_escalated",
              justification: "读取外部夹具（第一次）",
            }) }
        : calls === 2
          ? { type: "function_call", id: "fc_2", call_id: "call_escalated_2", name: "exec_command",
              arguments: JSON.stringify({
                cmd: `cat ${outsideFile}`,
                sandbox_permissions: "require_escalated",
                justification: "读取外部夹具（第二次独立调用）",
              }) }
          : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "完成" }] };
      const events = [
        { type: "response.created", response: { id: "resp_" + calls, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: output },
        { type: "response.output_item.done", output_index: 0, item: output },
        { type: "response.completed", response: { id: "resp_" + calls, status: "completed", output: [output],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  fs.mkdirSync(path.join(root, "codex-home"));
  const child = spawn("codex", ["app-server", "--stdio",
    "-c", 'model_provider="probe"',
    "-c", `model_providers.probe={name="probe",base_url="${api.url.href}v1",wire_api="responses",requires_openai_auth=false}`,
    "-c", 'model="gpt-5.1-codex"',
  ], { cwd: root, env: { ...process.env, CODEX_HOME: path.join(root, "codex-home") }, stdio: ["pipe", "pipe", "pipe"] });
  const approvalIds: string[] = [];
  const evalCount = { total: 0 };
  const handle = driveCodexAppServerProcess(child, {
    cwd: root, prompt: "读取外部夹具", permissionPolicy: "write",
    onApprovalRequest: (req) => {
      evalCount.total += 1;
      return broker.evaluate("run", req);
    },
  });

  const approveLoop = (async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && calls < 3) {
      const pending = broker.listPendingApprovals({ runId: "run" })[0];
      if (pending) {
        approvalIds.push(pending.approvalId);
        broker.resolveApproval({ runId: "run", approvalId: pending.approvalId, decision: "allow_once" });
      }
      await Bun.sleep(20);
    }
  })();

  const timer = setTimeout(() => handle.cancel(), 18000);
  try {
    const result = await handle.done;
    await approveLoop;
    expect(result.errorMessage).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(calls).toBe(3);
    expect(sawFirstReadOutput).toBe(true);
    expect(sawSecondReadOutput).toBe(true);
    // 两次独立调用各产生且仅产生一条审批，绝不因两阶段重复弹窗
    expect(approvalIds).toHaveLength(2);
    expect(new Set(approvalIds).size).toBe(2);
    expect(evalCount.total).toBe(2);
  } finally {
    clearTimeout(timer);
    child.kill();
    api.stop(true);
    broker.clearRun("run");
  }
}, 25000);
