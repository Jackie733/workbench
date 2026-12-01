import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSourceRevision } from "../core/revision.ts";

// 只公开界面与浏览器图标实际使用的四个文件；精确路径映射到 brand 下的固定文件名。
const BRAND_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/favicon.svg": { file: "favicon.svg", contentType: "image/svg+xml" },
  "/favicon.ico": { file: "favicon.ico", contentType: "image/x-icon" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", contentType: "image/png" },
  "/brand/symbol-compact.svg": { file: "symbol-compact.svg", contentType: "image/svg+xml" },
};

type AssetRepresentation = {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
};

type WebAsset = {
  identity: AssetRepresentation;
  gzip: AssetRepresentation;
};

type WebBundle = { html: string; css: WebAsset; js: WebAsset };

export interface WebAssets {
  reloadWebBundle(opts?: { manual?: boolean; broadcast?: boolean }): Promise<{ reloaded: boolean }>;
  fetch(req: Request, url: URL): Promise<Response>;
}

function prepareWebAsset(text: string): WebAsset {
  const identity = new TextEncoder().encode(text);
  const gzip = Bun.gzipSync(identity);
  const representation = (body: Uint8Array<ArrayBuffer>): AssetRepresentation => ({
    body,
    etag: `"${createHash("sha256").update(body).digest("hex")}"`,
  });
  return { identity: representation(identity), gzip: representation(gzip) };
}

function selectEncoding(header: string | null): "identity" | "gzip" | null {
  if (!header) return "identity";
  const qualities = new Map<string, number>();
  for (const entry of header.split(",")) {
    const [encoding, ...params] = entry.trim().toLowerCase().split(";");
    let quality = 1;
    for (const param of params) {
      const [name, value] = param.trim().split("=");
      if (name?.trim() === "q") {
        const parsed = Number(value?.trim());
        quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    qualities.set(encoding!.trim(), quality);
  }
  const wildcard = qualities.get("*");
  const gzip = qualities.get("gzip") ?? wildcard ?? 0;
  const identity = qualities.get("identity") ?? (wildcard === 0 ? 0 : 1);
  if (gzip > 0 && gzip >= identity) return "gzip";
  return identity > 0 ? "identity" : null;
}

function serveWebAsset(req: Request, asset: WebAsset, contentType: string): Response {
  const encoding = selectEncoding(req.headers.get("Accept-Encoding"));
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    Vary: "Accept-Encoding",
  });
  if (!encoding) return new Response(null, { status: 406, headers });
  const representation = asset[encoding];
  headers.set("ETag", representation.etag);
  if (encoding === "gzip") headers.set("Content-Encoding", "gzip");
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD") {
    const matches = req.headers.get("If-None-Match")?.split(",").some((value) => {
      const tag = value.trim();
      return tag === "*" || tag.replace(/^W\//, "") === representation.etag;
    });
    if (matches) return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(representation.body.byteLength));
  return new Response(method === "HEAD" ? null : representation.body, { headers });
}

// Bun 1.3.14 在同进程重复 Bun.build 且相关模块已被运行时加载时会抛出 EBADF/EISDIR，
// 因此非开发模式下同一 webDir 的初始构建结果在进程内共享；开发模式与显式 reload 仍每次重新构建。
const initialWebBundles = new Map<string, Promise<WebBundle | null>>();

async function buildWebBundle(webDir: string, isDevWeb: boolean): Promise<WebBundle | null> {
  const htmlPath = path.join(webDir, "index.html");
  const cssPath = path.join(webDir, "styles.css");
  const entryTsx = path.join(webDir, "app.tsx");
  const entryTs = fs.existsSync(entryTsx) ? entryTsx : path.join(webDir, "app.ts");
  if (!fs.existsSync(htmlPath) || !fs.existsSync(entryTs)) return null;

  const html = fs.readFileSync(htmlPath, "utf8");
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes('@import "tailwindcss"') || css.includes("@import 'tailwindcss'")) {
    const { compile } = await import("@tailwindcss/node");
    const { Scanner } = await import("@tailwindcss/oxide");
    const scanner = new Scanner({ sources: [{ base: webDir, pattern: "**/*", negated: false }] });
    const candidates = scanner.scan();
    const compiler = await compile(css, { base: webDir, onDependency() {} });
    css = compiler.build(candidates);
  }
  const buildCommit = readSourceRevision()?.slice(0, 12) ?? "";
  const buildTime = new Date().toISOString();
  const build = await Bun.build({
    entrypoints: [entryTs],
    target: "browser",
    format: "esm",
    minify: !isDevWeb,
    define: {
      "process.env.NODE_ENV": JSON.stringify(isDevWeb ? "development" : "production"),
      __WORKBENCH_BUILD_COMMIT__: JSON.stringify(buildCommit),
      __WORKBENCH_BUILD_TIME__: JSON.stringify(buildTime),
    },
  });
  if (!build.success || build.outputs.length === 0) {
    const msgs = build.logs.map((l) => l.message).join("; ");
    throw new Error(`构建前端 Web UI 失败: ${msgs}`);
  }
  const js = await build.outputs[0]!.text();
  return { html, css: prepareWebAsset(css), js: prepareWebAsset(js) };
}

export async function createWebAssets(
  webDir: string,
  isDevWeb: boolean,
  broadcastUi: (event: Record<string, unknown>) => void,
): Promise<WebAssets> {
  let cachedWeb: WebBundle | null;
  if (isDevWeb) {
    cachedWeb = await buildWebBundle(webDir, isDevWeb);
  } else {
    let initial = initialWebBundles.get(webDir);
    if (!initial) {
      initial = buildWebBundle(webDir, isDevWeb).catch((err) => {
        initialWebBundles.delete(webDir);
        throw err;
      });
      initialWebBundles.set(webDir, initial);
    }
    cachedWeb = await initial;
  }

  const reloadWebBundle = async (opts?: {
    manual?: boolean;
    broadcast?: boolean;
  }): Promise<{ reloaded: boolean }> => {
    const rebuilt = await buildWebBundle(webDir, isDevWeb);
    if (!rebuilt) return { reloaded: false };
    cachedWeb = rebuilt;
    if (!isDevWeb) initialWebBundles.set(webDir, Promise.resolve(rebuilt));
    if (opts?.broadcast !== false) {
      broadcastUi({ type: "workbench.reload_ui", manual: opts?.manual === true, at: Date.now() });
    }
    return { reloaded: true };
  };

  return {
    reloadWebBundle,
    async fetch(req: Request, url: URL): Promise<Response> {
      const brandAsset = BRAND_ASSETS[url.pathname];
      if (brandAsset) {
        const method = req.method.toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
          });
        }
        let body: ArrayBuffer;
        try {
          const file = fs.readFileSync(path.join(webDir, "brand", brandAsset.file));
          body = new ArrayBuffer(file.byteLength);
          new Uint8Array(body).set(file);
        } catch {
          return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        return new Response(method === "HEAD" ? null : body, {
          headers: {
            "Content-Type": brandAsset.contentType,
            "Content-Length": String(body.byteLength),
            "Cache-Control": "no-store",
          },
        });
      }

      if (isDevWeb) {
        cachedWeb = await buildWebBundle(webDir, isDevWeb);
      }

      if (!cachedWeb) {
        const html = "<!doctype html><html><meta charset='utf-8'><title>Workbench</title><body><h1>Workbench Core Running</h1><p>Web UI assets not built yet.</p></body></html>";
        return new Response(req.method === "HEAD" ? null : html, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }

      if (url.pathname === "/styles.css") {
        return serveWebAsset(req, cachedWeb.css, "text/css; charset=utf-8");
      }
      if (url.pathname === "/app.js") {
        return serveWebAsset(req, cachedWeb.js, "application/javascript; charset=utf-8");
      }
      return new Response(req.method === "HEAD" ? null : cachedWeb.html, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    },
  };
}
