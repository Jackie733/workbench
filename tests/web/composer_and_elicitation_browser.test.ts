import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequirement, initProject, propose } from "../../src/core/engine.ts";
import { createProjectThread } from "../../src/core/threads.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  HAS_BROWSER,
  initGitRepoIn,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const executors: HubExecutor[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function writeExecScript(dir: string, filename: string, jsBody: string): string {
  const jsPath = path.join(dir, `${filename}.js`);
  const shPath = path.join(dir, filename);
  fs.writeFileSync(jsPath, jsBody, "utf8");
  fs.writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

function makeOpencodeHarness(executable: string, model: string): HarnessInfo {
  return {
    id: "opencode",
    label: "OpenCode",
    subscription: "Test",
    installed: true,
    executable,
    models: [
      {
        id: model,
        label: model,
        tier: "balanced",
        source: "detected",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultModel: model,
    detectedAt: Date.now(),
  };
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 20_000);

afterEach(async () => {
  const activeExecutors = executors.splice(0);
  for (const executor of activeExecutors) executor.stopAllRuns();
  try {
    const deadline = Date.now() + 5000;
    while (activeExecutors.some((executor) => executor.getActiveRuns().length > 0) && Date.now() < deadline) {
      await delay(20);
    }
    expect(activeExecutors.every((executor) => executor.getActiveRuns().length === 0)).toBe(true);
  } finally {
    cleanupE2eResources(servers, tempDirs, origHubDir);
  }
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

suite("Composer single-row layout & ACP elicitation decision dock (real Chromium)", () => {
  test("keeps composer footer strictly single-row and completes live ACP question round-trip without hiding main answer", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-elicit-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-opencode-bin-"));
    tempDirs.push(binDir);

    const mockOpencode = writeExecScript(
      binDir,
      "mock-opencode",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 901 && !msg.method) {
    const picked = msg.result?.action === "accept" ? (msg.result?.content?.scope_custom || msg.result?.content?.scope) : "skipped";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-q", status: "completed", rawOutput: String(picked) } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已按选择「" + picked + "」收敛方案。" } } },
    });
    send({ jsonrpc: "2.0", id: globalThis.__promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses-e2e", configOptions: [] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    globalThis.__promptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先核对源码。" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "tool_call", toolCallId: "tc-read", title: "read", kind: "read", rawInput: { path: "spec.md" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-read", status: "completed", rawOutput: "ok" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## 结论先说\\n\\n- **方案 A**：最小改动，不新增事件类型\\n- **方案 B**：保留实时刷新" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses-e2e", update: { sessionUpdate: "tool_call", toolCallId: "tc-q", title: "question", kind: "other", rawInput: {} } },
    });
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "ses-e2e",
        toolCallId: "tc-q",
        message: "请选择方案收敛范围",
        requestedSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              title: "方案范围",
              oneOf: [
                { const: "A", title: "A. 最小方案（推荐）", description: "改动 2-3 个文件，不新增事件类型" },
                { const: "B", title: "B. 保留实时刷新", description: "保留 tool.update，砍掉无关项" },
              ],
            },
            scope_custom: {
              type: "string",
              title: "方案范围 (other)",
              description: "输入其他要求",
            },
          },
          required: ["scope"],
        },
      },
    });
  }
});
`,
    );

    const modelName = "opencode-go/deepseek-v4.1-flash";
    const harness = makeOpencodeHarness(mockOpencode, modelName);
    const routing = buildInitialProjectRouting([harness]);
    routing.defaultLead = { primary: { harness: "opencode", model: modelName }, fallbacks: [] };
    routing.reviewer = { primary: { harness: "opencode", model: modelName }, fallbacks: [] };
    routing.sotaLead = { primary: { harness: "opencode", model: modelName }, fallbacks: [] };

    await initProject(repo, { name: "ElicitProj", privacyMode: "local", routing });
    await createRequirement(repo, { goal: "测试方案收敛与对话体验" });
    await createRequirement(repo, { goal: "第二个需求用于展示 @ 引用按钮" });
    await propose(repo, "REQ-001", {
      title: "测试方案收敛与对话体验",
      specMarkdown: "# Spec\n需求说明。\n",
      designMarkdown: "# Design\n方案正文。\n",
      criteria: [{ id: "AC-1", description: "人工核验", required: true, kind: "manual" }],
    });
    await createProjectThread(repo, {
      title: "为什么这个方案中原来的 OpenCode ACP 协议要发送空的参数？",
      requirementId: "REQ-001",
    });

    registerHubProject(repo, { name: "ElicitProj", activate: true });

    const executor = new HubExecutor({ initialHarnesses: [harness] });
    executors.push(executor);

    const server = await startWorkbenchServer({
      root: repo,
      hostname: "127.0.0.1",
      port: 0,
      executor,
    });
    servers.push(server);

    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1280, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector('[data-testid="center-stage-header"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="discuss-input"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="req-thread-switcher-btn"]', { timeout: 10_000 });

      // 1. Verify composer bottom toolbar stays strictly single-row (zero wrapping or right-edge overflow!)
      for (const width of [1440, 1280, 1180]) {
        await page.setViewport({ width, height: 860 });
        await delay(80);
        const layout = await page.evaluate(() => {
          const selectors = [
            '[data-testid="banner-runner-select-trigger"]',
            '[data-testid="banner-runner-select-effort"]',
            '[data-testid="composer-attach-btn"]',
            '[data-testid="composer-mention-btn"]',
            '[data-testid="req-thread-switcher-btn"]',
            '[data-testid="run-refine-btn"]',
            '[data-testid="run-ask-btn"]',
          ];
          const centers: Record<string, number> = {};
          let maxRight = 0;
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            centers[sel] = r.top + r.height / 2;
            maxRight = Math.max(maxRight, r.right);
          }
          const bar = document.querySelector(".center-composer-actions");
          const barRect = bar?.getBoundingClientRect();
          const ys = Object.values(centers);
          return {
            count: ys.length,
            spreadY: ys.length > 0 ? Math.max(...ys) - Math.min(...ys) : 999,
            barHeight: barRect?.height ?? 999,
            overflowRight: barRect ? Math.max(0, maxRight - barRect.right) : 999,
          };
        });
        expect(layout.count).toBeGreaterThanOrEqual(6);
        expect(layout.spreadY).toBeLessThan(6);
        expect(layout.barHeight).toBeLessThan(48);
        expect(layout.overflowRight).toBeLessThanOrEqual(1);
      }

      // 2. Ask a question -> verify substantive answer stays visible AND ElicitationDockPanel renders & completes
      await page.setViewport({ width: 1280, height: 860 });
      await delay(80);
      await page.type("#discuss-input", "Is this design over-engineered?");
      await clickReady(page, '[data-testid="run-ask-btn"]');

      await page.waitForSelector('[data-testid="elicitation-dock-panel"]', { timeout: 10_000 });
      const liveAnswerText = await page.evaluate(
        () => document.querySelector('[data-testid="discuss-stream-output"]')?.textContent ?? "",
      );
      expect(liveAnswerText).toContain("结论先说");
      expect(liveAnswerText).toContain("最小改动");

      await page.click('[data-testid="elicitation-opt-scope-A"]');
      await page.click('[data-testid="elicitation-submit-btn"]');

      // Wait for elicitation card to clear and final persisted message to render
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="elicitation-dock-panel"]'),
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => {
          const bodies = Array.from(document.querySelectorAll(".discuss-ai-body"));
          return bodies.some((el) => (el.textContent ?? "").includes("已按选择「A」收敛方案"));
        },
        { timeout: 10_000 },
      );

      const finalBody = await page.evaluate(() => {
        const bodies = Array.from(document.querySelectorAll(".discuss-ai-body"));
        return bodies[bodies.length - 1]?.textContent ?? "";
      });
      expect(finalBody).toContain("结论先说");
      expect(finalBody).toContain("已按选择「A」收敛方案");
      expect(finalBody).not.toContain("我先核对源码");
    } finally {
      await page.close();
    }
  }, 30_000);
});
