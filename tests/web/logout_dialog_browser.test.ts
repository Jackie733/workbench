import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetAuthPassword } from "../../src/server/auth.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  HAS_BROWSER,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  initGitRepoIn,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

test.skipIf(!HAS_BROWSER)("局域网登录、退出焦点恢复和 Bearer 鉴权", async () => {
  const origHubDir = process.env.WORKBENCH_HUB_DIR;
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-logout-"));
  const tempDirs = [hubDir];
  const servers: WorkbenchServerHandle[] = [];
  const browser = await launchE2eBrowser();
  try {
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const { password } = resetAuthPassword(hubDir);
    const server = await startWorkbenchServer({
      root: initGitRepoIn(tempDirs), port: 0, hostname: "0.0.0.0", writeDiscovery: false, hubMode: true,
    });
    servers.push(server);
    const lanUrl = `http://${os.hostname()}:${server.port}`;
    const credentials = { Authorization: `Bearer ${password}` };
    expect((await fetch(`${lanUrl}/api/hub/state`)).status).toBe(401);
    expect((await fetch(`${lanUrl}/api/hub/state`, { headers: { Authorization: "Bearer invalid" } })).status).toBe(401);
    const bearerState = await fetch(`${lanUrl}/api/hub/state`, { headers: credentials });
    expect(bearerState.status).toBe(200);
    expect(await bearerState.json()).toMatchObject({ hubMode: true });

    const page = await browser!.newPage();
    await page.goto(lanUrl, { waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="login-password-input"]', { timeout: 5_000 });
    await page.type('[data-testid="login-password-input"]', password);
    await clickReady(page, '[data-testid="login-submit-btn"]');

    const trigger = '[data-testid="logout-btn"]';
    const dialog = '[data-testid="logout-dialog"][role="alertdialog"]';
    const cancel = `${dialog} [data-slot="alert-dialog-close"]`;
    const confirm = `${dialog} [data-slot="alert-dialog-footer"] button:last-child`;
    const waitForTriggerFocus = () => page.waitForFunction(
      (selector) => document.activeElement?.matches(String(selector)) === true, { timeout: 5_000 }, trigger,
    );
    const browserStatus = () => page.evaluate(async () => (await fetch("/api/hub/state")).status);

    await clickReady(page, trigger);
    await page.waitForSelector(dialog, { timeout: 5_000 });
    const headerText = await page.evaluate(
      (selector) => document.querySelector(selector)?.textContent, `${dialog} [data-slot="alert-dialog-title"]`,
    );
    expect(headerText).toBe("确定要退出登录吗？");
    await clickReady(page, cancel);
    await waitForTriggerFocus();
    expect(await browserStatus()).toBe(200);

    await clickReady(page, trigger);
    await page.waitForSelector(dialog, { timeout: 5_000 });
    await page.keyboard.press("Escape");
    await waitForTriggerFocus();
    expect(await browserStatus()).toBe(200);

    await clickReady(page, trigger);
    await clickReady(page, confirm);
    await page.waitForSelector('[data-testid="login-view"]', { timeout: 5_000 });
    expect(await browserStatus()).toBe(401);
    expect((await fetch(`${lanUrl}/api/hub/state`, { headers: credentials })).status).toBe(200);

    const form = '[data-testid="login-view"]';
    const input = '[data-testid="login-password-input"]';
    expect(await page.evaluate((selector) => document.querySelector(selector)?.getAttribute("autocomplete"), input))
      .toBe("current-password");
    await clickReady(page, `${form} summary`);
    const recoveryCommands = await page.evaluate((selector) =>
      [...document.querySelectorAll(selector)].map((element) => element.textContent), `${form} details[open] code`);
    expect(recoveryCommands).toEqual(["wb service password"]);
    await page.type(input, password);
    await clickReady(page, '[data-testid="login-submit-btn"]');
    await page.waitForSelector(trigger, { timeout: 5_000 });
    expect(await browserStatus()).toBe(200);

  } finally {
    await closeE2eBrowser(browser);
    cleanupE2eResources(servers, tempDirs, origHubDir);
  }
}, 30_000);
