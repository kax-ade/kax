/**
 * Serve the **built** client over HTTP, for the specs that boot `src/main.tsx`.
 *
 * Shared rather than copied because two specs now load the shipping entry (`app-boot.spec.ts` and
 * `terminal-entry.spec.ts`) and the only interesting thing in here is the traversal guard - a check
 * that is worth exactly one implementation.
 *
 * The production bundle rather than the dev server, because that is what ships and has already been
 * observed to differ (the TextMate worker behaves differently under it).
 */
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const DIST = resolve(fileURLToPath(new URL("../dist", import.meta.url)));

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface DistServer {
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  readonly origin: string;
  close(): Promise<void>;
}

export async function startDistServer(): Promise<DistServer> {
  const server: Server = createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0]!;
    const rel = url === "/" ? "index.html" : decodeURIComponent(url).replace(/^\//, "");
    const file = normalize(join(DIST, rel));
    // Refuse anything that escapes the build directory.
    if (!file.startsWith(DIST) || !existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      // The production plugin asset server and Vite preview both send this: an iframe sandboxed
      // without allow-same-origin has the opaque `null` origin, and its ES modules are CORS-mode.
      "Access-Control-Allow-Origin": "*",
    });
    res.end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
