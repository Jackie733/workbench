import { describe, expect, test } from "bun:test";
import { buildTaskRouteUrl, parseTaskRoute } from "../../src/web/lib/taskRoute.ts";

describe("taskRoute URL helpers", () => {
  test("parses task and project query parameters", () => {
    expect(parseTaskRoute("")).toEqual({ projectId: null, taskId: null });
    expect(parseTaskRoute("?task=task-abc123")).toEqual({ projectId: null, taskId: "task-abc123" });
    expect(parseTaskRoute("?project=proj-1&task=task-abc123")).toEqual({
      projectId: "proj-1",
      taskId: "task-abc123",
    });
    expect(parseTaskRoute("?project=%20%20&task=task-xyz")).toEqual({
      projectId: null,
      taskId: "task-xyz",
    });
  });

  test("builds relative URLs while preserving unrelated params and hash", () => {
    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/", { projectId: null, taskId: "task-123" }),
    ).toBe("/?task=task-123");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?foo=bar#section", {
        projectId: "proj-a",
        taskId: "task-123",
      }),
    ).toBe("/?foo=bar&project=proj-a&task=task-123#section");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?project=proj-a&task=task-123&foo=bar", {
        projectId: "proj-a",
        taskId: null,
      }),
    ).toBe("/?project=proj-a&foo=bar");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?project=proj-a&task=task-123", {
        projectId: null,
        taskId: null,
      }),
    ).toBe("/");
  });
});
