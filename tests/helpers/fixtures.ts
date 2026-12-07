import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessId, HarnessInfo } from "../../src/hub/types.ts";

export interface GitRepoOptions {
  prefix?: string;
  files?: Record<string, string>;
  commitMessage?: string;
  branch?: string;
}

export function initGitRepoDir(dir: string, opts?: GitRepoOptions): string {
  const initArgs = opts?.branch ? ["init", "-b", opts.branch] : ["init"];
  execFileSync("git", initArgs, { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  const files = opts?.files ?? { "README.md": "# test\n" };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", opts?.commitMessage ?? "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

export function createTestSandbox(defaultPrefix = "wb-test-") {
  const tempDirs: string[] = [];
  const origHubDir = process.env.WORKBENCH_HUB_DIR;

  function makeTempDir(prefix = defaultPrefix): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeTempHub(prefix = `${defaultPrefix}hub-`): string {
    const dir = makeTempDir(prefix);
    process.env.WORKBENCH_HUB_DIR = dir;
    return dir;
  }

  function makeGitRepo(opts?: GitRepoOptions): string {
    return initGitRepoDir(makeTempDir(opts?.prefix ?? `${defaultPrefix}repo-`), opts);
  }

  function cleanup(): void {
    if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
    else process.env.WORKBENCH_HUB_DIR = origHubDir;
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  }

  return { tempDirs, makeTempDir, makeTempHub, makeGitRepo, cleanup };
}

export function makeTestHarness(
  id: HarnessId,
  opts?: {
    model?: string;
    models?: HarnessInfo["models"];
    executable?: string;
    label?: string;
    subscription?: string;
    installed?: boolean;
  },
): HarnessInfo {
  const defaultModel = opts?.model ?? opts?.models?.[0]?.id ?? "mock-model";
  const models: HarnessInfo["models"] = opts?.models ?? [
    { id: defaultModel, tier: "sota", source: "detected" },
  ];
  return {
    id,
    label: opts?.label ?? id,
    subscription: opts?.subscription ?? "test",
    installed: opts?.installed ?? true,
    executable: opts?.executable ?? id,
    models,
    defaultModel,
    detectedAt: Date.now(),
  };
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 12_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function apiJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const resp = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
}
