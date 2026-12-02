import * as path from "node:path";
import { WorkbenchError } from "../core/errors.ts";
import { atomicWriteFile, readJsonStrict, withFileLockSync } from "../core/fs.ts";
import type { ManagementReceipt } from "../core/types.ts";
import { isRecord } from "../core/validate.ts";
import { isRemoteNodeId, resolveHubDir } from "./registry.ts";
import type { ManagementOperation } from "./types.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = ["pause", "resume", "archive", "restore"] as const;
const STATUSES = ["submitted", "succeeded", "rejected", "unknown", "retired"] as const;
const safeRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const corrupt = (): never => { throw new WorkbenchError("corrupt_record", "Management operations ledger is unavailable"); };

export function validateManagementInput(input: Record<string, unknown>, targetKey: "paused" | "archived"): void {
  if (Object.keys(input).some((key) => ![targetKey, "operationId", "expectedRevision"].includes(key)) ||
      typeof input[targetKey] !== "boolean" || typeof input.operationId !== "string" ||
      !UUID.test(input.operationId) || !safeRevision(input.expectedRevision) || input.expectedRevision === Number.MAX_SAFE_INTEGER) {
    throw new WorkbenchError("invalid_input", "Expected a target boolean, operation UUID and non-negative safe revision");
  }
}

export function parseManagementReceipt(raw: unknown): ManagementReceipt | null {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !["operationId", "action", "expectedRevision", "appliedRevision", "appliedAt"].includes(key)) ||
      typeof raw.operationId !== "string" || !UUID.test(raw.operationId) ||
      !ACTIONS.includes(raw.action as ManagementReceipt["action"]) || !safeRevision(raw.expectedRevision) ||
      !safeRevision(raw.appliedRevision) || raw.appliedRevision !== raw.expectedRevision + 1 || !timestamp(raw.appliedAt)) return null;
  return { operationId: raw.operationId, action: raw.action as ManagementReceipt["action"], expectedRevision: raw.expectedRevision,
    appliedRevision: raw.appliedRevision, appliedAt: raw.appliedAt };
}

export function receiptMatches(operation: ManagementOperation, receipt: ManagementReceipt): boolean {
  return receipt.operationId === operation.operationId && receipt.action === operation.action &&
    receipt.expectedRevision === operation.expectedRevision && receipt.appliedRevision === operation.expectedRevision + 1;
}

type Submission = Pick<ManagementOperation, "operationId" | "nodeId" | "projectId" | "repositoryId" | "requirementId" | "action" | "expectedRevision">;

function parseOperation(raw: unknown): ManagementOperation {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !["operationId", "nodeId", "projectId", "repositoryId", "requirementId", "action", "expectedRevision", "requestedAt", "finishedAt", "status", "errorCode", "receipt"].includes(key)) ||
      typeof raw.operationId !== "string" || !UUID.test(raw.operationId) ||
      !(raw.nodeId === "local" || isRemoteNodeId(raw.nodeId)) ||
      !ACTIONS.includes(raw.action as ManagementReceipt["action"]) || !safeRevision(raw.expectedRevision) || raw.expectedRevision === Number.MAX_SAFE_INTEGER ||
      !timestamp(raw.requestedAt) || !STATUSES.includes(raw.status as ManagementOperation["status"]) ||
      (raw.finishedAt !== undefined && !timestamp(raw.finishedAt)) ||
      (raw.projectId !== undefined && (typeof raw.projectId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(raw.projectId))) ||
      (raw.repositoryId !== undefined && (typeof raw.repositoryId !== "string" || !/^[a-f0-9]{64}$/.test(raw.repositoryId) ||
        raw.nodeId !== "local" || raw.projectId !== "default")) ||
      (raw.requirementId !== undefined && (typeof raw.requirementId !== "string" || !/^REQ-\d{3,}$/.test(raw.requirementId))) ||
      (raw.errorCode !== undefined && (typeof raw.errorCode !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(raw.errorCode)))) return corrupt();
  const projectAction = raw.action === "archive" || raw.action === "restore";
  if (projectAction !== (raw.projectId !== undefined && raw.requirementId !== undefined) ||
      (!projectAction && (raw.projectId !== undefined || raw.repositoryId !== undefined || raw.requirementId !== undefined))) return corrupt();
  const receipt = raw.receipt === undefined ? undefined : parseManagementReceipt(raw.receipt);
  if (raw.receipt !== undefined && !receipt) return corrupt();
  const operation = raw as unknown as ManagementOperation;
  if ((receipt && !receiptMatches(operation, receipt)) ||
      (operation.status === "succeeded" && (!receipt || operation.finishedAt === undefined)) ||
      ((operation.status === "rejected" || operation.status === "retired") && operation.finishedAt === undefined) ||
      (operation.status === "retired" && receipt !== undefined) ||
      (operation.status === "submitted" && (operation.finishedAt !== undefined || receipt !== undefined))) return corrupt();
  return operation;
}

function sameSubmission(a: Submission, b: Submission): boolean {
  return a.nodeId === b.nodeId && a.projectId === b.projectId && a.requirementId === b.requirementId &&
    a.repositoryId === b.repositoryId && a.action === b.action && a.expectedRevision === b.expectedRevision;
}

/** Locks cover only synchronous ledger transactions, never network delivery. */
export class ManagementOperations {
  private readonly file: string;
  private readonly lock: string;

  constructor(hubDir = resolveHubDir()) {
    this.file = path.join(hubDir, "management-operations.json");
    this.lock = path.join(hubDir, ".management-operations.lock");
  }

  private read(): ManagementOperation[] {
    let raw: unknown;
    try { raw = readJsonStrict<unknown>(this.file, 1024 * 1024); }
    catch (error) {
      if (error instanceof WorkbenchError && error.code === "not_found") return [];
      return corrupt();
    }
    if (!isRecord(raw) || raw.schemaVersion !== 1 || Object.keys(raw).some((key) => !["schemaVersion", "operations"].includes(key)) || !Array.isArray(raw.operations)) return corrupt();
    const operations = raw.operations.map(parseOperation);
    if (new Set(operations.map((op) => op.operationId)).size !== operations.length || operations.length > 1000 ||
        operations.filter((op) => op.status === "submitted" || op.status === "unknown").length > 500) return corrupt();
    return operations;
  }

  private write(operations: ManagementOperation[]): void {
    const terminal = operations.filter((op) => op.status === "succeeded" || op.status === "rejected" || op.status === "retired")
      .sort((a, b) => (b.finishedAt ?? b.requestedAt) - (a.finishedAt ?? a.requestedAt)).slice(0, 500);
    const pending = operations.filter((op) => op.status === "submitted" || op.status === "unknown");
    const value = { schemaVersion: 1, operations: [...pending, ...terminal] };
    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > 1024 * 1024) throw new WorkbenchError("revision_conflict", "Management ledger is full; reconcile or retire unresolved operations first");
    atomicWriteFile(this.file, serialized, 0o600);
  }

  recoverSubmitted(): void {
    withFileLockSync(this.lock, () => {
      const operations = this.read();
      let changed = false;
      for (const operation of operations) {
        if (operation.status !== "submitted") continue;
        operation.status = "unknown";
        operation.finishedAt = Date.now();
        changed = true;
      }
      if (changed) this.write(operations);
    });
  }

  list(nodeId?: string): ManagementOperation[] {
    return this.read().filter((op) => nodeId === undefined || op.nodeId === nodeId).sort((a, b) => b.requestedAt - a.requestedAt);
  }

  get(operationId: string): ManagementOperation {
    return this.read().find((op) => op.operationId === operationId) ?? (() => { throw new WorkbenchError("not_found", "Management operation not found"); })();
  }

  submit(input: Submission): { operation: ManagementOperation; created: boolean } {
    return withFileLockSync(this.lock, () => {
      const operations = this.read();
      const existing = operations.find((op) => op.operationId === input.operationId);
      if (existing) {
        if (!sameSubmission(existing, input)) throw new WorkbenchError("revision_conflict", "Operation UUID is bound to a different target or command");
        return { operation: existing, created: false };
      }
      if (operations.filter((op) => op.status === "submitted" || op.status === "unknown").length >= 500) {
        throw new WorkbenchError("revision_conflict", "Reconcile or retire unresolved management operations before submitting more");
      }
      const operation: ManagementOperation = { ...input, requestedAt: Date.now(), status: "submitted" };
      parseOperation(operation);
      this.write([...operations, operation]);
      return { operation, created: true };
    });
  }

  /** Acknowledges an unknown outcome without asserting success, failure, or resending work. */
  retire(operationId: string): ManagementOperation {
    return withFileLockSync(this.lock, () => {
      const operations = this.read();
      const operation = operations.find((op) => op.operationId === operationId);
      if (!operation) throw new WorkbenchError("not_found", "Management operation not found");
      if (operation.status === "retired") return operation;
      if (operation.status !== "unknown") {
        throw new WorkbenchError("invalid_transition", "Only an unknown management outcome can be retired");
      }
      operation.status = "retired";
      operation.finishedAt = Date.now();
      parseOperation(operation);
      this.write(operations);
      return operation;
    });
  }

  finish(operationId: string, status: "succeeded" | "rejected" | "unknown", receipt?: ManagementReceipt, errorCode?: string): ManagementOperation {
    return withFileLockSync(this.lock, () => {
      const operations = this.read();
      const operation = operations.find((op) => op.operationId === operationId);
      if (!operation) throw new WorkbenchError("not_found", "Management operation not found");
      if (operation.status === "succeeded" ||
          ((operation.status === "rejected" || operation.status === "retired") && status !== "succeeded")) return operation;
      if (status === "succeeded" && (!receipt || !parseManagementReceipt(receipt) || !receiptMatches(operation, receipt))) {
        throw new WorkbenchError("invalid_input", "Management receipt does not match the submitted operation");
      }
      operation.status = status;
      operation.finishedAt = Date.now();
      if (receipt) operation.receipt = receipt;
      if (errorCode) operation.errorCode = errorCode;
      else delete operation.errorCode;
      parseOperation(operation);
      this.write(operations);
      return operation;
    });
  }
}
