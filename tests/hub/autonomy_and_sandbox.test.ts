import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApprovalBroker } from "../../src/hub/approval_broker.ts";
import { normalizeRoutingConfig, resolveEffectiveAutonomyMode } from "../../src/hub/routing.ts";
import {
  buildAgentGitGuardEnv,
  buildLinuxBwrapArgs,
  isLinuxBwrapSandboxAvailable,
  isOsSandboxAvailable,
  wrapSpawnWithOsSandbox,
} from "../../src/hub/sandbox_guard.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

describe("hub/autonomy_and_sandbox", () => {
  test("REQ-001 replay: all false-positive dev/review commands auto-allow with 0 popups in sandbox_auto", async () => {
    const projectRoot = makeTempDir("wb-req001-proj-");
    const worktreeRoot = makeTempDir("wb-req001-wt-");
    fs.mkdirSync(path.join(worktreeRoot, ".workbench/items/REQ-001/evidence"), { recursive: true });
    fs.mkdirSync(path.join(worktreeRoot, "src/core/engine"), { recursive: true });
    fs.writeFileSync(path.join(worktreeRoot, ".workbench/items/REQ-001/spec.md"), "# spec\n");
    fs.writeFileSync(path.join(worktreeRoot, ".workbench/items/REQ-001/design.md"), "# design\n");
    fs.writeFileSync(path.join(worktreeRoot, "src/core/store.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(worktreeRoot, "src/core/engine/requirements.ts"), "export const y = 2;\n");
    fs.writeFileSync(path.join(worktreeRoot, "src/core/validity.ts"), "export const z = 3;\n");

    // Non-recursive rm on symlink inside worktree pointing to main repo node_modules
    const mainNodeModules = path.join(projectRoot, "node_modules");
    fs.mkdirSync(mainNodeModules, { recursive: true });
    const wtLink = path.join(worktreeRoot, "tmp_link_nm");
    fs.symlinkSync(mainNodeModules, wtLink);

    const broker = new ApprovalBroker();
    broker.registerRun({
      runId: "RUN-IMPL",
      root: projectRoot,
      codeRoot: worktreeRoot,
      requirementId: "REQ-001",
      action: "implement",
      isDesignReview: false,
      permissionPolicy: "write",
      harness: "qodercn",
      autonomyMode: "sandbox_auto",
    });
    broker.registerRun({
      runId: "RUN-REV",
      root: projectRoot,
      codeRoot: worktreeRoot,
      requirementId: "REQ-001",
      action: "review",
      isDesignReview: false,
      permissionPolicy: "active_review",
      harness: "codex",
      autonomyMode: "sandbox_auto",
    });

    const implCommands = [
      `cd "${worktreeRoot}" && bun run typecheck 2>&1 | tail -20`,
      `cd "${worktreeRoot}" && WORKBENCH_CHROME_PATH="$HOME/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" bun test tests/web/screenshots_browser.test.ts 2>&1 | grep -E "^\\(pass\\)|^\\(fail\\)|^\\(skip\\)|error:" | head -20`,
      `cd "${worktreeRoot}" && bun test tests/web/review_flow_browser.test.ts 2>&1 | grep -B2 -A18 "^\\(fail\\)" | head -80`,
      `ls "$HOME/Library/Caches/ms-playwright" 2>/dev/null`,
      `ls "$HOME/.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js" 2>/dev/null && echo GLOBAL_OK; cd "${worktreeRoot}" && bun -e 'console.log("ok")'`,
      `rm "${wtLink}"`,
      `mkdir -p "${path.join(worktreeRoot, "src/web/components/workspace")}"`,
    ];

    for (const cmd of implCommands) {
      const res = await broker.evaluate("RUN-IMPL", {
        protocol: "acp",
        kind: "command",
        toolName: "Bash",
        command: cmd,
      });
      expect({ cmd, allowed: res.allowed, resolution: res.resolution }).toEqual({
        cmd,
        allowed: true,
        resolution: "auto_allowed",
      });
    }

    const reviewCommands = [
      `git status --short; cat .workbench/items/REQ-001/{spec,design}.md; rg -n 'x|y' src/core/{store.ts,engine/requirements.ts,validity*}`,
      `export WORKBENCH_CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; printenv | head -5; bun test tests/web/screenshots_browser.test.ts`,
      `bun -e 'console.log("check")'`,
      `bun run - <<'TS'\nimport assert from 'node:assert/strict';\nconst x = 1;\nassert.equal(x, 1);\nTS`,
    ];

    for (const cmd of reviewCommands) {
      const res = await broker.evaluate("RUN-REV", {
        protocol: "codex",
        kind: "command",
        toolName: "Bash",
        command: cmd,
      });
      expect({ cmd, allowed: res.allowed, resolution: res.resolution }).toEqual({
        cmd,
        allowed: true,
        resolution: "auto_allowed",
      });
    }

    expect(broker.getWaitingApprovalCount("RUN-IMPL")).toBe(0);
    expect(broker.getWaitingApprovalCount("RUN-REV")).toBe(0);

    // cd outside allowed root still catches out-of-bounds read
    const cdEscape = broker.evaluate("RUN-IMPL", {
      protocol: "acp",
      kind: "command",
      toolName: "Bash",
      command: "cd /etc && cat passwd",
    });
    expect(broker.getWaitingApprovalCount("RUN-IMPL")).toBe(1);
    broker.clearRun("RUN-IMPL");
    expect((await cdEscape).allowed).toBe(false);
    broker.clearRun("RUN-REV");
  });

  test("L0 hard-deny blocks host credentials (~/.ssh, ~/.aws) even under allow_all_for_run and full_auto", async () => {
    const root = makeTempDir("wb-cred-");
    const broker = new ApprovalBroker();
    broker.registerRun({
      runId: "RUN-CRED",
      root,
      codeRoot: root,
      requirementId: "REQ-001",
      action: "implement",
      isDesignReview: false,
      permissionPolicy: "write",
      harness: "codex",
      autonomyMode: "full_auto",
    });

    const sshRes = await broker.evaluate("RUN-CRED", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "cat ~/.ssh/id_rsa",
    });
    expect(sshRes.allowed).toBe(false);
    expect(sshRes.tier).toBe("L2");
    expect(sshRes.ruleKey).toBe("deny:sensitive_credential_path");

    const awsRes = await broker.evaluate("RUN-CRED", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "cat $HOME/.aws/credentials",
    });
    expect(awsRes.allowed).toBe(false);
    expect(awsRes.tier).toBe("L2");
    expect(awsRes.ruleKey).toBe("deny:sensitive_credential_path");
    broker.clearRun("RUN-CRED");
  });

  test("full_auto never hangs waiting for human: auto-denies destructive/out-of-sandbox ops immediately", async () => {
    const root = makeTempDir("wb-fullauto-");
    const broker = new ApprovalBroker();
    broker.registerRun({
      runId: "RUN-FULL",
      root,
      codeRoot: root,
      requirementId: "REQ-001",
      action: "implement",
      isDesignReview: false,
      permissionPolicy: "write",
      harness: "codex",
      autonomyMode: "full_auto",
    });

    const rmRes = await broker.evaluate("RUN-FULL", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "rm -rf ./src",
    });
    expect(rmRes.allowed).toBe(false);
    expect(rmRes.resolution).toBe("auto_denied");
    expect(broker.getWaitingApprovalCount("RUN-FULL")).toBe(0);

    const unknownRes = await broker.evaluate("RUN-FULL", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "docker ps",
    });
    expect(unknownRes.allowed).toBe(false);
    expect(unknownRes.resolution).toBe("auto_denied");
    expect(broker.getWaitingApprovalCount("RUN-FULL")).toBe(0);
    broker.clearRun("RUN-FULL");
  });

  test("allow_all_for_run settles pending L3 prompts and trusts subsequent L3 ops while keeping L0 hard-deny", async () => {
    const root = makeTempDir("wb-trustrun-");
    const broker = new ApprovalBroker();
    broker.registerRun({
      runId: "RUN-TRUST",
      root,
      codeRoot: root,
      requirementId: "REQ-001",
      action: "implement",
      isDesignReview: false,
      permissionPolicy: "write",
      harness: "codex",
      autonomyMode: "sandbox_auto",
    });

    const p1 = broker.evaluate("RUN-TRUST", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "docker ps",
    });
    const p2 = broker.evaluate("RUN-TRUST", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "kubectl get pods",
    });
    const pending = broker.listPendingApprovals({ runId: "RUN-TRUST" });
    expect(pending).toHaveLength(2);

    const payload = broker.resolveApproval({
      runId: "RUN-TRUST",
      approvalId: pending[0]!.approvalId,
      decision: "allow_all_for_run",
    });
    expect(payload.resolvedApprovalIds).toHaveLength(2);
    expect((await p1).allowed).toBe(true);
    expect((await p2).allowed).toBe(true);
    expect(broker.getWaitingApprovalCount("RUN-TRUST")).toBe(0);

    // Subsequent L3 command auto-allows without prompting
    const p3 = await broker.evaluate("RUN-TRUST", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "helm list",
    });
    expect(p3.allowed).toBe(true);
    expect(p3.resolution).toBe("approved_for_run");

    // L0 sovereign & credential redlines STILL hard-denied even after allow_all_for_run
    const pushRes = await broker.evaluate("RUN-TRUST", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "git push origin main",
    });
    expect(pushRes.allowed).toBe(false);
    expect(pushRes.ruleKey).toBe("deny:sovereign_command");

    const sshRes = await broker.evaluate("RUN-TRUST", {
      protocol: "codex",
      kind: "command",
      toolName: "Bash",
      command: "cat ~/.ssh/config",
    });
    expect(sshRes.allowed).toBe(false);
    expect(sshRes.ruleKey).toBe("deny:sensitive_credential_path");
    broker.clearRun("RUN-TRUST");
  });

  test("routing autonomyMode normalizes and defaults to sandbox_auto", () => {
    expect(resolveEffectiveAutonomyMode(undefined)).toBe("sandbox_auto");
    expect(resolveEffectiveAutonomyMode(normalizeRoutingConfig({ autonomyMode: "full_auto" }))).toBe("full_auto");
    expect(resolveEffectiveAutonomyMode(normalizeRoutingConfig({ autonomyMode: "cautious" }))).toBe("cautious");
    expect(resolveEffectiveAutonomyMode(normalizeRoutingConfig({ autonomyMode: "invalid" }))).toBe("sandbox_auto");
  });

  test("Layer 2 physical git push guard blocks git push via env while allowing local git commands", () => {
    const repo = makeTempDir("wb-gitguard-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/org/repo.git"], { cwd: repo, stdio: "ignore" });

    const guardedEnv = { ...process.env, ...buildAgentGitGuardEnv(process.env) };
    // Local status works normally
    const status = execFileSync("git", ["status", "--short"], { cwd: repo, env: guardedEnv, encoding: "utf8" });
    expect(status).toBe("");

    // Push is physically blocked by git remote helper rewrite
    let pushError = "";
    try {
      execFileSync("git", ["push", "--dry-run", "origin", "main"], {
        cwd: repo,
        env: guardedEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      pushError = String((err as { stderr?: Buffer }).stderr ?? err);
    }
    expect(pushError).toContain("disabled");
  });

  test.skipIf(!isOsSandboxAvailable())("Layer 1 OS sandbox allows worktree writes and denies writes outside allowed roots", () => {
    const allowedDir = makeTempDir("wb-sbx-allow-");
    const forbiddenPath = path.join(os.homedir(), `.wb-sandbox-should-fail-${Date.now()}`);
    const allowedFile = path.join(allowedDir, "ok.txt");

    const wrapped = wrapSpawnWithOsSandbox(
      {
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(allowedFile)}, "ok"); let blocked = false; try { fs.writeFileSync(${JSON.stringify(forbiddenPath)}, "nope"); } catch (e) { blocked = e.code === "EPERM" || e.code === "EACCES" || e.code === "EROFS"; } console.log(JSON.stringify({ ok: fs.readFileSync(${JSON.stringify(allowedFile)}, "utf8"), blocked }));`,
        ],
        displayCommand: "bun -e test",
        stdioPipe: false,
      },
      { readOnly: false, allowedWriteRoots: [allowedDir] },
    );
    expect(wrapped.wrapped).toBe(true);
    const out = execFileSync(wrapped.spawn.command, wrapped.spawn.args, { encoding: "utf8" }).trim();
    expect(JSON.parse(out)).toEqual({ ok: "ok", blocked: true });
    expect(fs.existsSync(forbiddenPath)).toBe(false);
  });

  test.skipIf(!isLinuxBwrapSandboxAvailable())("Layer 1 Linux bwrap sandbox enforces write boundaries, read-only mode, credential masks, and kill switch", () => {
    const varTmpAvailable = fs.existsSync("/var/tmp");
    const baseTmp = varTmpAvailable ? "/var/tmp" : os.tmpdir();
    const allowedDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, "wb-bwrap-allow-")));
    tempDirs.push(allowedDir);
    const siblingDeniedDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, "wb-bwrap-deny-")));
    tempDirs.push(siblingDeniedDir);

    const allowedFile = path.join(allowedDir, "ok.txt");
    const deniedSiblingFile = path.join(siblingDeniedDir, "nope.txt");

    // 1. Write mode: only explicit allowedWriteRoots under read-only /var/tmp is writable.
    const wrappedWrite = wrapSpawnWithOsSandbox(
      {
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           fs.writeFileSync(${JSON.stringify(allowedFile)}, "ok");
           let siblingErr = null;
           try { fs.writeFileSync(${JSON.stringify(deniedSiblingFile)}, "nope"); } catch (e) { siblingErr = e.code; }
           console.log(JSON.stringify({ ok: fs.readFileSync(${JSON.stringify(allowedFile)}, "utf8"), siblingErr }));`,
        ],
        displayCommand: "bun -e bwrap-write-test",
        stdioPipe: false,
      },
      { readOnly: false, allowedWriteRoots: [allowedDir] },
    );
    expect(wrappedWrite.wrapped).toBe(true);
    const writeOut = JSON.parse(execFileSync(wrappedWrite.spawn.command, wrappedWrite.spawn.args, { encoding: "utf8" }).trim());
    expect(writeOut.ok).toBe("ok");
    if (varTmpAvailable && fs.realpathSync(os.tmpdir()) !== fs.realpathSync("/var/tmp")) {
      expect(writeOut.siblingErr).toBe("EROFS");
      expect(fs.existsSync(deniedSiblingFile)).toBe(false);
    }

    // 2. Read-only mode: allowedDir is no longer writable when omitted from allowedWriteRoots.
    if (varTmpAvailable && fs.realpathSync(os.tmpdir()) !== fs.realpathSync("/var/tmp")) {
      const roFile = path.join(allowedDir, "ro-should-fail.txt");
      const wrappedRo = wrapSpawnWithOsSandbox(
        {
          command: process.execPath,
          args: [
            "-e",
            `const fs = require("node:fs"); let err = null; try { fs.writeFileSync(${JSON.stringify(roFile)}, "nope"); } catch (e) { err = e.code; } console.log(JSON.stringify({ err }));`,
          ],
          displayCommand: "bun -e bwrap-ro-test",
          stdioPipe: false,
        },
        { readOnly: true, allowedWriteRoots: [] },
      );
      expect(wrappedRo.wrapped).toBe(true);
      const roOut = JSON.parse(execFileSync(wrappedRo.spawn.command, wrappedRo.spawn.args, { encoding: "utf8" }).trim());
      expect(roOut.err).toBe("EROFS");
      expect(fs.existsSync(roFile)).toBe(false);
    }

    // 3. Credential masking takes precedence over writable mounts for both dirs (~/.ssh) and files (~/.netrc).
    const fakeHome = makeTempDir("wb-bwrap-home-");
    const fakeSsh = path.join(fakeHome, ".ssh");
    fs.mkdirSync(fakeSsh, { recursive: true });
    fs.writeFileSync(path.join(fakeSsh, "id_rsa"), "SUPER_SECRET_KEY");
    const fakeNetrc = path.join(fakeHome, ".netrc");
    fs.writeFileSync(fakeNetrc, "machine example.com password secret\n");

    const bwrapArgs = buildLinuxBwrapArgs(
      {
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           let sshRead = "OK", sshWrite = "OK", netrcRead = "OK", netrcWrite = "OK";
           try { fs.readdirSync(${JSON.stringify(fakeSsh)}); } catch (e) { sshRead = e.code; }
           try { fs.writeFileSync(${JSON.stringify(path.join(fakeSsh, "x"))}, "x"); } catch (e) { sshWrite = e.code; }
           try { fs.readFileSync(${JSON.stringify(fakeNetrc)}, "utf8"); } catch (e) { netrcRead = e.code; }
           try { fs.writeFileSync(${JSON.stringify(fakeNetrc)}, "x"); } catch (e) { netrcWrite = e.code; }
           console.log(JSON.stringify({ sshRead, sshWrite, netrcRead, netrcWrite }));`,
        ],
        displayCommand: "bun -e bwrap-cred-test",
        stdioPipe: false,
      },
      { readOnly: false, allowedWriteRoots: [fakeHome], homeDir: fakeHome },
    );
    const credOut = JSON.parse(execFileSync(wrappedWrite.spawn.command, bwrapArgs, { encoding: "utf8" }).trim());
    expect(credOut).toEqual({
      sshRead: "EACCES",
      sshWrite: "EACCES",
      netrcRead: "EACCES",
      netrcWrite: "EACCES",
    });

    // 4. WORKBENCH_DISABLE_OS_SANDBOX=1 cleanly disables OS sandbox wrapping.
    const prevDisable = process.env.WORKBENCH_DISABLE_OS_SANDBOX;
    process.env.WORKBENCH_DISABLE_OS_SANDBOX = "1";
    try {
      expect(isLinuxBwrapSandboxAvailable()).toBe(false);
      expect(isOsSandboxAvailable()).toBe(false);
      const disabled = wrapSpawnWithOsSandbox(
        { command: process.execPath, args: ["-v"], displayCommand: "bun -v", stdioPipe: false },
        { readOnly: false, allowedWriteRoots: [allowedDir] },
      );
      expect(disabled.wrapped).toBe(false);
      expect(disabled.spawn.command).toBe(process.execPath);
    } finally {
      if (prevDisable === undefined) delete process.env.WORKBENCH_DISABLE_OS_SANDBOX;
      else process.env.WORKBENCH_DISABLE_OS_SANDBOX = prevDisable;
    }
  });
});
