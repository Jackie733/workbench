import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteJson, readJsonStrict } from "../core/fs.ts";
import { resolveHubDir } from "./registry.ts";
import type { HarnessId, HarnessInfo } from "./types.ts";
import { enrichCodexIndex, mergeModels, normalizeAgyModels, qoderSpecsFromIds, type RawModelSpec } from "./discovery/capabilities.ts";
import {
  AGY_DEFAULT_MODELS, OMP_EFFORTS, OPENCODE_DEFAULT_MODELS, QODER_DEFAULT_MODELS,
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
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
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

interface HarnessesSnapshotFile {
  schemaVersion: 1;
  savedAt: number;
  harnesses: HarnessInfo[];
}

function readHarnessesSnapshot(hubDir: string | null): Map<HarnessId, HarnessInfo> {
  const map = new Map<HarnessId, HarnessInfo>();
  if (!hubDir) return map;
  try {
    const filePath = harnessesSnapshotPath(hubDir);
    if (!fs.existsSync(filePath)) return map;
    const raw = readJsonStrict<Partial<HarnessesSnapshotFile>>(filePath, 1024 * 1024);
    if (!raw || !Array.isArray(raw.harnesses)) return map;
    for (const h of raw.harnesses) {
      if (h && isKnownHarnessId(h.id) && Array.isArray(h.models)) {
        map.set(h.id, h);
      }
    }
  } catch {
    // Ignore unreadable or malformed snapshot.
  }
  return map;
}

function writeHarnessesSnapshot(hubDir: string | null, harnesses: HarnessInfo[]): void {
  if (!hubDir) return;
  try {
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    atomicWriteJson(harnessesSnapshotPath(hubDir), {
      schemaVersion: 1,
      savedAt: Date.now(),
      harnesses,
    } satisfies HarnessesSnapshotFile);
  } catch {
    // Best-effort cache write.
  }
}

function resolveSnapshotHubDir(deps: Pick<ProbeDependencies, "hubDir" | "homeDir" | "which" | "runCmd">): string | null {
  if (deps.hubDir !== undefined) return deps.hubDir;
  if (deps.homeDir !== undefined || deps.which !== undefined || deps.runCmd !== undefined) return null;
  return resolveHubDir();
}

function hasDetectedModels(h?: HarnessInfo | null): boolean {
  return Boolean(h && h.models.length > 0 && h.models.some((m) => m.source === "detected"));
}

export function discoverHarnessesQuick(
  deps: Pick<ProbeDependencies, "homeDir" | "which" | "hubDir"> = {},
): HarnessInfo[] {
  const homeDir = deps.homeDir ?? os.homedir();
  const which = deps.which ?? defaultWhich;
  const hubDir = resolveSnapshotHubDir(deps);
  const snapshot = readHarnessesSnapshot(hubDir);
  const now = Date.now();

  const codexBin = which("codex");
  const qoderBin = which("qodercn");
  const opencodeBin = which("opencode");
  const agyBin = which("agy");
  const ompBin = which("omp");

  const codexParsed = parseCodexModels(homeDir);
  const sqliteCatalog = readOmpSqliteCatalog(homeDir);
  const capIndex = sqliteCatalog.capabilityIndex;
  enrichCodexIndex(capIndex, codexParsed.models);

  const ompDefault = parseOmpDefaultModel(homeDir) ?? "openai-codex/gpt-6.2-sol";
  const ompList: RawModelSpec[] = [
    { id: ompDefault, provider: ompDefault.split("/")[0] || "omp", supportedEfforts: OMP_EFFORTS },
    ...sqliteCatalog.ompModels,
  ];

  const snapCodex = snapshot.get("codex");
  const snapQoder = snapshot.get("qodercn");
  const snapOpencode = snapshot.get("opencode");
  const snapAgy = snapshot.get("agy");

  const codexModels = codexParsed.fromCache
    ? mergeModels(codexParsed.models, "detected", capIndex, "openai-codex")
    : hasDetectedModels(snapCodex)
      ? snapCodex!.models
      : mergeModels(codexParsed.models, "builtin", capIndex, "openai-codex");

  const qoderHasSnap = hasDetectedModels(snapQoder);
  const qoderModels = qoderHasSnap
    ? snapQoder!.models
    : mergeModels(qoderSpecsFromIds(QODER_DEFAULT_MODELS), "builtin", capIndex, "qoder-cn");

  const opencodeHasSnap = hasDetectedModels(snapOpencode);
  const opencodeFallbackList: Array<string | RawModelSpec> = [...OPENCODE_DEFAULT_MODELS];
  const opencodeModels = opencodeHasSnap
    ? snapOpencode!.models
    : mergeModels(opencodeFallbackList, "builtin", capIndex);

  const agyHasSnap = hasDetectedModels(snapAgy);
  const agyModels = agyHasSnap
    ? snapAgy!.models
    : mergeModels(normalizeAgyModels(AGY_DEFAULT_MODELS), "builtin", capIndex, "google-antigravity");

  return [
    {
      id: "codex",
      label: "Codex CLI",
      subscription: "ChatGPT Plus",
      installed: Boolean(codexBin),
      executable: codexBin,
      models: codexModels,
      defaultModel:
        codexParsed.defaultModel ??
        (codexParsed.fromCache ? codexParsed.models[0]?.id : snapCodex?.defaultModel ?? codexParsed.models[0]?.id) ??
        null,
      detectedAt: now,
    },
    {
      id: "qodercn",
      label: "QoderCN",
      subscription: "QoderCN 订阅",
      installed: Boolean(qoderBin),
      executable: qoderBin,
      models: qoderModels,
      defaultModel: snapQoder?.defaultModel ?? "Qwen4-Max",
      detectedAt: now,
      note: qoderHasSnap
        ? "模型目录来自本地探测快照，后台将自动增量刷新"
        : "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性",
    },
    {
      id: "opencode",
      label: "OpenCode",
      subscription: "OpenCode Go / Free",
      installed: Boolean(opencodeBin),
      executable: opencodeBin,
      models: opencodeModels,
      defaultModel: snapOpencode?.defaultModel ?? OPENCODE_DEFAULT_MODELS[0] ?? null,
      detectedAt: now,
      note: opencodeHasSnap
        ? "模型目录来自本地探测快照，后台将自动增量刷新"
        : "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性",
    },
    {
      id: "agy",
      label: "Antigravity (agy)",
      subscription: "Google AI Pro / AGY",
      installed: Boolean(agyBin),
      executable: agyBin,
      models: agyModels,
      defaultModel:
        agyModels.find((m) => m.id === "gemini-4-argon")?.id ??
        agyModels.find((m) => m.id === "gemini-4-argon-medium")?.id ??
        agyModels[0]?.id ??
        null,
      detectedAt: now,
      note: agyHasSnap
        ? "模型目录来自本地探测快照，后台将自动增量刷新"
        : "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性",
    },
    {
      id: "omp",
      label: "oh-my-pi (omp)",
      subscription: "OMP Multi-Provider",
      installed: Boolean(ompBin),
      executable: ompBin,
      models: mergeModels(ompList, "detected", capIndex),
      defaultModel: ompDefault,
      detectedAt: now,
    },
  ];
}

export async function discoverHarnesses(deps: ProbeDependencies = {}): Promise<HarnessInfo[]> {
  const homeDir = deps.homeDir ?? os.homedir();
  const which = deps.which ?? defaultWhich;
  const runCmd = deps.runCmd ?? ((cmd, args, timeoutMs) => defaultRunCmd(cmd, args, timeoutMs, deps.signal));
  const hubDir = resolveSnapshotHubDir(deps);
  const prevSnapshot = readHarnessesSnapshot(hubDir);
  const now = Date.now();

  const codexBin = which("codex");
  const qoderBin = which("qodercn");
  const opencodeBin = which("opencode");
  const agyBin = which("agy");
  const ompBin = which("omp");

  const [qoderRes, opencodeRes, agyRes] = await Promise.all([
    qoderBin ? runCmd(qoderBin, ["--list-models"]) : Promise.resolve({ code: 1, stdout: "" }),
    opencodeBin ? runCmd(opencodeBin, ["models"]) : Promise.resolve({ code: 1, stdout: "" }),
    agyBin ? runCmd(agyBin, ["models"], 8000) : Promise.resolve({ code: 1, stdout: "" }),
  ]);

  const codexParsed = parseCodexModels(homeDir);
  const sqliteCatalog = readOmpSqliteCatalog(homeDir);
  const capIndex = sqliteCatalog.capabilityIndex;
  enrichCodexIndex(capIndex, codexParsed.models);

  const prevCodex = prevSnapshot.get("codex");
  const codexModels = codexParsed.fromCache
    ? mergeModels(codexParsed.models, "detected", capIndex, "openai-codex")
    : hasDetectedModels(prevCodex)
      ? prevCodex!.models
      : mergeModels(codexParsed.models, "builtin", capIndex, "openai-codex");

  const qoderIds =
    qoderRes.code === 0
      ? qoderRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && l.toUpperCase() !== "MODEL")
      : QODER_DEFAULT_MODELS;
  const qoderFromCli = qoderRes.code === 0 && qoderIds.length > 0;
  const prevQoder = prevSnapshot.get("qodercn");
  const qoderKeptSnapshot = !qoderFromCli && hasDetectedModels(prevQoder);
  const qoderModels = qoderFromCli
    ? mergeModels(qoderSpecsFromIds(qoderIds), "detected", capIndex, "qoder-cn")
    : qoderKeptSnapshot
      ? prevQoder!.models
      : mergeModels(qoderSpecsFromIds(QODER_DEFAULT_MODELS), "builtin", capIndex, "qoder-cn");

  const opencodeCliModels =
    opencodeRes.code === 0
      ? opencodeRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.includes("/") && !l.startsWith("ERROR"))
      : OPENCODE_DEFAULT_MODELS;
  const opencodeFromCli = opencodeRes.code === 0 && opencodeCliModels.length > 0;
  const prevOpencode = prevSnapshot.get("opencode");
  const opencodeKeptSnapshot = !opencodeFromCli && hasDetectedModels(prevOpencode);
  const opencodeModels = opencodeFromCli
    ? mergeModels(opencodeCliModels, "detected", capIndex)
    : opencodeKeptSnapshot
      ? prevOpencode!.models
      : mergeModels(OPENCODE_DEFAULT_MODELS, "builtin", capIndex);

  const agyCliParsed = agyRes.code === 0 ? parseAgyCliOutput(agyRes.stdout) : [];
  const agyFromCli = agyCliParsed.length > 0;
  const prevAgy = prevSnapshot.get("agy");
  const agyKeptSnapshot = !agyFromCli && hasDetectedModels(prevAgy);
  const agyNormalized = normalizeAgyModels(agyFromCli ? agyCliParsed : AGY_DEFAULT_MODELS);
  const agyModels = agyFromCli
    ? mergeModels(agyNormalized, "detected", capIndex, "google-antigravity")
    : agyKeptSnapshot
      ? prevAgy!.models
      : mergeModels(agyNormalized, "builtin", capIndex, "google-antigravity");

  const ompDefault = parseOmpDefaultModel(homeDir) ?? "openai-codex/gpt-6.2-sol";
  const ompCombined: RawModelSpec[] = [
    { id: ompDefault, provider: ompDefault.split("/")[0] || "omp", supportedEfforts: OMP_EFFORTS },
    ...sqliteCatalog.ompModels,
  ];

  const results: HarnessInfo[] = [
    {
      id: "codex",
      label: "Codex CLI",
      subscription: "ChatGPT Plus",
      installed: Boolean(codexBin),
      executable: codexBin,
      models: codexModels,
      defaultModel:
        codexParsed.defaultModel ??
        (codexParsed.fromCache ? codexParsed.models[0]?.id : prevCodex?.defaultModel ?? codexParsed.models[0]?.id) ??
        null,
      detectedAt: now,
    },
    {
      id: "qodercn",
      label: "QoderCN",
      subscription: "QoderCN 订阅",
      installed: Boolean(qoderBin),
      executable: qoderBin,
      models: qoderModels,
      defaultModel: qoderFromCli
        ? qoderIds.includes("Qwen4-Max")
          ? "Qwen4-Max"
          : (qoderIds[0] ?? null)
        : qoderKeptSnapshot
          ? (prevQoder!.defaultModel ?? "Qwen4-Max")
          : "Qwen4-Max",
      detectedAt: now,
      ...(qoderFromCli
        ? {}
        : {
            note: qoderKeptSnapshot
              ? "本次 CLI 枚举未成功，已保留上次探测快照"
              : "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性",
          }),
    },
    {
      id: "opencode",
      label: "OpenCode",
      subscription: "OpenCode Go / Free",
      installed: Boolean(opencodeBin),
      executable: opencodeBin,
      models: opencodeModels,
      defaultModel: opencodeFromCli
        ? (opencodeCliModels[0] ?? OPENCODE_DEFAULT_MODELS[0] ?? null)
        : opencodeKeptSnapshot
          ? (prevOpencode!.defaultModel ?? OPENCODE_DEFAULT_MODELS[0] ?? null)
          : (OPENCODE_DEFAULT_MODELS[0] ?? null),
      detectedAt: now,
      ...(opencodeFromCli
        ? {}
        : {
            note: opencodeKeptSnapshot
              ? "本次 CLI 枚举未成功，已保留上次探测快照"
              : "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性",
          }),
    },
    {
      id: "agy",
      label: "Antigravity (agy)",
      subscription: "Google AI Pro / AGY",
      installed: Boolean(agyBin),
      executable: agyBin,
      models: agyModels,
      defaultModel:
        agyModels.find((m) => m.id === "gemini-4-argon")?.id ??
        agyModels.find((m) => m.id === "gemini-4-argon-medium")?.id ??
        agyModels[0]?.id ??
        null,
      detectedAt: now,
      ...(agyFromCli
        ? {}
        : {
            note: agyKeptSnapshot
              ? "本次 CLI 枚举未成功，已保留上次探测快照"
              : "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性",
          }),
    },
    {
      id: "omp",
      label: "oh-my-pi (omp)",
      subscription: "OMP Multi-Provider",
      installed: Boolean(ompBin),
      executable: ompBin,
      models: mergeModels(ompCombined, "detected", capIndex),
      defaultModel: ompDefault,
      detectedAt: now,
    },
  ];

  if (!deps.signal?.aborted) {
    writeHarnessesSnapshot(hubDir, results);
  }
  return results;
}

export function isKnownHarnessId(id: string): id is HarnessId {
  return id === "codex" || id === "qodercn" || id === "opencode" || id === "agy" || id === "omp";
}
