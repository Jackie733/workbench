import { HubExecutor, type StartRunInput } from "../../../src/hub/executor.ts";
import { startWorkbenchNodeClient } from "../../../src/hub/node_bridge.ts";
import { readSourceRevision } from "../../../src/core/revision.ts";
import { isRecord } from "../../../src/core/validate.ts";
import type { HarnessInfo } from "../../../src/hub/types.ts";

const BaseWebSocket = globalThis.WebSocket;
let currentSocket: WebSocket | undefined;
let dropReceipt = false;
const historicalListRequests = new Set<string>();
class FixtureWebSocket extends BaseWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    currentSocket = this;
    if (process.env.WORKBENCH_TEST_OLD_LIST_SCOPES === "1") {
      this.addEventListener("message", (event) => {
        const parsed: unknown = JSON.parse(String(event.data));
        if (isRecord(parsed) && parsed.type === "node.rpc.request" && parsed.kind === "project_http" &&
          parsed.pathname === "/api/requirements" && typeof parsed.reqId === "string" &&
          ["all", "done"].includes(new URLSearchParams(String(parsed.search ?? "")).get("scope") ?? "")) {
          historicalListRequests.add(parsed.reqId);
        }
      });
    }
  }
  override send(data: Parameters<WebSocket["send"]>[0]): void {
    if (typeof data === "string") {
      const parsed: unknown = JSON.parse(data);
      if (isRecord(parsed)) {
        if (parsed.type === "node.hello" && process.env.WORKBENCH_TEST_LEGACY_NODE === "1") {
          delete parsed.capabilities;
          data = JSON.stringify(parsed);
        }
        if (parsed.type === "node.rpc.response" && typeof parsed.reqId === "string" &&
          historicalListRequests.delete(parsed.reqId) && isRecord(parsed.bodyJson) && Array.isArray(parsed.bodyJson.items)) {
          parsed.bodyJson.items = parsed.bodyJson.items.filter((item) => !isRecord(item) || item.archivedAt === undefined);
          data = JSON.stringify(parsed);
        }
        if (dropReceipt && parsed.type === "node.rpc.response" && isRecord(parsed.bodyJson) && parsed.bodyJson.receipt) {
          dropReceipt = false;
          this.close(1000, "fixture_receipt_lost");
          return;
        }
      }
    }
    super.send(data);
  }
}
globalThis.WebSocket = FixtureWebSocket;

const [hubUrl, nodeId] = process.argv.slice(2);
if (!hubUrl || !nodeId || !process.env.WORKBENCH_HUB_DIR) throw new Error("Isolated node fixture requires Hub URL, ID and Hub directory");
const send = (message: Record<string, unknown>) => process.send?.(message);
const harnesses: HarnessInfo[] = [{ id: "codex", label: "Fixture", subscription: "test", installed: true,
  executable: process.execPath, defaultModel: "fixture-model", detectedAt: Date.now(),
  models: [{ id: "fixture-model", tier: "sota", source: "detected" }] }];
let barrier: { promise: Promise<void>; resolve: () => void } | undefined;
let updateBlocked = false;
class FixtureExecutor extends HubExecutor {
  override async startRun(input: StartRunInput) {
    if (barrier) {
      const current = barrier;
      send({ type: "run_waiting" });
      await current.promise;
      if (barrier === current) barrier = undefined;
    }
    return super.startRun(input);
  }
}
const executor = new FixtureExecutor({ initialHarnesses: harnesses, discoverQuick: () => harnesses,
  discoverFull: async () => harnesses,
  commandBuilder: () => ({ command: process.execPath,
    args: ["--eval", "console.log('MANAGEMENT_FIXTURE_RUNNING'); setInterval(() => {}, 1000)"], displayCommand: "management-fixture-agent" }) });
const client = startWorkbenchNodeClient({ hubUrl, nodeId, nodeName: "Management fixture", executor,
  token: process.env.WORKBENCH_TEST_NODE_TOKEN,
  reconnectBaseMs: 10, onConnected: () => send({ type: "connected" }),
  updates: { read: () => updateBlocked ? { id: "fixture-update", revision: readSourceRevision() ?? "a".repeat(40),
    phase: "preparing", startedAt: Date.now(), checkoutChanged: false } : undefined,
    blocksWork: () => updateBlocked, start: async () => { updateBlocked = true; } } });
const stop = () => { barrier?.resolve(); client.stop(); process.exit(0); };
process.on("message", (message: unknown) => {
  if (!isRecord(message)) return;
  switch (message.type) {
    case "stop": stop(); break;
    case "arm_run_barrier": barrier = Promise.withResolvers<void>(); send({ type: "barrier_armed" }); break;
    case "continue": barrier?.resolve(); send({ type: "continued" }); break;
    case "drop_next_management_response": dropReceipt = true; send({ type: "drop_armed" }); break;
    case "disconnect": currentSocket?.close(1000, "fixture_disconnect"); break;
    case "update_blocked":
      if (typeof message.blocked === "boolean") { updateBlocked = message.blocked; send({ type: "update_changed" }); }
      break;
  }
});
process.on("disconnect", stop);
process.on("SIGTERM", stop);
