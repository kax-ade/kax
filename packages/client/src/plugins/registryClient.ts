/**
 * The plugin registry's four reads, as the Store sees them.
 *
 * # Why this is a client and not four `fetch` calls
 *
 * The registry is the first thing this app talks to that is **neither the daemon nor the relay**: a
 * public HTTP service, reached at a URL the user typed into Settings, answering documents nothing in
 * this process produced. Three consequences shape everything below.
 *
 *  1. **Every response is parsed through the protocol's zod types.** Not as a nicety — the Store
 *     renders `entries.map(...)`, shows a `sha256` in a confirmation dialog and hands a version to
 *     the daemon to install. An unvalidated shape reaching any of those is the bug this file exists
 *     to prevent, and "the registry we deployed sends the right thing" is not a property the client
 *     can rely on when the URL is a setting.
 *  2. **Nothing throws.** A registry that is down, refusing, or answering junk is a *state the Store
 *     draws* — one quiet line saying it could not be reached, with the Installed list still working
 *     beside it. A thrown error inside a render or an effect takes the page down instead, which is a
 *     strictly worse outcome than showing no catalog. So every read answers a
 *     {@link RegistryResult}, and the three {@link RegistryError} kinds are what the UI branches on:
 *     `offline` (never got an answer), `refused` (it answered, and said no) and `malformed` (it
 *     answered something this build cannot read).
 *  3. **A URL from a response is never used as a URL.** Every address the registry sends is
 *     root-relative by contract ({@link PluginRegistryPath}), joined onto the configured base here.
 *     A registry that sent `//evil.example/x` would otherwise be choosing the origin an icon loads
 *     from, and `new URL(path, base)` would obey it. The zod type refuses that at the parse and
 *     {@link RegistryClient.resolveUrl} refuses it again at the join.
 *
 * # What it deliberately does not do
 *
 * No caching, no retry, no request coalescing. The registry sets `Cache-Control` on every read
 * (sixty seconds for a search, five minutes for a version document), so the browser's cache is
 * already the right one and a second one here would only be a second thing to invalidate. Retries
 * belong to the caller that knows whether a person is waiting.
 */

import {
  PLUGIN_REGISTRY_ROUTE_PREFIX,
  PluginCatalogDetail,
  type PluginCatalogDetailMsg,
  PluginCatalogPage,
  type PluginCatalogPageMsg,
  PluginCatalogVersion,
  type PluginCatalogVersionMsg,
  PluginRegistryPath,
  PluginRegistryRefusal,
} from "@cadre/protocol";
import type { z } from "zod";

/**
 * Why a read produced nothing.
 *
 * Three kinds rather than a status code, because the Store's three answers are different sentences:
 * "the registry could not be reached", "the registry refused" and "the registry answered something
 * this version does not understand". `status` is present only for `refused` — the others never got
 * one — and `message` always carries the reason, because an error that lost why it happened turns
 * a misconfigured URL and an outage into the same screen.
 */
export interface RegistryError {
  kind: "offline" | "refused" | "malformed";
  status?: number;
  message: string;
}

export type RegistryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RegistryError };

export interface RegistrySearchQuery {
  /** Free text, matched against a package's name and description. */
  q?: string;
  /** An opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
  limit?: number;
}

export interface RegistryClientOptions {
  /** Injected so tests need no network. Defaults to the ambient `fetch`. */
  fetch?: typeof fetch;
  /** How long to wait for an answer. */
  timeoutMs?: number;
  /** The largest response body that will be read. */
  maxBytes?: number;
}

export interface RegistryClient {
  /** The normalised base every URL is built on: no trailing slash, `http(s)` or nothing. */
  readonly baseUrl: string | undefined;
  searchCatalog(
    query?: RegistrySearchQuery,
    signal?: AbortSignal,
  ): Promise<RegistryResult<PluginCatalogPageMsg>>;
  readCatalogEntry(
    pluginId: string,
    signal?: AbortSignal,
  ): Promise<RegistryResult<PluginCatalogDetailMsg>>;
  readCatalogVersion(
    pluginId: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<RegistryResult<PluginCatalogVersionMsg>>;
  /** `GET /plugins/{id}/icon`, absolute. `undefined` when the base is unusable. */
  catalogIconUrl(pluginId: string): string | undefined;
  /**
   * The bytes behind that route, typed, so a caller can mint a `blob:` URL for them.
   *
   * **Bytes rather than the URL**, and this is not a preference: the shipped CSP is
   * `img-src 'self' data: blob:` (`src-tauri/tauri.conf.json`), so a registry origin in an `<img
   * src>` is blocked — and widening `img-src` to admit it would re-open the remote-image hole
   * `Markdown.tsx` depends on that directive to close, for every agent-authored document in the
   * product. `connect-src` already admits `https:`, so fetching and minting a `blob:` is the path
   * that needs no policy change, and it is the same shape `pluginIcon.tsx` already uses for a
   * package file streamed off a machine.
   */
  readCatalogIcon(pluginId: string, signal?: AbortSignal): Promise<RegistryResult<Blob>>;
  /**
   * Join a root-relative URL a response carried onto the base. `undefined` for anything that is not
   * root-relative, which is the second fence around the one field a remote service gets to choose.
   */
  resolveUrl(path: string): string | undefined;
}

/**
 * Ten seconds, which is the line between "slow" and "never" rather than a latency budget.
 *
 * Shorter than the relay's fifteen on purpose: a relay request is the app failing to work at all,
 * while a catalog is a panel beside a list that already loaded, so waiting is worth less here.
 */
export const REGISTRY_TIMEOUT_MS = 10_000;

/**
 * Four mebibytes, against a catalog page that is kilobytes.
 *
 * The cap is not about the honest deployment. Without one, a service answering an endless (or
 * endlessly compressed) body holds the tab's memory until the tab dies. The deadline bounds *time*
 * and this bounds *bytes*, and the two failures are different: a body arriving fast enough to
 * exhaust memory inside ten seconds never trips the deadline, and a body that has stopped arriving
 * never trips this. Both are needed.
 */
export const REGISTRY_MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The base, or `undefined` when it is not one this client can address.
 *
 * `http(s)` only, no query and no fragment — a base carrying either would put them in the middle of
 * every path built on it — and trailing slashes stripped, which is the whole of the `//registry`
 * defence: the prefix begins with exactly one `/`, so a base that ends with none can never produce
 * two. Two would be read as a protocol-relative host and send the catalog request to a machine
 * named `registry`.
 */
function normalizeBase(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.includes("?") || trimmed.includes("#")) return undefined;
  if (!/^https?:\/\/[^/\\?#\s]+/i.test(trimmed)) return undefined;
  return trimmed;
}

/** The `{"error": "..."}` a refusal carries, when it carried one. */
function refusalDetail(body: string): string {
  try {
    const parsed = PluginRegistryRefusal.safeParse(JSON.parse(body));
    if (parsed.success) return parsed.data.error.slice(0, 200);
  } catch {
    // Not JSON. Every service behind this origin answers JSON, so a body that is not one came from
    // a proxy in between — an HTML gateway error, most often, which is worth showing truncated
    // rather than replacing with a sentence that pretends to know more.
  }
  return body.trim().slice(0, 200);
}

/** Each zod issue as `path: message`, so a malformed body names the field that was wrong. */
function schemaDetail(error: z.ZodError): string {
  return error.issues
    .slice(0, 4)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

/**
 * Read a response body, refusing to buffer more than `limit` bytes.
 *
 * Streamed when the environment gives a body stream, which is every browser and every recent Node.
 *
 * The `text()` fallback is for a test double or a runtime with no stream, and it is **weaker in a
 * way worth naming**: `text()` has already buffered the whole body by the time its length is
 * checked, so there the cap reports the problem rather than preventing it. That is the most a
 * fallback can do without a reader — and the deadline still bounds it, which is the other half of
 * why an endless body cannot run forever.
 */
async function readCapped(response: Response, limit: number): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) return undefined;

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    return text.length > limit ? undefined : text;
  }

  const bytes = await readStreamCapped(body, limit);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

/**
 * The same rule for a body that is not text: bytes, capped as they arrive.
 *
 * Separate from {@link readCapped} only because an icon must not be decoded as UTF-8. It shares the
 * `Content-Length` pre-check and the same `text()`-shaped fallback caveat: with no body stream the
 * bytes are already buffered by the time their length is known, so there the cap reports the problem
 * rather than preventing it, and the deadline is what bounds it.
 */
async function readCappedBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) return undefined;

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength > limit ? undefined : buffer;
  }
  return readStreamCapped(body, limit);
}

/**
 * Drain a body stream, refusing to buffer more than `limit` bytes and cancelling when it exceeds.
 *
 * `Uint8Array<ArrayBuffer>` rather than the default `Uint8Array`: the array is allocated here, so its
 * buffer is an `ArrayBuffer` and never a `SharedArrayBuffer` — which the wider default type admits
 * and `BlobPart` refuses.
 */
async function readStreamCapped(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return joined;
}

export function createRegistryClient(
  baseUrl: string,
  options: RegistryClientOptions = {},
): RegistryClient {
  const base = normalizeBase(baseUrl);
  const timeoutMs = options.timeoutMs ?? REGISTRY_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? REGISTRY_MAX_BODY_BYTES;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const routeUrl = (path: string): string | undefined =>
    base === undefined ? undefined : `${base}${PLUGIN_REGISTRY_ROUTE_PREFIX}${path}`;

  async function read<T>(
    path: string,
    schema: z.ZodType<T>,
    callerSignal: AbortSignal | undefined,
  ): Promise<RegistryResult<T>> {
    const url = routeUrl(path);
    if (url === undefined) {
      // Never a request: a base this client cannot address is a setting to fix, not a host to try.
      return {
        ok: false,
        error: {
          kind: "offline",
          message: `\`${baseUrl}\` is not an http(s) registry URL`,
        },
      };
    }
    if (typeof fetchImpl !== "function") {
      return { ok: false, error: { kind: "offline", message: "this build has no fetch" } };
    }

    const controller = new AbortController();
    /*
      Which abort happened, decided at the point of abort rather than read afterwards.

      The two can arrive in either order — a user navigating away during a slow read, a deadline
      firing on a request the user then cancels — and two booleans consulted after the fact let
      whichever is checked first silently win. The distinction is not cosmetic: reporting a
      cancellation the app itself asked for as "the registry could not be reached" puts an outage on
      screen every time the Store closes mid-fetch.
    */
    let cause: "caller" | "deadline" | undefined;
    const onCallerAbort = () => {
      if (cause === undefined) cause = "caller";
      controller.abort();
    };
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      if (cause !== undefined) return;
      cause = "deadline";
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: "application/json" },
        // The catalog is public; sending the user's relay cookies to whatever host the Registry URL
        // names would hand a third party an authenticated request.
        credentials: "omit",
        // Followed, because a deployment reached over `http://` answers a permanent redirect to
        // `https://` and refusing that would read as "the registry is down" to whoever typed the
        // shorter URL. Where it lands is checked below instead.
        redirect: "follow",
      });

      /*
        Everything this client parsed came from the host the user configured.

        Following redirects means the answer can come from somewhere else, and the catalog is
        *self-describing*: an origin that returns a well-formed `PluginCatalogPage` is indistinguish-
        able from the registry once the document is in hand, and its rows carry the ids and digests
        the Store then offers to install. So the final URL's **host** is compared, rather than its
        whole origin: an `http` → `https` upgrade keeps the host and is exactly the redirect worth
        following, while a hop to another name is the one worth refusing.

        An empty `response.url` is a synthesised response (a test double, a `new Response(...)`) and
        carries no claim either way; there is nothing to compare, so it passes.
      */
      const landed = differentHost(response.url, base);
      if (landed !== undefined) {
        return {
          ok: false,
          error: {
            kind: "refused",
            status: response.status,
            message: `the registry redirected to ${landed}, which is not the registry that was configured`,
          },
        };
      }

      /*
        The deadline covers the **whole** request, body included, and is disarmed in the `finally`
        below rather than as soon as the headers land.

        `relay/timeout.ts` disarms at the headers and is right to: it also wraps
        `GET /archives/{id}/contents`, which streams an archive for longer than any sensible
        deadline. Nothing here does. Every one of these four reads is a JSON document of kilobytes
        under a 4 MiB cap, so a body that has stopped arriving is a failure and not a slow download —
        and `maxBytes` alone cannot end it, because a stalled stream sends no bytes at all. A
        headers-only deadline would hang the read forever, which is the state the deadline exists to
        prevent.
      */
      const body = await readCapped(response, maxBytes);
      if (body === undefined) {
        // A refusal that was also too large is still a refusal: the status is the thing the caller
        // can act on, and reporting "too large" would hide a 502 behind a complaint about its
        // gateway's HTML.
        if (!response.ok) {
          return {
            ok: false,
            error: {
              kind: "refused",
              status: response.status,
              message: `the registry answered ${response.status} with a body too large to read`,
            },
          };
        }
        return {
          ok: false,
          error: {
            kind: "malformed",
            status: response.status,
            message: `the registry's answer was too large (over ${maxBytes} bytes)`,
          },
        };
      }

      if (!response.ok) {
        const detail = refusalDetail(body);
        return {
          ok: false,
          error: {
            kind: "refused",
            status: response.status,
            message:
              detail === "" ? `the registry answered ${response.status}` : `${response.status}: ${detail}`,
          },
        };
      }

      let document: unknown;
      try {
        document = JSON.parse(body);
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "malformed",
            status: response.status,
            message: `the registry's answer was not JSON: ${messageOf(error)}`,
          },
        };
      }

      const parsed = schema.safeParse(document);
      if (!parsed.success) {
        return {
          ok: false,
          error: {
            kind: "malformed",
            status: response.status,
            message: schemaDetail(parsed.error),
          },
        };
      }
      return { ok: true, value: parsed.data };
    } catch (error) {
      return { ok: false, error: { kind: "offline", message: abortMessage(cause, error, timeoutMs) } };
    } finally {
      clearTimeout(timer);
      // The listener outlives the fetch on purpose — it is what lets a caller cancel a body that has
      // only just started arriving — but not the read, or it would hold a reference to this request
      // for as long as the caller's own signal lives.
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  return {
    baseUrl: base,

    searchCatalog(query = {}, signal) {
      const params = new URLSearchParams();
      if (query.q !== undefined && query.q !== "") params.set("q", query.q);
      if (query.cursor !== undefined && query.cursor !== "") params.set("cursor", query.cursor);
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      const search = params.toString();
      return read(`/plugins${search === "" ? "" : `?${search}`}`, PluginCatalogPage, signal);
    },

    readCatalogEntry(pluginId, signal) {
      return read(`/plugins/${encodeURIComponent(pluginId)}`, PluginCatalogDetail, signal);
    },

    readCatalogVersion(pluginId, version, signal) {
      return read(
        `/plugins/${encodeURIComponent(pluginId)}/versions/${encodeURIComponent(version)}`,
        PluginCatalogVersion,
        signal,
      );
    },

    catalogIconUrl(pluginId) {
      return routeUrl(`/plugins/${encodeURIComponent(pluginId)}/icon`);
    },

    async readCatalogIcon(pluginId, callerSignal) {
      const url = routeUrl(`/plugins/${encodeURIComponent(pluginId)}/icon`);
      if (url === undefined) {
        return { ok: false, error: { kind: "offline", message: `\`${baseUrl}\` is not an http(s) registry URL` } };
      }
      if (typeof fetchImpl !== "function") {
        return { ok: false, error: { kind: "offline", message: "this build has no fetch" } };
      }
      const controller = new AbortController();
      let cause: "caller" | "deadline" | undefined;
      const onCallerAbort = () => {
        if (cause === undefined) cause = "caller";
        controller.abort();
      };
      if (callerSignal?.aborted) onCallerAbort();
      else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      const timer = setTimeout(() => {
        if (cause !== undefined) return;
        cause = "deadline";
        controller.abort();
      }, timeoutMs);
      try {
        /*
          The **one** read here that leaves the configured host on purpose. This route answers a
          `302` to a presigned object-store URL, so the landed host is the bucket's and comparing it
          against the base would refuse every real deployment. What replaces that check is what the
          bytes are allowed to become: nothing is parsed, nothing is executed, and the only two
          content types admitted below are the two `PluginAssetPath` already admits — so the worst a
          redirect can do is put a picture of its choosing on a row that names a plugin.
        */
        const response = await fetchImpl(url, {
          signal: controller.signal,
          headers: { accept: "image/png, image/svg+xml" },
          credentials: "omit",
          redirect: "follow",
        });
        if (!response.ok) {
          return {
            ok: false,
            error: { kind: "refused", status: response.status, message: `the registry answered ${response.status}` },
          };
        }
        /*
          The type is checked **before** the body is read, from an allowlist, rather than after.

          Two things ride on that. A `blob:` URL carries its type into the `<img>`, and
          `image/svg+xml` and `image/png` are exactly the two a package may ship
          (`PluginAssetPath`), so anything else is bytes a picture element has no business
          rendering. And doing it first means a service answering `text/html` costs no download at
          all. The type is never *guessed* from the bytes: deciding for a remote service what its
          content is would be the client inventing a claim nobody made.
        */
        const type = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (type !== "image/png" && type !== "image/svg+xml") {
          return {
            ok: false,
            error: { kind: "malformed", status: response.status, message: `the registry answered ${type || "no"} content type for an icon` },
          };
        }
        /*
          Read through a capped reader rather than through `response.blob()`.

          `blob()` buffers the whole body and *then* its size can be looked at, so a chunked
          response — or one with an untruthful `Content-Length` — allocates however much it likes
          before anything refuses it. The cap has to be applied while the bytes are arriving to be a
          cap at all. Raised by an independent review.
        */
        const bytes = await readCappedBytes(response, maxBytes);
        if (bytes === undefined) {
          return { ok: false, error: { kind: "malformed", status: response.status, message: "that icon is too large" } };
        }
        return { ok: true, value: new Blob([bytes], { type }) };
      } catch (error) {
        return { ok: false, error: { kind: "offline", message: abortMessage(cause, error, timeoutMs) } };
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    },

    resolveUrl(path) {
      if (base === undefined) return undefined;
      // The same grammar the parse already applied, applied again where the value becomes an
      // address. Cheap, and it is the only line between a compromised registry and an `<img>`
      // pointing at another origin.
      if (!PluginRegistryPath.safeParse(path).success) return undefined;
      /*
        And the one rule that grammar cannot state, because stating it needs a lookahead the emitted
        artifact must not contain: no dot segments. The registry builds every URL out of a plugin id,
        a version and a platform, none of which can spell `.` or `..`, so one arriving here did not
        come from the routes this client knows — and a browser resolves it away before the request,
        which means the address a user is shown is not the address that is fetched.
      */
      const [pathname = ""] = path.split(/[?#]/, 1);
      if (pathname.split("/").some((segment) => segment === "." || segment === "..")) {
        return undefined;
      }
      return `${base}${path}`;
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The host a response actually came from, when it is not the configured one; `undefined` when there
 * is nothing to object to.
 *
 * Unparseable on either side is treated as "nothing to compare" rather than as a refusal: `base` was
 * already held to `^https?://` when the client was made, and a `response.url` no URL parser accepts
 * is a runtime quirk rather than a redirect. Guessing wrong in the other direction would refuse a
 * working registry.
 */
function differentHost(responseUrl: string, base: string | undefined): string | undefined {
  if (responseUrl === "" || base === undefined) return undefined;
  try {
    const landed = new URL(responseUrl);
    if (landed.host === new URL(base).host) return undefined;
    return landed.host;
  } catch {
    return undefined;
  }
}

/**
 * What stopped a request, said in the caller's terms.
 *
 * `cause` rather than "has the deadline passed by now": a rejection can arrive long after the abort
 * that caused it, trivially so with an injected `fetch`.
 */
function abortMessage(
  cause: "caller" | "deadline" | undefined,
  error: unknown,
  timeoutMs: number,
): string {
  if (cause === "deadline") return `no answer from the registry after ${timeoutMs}ms`;
  if (cause === "caller") return "the request was cancelled";
  return messageOf(error);
}
