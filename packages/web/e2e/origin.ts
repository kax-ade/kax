/**
 * The origin the sign-in pages are served from in the e2e suite: the built bundle, plus the
 * Caddyfile's path split.
 *
 * # Why a proxy rather than two servers and a CORS header
 *
 * `packages/web` makes **same-origin** requests -- `fetch("/auth/register")`, relative on purpose --
 * because in every real deployment the bundle and `cadre-api` share an origin behind caddy
 * (`deploy/caddy/Caddyfile`). A test setup that changed that would be testing a different program:
 * the pages have no base URL to configure, and adding one for the test's convenience would be
 * adding production surface for a test.
 *
 * So this reproduces the split, and the split is taken from the Caddyfile rather than invented --
 * `@api path /version /auth/* ...` there, `/auth/` here, and everything else static. Only the
 * `/auth/*` half is needed by these pages; the rest of that matcher belongs to the desktop client.
 *
 * # Plain `node:http`, not `vite preview`
 *
 * `vite preview` can proxy, but only through the config file, and the target differs per test
 * group (each group boots its own `cadre-api` with its own settings on a port picked at run time).
 * A static server and a path-prefix proxy are a few dozen lines, need no dependency, and serve the
 * *built* bundle -- which is what a gateway serves, rather than vite's dev transform of the source.
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** Paths `cadre-api` owns, by the Caddyfile's `/auth/*` entry. */
function isApiPath(pathname: string): boolean {
  return pathname === "/auth" || pathname.startsWith("/auth/");
}

function serveStatic(root: string, pathname: string, response: ServerResponse): void {
  // The SPA's own routes are not files: `/login` is `index.html` plus a `pushState` path, exactly as
  // the gateway serves them. Anything that exists as a file is served; otherwise index.html.
  const candidate = resolve(root, `.${normalize(decodeURIComponent(pathname))}`);
  // `relative` rather than a `startsWith(root + "/")`, which is always false on Windows where
  // `resolve` returns backslashes -- every asset would fall back to index.html as text/html and the
  // module script would be refused.
  const fromRoot = relative(resolve(root), candidate);
  const inside = !fromRoot.startsWith("..") && !isAbsolute(fromRoot);
  const file = inside && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(root, "index.html");
  response.writeHead(200, {
    "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-store",
  });
  createReadStream(file).pipe(response);
}

export type WebOrigin = {
  origin: string;
  /** Where `/auth/*` is forwarded. Set after the origin is up, because `cadre-api`'s own
   *  configuration (`WEB_BASE_URL`) needs this origin before it can start. */
  setApiPort(port: number): void;
  stop(): Promise<void>;
};

export async function startWebOrigin(options: {
  /** The built bundle to serve (`packages/web/dist`). */
  root: string;
}): Promise<WebOrigin> {
  let apiPort = 0;
  const server: Server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const url = incoming.url ?? "/";
    const pathname = url.split("?")[0] ?? "/";
    if (!isApiPath(pathname)) {
      serveStatic(options.root, pathname, response);
      return;
    }
    // Forwarded upstream with the original path and headers, `host` left as the client sent it so
    // the API sees a same-origin request -- `TRUST_PROXY` is off in this deployment, so
    // `X-Forwarded-For` is ignored deliberately and the rate limiter buckets by loopback address.
    const upstream = httpRequest(
      { host: "127.0.0.1", port: apiPort, path: url, method: incoming.method, headers: incoming.headers },
      (proxied) => {
        response.writeHead(proxied.statusCode ?? 502, proxied.headers);
        proxied.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "bad gateway (cadre-api is not listening)" }));
    });
    incoming.pipe(upstream);
  });

  // Port 0 and read back, not a port probed beforehand: probing, closing and binding later leaves a
  // window in which another process on a busy runner can take it.
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    setApiPort: (value: number) => {
      apiPort = value;
    },
    stop: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}
