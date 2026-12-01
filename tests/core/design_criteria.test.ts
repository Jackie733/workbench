import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractInlineCriteriaFromDesign } from "../../src/core/engine/design.ts";
import { normalizeCriteria } from "../../src/core/validate.ts";

const DESIGN_PATH = join(import.meta.dir, "../../.workbench/items/REQ-038/design.md");

describe("REQ-038 design criteria registration", () => {
  test("inline workbench-criteria can be normalized and keeps manual steps within 1000 bytes", () => {
    const design = readFileSync(DESIGN_PATH, "utf8");
    const inline = extractInlineCriteriaFromDesign(design);
    expect(inline).not.toBeNull();

    const criteria = normalizeCriteria(inline!);
    const manual = criteria.filter((item) => item.kind === "manual");
    expect(manual.length).toBeGreaterThan(0);
    for (const item of manual) {
      expect(Buffer.byteLength(item.steps ?? "", "utf8")).toBeLessThanOrEqual(1000);
    }

    expect(
      criteria.some(
        (item) => item.required && item.command === "bun test tests/web/desktop_attention.test.ts",
      ),
    ).toBe(true);
    expect(
      criteria.some(
        (item) => item.required && item.command === "bun test tests/web/attention_coordination.test.ts",
      ),
    ).toBe(true);
  });
});
