import { describe, expect, test } from "bun:test";
import {
  classifyWorkbenchWatchPath,
  mergeWorkbenchWatchPaths,
} from "../../src/core/watch_events.ts";

describe("workbench watch path classification", () => {
  test("ignores live run artifacts and transient files", () => {
    for (const path of [
      "items/REQ-001/runs/run-abc.log",
      "items/REQ-001/runs/run-abc.json",
      "items/REQ-001/runs/run-abc.events.jsonl",
      "items/REQ-001/runs/run-abc.context.json",
      "threads/TH-001/runs/run-abc.log",
      "tmp/screenshots/REQ-001/shot.png",
      ".lock",
      "items/REQ-001/.lock",
      "items/REQ-001/state.json.tmp-7f8a",
    ]) {
      expect(classifyWorkbenchWatchPath(path)).toBeNull();
    }
  });

  test("scopes requirement records to their requirement", () => {
    for (const path of [
      "items/REQ-001",
      "items/REQ-001/state.json",
      "items/REQ-001/spec.md",
      "items/REQ-001/design.md",
      "items/REQ-001/evidence/verify-1.json",
      "items/REQ-001/runsomething/notes.md",
    ]) {
      expect(classifyWorkbenchWatchPath(path)).toEqual({ kind: "requirements", requirementIds: ["REQ-001"] });
    }
    expect(classifyWorkbenchWatchPath("items\\REQ-002\\state.json")).toEqual({
      kind: "requirements",
      requirementIds: ["REQ-002"],
    });
  });

  test("keeps project configuration and unknown paths at project scope", () => {
    for (const path of [
      "project.json",
      "playbook.md",
      "threads/TH-001/thread.json",
      "items",
      "unknown/file.txt",
    ]) {
      expect(classifyWorkbenchWatchPath(path)).toEqual({ kind: "project" });
    }
  });

  test("merges one debounce window into one invalidation scope", () => {
    expect(mergeWorkbenchWatchPaths(["items/REQ-001/runs/run-a.log", "items/REQ-001/runs/run-a.events.jsonl"])).toBeNull();
    expect(
      mergeWorkbenchWatchPaths([
        "items/REQ-002/state.json",
        "items/REQ-001/state.json",
        "items/REQ-001/runs/run-a.log",
      ]),
    ).toEqual({ kind: "requirements", requirementIds: ["REQ-001", "REQ-002"] });
    expect(
      mergeWorkbenchWatchPaths(["items/REQ-001/state.json", "project.json"]),
    ).toEqual({ kind: "project" });
  });
});
