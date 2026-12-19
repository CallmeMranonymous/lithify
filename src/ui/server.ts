import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionCostEntry } from "../report/report.ts";
import { buildReplayData } from "./events.ts";
import type { ReplayData, TimelineEvent } from "./events.ts";

export interface UiServerOptions {
  repoRoot: string;
  mode: "replay" | "live";
  port?: number;
  host?: string;
  /** Initial replay speed multiplier (default 1). */
  speed?: number;
  /** Include source code in /api/replay (local replay only; default true). */
  includeCode?: boolean;
  /** Serve a previously saved replay JSON file instead of reading logs. */
  replayFile?: string;
  sessionCosts?: SessionCostEntry[];
  /** Open the default browser when the server starts. */
  openBrowser?: boolean;
}

export interface UiServer {
  url: string;
  port: number;
  close(): Promise<void>;
  /** Push a live pipeline event to every connected SSE client. */
  broadcast(event: Omit<TimelineEvent, "seq" | "t" | "dur">): void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** Locate the UI assets directory (works from src/ and from dist/). */
export function assetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "assets"),
    path.join(here, "..", "ui", "assets"),
    path.join(here, "..", "..", "src", "ui", "assets"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return candidates[0]!;
}

export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const assets = assetsDir();
  const host = options.host ?? "127.0.0.1";
  const includeCode = options.includeCode ?? true;
  let liveSeq = 0;
  const clients = new Set<http.ServerResponse>();
  let cachedReplay: ReplayData | undefined;

  const replayData = (): ReplayData => {
    if (options.mode === "replay" && cachedReplay !== undefined) return cachedReplay;
    const data =
      options.replayFile !== undefined
        ? (JSON.parse(fs.readFileSync(options.replayFile, "utf8")) as ReplayData)
        : buildReplayData(options.repoRoot, {
            includeCode,
            ...(options.sessionCosts !== undefined ? { sessionCosts: options.sessionCosts } : {}),
          });
    if (options.mode === "replay") cachedReplay = data;
    return data;
  };

  // Replay mode must fail fast on a directory with no finished run.
  if (options.mode === "replay") replayData();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const pathname = decodeURIComponent(url.pathname);
    if (pathname === "/api/replay") {
      try {
        const data = replayData();
        res.writeHead(200, { "content-type": MIME[".json"]!, "cache-control": "no-store" });
        res.end(JSON.stringify(data));
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (pathname === "/api/meta") {
      res.writeHead(200, { "content-type": MIME[".json"]!, "cache-control": "no-store" });
      res.end(
        JSON.stringify({
          mode: options.mode,
          speed: options.speed ?? 1,
          public: !includeCode,
        }),
      );
      return;
    }
    if (pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ mode: options.mode })}\n\n`);
      clients.add(res);
      req.on("close", () => {
        clients.delete(res);
      });
      return;
    }
    // Static assets.
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const fileAbs = path.resolve(assets, rel);
    if (!fileAbs.startsWith(path.resolve(assets) + path.sep) && fileAbs !== path.resolve(assets)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    if (!fs.existsSync(fileAbs) || !fs.statSync(fileAbs).isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const ext = path.extname(fileAbs).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    fs.createReadStream(fileAbs).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 0);
  const url = `http://localhost:${port}/`;

  const close = (): Promise<void> => {
    for (const client of clients) client.end();
    clients.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  };

  const broadcast: UiServer["broadcast"] = (event) => {
    const seq = liveSeq++;
    const payload = JSON.stringify({ ...event, seq, t: seq * 400, dur: 400 });
    for (const client of clients) client.write(`data: ${payload}\n\n`);
  };

  if (options.openBrowser === true) openBrowser(url);
  return { url, port, close, broadcast };
}

/** Best-effort: open a URL in the user's default browser. Never throws. */
export function openBrowser(url: string): void {
  try {
    const platform = process.platform;
    if (platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Opening a browser is a convenience; never fail the server because of it.
  }
}

/** Write a static, public (redacted) replay site into `outDir`. */
export function buildStaticSite(options: {
  repoRoot: string;
  outDir: string;
  sessionCosts?: SessionCostEntry[];
}): { outDir: string; files: string[]; data: ReplayData } {
  const data = buildReplayData(options.repoRoot, {
    includeCode: false,
    ...(options.sessionCosts !== undefined ? { sessionCosts: options.sessionCosts } : {}),
  });
  const assets = assetsDir();
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  const copy = (rel: string): void => {
    const from = path.join(assets, rel);
    if (!fs.existsSync(from)) return;
    const to = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    written.push(to);
  };
  copy("app.js");
  copy("style.css");
  copy("fonts.css");
  copy(path.join("vendor", "d3.min.js"));
  for (const font of fs.readdirSync(path.join(assets, "fonts"))) copy(path.join("fonts", font));
  // index.html with the embedded replay data script (works offline / file://).
  const html = fs
    .readFileSync(path.join(assets, "index.html"), "utf8")
    .replace(
      '<script src="./app.js"></script>',
      '<script src="./replay.js"></script>\n<script src="./app.js"></script>',
    );
  fs.writeFileSync(path.join(outDir, "index.html"), html, "utf8");
  written.push(path.join(outDir, "index.html"));
  fs.writeFileSync(
    path.join(outDir, "replay.js"),
    `window.__LITHIFY_REPLAY__ = ${JSON.stringify(data)};\n`,
    "utf8",
  );
  written.push(path.join(outDir, "replay.js"));
  return { outDir, files: written, data };
}
