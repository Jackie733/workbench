import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { QueryObserver } from "@tanstack/react-query";
import { api, type HubStateResponse } from "../../src/web/api.ts";
import { queryClient, queryKeys } from "../../src/web/queries/cache.ts";
import { refreshHubStateAfterConnect } from "../../src/web/queries/hub.ts";

function makeHubState(activeProjectId: string): HubStateResponse {
  return {
    hubMode: true,
    activeProjectId,
    projects: [
      {
        id: activeProjectId,
        name: "Demo",
        root: "/tmp/demo",
        initialized: true,
        lastOpenedAt: 1,
        pinned: false,
      } as HubStateResponse["projects"][number],
    ],
    activeRuns: [],
    harnesses: [],
    preferences: { outputLanguage: "zh-CN" },
  } as unknown as HubStateResponse;
}

describe("refreshHubStateAfterConnect", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    while (restores.length > 0) restores.pop()?.();
    queryClient.clear();
  });

  test("cancelling an in-flight initial hub query on WS connect never flashes an error state", async () => {
    const firstGate = Promise.withResolvers<HubStateResponse>();
    const secondGate = Promise.withResolvers<HubStateResponse>();
    const signals: Array<AbortSignal | undefined> = [];
    let callCount = 0;

    const getHubSpy = spyOn(api, "getHubState").mockImplementation((opts) => {
      callCount += 1;
      signals.push(opts?.signal);
      if (callCount === 1) {
        return new Promise<HubStateResponse>((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          firstGate.promise.then(resolve, reject);
        });
      }
      return secondGate.promise;
    });
    const approvalsSpy = spyOn(api, "listPendingApprovals").mockResolvedValue({ approvals: [] });
    restores.push(() => getHubSpy.mockRestore(), () => approvalsSpy.mockRestore());

    const observedStates: Array<{
      status: string;
      fetchStatus: string;
      isPending: boolean;
      isLoading: boolean;
      isError: boolean;
      hasData: boolean;
    }> = [];

    const observer = new QueryObserver<HubStateResponse>(queryClient, {
      queryKey: queryKeys.hubState,
      queryFn: ({ signal }) => api.getHubState({ signal, stats: false }),
    });
    const unsubscribe = observer.subscribe((result) => {
      observedStates.push({
        status: result.status,
        fetchStatus: result.fetchStatus,
        isPending: result.isPending,
        isLoading: result.isLoading,
        isError: result.isError,
        hasData: result.data !== undefined,
      });
    });
    restores.push(unsubscribe);

    // Initial mount query is in flight.
    expect(callCount).toBe(1);
    expect(observer.getCurrentResult().isPending).toBe(true);
    expect(observer.getCurrentResult().isError).toBe(false);

    // WebSocket connects while initial /api/hub/state is still pending.
    const refreshPromise = refreshHubStateAfterConnect();
    await delay(0);

    expect(signals[0]?.aborted).toBe(true);
    expect(callCount).toBe(2);
    // While the post-connect snapshot is in flight, query must stay pending/loading without error.
    expect(observer.getCurrentResult().isError).toBe(false);
    expect(observer.getCurrentResult().isPending).toBe(true);
    expect(observer.getCurrentResult().isLoading).toBe(true);
    expect(observedStates.every((s) => !s.isError)).toBe(true);

    const freshHub = makeHubState("proj-fresh");
    secondGate.resolve(freshHub);
    await refreshPromise;

    expect(observedStates.every((s) => !s.isError)).toBe(true);
    expect(observer.getCurrentResult().status).toBe("success");
    expect(observer.getCurrentResult().data?.activeProjectId).toBe("proj-fresh");
  });

  test("concurrent reconnect refreshes cancel earlier requests without flashing an error state", async () => {
    const gates = [
      Promise.withResolvers<HubStateResponse>(),
      Promise.withResolvers<HubStateResponse>(),
      Promise.withResolvers<HubStateResponse>(),
    ];
    const signals: Array<AbortSignal | undefined> = [];
    let callCount = 0;

    const getHubSpy = spyOn(api, "getHubState").mockImplementation((opts) => {
      const idx = callCount;
      callCount += 1;
      signals.push(opts?.signal);
      return new Promise<HubStateResponse>((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
        gates[idx]!.promise.then(resolve, reject);
      });
    });
    const approvalsSpy = spyOn(api, "listPendingApprovals").mockResolvedValue({ approvals: [] });
    restores.push(() => getHubSpy.mockRestore(), () => approvalsSpy.mockRestore());

    const observedErrors: boolean[] = [];
    const observer = new QueryObserver<HubStateResponse>(queryClient, {
      queryKey: queryKeys.hubState,
      queryFn: ({ signal }) => api.getHubState({ signal, stats: false }),
    });
    const unsubscribe = observer.subscribe((result) => {
      observedErrors.push(result.isError);
    });
    restores.push(unsubscribe);

    const firstRefresh = refreshHubStateAfterConnect().catch(() => undefined);
    await delay(0);
    expect(callCount).toBe(2);
    expect(signals[0]?.aborted).toBe(true);

    const secondRefresh = refreshHubStateAfterConnect();
    await delay(0);
    expect(callCount).toBe(3);
    expect(signals[1]?.aborted).toBe(true);
    expect(observer.getCurrentResult().isError).toBe(false);
    expect(observer.getCurrentResult().isPending).toBe(true);

    gates[2]!.resolve(makeHubState("proj-latest"));
    await Promise.all([firstRefresh, secondRefresh]);

    expect(observedErrors.every((e) => !e)).toBe(true);
    expect(observer.getCurrentResult().status).toBe("success");
    expect(observer.getCurrentResult().data?.activeProjectId).toBe("proj-latest");
  });

  test("genuine failure of post-connect hub fetch still surfaces error state", async () => {
    const firstGate = Promise.withResolvers<HubStateResponse>();
    let callCount = 0;

    const getHubSpy = spyOn(api, "getHubState").mockImplementation((opts) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<HubStateResponse>((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          firstGate.promise.then(resolve, reject);
        });
      }
      return Promise.reject(new Error("hub offline"));
    });
    const approvalsSpy = spyOn(api, "listPendingApprovals").mockResolvedValue({ approvals: [] });
    restores.push(() => getHubSpy.mockRestore(), () => approvalsSpy.mockRestore());

    const observer = new QueryObserver<HubStateResponse>(queryClient, {
      queryKey: queryKeys.hubState,
      queryFn: ({ signal }) => api.getHubState({ signal, stats: false }),
    });
    const unsubscribe = observer.subscribe(() => {});
    restores.push(unsubscribe);

    await expect(refreshHubStateAfterConnect()).rejects.toThrow("hub offline");

    expect(observer.getCurrentResult().isError).toBe(true);
    expect((observer.getCurrentResult().error as Error)?.message).toBe("hub offline");
  });
});
