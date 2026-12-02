import * as path from "node:path";
import { WorkbenchError } from "../core/errors.ts";
import { atomicWriteJson, readJsonStrict, withFileLockSync } from "../core/fs.ts";
import { isRecord } from "../core/validate.ts";
import { isGitRevision } from "../core/revision.ts";
import { isRemoteNodeId, resolveHubDir } from "./registry.ts";
import { filterNodeCapabilities, type NodeCapability, type RemoteNodeInfo } from "./types.ts";

interface InventoryNode {
  name: string;
  hostname: string;
  platform: string;
  workbenchVersion?: string;
  revision?: string;
  capabilities: NodeCapability[];
  connectedAt: number;
  lastSeenAt: number;
}
interface Inventory { schemaVersion: 1; nodes: Record<string, InventoryNode> }
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function isValidNodeHello(value: Record<string, unknown>): boolean {
  return text(value.name, 120) && text(value.hostname, 120) && text(value.platform, 32) &&
    (value.workbenchVersion === undefined || text(value.workbenchVersion, 64));
}

export class NodeInventory {
  private readonly filePath: string;
  private readonly lockPath: string;
  private unavailable = false;
  private nodes: Record<string, InventoryNode> = Object.create(null);

  constructor(hubDir = resolveHubDir()) {
    this.filePath = path.join(hubDir, "node-inventory.json");
    this.lockPath = path.join(hubDir, ".node-inventory.lock");
    try { this.nodes = this.read().nodes; } catch { this.unavailable = true; }
  }

  warnings(): string[] { return this.unavailable ? ["node_inventory_unavailable"] : []; }

  private read(): Inventory {
    let value: unknown;
    try { value = readJsonStrict<unknown>(this.filePath, 1024 * 1024); } catch (error) {
      if (error instanceof WorkbenchError && error.code === "not_found") return { schemaVersion: 1, nodes: Object.create(null) };
      throw error;
    }
    if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.nodes)) throw new Error("Invalid node inventory");
    const nodes: Record<string, InventoryNode> = Object.create(null);
    for (const [id, row] of Object.entries(value.nodes)) {
      if (!isRemoteNodeId(id) || !isRecord(row) || !isValidNodeHello(row) || !Array.isArray(row.capabilities) ||
          row.capabilities.some((item) => typeof item !== "string" || !filterNodeCapabilities([item]).length) ||
          new Set(row.capabilities).size !== row.capabilities.length ||
          !timestamp(row.connectedAt) || !timestamp(row.lastSeenAt) || row.lastSeenAt < row.connectedAt ||
          (row.revision !== undefined && !isGitRevision(row.revision))) throw new Error("Invalid node inventory row");
      nodes[id] = { name: row.name as string, hostname: row.hostname as string, platform: row.platform as string,
        ...(row.workbenchVersion === undefined ? {} : { workbenchVersion: row.workbenchVersion as string }),
        ...(row.revision === undefined ? {} : { revision: row.revision as string }),
        capabilities: filterNodeCapabilities(row.capabilities), connectedAt: row.connectedAt, lastSeenAt: row.lastSeenAt };
    }
    return { schemaVersion: 1, nodes };
  }

  observe(info: RemoteNodeInfo, disconnected = false): void {
    if (this.unavailable || !isRemoteNodeId(info.nodeId) || !info.managementReady || !isValidNodeHello(info as unknown as Record<string, unknown>)) return;
    const row: InventoryNode = { name: info.name, hostname: info.hostname, platform: info.platform,
      ...(info.workbenchVersion === undefined ? {} : { workbenchVersion: info.workbenchVersion }),
      ...(info.revision === undefined ? {} : { revision: info.revision }), capabilities: filterNodeCapabilities(info.capabilities),
      connectedAt: info.connectedAt!, lastSeenAt: info.lastSeenAt! };
    const previous = this.nodes[info.nodeId];
    if (!disconnected && previous && previous.connectedAt === row.connectedAt && previous.name === row.name &&
        previous.hostname === row.hostname && previous.platform === row.platform && previous.workbenchVersion === row.workbenchVersion &&
        previous.revision === row.revision && previous.capabilities.join() === row.capabilities.join()) return;
    try {
      withFileLockSync(this.lockPath, () => {
        const inventory = this.read();
        inventory.nodes[info.nodeId] = row;
        if (Buffer.byteLength(`${JSON.stringify(inventory, null, 2)}\n`) > 1024 * 1024) throw new Error("Node inventory exceeds size limit");
        atomicWriteJson(this.filePath, inventory, 0o600);
        this.nodes = inventory.nodes;
      });
    } catch { this.unavailable = true; }
  }

  list(): RemoteNodeInfo[] {
    return Object.entries(this.nodes).map(([nodeId, row]) => ({ ...row, capabilities: [...row.capabilities],
      nodeId, isLocal: false, connected: false, managementReady: false, harnesses: [], activeRuns: [] }));
  }
}
