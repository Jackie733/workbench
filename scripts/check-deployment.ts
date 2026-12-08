#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { isDaemonHealthy } from "../src/cli/daemon.ts";
import { readDaemonInfo } from "../src/hub/registry.ts";
import { isRecord } from "../src/core/validate.ts";

const STEP_TIMEOUT = 10_000;
const CLI_ENTRY = path.resolve(import.meta.dir, "../src/cli/index.ts");

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(args: string[]): { root?: string; url?: string } {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if ((arg !== "--root" && arg !== "--url") || flags.has(arg)) {
      throw new Error(`Unknown or repeated argument: ${arg}. Usage: bun run deploy:check [--url http://127.0.0.1:4318] [--root <project-absolute-path>]`);
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
    flags.set(arg, value);
  }
  const root = flags.get("--root");
  if (root && !path.isAbsolute(root)) {
    throw new Error("--root must be an absolute path.");
  }
  return { root, url: flags.get("--url") };
}

function normalizeUrl(raw: string): string {
  const url = new URL(raw);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("--url must be an HTTP(S) Hub origin without credentials, path, query, or fragment.");
  }
  return url.origin;
}

async function fetchText(base: string, resource: string, contentTypes: string[]): Promise<string> {
  const response = await fetch(`${base}${resource}`, {
    signal: AbortSignal.timeout(STEP_TIMEOUT),
    redirect: "error",
  });
  if (response.status !== 200) throw new Error(`GET ${resource}: expected 200, received ${response.status}.`);
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!contentTypes.includes(mime)) throw new Error(`GET ${resource}: unexpected Content-Type ${JSON.stringify(mime)}.`);
  const text = await response.text();
  if (!text.trim()) throw new Error(`GET ${resource}: empty response.`);
  return text;
}

async function checkWebSocket(base: string): Promise<void> {
  const url = new URL("/ws", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url) as WebSocket & { terminate(): void };
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket /ws open (10s).")), STEP_TIMEOUT);
  socket.onopen = () => resolve();
  socket.onerror = () => reject(new Error(`WebSocket connection failed: ${url}`));
  socket.onclose = (event) => reject(new Error(`WebSocket closed before opening (code ${event.code}).`));
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    socket.onopen = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, "deployment_check_complete");
    } finally {
      socket.terminate();
    }
  }
}

export async function checkDeployment(args: string[]): Promise<boolean> {
  const options = parseArgs(args);
  const daemon = readDaemonInfo();
  if (!options.url && (!daemon || !(await isDaemonHealthy(daemon)))) {
    throw new Error("No healthy Hub daemon record in the current WORKBENCH_HUB_DIR. Supply --url or start the Hub explicitly; this check never starts it.");
  }
  const base = normalizeUrl(options.url ?? daemon!.url);
  let matchesLocalDaemon = false;
  if (daemon) {
    try { matchesLocalDaemon = normalizeUrl(daemon.url) === base; } catch { /* ignore */ }
  }
  let passed = true;
  async function check(label: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
      console.log(`PASS ${label}`);
    } catch (error) {
      passed = false;
      console.error(`FAIL ${label}: ${message(error)}`);
    }
  }

  console.log(`Checking Workbench v7 Hub at ${base}...`);
  await check("HTTP /api/health (v7)", async () => {
    const body: unknown = JSON.parse(await fetchText(base, "/api/health", ["application/json"]));
    if (!isRecord(body) || body.ok !== true || body.hubMode !== true || body.schemaVersion !== 7 || typeof body.serverPid !== "number" || body.serverPid <= 0) {
      throw new Error("Expected ok=true, hubMode=true, schemaVersion=7, and a positive integer serverPid.");
    }
    if (matchesLocalDaemon && body.serverPid !== daemon!.pid) {
      throw new Error(`Daemon PID mismatch: metadata ${daemon!.pid}, health ${body.serverPid}.`);
    }
  });
  await check("HTTP /api/hub/state", async () => {
    const body: unknown = JSON.parse(await fetchText(base, "/api/hub/state", ["application/json"]));
    if (!isRecord(body) || !Array.isArray(body.projects) || !Array.isArray(body.harnesses)) {
      throw new Error("Invalid /api/hub/state payload.");
    }
  });
  await check("HTTP / (real Web app)", async () => {
    const html = await fetchText(base, "/", ["text/html"]);
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    const links = html.match(/<link\b[^>]*>/gi) ?? [];
    if (
      !/\bid=["']app["']/i.test(html) ||
      !scripts.some((tag) => /\btype=["']module["']/i.test(tag) && /\bsrc=["']\/app\.js["']/i.test(tag)) ||
      !links.some((tag) => /\brel=["']stylesheet["']/i.test(tag) && /\bhref=["']\/styles\.css["']/i.test(tag))
    ) {
      throw new Error("HTML is missing app mount, module entry, or stylesheet.");
    }
  });
  await check("HTTP /app.js", async () => { await fetchText(base, "/app.js", ["application/javascript", "text/javascript"]); });
  await check("HTTP /styles.css", async () => { await fetchText(base, "/styles.css", ["text/css"]); });
  await check("WS /ws handshake", () => checkWebSocket(base));
  if (options.root) {
    await check(`CLI wb tasks --json (${options.root})`, async () => {
      const out = execFileSync(process.execPath, ["run", CLI_ENTRY, "tasks", "--root", options.root!, "--json"], {
        encoding: "utf8",
        timeout: STEP_TIMEOUT,
      });
      const parsed: unknown = JSON.parse(out);
      if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
        throw new Error("wb tasks --json did not return an items array.");
      }
    });
  }
  return passed;
}

if (import.meta.main) {
  try {
    if (!(await checkDeployment(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    console.error(`FAIL deployment check: ${message(error)}`);
    process.exitCode = 1;
  }
}
