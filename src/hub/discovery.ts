import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteJson, readJsonStrict, withNamedAdvisoryLock } from "../core/fs.ts";
import { resolveHubDir } from "./registry.ts";
import { HARNESS_IDS, type HarnessId, type HarnessInfo } from "./types.ts";
import {
  enrichCodexIndex, mergeModels, normalizeAgyModels, qoderSpecsFromIds,
  type CapabilityIndex, type RawModelSpec,
} from "./discovery/capabilities.ts";
import {
  AGY_DEFAULT_MODELS, OMP_EFFORTS, OPENCODE_DEFAULT_MODELS, QODER_DEFAULT_MODELS,
  getLocalCatalogFingerprint,
  parseAgyCliOutput, parseCodexModels, parseOmpDefaultModel, readOmpSqliteCatalog,
} from "./discovery/catalog.ts";

export { classifyTier, type ModelCapabilityMeta } from "./discovery/capabilities.ts";
export { getLocalCatalogFingerprint } from "./discovery/catalog.ts";

export interface ProbeDependencies {
  homeDir?: string;
  hubDir?: string | null;
  which?: (cmd: string) => string | null;
  runCmd?: (cmd: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string }>;
  signal?: AbortSignal;
}

function defaultWhich(cmd: string): string | null {
  const found = Bun.which(cmd);
  if (found) return found;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".qoder-cn/entry", cmd),
    path.join(home, ".opencode/bin", cmd),
    path.join(home, ".local/share/mise/installs/node/24.18.0/bin", cmd),
    path.join(home, ".local/share/mise/installs/github-can1357-oh-my-pi/latest", cmd),
    path.join(home, ".local/bin", cmd),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next executable location.
    }
  }
  return null;
}

function defaultRunCmd(
  cmd: string,
  args: string[],
  timeoutMs = 6000,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string }> {
  if (signal?.aborted) return Promise.resolve({ code: 1, stdout: "" });
  const home = os.homedir();
  const cmdDir = path.isAbsolute(cmd) ? path.dirname(cmd) : "";
  const extraDirs = [
    cmdDir,
    path.join(home, ".local/bin"),
    path.join(home, ".opencode/bin"),
    path.join(home, ".qoder-cn/entry"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);
  const existingPath = process.env.PATH ?? "";
  const mergedPath = Array.from(new Set([...extraDirs, ...existingPath.split(path.delimiter).filter(Boolean)])).join(
    path.delimiter,
  );
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, PATH: mergedPath },
        ...(signal ? { signal } : {}),
      },
      (err, stdout) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code ?? 1)
            : err
              ? 1
              : 0;
        resolve({ code: exitCode, stdout: stdout ?? "" });
      },
    );
  });
}

export function harnessesSnapshotPath(hubDir?: string): string {
  return path.join(hubDir ?? resolveHubDir(), "harnesses-snapshot.json");
}

const PROBE_ARGS = {
  qodercn: ["--list-models"],
  opencode: ["models"],
  agy: ["models"],
};
type RemoteHarnessId = keyof typeof PROBE_ARGS;
type Executables = Record<HarnessId, string | null>;

const PENDING_NOTE = "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性";
const STALE_NOTE = "本次 CLI 枚举未成功，已保留上次探测快照";
const FAILED_NOTE = "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性";
const RETRY_COOLDOWN_MS = 30_000;

interface ProbeStamp {
  identity: string;
  retryAt?: number;
}

interface CachedProbe extends ProbeStamp {
  harness: HarnessInfo;
}

interface LocalCatalog {
  harnesses: HarnessInfo[];
  capIndex: CapabilityIndex;
}

type ProbeResult = Pick<HarnessInfo, "models" | "defaultModel">;

interface HarnessesSnapshotFile {
  schemaVersion: 1;
  savedAt: number;
  harnesses: HarnessInfo[];
  probes: Partial<Record<RemoteHarnessId, ProbeStamp>>;
}

function isRemoteHarness(id: string): id is RemoteHarnessId {
  return Object.hasOwn(PROBE_ARGS, id);
}

function readHarnessesSnapshot(filePath: string): Map<RemoteHarnessId, CachedProbe> {
  const entries = new Map<RemoteHarnessId, CachedProbe>();
  try {
    const raw = readJsonStrict<Partial<HarnessesSnapshotFile>>(filePath, 1024 * 1024);
    if (raw?.schemaVersion !== 1 || !Array.isArray(raw.harnesses)) return entries;
    for (const harness of raw.harnesses) {
      if (!harness || !isRemoteHarness(harness.id) || !harness.installed ||
          !Array.isArray(harness.models) || !Number.isFinite(harness.detectedAt)) continue;
      const stamp = raw.probes?.[harness.id];
      // Legacy snapshots cannot establish that the result belongs to this executable/account.
      if (typeof stamp?.identity !== "string") continue;
      const retryAt = typeof stamp.retryAt === "number" && Number.isFinite(stamp.retryAt) ? stamp.retryAt : undefined;
      if (retryAt === undefined && !hasDetectedModels(harness)) continue;
      entries.set(harness.id, { harness, identity: stamp.identity, retryAt });
    }
  } catch {
    // A missing, unreadable or malformed cache is a cold start.
  }
  return entries;
}

async function writeHarnessesSnapshot(
  filePath: string,
  id: RemoteHarnessId,
  entry: CachedProbe,
  isCurrent: () => boolean,
): Promise<CachedProbe | undefined> {
  try {
    return await withNamedAdvisoryLock(`${filePath}.lock`, () => {
      if (!isCurrent()) return;
      // Merge under the lock so an overlapping CLI refresh cannot wipe other providers' results.
      const entries = readHarnessesSnapshot(filePath);
      const previous = entries.get(id);
      if (entry.retryAt !== undefined && previous?.identity === entry.identity &&
          hasDetectedModels(previous.harness) &&
          (!hasDetectedModels(entry.harness) || previous.harness.detectedAt > entry.harness.detectedAt)) {
        entry = { ...entry, harness: markFailure(previous.harness) };
      }
      entries.set(id, entry);
      const harnesses: HarnessInfo[] = [];
      const probes: HarnessesSnapshotFile["probes"] = {};
      for (const [id, { harness, ...stamp }] of entries) {
        harnesses.push(harness);
        probes[id] = stamp;
      }
      atomicWriteJson(filePath, { schemaVersion: 1, savedAt: Date.now(), harnesses, probes } satisfies HarnessesSnapshotFile, 0o600);
      return entry;
    }, { waitTimeoutMs: 250 });
  } catch {
    // Keep the in-memory result if durable storage is unavailable.
    return isCurrent() ? entry : undefined;
  }
}

function hasDetectedModels(harness: HarnessInfo): boolean {
  return harness.models.some((model) => model?.source === "detected");
}

function markFailure(harness: HarnessInfo): HarnessInfo {
  const note = hasDetectedModels(harness) ? STALE_NOTE : FAILED_NOTE;
  return harness.note === note ? harness : { ...harness, note };
}

function resolveSnapshotHubDir(deps: Pick<ProbeDependencies, "hubDir" | "homeDir" | "which" | "runCmd">): string | null {
  if (deps.hubDir !== undefined) return deps.hubDir;
  if (deps.homeDir !== undefined || deps.which !== undefined || deps.runCmd !== undefined) return null;
  return resolveHubDir();
}

function resolveExecutables(which: NonNullable<ProbeDependencies["which"]>): Executables {
  return {
    codex: which("codex"),
    qodercn: which("qodercn"),
    opencode: which("opencode"),
    agy: which("agy"),
    omp: which("omp"),
  };
}

function fileIdentity(file: string): string {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return "";
  }
}

function executionIdentity(id: RemoteHarnessId, executable: string, home: string): string {
  const env = process.env;
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const dataHome = env.XDG_DATA_HOME || path.join(home, ".local/share");
  const stateHome = env.XDG_STATE_HOME || path.join(home, ".local/state");
  let realPath: string;
  try {
    realPath = fs.realpathSync(executable);
  } catch {
    realPath = executable;
  }
  const providerContext = id === "agy"
    // AGY uses a different credential store for SSH sessions.
    ? Boolean(env.SSH_CONNECTION || env.SSH_CLIENT)
    : id === "qodercn"
      ? fileIdentity(path.join(home, ".qoder-cn/settings.json"))
      : fileIdentity(path.join(dataHome, "opencode/auth.json"));
  return createHash("sha256").update(JSON.stringify([
    id, executable, realPath, fileIdentity(realPath), process.geteuid?.(),
    home, configHome, dataHome, stateHome, providerContext,
  ])).digest("hex");
}

function readLocalHarnesses(homeDir: string, executables: Executables): LocalCatalog {
  const codexParsed = parseCodexModels(homeDir);
  const sqliteCatalog = readOmpSqliteCatalog(homeDir);
  const capIndex = sqliteCatalog.capabilityIndex;
  enrichCodexIndex(capIndex, codexParsed.models);
  const now = Date.now();
  const ompDefault = parseOmpDefaultModel(homeDir) ?? "openai-codex/gpt-6.2-sol";
  const ompList: RawModelSpec[] = [
    { id: ompDefault, provider: ompDefault.split("/")[0] || "omp", supportedEfforts: OMP_EFFORTS },
    ...sqliteCatalog.ompModels,
  ];

  const agyModels = mergeModels(normalizeAgyModels(AGY_DEFAULT_MODELS), "builtin", capIndex, "google-antigravity");
  const harnesses: HarnessInfo[] = [
    {
      id: "codex",
      label: "Codex CLI",
      subscription: "ChatGPT Plus",
      installed: Boolean(executables.codex),
      executable: executables.codex,
      models: mergeModels(codexParsed.models, codexParsed.fromCache ? "detected" : "builtin", capIndex, "openai-codex"),
      defaultModel: codexParsed.defaultModel ?? codexParsed.models[0]?.id ?? null,
      detectedAt: now,
    },
    {
      id: "qodercn",
      label: "QoderCN",
      subscription: "QoderCN 订阅",
      installed: Boolean(executables.qodercn),
      executable: executables.qodercn,
      models: mergeModels(qoderSpecsFromIds(QODER_DEFAULT_MODELS), "builtin", capIndex, "qoder-cn"),
      defaultModel: "Qwen4-Max",
      detectedAt: now,
      note: PENDING_NOTE,
    },
    {
      id: "opencode",
      label: "OpenCode",
      subscription: "OpenCode Go / Free",
      installed: Boolean(executables.opencode),
      executable: executables.opencode,
      models: mergeModels(OPENCODE_DEFAULT_MODELS, "builtin", capIndex),
      defaultModel: OPENCODE_DEFAULT_MODELS[0] ?? null,
      detectedAt: now,
      note: PENDING_NOTE,
    },
    {
      id: "agy",
      label: "Antigravity (agy)",
      subscription: "Google AI Pro / AGY",
      installed: Boolean(executables.agy),
      executable: executables.agy,
      models: agyModels,
      defaultModel: agyDefaultModel(agyModels),
      detectedAt: now,
      note: PENDING_NOTE,
    },
    {
      id: "omp",
      label: "oh-my-pi (omp)",
      subscription: "OMP Multi-Provider",
      installed: Boolean(executables.omp),
      executable: executables.omp,
      models: mergeModels(ompList, "detected", capIndex),
      defaultModel: ompDefault,
      detectedAt: now,
    },
  ];
  return { harnesses, capIndex };
}

function agyDefaultModel(models: HarnessInfo["models"]): string | null {
  return models.find((m) => m.id === "gemini-4-argon")?.id ??
    models.find((m) => m.id === "gemini-4-argon-medium")?.id ??
    models[0]?.id ?? null;
}

function parseProbeResult(id: RemoteHarnessId, stdout: string, capIndex: CapabilityIndex): ProbeResult | null {
  if (id === "agy") {
    const parsed = parseAgyCliOutput(stdout);
    if (!parsed.length) return null;
    const models = mergeModels(normalizeAgyModels(parsed), "detected", capIndex, "google-antigravity");
    return { models, defaultModel: agyDefaultModel(models) };
  }
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  if (id === "qodercn") {
    const ids = lines.filter((line) => line && line.toUpperCase() !== "MODEL");
    if (!ids.length) return null;
    return {
      models: mergeModels(qoderSpecsFromIds(ids), "detected", capIndex, "qoder-cn"),
      defaultModel: ids.includes("Qwen4-Max") ? "Qwen4-Max" : ids[0]!,
    };
  }
  const ids = lines.filter((line) => line.includes("/") && !line.startsWith("ERROR"));
  return ids.length ? { models: mergeModels(ids, "detected", capIndex), defaultModel: ids[0]! } : null;
}

export interface HarnessProbe {
  id: RemoteHarnessId;
  identity: string;
  cached: CachedProbe | undefined;
  run(signal?: AbortSignal): Promise<HarnessInfo | undefined>;
}

/** Shared local and remote discovery for the foreground CLI and the hub catalog. */
export class HarnessDiscovery {
  private readonly which: NonNullable<ProbeDependencies["which"]>;
  private readonly snapshotPath: string | null;
  private readonly cached: Map<RemoteHarnessId, CachedProbe>;
  private local?: LocalCatalog & { key: string };

  constructor(private readonly deps: ProbeDependencies = {}) {
    this.which = deps.which ?? defaultWhich;
    const hubDir = resolveSnapshotHubDir(deps);
    this.snapshotPath = hubDir ? harnessesSnapshotPath(hubDir) : null;
    this.cached = this.snapshotPath ? readHarnessesSnapshot(this.snapshotPath) : new Map();
  }

  installedIds(): Set<HarnessId> {
    return new Set(HARNESS_IDS.filter((id) => this.which(id)));
  }

  observe(): { harnesses: HarnessInfo[]; probes: HarnessProbe[] } {
    const home = this.deps.homeDir ?? os.homedir();
    const executables = resolveExecutables(this.which);
    const key = JSON.stringify([home, executables, getLocalCatalogFingerprint(home)]);
    const { harnesses, capIndex } = this.local?.key === key
      ? this.local
      : (this.local = { ...readLocalHarnesses(home, executables), key });
    const probes: HarnessProbe[] = [];
    const current = harnesses.map((fallback) => {
      const { id, executable } = fallback;
      if (!executable || !isRemoteHarness(id)) return fallback;
      const identity = executionIdentity(id, executable, home);
      const previous = this.cached.get(id);
      const cached = previous?.identity === identity ? previous : undefined;
      probes.push({
        id, identity, cached,
        run: (signal) => this.probe(id, executable, identity, fallback, capIndex, signal),
      });
      return cached?.harness ?? fallback;
    });
    return { harnesses: current, probes };
  }

  private async probe(
    id: RemoteHarnessId,
    executable: string,
    identity: string,
    fallback: HarnessInfo,
    capIndex: CapabilityIndex,
    signal?: AbortSignal,
  ): Promise<HarnessInfo | undefined> {
    const isCurrent = () => !signal?.aborted && this.which(id) === executable &&
      executionIdentity(id, executable, this.deps.homeDir ?? os.homedir()) === identity;
    if (!isCurrent()) return;
    const timeout = id === "agy" ? 8000 : 6000;
    let result: ProbeResult | null = null;
    try {
      const { code, stdout } = await (this.deps.runCmd
        ? this.deps.runCmd(executable, PROBE_ARGS[id], timeout)
        : defaultRunCmd(executable, PROBE_ARGS[id], timeout, signal));
      if (code === 0) result = parseProbeResult(id, stdout, capIndex);
    } catch {
      // A failed probe must not prevent another provider from publishing.
    }
    if (!isCurrent()) return;
    const now = Date.now();
    let entry: CachedProbe;
    if (result) {
      const { note: _note, ...local } = fallback;
      entry = { identity, harness: { ...local, ...result, detectedAt: now } };
    } else {
      const previous = this.cached.get(id);
      const base = previous?.identity === identity ? previous.harness : fallback;
      entry = { identity, harness: markFailure(base), retryAt: now + RETRY_COOLDOWN_MS };
    }
    const saved = this.snapshotPath ? await writeHarnessesSnapshot(this.snapshotPath, id, entry, isCurrent) : entry;
    if (!saved || signal?.aborted) return;
    this.cached.set(id, saved);
    return saved.harness;
  }
}

export function discoverHarnessesQuick(
  deps: Pick<ProbeDependencies, "homeDir" | "which" | "hubDir"> = {},
): HarnessInfo[] {
  return new HarnessDiscovery(deps).observe().harnesses;
}

export async function discoverHarnesses(deps: ProbeDependencies = {}): Promise<HarnessInfo[]> {
  const { harnesses, probes } = new HarnessDiscovery(deps).observe();
  await Promise.all(probes.map(async (probe) => {
    const harness = await probe.run(deps.signal);
    if (harness) harnesses[harnesses.findIndex((current) => current.id === harness.id)] = harness;
  }));
  return harnesses;
}

export function isKnownHarnessId(id: string): id is HarnessId {
  return HARNESS_IDS.some((known) => known === id);
}
