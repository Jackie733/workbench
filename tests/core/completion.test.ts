import { describe, expect, test } from "bun:test";
import { deriveRequirementCompletion, matchesRequirementScope, pendingDeliverySettlement } from "../../src/core/completion.ts";
import type { RequirementState } from "../../src/core/types.ts";

// Only completion inputs are relevant; other domain fields are exercised by delivery integration tests.
function acceptedState(patch: Partial<RequirementState> = {}): RequirementState {
  return {
    stage: "done",
    acceptance: { acceptedAt: 100, specHash: "spec", codeSnapshotHash: "tree", verificationIds: [] },
    ...patch,
  } as RequirementState;
}

describe("completion evidence", () => {
  test("a merged PR still requires recorded wrap-up, and closing an unmerged PR is not delivery", () => {
    const pr = {
      number: 1, url: "https://github.com/example/repo/pull/1", title: "Feature",
      headBranch: "feature", baseBranch: "main", state: "merged" as const, mergedAt: 200, lastSyncedAt: 100,
    };
    const state = acceptedState({ github: { repo: "example/repo", pr } });
    expect(deriveRequirementCompletion(state).status).toBe("pending_wrapup");
    expect(deriveRequirementCompletion(acceptedState({
      github: { repo: "example/repo", pr: { ...pr, mergedAt: 50 } },
    }))).toMatchObject({ status: "pending_delivery" });
    expect(deriveRequirementCompletion(acceptedState({
      github: { repo: "example/repo", pr: { ...pr, state: "closed" } },
    })).status).toBe("pending_delivery");
    expect(matchesRequirementScope({ stage: "done", completion: deriveRequirementCompletion(state) }, "active")).toBe(true);
    expect(matchesRequirementScope({ stage: "done", completion: deriveRequirementCompletion(state) }, "done")).toBe(false);
  });

  test("landing does not complete a task until both applicable wrap-up steps finish", () => {
    const landed = {
      ...pendingDeliverySettlement(100), mode: "pr" as const, targetBranch: "main",
      landedCommit: "a".repeat(40), landedAt: 200,
      mainSync: "pending" as const, sandboxCleanup: "pending" as const,
    };
    expect(deriveRequirementCompletion(acceptedState({ deliverySettlement: landed })).status).toBe("pending_wrapup");
    expect(deriveRequirementCompletion(acceptedState({ deliverySettlement: { ...landed, mainSync: "complete" } })).status).toBe("pending_wrapup");
    const state = acceptedState({ deliverySettlement: { ...landed, mainSync: "complete", sandboxCleanup: "complete" } });
    const completion = deriveRequirementCompletion(state);
    expect(completion.status).toBe("complete");
    expect(matchesRequirementScope({ stage: "done", completion }, "done")).toBe(true);
    expect(matchesRequirementScope({ stage: "done", completion }, "active")).toBe(false);
    expect(deriveRequirementCompletion({ ...state, acceptance: { ...state.acceptance!, acceptedAt: 300 } }).status).toBe("unknown");
    expect(deriveRequirementCompletion({ ...state, stage: "coding", acceptance: null }).status).toBe("not_accepted");
  });

  test("missing historical evidence and absent sandbox metadata never imply completion", () => {
    const state = acceptedState();
    expect(deriveRequirementCompletion(state).status).toBe("unknown");
    expect(matchesRequirementScope({ stage: "done" }, "done")).toBe(false);
    expect(matchesRequirementScope({ stage: "done" }, "active")).toBe(true);
    expect(matchesRequirementScope({ stage: "cancelled" }, "active")).toBe(false);
    for (const stage of ["planning", "coding", "done", "cancelled"] as const) {
      for (const status of ["not_accepted", "unknown", "pending_delivery", "pending_wrapup", "complete"] as const) {
        const item = { stage, completion: { status, reason: null } };
        expect(matchesRequirementScope(item, "archived")).toBe(false);
        for (const scope of ["all", "active", "done", "cancelled", "archived"] as const) {
          expect(matchesRequirementScope({ ...item, archivedAt: 123 }, scope)).toBe(
            scope === "all" || scope === "done" || scope === "archived" ||
              (scope === "cancelled" && stage === "cancelled"),
          );
        }
      }
    }
  });
});
