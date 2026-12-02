import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "../../src/core/fs.ts";
import { NodeInventory } from "../../src/hub/node_inventory.ts";
import { NODE_CAPABILITIES, type RemoteNodeInfo } from "../../src/hub/types.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("inventory writes stay readable at the pretty-printed UTF-8 size limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-inventory-"));
  dirs.push(dir);
  const file = join(dir, "node-inventory.json");
  const limit = 1024 * 1024;
  const row = { name: "节".repeat(120), hostname: "h".repeat(120), platform: "linux",
    capabilities: [...NODE_CAPABILITIES], connectedAt: 1, lastSeenAt: 2 };
  const data = { schemaVersion: 1, nodes: {} as Record<string, typeof row> };
  const nodeId = (index: number) => `node-${String(index).padStart(5, "0")}`;
  const byteLength = () => Buffer.byteLength(`${JSON.stringify(data, null, 2)}\n`);
  data.nodes[nodeId(0)] = { ...row };
  const firstSize = byteLength();
  data.nodes[nodeId(1)] = { ...row };
  const rowSize = byteLength() - firstSize;
  const count = Math.ceil((limit - 1 - firstSize) / rowSize) + 1;
  for (let index = 2; index < count; index++) data.nodes[nodeId(index)] = { ...row };
  let excess = firstSize + (count - 1) * rowSize - (limit - 1);
  for (const entry of Object.values(data.nodes)) {
    const trim = Math.min(excess, entry.hostname.length - 1);
    entry.hostname = entry.hostname.slice(trim);
    excess -= trim;
    if (!excess) break;
  }
  expect(excess).toBe(0);
  atomicWriteJson(file, data);
  expect(statSync(file).size).toBe(limit - 1);

  const inventory = new NodeInventory(dir);
  expect(inventory.warnings()).toEqual([]);
  const observed: RemoteNodeInfo = { ...data.nodes[nodeId(0)]!, nodeId: nodeId(0), isLocal: false,
    connected: true, managementReady: true, harnesses: [], activeRuns: [], lastSeenAt: 10 };
  inventory.observe(observed, true);
  expect(inventory.warnings()).toEqual([]);
  expect(statSync(file).size).toBe(limit);
  const bytes = readFileSync(file);
  const reopened = new NodeInventory(dir);
  expect(reopened.warnings()).toEqual([]);
  expect(reopened.list()).toHaveLength(count);
  expect(reopened.list().find((entry) => entry.nodeId === observed.nodeId)?.lastSeenAt).toBe(10);

  // Compact JSON still fits; the persisted indentation and final newline do not.
  data.nodes[observed.nodeId]!.lastSeenAt = 100;
  expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(limit);
  expect(byteLength()).toBe(limit + 1);
  inventory.observe({ ...observed, lastSeenAt: 100 }, true);
  expect(inventory.warnings()).toEqual(["node_inventory_unavailable"]);
  expect(readFileSync(file)).toEqual(bytes);
  const retained = new NodeInventory(dir);
  expect(retained.warnings()).toEqual([]);
  expect(retained.list()).toHaveLength(count);
  expect(retained.list().find((entry) => entry.nodeId === observed.nodeId)?.lastSeenAt).toBe(10);
});
