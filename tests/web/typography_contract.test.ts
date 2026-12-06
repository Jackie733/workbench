import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function sourceFiles(rel: string): string[] {
  const absolute = path.join(ROOT, rel);
  if (!fs.statSync(absolute).isDirectory()) return [rel];
  return fs
    .readdirSync(absolute)
    .sort()
    .flatMap((file) => sourceFiles(`${rel}/${file}`))
    .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"));
}

/** 读取指定选择器规则块内的字号（px），支持 var(--fs-*) 引用。 */
function fontSizeOf(css: string, selector: string): number | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) return null;
  const size = /font-size:\s*([^;]+);/.exec(match[1]);
  if (!size) return null;
  const value = size[1].trim();
  const variable = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value);
  const resolved = variable ? rootVariable(css, variable[1]) : value;
  const px = resolved ? /^([\d.]+)px$/.exec(resolved) : null;
  return px ? Number(px[1]) : null;
}

/** 读取 CSS 变量在 :root 中的取值（用于解析 var(--fs-*) 引用）。 */
function rootVariable(css: string, name: string): string | null {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  if (!root) return null;
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(root[1]);
  return match ? match[1].trim() : null;
}

const css = read("src/web/styles.css");

describe("REQ-032 可读字号契约", () => {
  test("Badge 桌面端不再反向缩到 10px，图标随 12px 文字保持比例", () => {
    const badge = read("src/web/components/ui/badge.tsx");
    const iconRule = /\[&_svg:not\(\[class\*='size-'\]\)\]:size-3\.5[^"]*/.exec(badge)?.[0] ?? "";

    expect(badge).not.toContain("0.625rem");
    expect(badge).not.toContain("text-[10px]");
    expect(badge).toContain("sm:text-xs");
    expect(badge).toContain("sm:h-5 sm:min-w-5");
    expect(iconRule).toContain("sm:[&_svg:not([class*='size-'])]:size-3.5");
    expect(iconRule).not.toContain("sm:[&_svg:not([class*='size-'])]:size-3 ");
  });

  test("样式表不再出现 9 / 10 / 10.5px 的信息文字", () => {
    expect(css).not.toMatch(/font-size:\s*9px/);
    expect(css).not.toMatch(/font-size:\s*10px/);
    expect(css).not.toMatch(/font-size:\s*10\.5px/);
  });

  test("长文正文不低于 14px，行高不低于 1.6", () => {
    expect(rootVariable(css, "--fs-reading")).toBe("14px");
    expect(Number(rootVariable(css, "--lh-reading"))).toBeGreaterThanOrEqual(1.6);

    const mdBody = /\.md-body\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(mdBody).toContain("font-size: var(--fs-reading)");
    expect(mdBody).toContain("line-height: var(--lh-reading)");
  });

  test("关键辅助信息不低于 12px，.xs 作为次级正文不低于 12px", () => {
    const selectors = [
      ".sb-group-head",
      ".sb-scope-trigger",
      ".sb-head",
      ".sb-badge",
      ".sb-harness-name",
      ".req-id",
      ".req-sub",
      ".req-time",
      ".step-item",
      ".crit-cmd",
      ".console-block-head-static",
      ".console-fold-summary",
      ".console-fold-meta",
      ".console-telemetry-strip",
      ".trace-filter-pill",
      ".trace-cat-badge",
      ".trace-file-chip",
      ".trace-io-label",
      ".trace-tool-pre",
      ".trace-turn-divider",
      ".evidence-log",
      ".audit-cmd-pre",
      ".ws-loading-req-id",
      ".xs",
    ];

    for (const selector of selectors) {
      const size = fontSizeOf(css, selector);
      expect(size, `${selector} 必须定义字号`).not.toBeNull();
      expect(size!, `${selector} 字号不得低于 12px`).toBeGreaterThanOrEqual(12);
    }
  });

  test("Markdown 围栏代码与表格行内代码的实际字号不低于 12px", () => {
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    };

    // 围栏代码块：pre 本身不低于 12px，内部 code 必须继承而不是再次按 em 缩小。
    const prePx = Number(/font-size:\s*([\d.]+)px/.exec(rule(".md-body pre"))?.[1] ?? NaN);
    expect(prePx, ".md-body pre 必须显式定义不低于 12px 的字号").toBeGreaterThanOrEqual(12);
    expect(rule(".md-body pre code"), "围栏代码块内的 code 必须继承 pre 的字号").toContain(
      "font-size: inherit",
    );

    // 行内代码：0.88em 在 13px 表格中只有 11.44px，必须由 12px 下限兜底。
    const codeRule = rule(".md-body code");
    const minMatch = /font-size:\s*max\(\s*var\(--fs-meta\)\s*,\s*([\d.]+)em\s*\)/.exec(codeRule);
    expect(minMatch, "行内代码需声明至少 12px 的字号下限").not.toBeNull();

    const metaPx = Number(/^([\d.]+)px$/.exec(rootVariable(css, "--fs-meta") ?? "")?.[1] ?? NaN);
    expect(metaPx, "--fs-meta 必须为不小于 12px 的像素值").toBeGreaterThanOrEqual(12);

    const tablePx = fontSizeOf(css, ".md-body table");
    expect(tablePx, ".md-body table 必须定义字号").not.toBeNull();
    const inlineCodePx = Math.max(metaPx, tablePx! * Number(minMatch![1]));
    expect(inlineCodePx, "表格行内代码的实际字号不得低于 12px").toBeGreaterThanOrEqual(12);
  });

  test("审查与设计审查正文不再被 .xs 二次缩小", () => {
    const reviewCard = read("src/web/components/workspace/SpecReviewCard.tsx");
    const designTab = read("src/web/components/workspace/SpecDesignTab.tsx");

    expect(fontSizeOf(css, ".doc-section-head h3")).toBeGreaterThanOrEqual(14);
    expect(fontSizeOf(css, ".card-head h3")).toBeGreaterThanOrEqual(14);
    expect(reviewCard).toContain("text-[14px] font-medium");
    expect(designTab).toContain("text-[14px] font-medium");
    expect(reviewCard).toContain('className="md-body mt-2"');
    expect(reviewCard).not.toContain('className="md-body xs mt-2"');
    expect(designTab).toContain('className="md-body mt-2"');
    expect(designTab).not.toContain('className="md-body xs mt-2"');
  });

  test("Web 源码中不再出现 9 / 10 / 10.5 / 11 / 11.5px 的语义文字类", () => {
    const offenders: string[] = [];
    for (const rel of sourceFiles("src/web").filter((file) => file.endsWith(".tsx"))) {
      const source = read(rel);
      const matches = source.match(/text-\[(?:9|10|10\.5|11|11\.5)px\]/g) ?? [];
      if (matches.length > 0) offenders.push(`${rel}: ${matches.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  test("不存在 fontSize 9 / 10 / 10.5 / 11 / 11.5 的内联小字号", () => {
    const offenders: string[] = [];
    for (const rel of sourceFiles("src/web").filter((file) => file.endsWith(".tsx"))) {
      const source = read(rel);
      const matches = source.match(/fontSize:\s*(?:9|10|10\.5|11|11\.5)\b/g) ?? [];
      if (matches.length > 0) offenders.push(`${rel}: ${matches.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });
});
