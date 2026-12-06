import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Skeleton } from "../../src/web/components/ui/skeleton.tsx";
import { WorkspaceLoadingState } from "../../src/web/components/WorkspaceLoadingState.tsx";

const ROOT = path.resolve(import.meta.dir, "../..");
const STYLES_CSS = fs.readFileSync(path.join(ROOT, "src/web/styles.css"), "utf8");

describe("Skeleton primitive", () => {
  test("renders decorative skeleton slot and merges custom className", () => {
    const html = renderToStaticMarkup(<Skeleton className="h-4 w-32" data-testid="demo-skel" />);
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("ws-skeleton");
    expect(html).toContain("h-4 w-32");
    expect(html).toContain('data-testid="demo-skel"');
  });
});

describe("WorkspaceLoadingState", () => {
  test("renders a decorative skeleton with one accessible loading announcement and no loading card", () => {
    const html = renderToStaticMarkup(
      <WorkspaceLoadingState selectedId="REQ-026" language="zh-CN" />,
    );

    expect(html).toContain('data-testid="workspace-loading"');
    expect(html).not.toContain('data-testid="workspace-loading-card"');
    expect(html).not.toContain('data-testid="workspace-detail"');
    expect(html).not.toContain('data-testid="workspace-load-error"');

    // Announce loading once without adding visible status text.
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-busy="true"');
    expect((html.match(/role="status"/g) ?? []).length).toBe(1);
    expect(html).toContain('<span class="sr-only">正在加载…</span>');

    // Decorative structure & progress visuals hidden from assistive tech.
    expect(html).toContain('class="ws-loading-pinned" aria-hidden="true"');
    expect(html).toContain('class="ws-loading-cards" aria-hidden="true"');
    expect(html).toContain('data-slot="skeleton"');

    // Selection does not expose internal loading stages.
    expect(html).not.toContain('data-testid="workspace-loading-id"');
    expect(html).not.toContain("REQ-026");
  });

  test("renders centered alert error fallback with retry action and without shimmer skeletons", () => {
    const html = renderToStaticMarkup(
      <WorkspaceLoadingState
        selectedId="REQ-026"
        language="zh-CN"
        isError
        errorMessage="网络请求失败，请检查服务是否在线"
        onRetry={async () => {}}
      />,
    );

    expect(html).toContain('data-testid="workspace-load-error"');
    expect(html).toContain('data-testid="workspace-load-error-card"');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('data-testid="workspace-loading"');
    expect(html).not.toContain('data-testid="workspace-detail"');
    expect(html).not.toContain('data-slot="skeleton"');

    expect(html).toContain("加载需求详情失败");
    expect(html).toContain(">REQ-026<");
    expect(html).toContain("网络请求失败，请检查服务是否在线");
    expect(html).toContain('data-testid="workspace-retry-btn"');
    expect(html).toContain('type="button"');
    expect(html).toContain("重新加载");
  });

  test("renders English error fallback and omits retry button when onRetry is not provided", () => {
    const html = renderToStaticMarkup(
      <WorkspaceLoadingState
        selectedId="REQ-026"
        language="en"
        isError
        errorMessage="Server returned 500"
      />,
    );

    expect(html).toContain("Failed to load requirement details");
    expect(html).toContain("Server returned 500");
    expect(html).not.toContain('data-testid="workspace-retry-btn"');
  });

  test("renders custom errorTitle when provided for Hub or project load errors", () => {
    const html = renderToStaticMarkup(
      <WorkspaceLoadingState
        selectedId={null}
        language="zh-CN"
        isError
        errorTitle="加载项目状态失败"
        errorMessage="项目数据版本不兼容，请先运行 bun run scripts/migrate-v6.ts <项目路径> 完成升级（详情：不支持的 project.json 版本: 4）"
        onRetry={async () => {}}
      />,
    );

    expect(html).toContain('data-testid="workspace-load-error"');
    expect(html).toContain("加载项目状态失败");
    expect(html).not.toContain("加载需求详情失败");
    expect(html).toContain("migrate-v6.ts");
    expect(html).toContain('data-testid="workspace-retry-btn"');
  });
});

describe("Workspace loading CSS animation & accessibility contract", () => {
  test("supports dark theme tokens and low-height vertical scroll fallback", () => {
    expect(STYLES_CSS).toContain('[data-theme="dark"] .ws-skeleton');
    expect(STYLES_CSS).toContain('[data-theme="dark"] .ws-loading-card');
    expect(STYLES_CSS).toMatch(/\.workspace-loading\s*\{[^}]*overflow-y:\s*auto/);
    expect(STYLES_CSS).toMatch(/@media\s*\(max-height:\s*540px\)\s*\{[\s\S]*?\.ws-loading-pinned\s*\{[^}]*display:\s*none/);
  });
});
