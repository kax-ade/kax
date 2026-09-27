import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createRegistryClient, type RegistryError } from "./registryClient.js";

/**
 * The registry client, against a stubbed `fetch`.
 *
 * The response bodies are the **golden fixture's**, not hand-written objects:
 * `packages/protocol/fixtures/registry-catalog.json` is what the Go service is held to, so a test
 * that invented its own page would prove the client parses documents nothing sends.
 */
/*
  `fileURLToPath` + `resolve` rather than `new URL(literal, import.meta.url)`, which is the obvious
  spelling and is rewritten by vite: it treats that exact pattern as an *asset* reference and hands
  back `http://localhost:3000/@fs/...`, which `readFile` then refuses with "The URL must be of
  scheme file" — an error that reads like a broken path and is not one.
*/
const GOLDEN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../protocol/fixtures/registry-catalog.json",
);
const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as Record<string, unknown>;

const BASE = "https://registry.example";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A `fetch` that answers everything with one response, and records what it was asked for. */
const answering = (response: () => Response) => {
  const calls: { url: string; signal: AbortSignal | null | undefined }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), signal: init?.signal });
    return response();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
};

describe("createRegistryClient — the reads", () => {
  it("searches the catalog and parses the page", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogPage"]));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });

    const result = await client.searchCatalog({ q: "widgets", cursor: "cDE6", limit: 20 });

    expect(result).toEqual({ ok: true, value: golden["catalogPage"] });
    expect(calls[0]!.url).toBe(
      `${BASE}/registry/v1/plugins?q=widgets&cursor=cDE6&limit=20`,
    );
  });

  it("omits the query parameters it was not given", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogPage"]));
    await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();
    expect(calls[0]!.url).toBe(`${BASE}/registry/v1/plugins`);
  });

  it("reads a plugin's detail", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogDetail"]));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });

    const result = await client.readCatalogEntry("acme.widgets");

    expect(result).toEqual({ ok: true, value: golden["catalogDetail"] });
    expect(calls[0]!.url).toBe(`${BASE}/registry/v1/plugins/acme.widgets`);
  });

  it("reads one version, manifest and all", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogVersion"]));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });

    const result = await client.readCatalogVersion("acme.widgets", "1.0.10");

    expect(result).toEqual({ ok: true, value: golden["catalogVersion"] });
    expect(calls[0]!.url).toBe(
      `${BASE}/registry/v1/plugins/acme.widgets/versions/1.0.10`,
    );
  });

  it("takes the minimal version document, every optional key absent", async () => {
    const { fetchImpl } = answering(() => json(golden["minimalCatalogVersion"]));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });
    const result = await client.readCatalogVersion("acme.plain", "1.0.0");
    expect(result.ok).toBe(true);
  });

  it("escapes an id and a version rather than pasting them into a path", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogDetail"]));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });

    // Nothing the app holds can spell this — `PluginId` refuses it — which is exactly why the
    // escaping has to be here rather than left to the caller that happens to be careful today.
    await client.readCatalogEntry("../../etc/passwd");

    expect(calls[0]!.url).toBe(
      `${BASE}/registry/v1/plugins/..%2F..%2Fetc%2Fpasswd`,
    );
  });
});

describe("createRegistryClient — the base URL", () => {
  // The one join bug that matters: `${base}/` + `/registry/...` is `//registry`, which a URL
  // parser reads as a *protocol-relative host*. It would send the catalog request to a host
  // literally named `registry`.
  it("never produces `//registry`, with a trailing slash or without", async () => {
    for (const base of [BASE, `${BASE}/`, `${BASE}///`]) {
      const { fetchImpl, calls } = answering(() => json(golden["catalogPage"]));
      await createRegistryClient(base, { fetch: fetchImpl }).searchCatalog();
      expect(calls[0]!.url).toBe(`${BASE}/registry/v1/plugins`);
      // Said again through a URL parser, which is the thing that would be fooled: a path of
      // `//registry/v1/plugins` is read as the host `registry`. (`toContain("//registry")` cannot
      // express this — the origin's own `//` matches it.)
      const parsed = new URL(calls[0]!.url);
      expect(parsed.host).toBe("registry.example");
      expect(parsed.pathname).toBe("/registry/v1/plugins");
    }
  });

  it("keeps a path prefix the deployment put in front of the routes", async () => {
    const { fetchImpl, calls } = answering(() => json(golden["catalogPage"]));
    await createRegistryClient(`${BASE}/cadre/`, { fetch: fetchImpl }).searchCatalog();
    expect(calls[0]!.url).toBe(`${BASE}/cadre/registry/v1/plugins`);
  });

  it("builds an icon URL on the same base", () => {
    expect(createRegistryClient(BASE, {}).catalogIconUrl("acme.widgets")).toBe(
      `${BASE}/registry/v1/plugins/acme.widgets/icon`,
    );
    expect(createRegistryClient(`${BASE}/`, {}).catalogIconUrl("acme.widgets")).toBe(
      `${BASE}/registry/v1/plugins/acme.widgets/icon`,
    );
  });

  it("resolves a root-relative URL a response carried, and refuses one that names an origin", () => {
    const client = createRegistryClient(`${BASE}/`, {});
    const asset = (golden["catalogVersion"] as { assets: { url: string }[] }).assets[0]!;

    expect(client.resolveUrl(asset.url)).toBe(`${BASE}${asset.url}`);
    // A hostile or compromised registry cannot redirect a download at another host through a
    // field the client merely joins.
    for (const hostile of [
      "//evil.example/x",
      "/\\evil.example/x",
      "https://evil.example/x",
      "x",
      // A backslash anywhere, not merely as the second character: browsers normalise it to `/`,
      // so this is a traversal wearing a separator.
      "/registry/v1/plugins/a\\..\\..\\b",
      // Dot segments, which a browser resolves away before the request — so the address shown is
      // not the address fetched. The registry cannot spell one: ids, versions and platforms are
      // all `[a-z0-9.-]` with an alphanumeric first character.
      "/registry/v1/../../account",
      "/registry/v1/./plugins",
    ]) {
      expect(client.resolveUrl(hostile), hostile).toBeUndefined();
    }
  });

  it("answers every read offline when the configured base is not an http(s) URL", async () => {
    const { fetchImpl } = answering(() => json(golden["catalogPage"]));
    const client = createRegistryClient("javascript:alert(1)", { fetch: fetchImpl });

    const result = await client.searchCatalog();

    expect(result.ok).toBe(false);
    expect((result as { error: RegistryError }).error.kind).toBe("offline");
    // Never reached the network: a base this client cannot address is not a request to make.
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("createRegistryClient — refusals", () => {
  it("reports a 500 as refused, with the status and the registry's own words", async () => {
    const { fetchImpl } = answering(() => json(golden["refusal"], 500));
    const client = createRegistryClient(BASE, { fetch: fetchImpl });

    const result = await client.searchCatalog();

    expect(result.ok).toBe(false);
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("refused");
    expect(error.status).toBe(500);
    // The reason survives: a caller that only learned "something went wrong" cannot tell a
    // misconfigured URL from an outage.
    expect(error.message).toContain("not found");
  });

  it("reports a 404 as refused rather than as an empty catalog", async () => {
    const { fetchImpl } = answering(() => json(golden["refusal"], 404));
    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).readCatalogEntry(
      "acme.gone",
    );
    expect(result.ok).toBe(false);
    expect((result as { error: RegistryError }).error.status).toBe(404);
  });

  it("still says something when a refusal carries no JSON body", async () => {
    const { fetchImpl } = answering(
      () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    );
    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("refused");
    expect(error.status).toBe(502);
    expect(error.message).toContain("502");
  });

  it("reports a 502 whose body is too big to read as refused, not as malformed", async () => {
    // The status is the thing a caller can act on. Complaining about the size would hide the
    // gateway failure behind a complaint about its HTML.
    const { fetchImpl } = answering(
      () => new Response("<html>" + "x".repeat(4096) + "</html>", { status: 502 }),
    );
    const result = await createRegistryClient(BASE, {
      fetch: fetchImpl,
      maxBytes: 256,
    }).searchCatalog();
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("refused");
    expect(error.status).toBe(502);
  });

  it("refuses an answer that came from a host other than the configured one", async () => {
    // `redirect: "follow"` is deliberate — an `http` deployment answers a permanent redirect to
    // `https` — but a catalog is self-describing, so an origin that returns a well-formed page is
    // indistinguishable from the registry once the document is in hand.
    const { fetchImpl } = answering(() => {
      const response = json(golden["catalogPage"]);
      Object.defineProperty(response, "url", { value: "https://evil.example/catalog" });
      return response;
    });

    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();

    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("refused");
    expect(error.message).toContain("evil.example");
  });

  it("follows a scheme upgrade on the same host", async () => {
    const { fetchImpl } = answering(() => {
      const response = json(golden["catalogPage"]);
      Object.defineProperty(response, "url", {
        value: "https://registry.example/registry/v1/plugins",
      });
      return response;
    });
    const result = await createRegistryClient("http://registry.example", {
      fetch: fetchImpl,
    }).searchCatalog();
    expect(result.ok).toBe(true);
  });

  it("reports a network failure as offline, carrying what threw", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();

    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("offline");
    expect(error.status).toBeUndefined();
    expect(error.message).toContain("Failed to fetch");
  });
});

describe("createRegistryClient — malformed bodies", () => {
  it("refuses a body that is not JSON", async () => {
    const { fetchImpl } = answering(() => new Response("not json", { status: 200 }));
    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();
    expect((result as { error: RegistryError }).error.kind).toBe("malformed");
  });

  it("refuses a body that is JSON the schema does not admit", async () => {
    // A registry is a *remote* service. This is the case an unvalidated client would let through,
    // and the page would then render `entries.map` over `undefined`.
    const { fetchImpl } = answering(() => json({ entries: [{ id: "acme.widgets" }] }));
    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog();
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("malformed");
    expect(error.message).toContain("latest");
  });

  it("refuses an asset URL that names another origin", async () => {
    // The registry's own contract says every URL is root-relative; a document that broke it would
    // be the one place a remote service could choose an address the client then hands to a user.
    const version = golden["catalogVersion"] as { assets: { url: string }[] };
    const hostile = {
      ...version,
      assets: [{ ...version.assets[0], url: "https://evil.example/x" }],
    };
    const { fetchImpl } = answering(() => json(hostile));
    const result = await createRegistryClient(BASE, { fetch: fetchImpl }).readCatalogVersion(
      "acme.widgets",
      "1.0.10",
    );
    expect((result as { error: RegistryError }).error.kind).toBe("malformed");
  });

  it("stops reading a body past the cap instead of buffering it", async () => {
    // A catalog page is kilobytes. Without a cap, a registry answering an endless body holds the
    // tab's memory until it dies, and no timeout helps: bytes keep arriving.
    const huge = JSON.stringify({ entries: [], padding: "x".repeat(4096) });
    const { fetchImpl } = answering(() => json(JSON.parse(huge)));
    const result = await createRegistryClient(BASE, {
      fetch: fetchImpl,
      maxBytes: 512,
    }).searchCatalog();
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("malformed");
    expect(error.message).toContain("too large");
  });
});

describe("createRegistryClient — the deadline", () => {
  it("aborts the request it is waiting on, and reports offline", async () => {
    let aborted = false;
    let seen: AbortSignal | undefined;
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          seen = init?.signal ?? undefined;
          seen?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    ) as unknown as typeof fetch;

    const result = await createRegistryClient(BASE, { fetch: fetchImpl, timeoutMs: 5 })
      .searchCatalog();

    // The abort actually fired — not merely "the promise rejected", which a stub could produce
    // without the client ever having a deadline at all.
    expect(aborted).toBe(true);
    expect(seen?.aborted).toBe(true);
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("offline");
    expect(error.message).toContain("5");
  });

  it("arms the deadline while the request is in flight and disarms it after", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      let answer: (response: Response) => void = () => undefined;
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      }) as unknown as typeof fetch;

      const pending = createRegistryClient(BASE, {
        fetch: fetchImpl,
        timeoutMs: 10_000,
      }).searchCatalog();

      // Armed *first*, which is what makes the disarming below mean anything: asserting only that
      // no timer survives would pass against an implementation that never set one.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);

      answer(json(golden["catalogPage"]));
      expect(await pending).toEqual({ ok: true, value: golden["catalogPage"] });

      // A timer left running would abort a signal the app may still be holding, and would keep a
      // handle alive for ten seconds after every successful read.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(seen?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("covers the body read too, so a stalled stream ends", async () => {
    // The relay's fetch wrapper disarms at the headers because it also wraps an archive download.
    // Nothing here does: every read is a JSON document, so a body that stopped arriving is a
    // failure. `maxBytes` cannot end it — a stalled stream sends no bytes at all.
    let aborted = false;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        // One chunk, then silence: the shape of a server that sent headers and stopped.
        controller.enqueue(new TextEncoder().encode('{"entries"'));
      },
    });
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        // What a real `fetch` does to a body when its signal aborts.
        stream.error(new DOMException("The operation was aborted.", "AbortError"));
      });
      return new Response(stalled, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await createRegistryClient(BASE, {
      fetch: fetchImpl,
      timeoutMs: 20,
    }).searchCatalog();

    expect(aborted).toBe(true);
    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("offline");
    expect(error.message).toContain("20");
  });

  it("forwards a caller's own cancellation instead of calling it an outage", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;

    const pending = createRegistryClient(BASE, { fetch: fetchImpl }).searchCatalog(
      {},
      controller.signal,
    );
    controller.abort();
    const result = await pending;

    const error = (result as { error: RegistryError }).error;
    expect(error.kind).toBe("offline");
    // Distinguishable from a registry that went quiet: the Store must not put an outage on screen
    // because the user navigated away.
    expect(error.message).toContain("cancelled");
  });
});
