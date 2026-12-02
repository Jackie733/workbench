import * as fs from "node:fs";
import * as path from "node:path";
import { WorkbenchError } from "../core/errors.ts";
import { atomicWriteJson, readJsonStrict, withFileLockSync } from "../core/fs.ts";
import type { ManagementReceipt } from "../core/types.ts";
import { isRecord } from "../core/validate.ts";
import type { NodeAdmissionState, NodeDiagnostics } from "./types.ts";
import type { NodeRpcRequest } from "./node_bridge/protocol.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nonnegative = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => nonnegative(value) && value > 0;

export interface NodeAdmissionInput {
  paused: boolean;
  expectedRevision: number;
  operationId: string;
}

export function validateNodeAdmissionInput(value: unknown): asserts value is NodeAdmissionInput {
  if (!isRecord(value) || typeof value.paused !== "boolean" || !nonnegative(value.expectedRevision) ||
      typeof value.operationId !== "string" || !UUID.test(value.operationId)) {
    throw new WorkbenchError("invalid_input", "Invalid admission command");
  }
}

function validReceipt(value: unknown): value is ManagementReceipt {
  return isRecord(value) && Object.keys(value).every((key) => ["operationId", "action", "expectedRevision", "appliedRevision", "appliedAt"].includes(key)) &&
    typeof value.operationId === "string" && UUID.test(value.operationId) &&
    (value.action === "pause" || value.action === "resume") && nonnegative(value.expectedRevision) &&
    positive(value.appliedRevision) && value.appliedRevision === value.expectedRevision + 1 && positive(value.appliedAt);
}

export class NodeAdmissionStore {
  readonly filePath: string;
  private readonly lockPath: string;

  constructor(hubDir: string, ledgerScope: string) {
    if (!/^[a-f0-9]{64}$/.test(ledgerScope)) throw new WorkbenchError("invalid_input", "Invalid node management scope");
    const dir = path.join(hubDir, "node-management", ledgerScope);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(dir, "admission.json");
    this.lockPath = path.join(dir, ".admission.lock");
  }

  read(): NodeAdmissionState {
    let value: unknown;
    try {
      value = readJsonStrict<unknown>(this.filePath, 64 * 1024);
    } catch (error) {
      if (error instanceof WorkbenchError && error.code === "not_found") {
        return { paused: false, revision: 0, changedAt: null, lastReceipt: null };
      }
      throw new WorkbenchError("corrupt_record", "Node admission record requires local repair");
    }
    if (!isRecord(value) || Object.keys(value).some((key) => !["schemaVersion", "paused", "revision", "changedAt", "lastReceipt"].includes(key)) ||
        value.schemaVersion !== 1 || typeof value.paused !== "boolean" ||
        !nonnegative(value.revision) ||
        (value.revision === 0
          ? value.paused || value.changedAt !== null || value.lastReceipt !== null
          : !positive(value.changedAt) || !validReceipt(value.lastReceipt) ||
            value.lastReceipt.appliedRevision !== value.revision || value.lastReceipt.appliedAt !== value.changedAt ||
            value.lastReceipt.action !== (value.paused ? "pause" : "resume"))) {
      throw new WorkbenchError("corrupt_record", "Node admission record requires local repair");
    }
    return { paused: value.paused, revision: value.revision, changedAt: value.changedAt as number | null,
      lastReceipt: value.lastReceipt as ManagementReceipt | null };
  }

  set(input: NodeAdmissionInput): { admission: NodeAdmissionState; receipt: ManagementReceipt } {
    validateNodeAdmissionInput(input);
    return withFileLockSync(this.lockPath, () => {
      const current = this.read();
      const action = input.paused ? "pause" : "resume";
      if (current.lastReceipt?.operationId === input.operationId) {
        if (current.lastReceipt.action !== action || current.lastReceipt.expectedRevision !== input.expectedRevision) {
          throw new WorkbenchError("revision_conflict", "Operation ID is already bound to another admission command");
        }
        return { admission: current, receipt: current.lastReceipt };
      }
      if (current.revision !== input.expectedRevision || current.revision === Number.MAX_SAFE_INTEGER) {
        throw new WorkbenchError("revision_conflict", "Node admission revision changed");
      }
      const receipt: ManagementReceipt = { operationId: input.operationId, action,
        expectedRevision: input.expectedRevision, appliedRevision: current.revision + 1, appliedAt: Date.now() };
      const admission: NodeAdmissionState = { paused: input.paused, revision: receipt.appliedRevision,
        changedAt: receipt.appliedAt, lastReceipt: receipt };
      atomicWriteJson(this.filePath, { schemaVersion: 1, ...admission }, 0o600);
      return { admission, receipt };
    });
  }

  assertWorkAllowed(): void {
    if (this.read().paused) {
      throw new WorkbenchError("node_paused", "The node is paused for new tasks and routine project writes", { messageKey: "error.nodePaused" });
    }
  }
}

/** A pause drains accepted work; only these narrow project writes may enter afterwards. */
export function requiresNodeAdmission(request: Pick<NodeRpcRequest, "kind" | "method" | "pathname">): boolean {
  if (request.kind === "register_probe" || request.kind === "upload_stage") return true;
  if (request.kind !== "project_http") return false;
  const method = (request.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return false;
  if (method === "POST" && (/^\/api\/requirements\/[^/]+\/archive$/.test(request.pathname ?? "") ||
      /^\/api\/(?:requirements|threads|project\/threads)\/[^/]+\/runs\/[^/]+\/cancel$/.test(request.pathname ?? ""))) return false;
  return true;
}

export function projectNodeDiagnostics(store: NodeAdmissionStore, input: {
  sourceRevision: string | undefined;
  activeRunCount: number;
  inFlightProjectRequests: number;
  updatePhase: string | null;
  updateBlocksWork: boolean;
}): NodeDiagnostics {
  let admission: NodeAdmissionState | null = null;
  let admissionError: "corrupt_record" | null = null;
  try { admission = store.read(); } catch { admissionError = "corrupt_record"; }
  return { observedAt: Date.now(), sourceRevision: input.sourceRevision ?? null,
    uptimeSeconds: Math.floor(process.uptime()), admission, admissionError,
    activeRunCount: input.activeRunCount, inFlightProjectRequests: input.inFlightProjectRequests,
    updatePhase: input.updatePhase, updateBlocksWork: input.updateBlocksWork };
}
