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

// Bun 1.3.14 在同进程重复 Bun.build 且相关模块已被运行时加载时会抛出 EBADF/EISDIR，
// 因此非开发模式下同一 webDir 的初始构建结果在进程内共享；开发模式与显式 reload 仍每次重新构建。
const initialWebBundles = new Map<string, Promise<{ html: string; css: string; js: string } | null>>();

async function buildWebBundle(webDir: string): Promise<{ html: string; css: string; js: string } | null> {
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
    minify: false,
    define: {
      __WORKBENCH_BUILD_COMMIT__: JSON.stringify(buildCommit),
      __WORKBENCH_BUILD_TIME__: JSON.stringify(buildTime),
    },
  });
  if (!build.success || build.outputs.length === 0) {
    const msgs = build.logs.map((l) => l.message).join("; ");
    throw new Error(`构建前端 Web UI 失败: ${msgs}`);
  }
  const js = await build.outputs[0]!.text();
  return { html, css, js };
}

export async function createWebAssets(
  webDir: string,
  isDevWeb: boolean,
  broadcastUi: (event: Record<string, unknown>) => void,
) {
  let cachedWeb: { html: string; css: string; js: string } | null;
  if (isDevWeb) {
    cachedWeb = await buildWebBundle(webDir);
  } else {
    let initial = initialWebBundles.get(webDir);
    if (!initial) {
      initial = buildWebBundle(webDir).catch((err) => {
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
    const rebuilt = await buildWebBundle(webDir);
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
        cachedWeb = await buildWebBundle(webDir);
      }

      if (!cachedWeb) {
        return new Response(
          "<!doctype html><html><meta charset='utf-8'><title>Workbench</title><body><h1>Workbench Core Running</h1><p>Web UI assets not built yet.</p></body></html>",
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (url.pathname === "/styles.css") {
        return new Response(cachedWeb.css, {
          headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      if (url.pathname === "/app.js") {
        return new Response(cachedWeb.js, {
          headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      return new Response(cachedWeb.html, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    },
  };
}
