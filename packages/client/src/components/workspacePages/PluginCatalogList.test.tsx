import type { MachinePluginStateMsg, PluginCatalogEntryMsg } from "@cadre/protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createRegistryClient, type RegistryClient, type RegistryError } from "../../plugins/registryClient.js";
import { PluginCatalogList, type CatalogState } from "./PluginCatalogList.js";

/**
 * jsdom implements neither `URL.createObjectURL` nor `revokeObjectURL`, and `PluginIcon` calls both
 * — the same shim `pluginIcon.test.tsx` and `PluginSidebar.test.tsx` install, for the same reason.
 */
Object.defineProperty(URL, "createObjectURL", { value: () => "blob:stub", writable: true, configurable: true });
Object.defineProperty(URL, "revokeObjectURL", { value: () => {}, writable: true, configurable: true });

const DAEMON = "0.2.0";

const ENTRY: PluginCatalogEntryMsg = {
  id: "acme.sprite-tools",
  publisher: "acme",
  displayName: "Sprite Tools",
  description: "Slice and pack sprite sheets.",
  latest: { version: "1.2.0", engines: { cadre: ">=0.2.0" }, publishedAt: "2026-09-08T00:00:00Z" },
};

function ready(entries: readonly PluginCatalogEntryMsg[]): CatalogState {
  return { kind: "ready", entries };
}

/** A roster entry for a package that came from the registry at `version`. */
function installedFromRegistry(id: string, version: string): MachinePluginStateMsg {
  return {
    manifest: { id, name: id, version, engines: { cadre: "*" }, permissions: [], contributions: [] },
    enabled: true,
    installed: { version, source: "registry", installedAt: "2026-09-01T00:00:00Z", platform: "any" },
  };
}

function mount(options: {
  state: CatalogState;
  client?: RegistryClient;
  installed?: readonly MachinePluginStateMsg[];
  disabled?: boolean;
  busyIds?: ReadonlySet<string>;
  query?: string;
} & { onGet?: (entry: PluginCatalogEntryMsg) => void }) {
  const onGet = options.onGet ?? vi.fn();
  render(
    <PluginCatalogList
      state={options.state}
      client={options.client}
      daemonVersion={DAEMON}
      installed={options.installed ?? []}
      busyIds={options.busyIds ?? new Set()}
      disabled={options.disabled ?? false}
      query={options.query ?? ""}
      onGet={onGet}
    />,
  );
  return onGet;
}

describe("PluginCatalogList", () => {
  it("draws the name, publisher, version and description of every row", () => {
    mount({ state: ready([ENTRY]) });
    const row = screen.getByTestId("plugin-catalog-row");
    expect(within(row).getByText("Sprite Tools")).toBeDefined();
    expect(within(row).getByText("by acme")).toBeDefined();
    expect(within(row).getByText("v1.2.0")).toBeDefined();
    expect(within(row).getByText("Slice and pack sprite sheets.")).toBeDefined();
  });

  /** *Get*, never "Install": the Store spends that word on the app-wide layer. */
  it("offers Get and hands the entry back", async () => {
    const onGet = mount({ state: ready([ENTRY]) });
    expect(screen.queryByRole("button", { name: /^Install/ })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Get Sprite Tools 1.2.0 from the registry" }));
    expect(onGet).toHaveBeenCalledWith(ENTRY);
  });

  /**
   * The badge names the **package** layer, and never borrows "Installed" — which on this page means
   * the app-wide record that Install/Uninstall own. A package can be on a machine with its plugin
   * app-uninstalled, and a row claiming "Installed" there would be claiming the false half.
   */
  it("says a row's files are on this machine, without calling it installed", () => {
    mount({ state: ready([ENTRY]), installed: [installedFromRegistry(ENTRY.id, "1.2.0")] });
    expect(screen.getByText("On this machine")).toBeDefined();
    expect(screen.queryByText("Installed")).toBeNull();
    expect(screen.getByRole("button", { name: /^Get Sprite Tools/ }).hasAttribute("disabled")).toBe(true);
  });

  /**
   * A machine across a relay advertises no daemon version, so nothing can be judged — and absence
   * must read as "no objection" rather than as an exclusion, or every remote machine's catalog
   * would be a wall of rows saying they need a newer CADRE than the one they are going onto.
   */
  it("offers every row when the daemon's version is not knowable", () => {
    const future: PluginCatalogEntryMsg = { ...ENTRY, latest: { ...ENTRY.latest, engines: { cadre: ">=9.0.0" } } };
    render(
      <PluginCatalogList
        state={ready([future])}
        client={undefined}
        daemonVersion={undefined}
        installed={[]}
        busyIds={new Set()}
        disabled={false}
        query=""
        onGet={vi.fn()}
      />,
    );
    expect(screen.queryByRole("note", { name: /needs a newer version of CADRE/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Get Sprite Tools/ }).hasAttribute("disabled")).toBe(false);
  });

  /**
   * A version this daemon could not load is not offered: `engine_admits` is what the daemon applies
   * at install, so the button's only outcome would be its refusal.
   */
  it("refuses a version whose engines exclude this daemon, and says which", () => {
    const future: PluginCatalogEntryMsg = { ...ENTRY, latest: { ...ENTRY.latest, engines: { cadre: ">=9.0.0" } } };
    mount({ state: ready([future]) });
    expect(screen.getByRole("note", { name: "Sprite Tools 1.2.0 needs a newer version of CADRE" })).toBeDefined();
    expect(screen.getByRole("button", { name: /^Get Sprite Tools/ }).hasAttribute("disabled")).toBe(true);
  });

  it("offers nothing to a viewer who may not write to this machine", () => {
    mount({ state: ready([ENTRY]), disabled: true });
    expect(screen.getByRole("button", { name: /^Get Sprite Tools/ }).hasAttribute("disabled")).toBe(true);
  });

  /**
   * The point of `RegistryError` being a value rather than a throw: each of the three kinds renders
   * one quiet line. A component that threw here would take the whole Plugin Store down with it,
   * which is strictly worse than showing no catalog.
   */
  it.each([
    ["offline", { kind: "offline", message: "no answer from the registry after 10000ms" }],
    ["refused", { kind: "refused", status: 503, message: "503: down for maintenance" }],
    ["malformed", { kind: "malformed", status: 200, message: "entries: expected array" }],
  ] as [string, RegistryError][])("renders one quiet line for a %s registry", (_kind, error) => {
    mount({ state: { kind: "failed", error } });
    const line = screen.getByTestId("plugin-catalog-unreachable");
    expect(line.textContent).toBe("The registry could not be reached.");
    // The reason is carried rather than lost, so a misconfigured URL and an outage are tellable
    // apart by anyone who looks -- without either being shouted at a reader who did not ask.
    expect(line.getAttribute("title")).toBeNull();
    expect(line.closest("[data-tooltip-label]")?.getAttribute("data-tooltip-label")).toBe(error.message);
    expect(screen.queryByTestId("plugin-catalog-row")).toBeNull();
  });

  it("names the search text when a filter emptied the list", () => {
    mount({ state: ready([]), query: "  zzz " });
    expect(screen.getByTestId("plugin-catalog-empty").textContent).toContain("zzz");
  });

  it("says the registry is empty when nothing was filtered", () => {
    mount({ state: ready([]) });
    expect(screen.getByTestId("plugin-catalog-empty").textContent).toBe("The registry lists no packages yet.");
  });

  it("draws nothing at all before a registry is configured", () => {
    mount({ state: { kind: "idle" } });
    expect(screen.queryByTestId("plugin-catalog-row")).toBeNull();
    expect(screen.queryByTestId("plugin-catalog-unreachable")).toBeNull();
    expect(screen.queryByTestId("plugin-catalog-empty")).toBeNull();
  });

  describe("artwork", () => {
    /**
     * **Bytes, and a `blob:`** — never `iconUrl` in an `<img src>`. The shipped CSP is
     * `img-src 'self' data: blob:`, so a registry origin in a `src` is blocked; and widening it
     * would reopen the remote-image hole `Markdown.tsx` relies on that directive to close.
     */
    it("draws the registry's icon from bytes it fetched, on a blob URL", async () => {
      const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        void input;
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      });
      const client = createRegistryClient("https://registry.test", { fetch: fetchImpl as unknown as typeof fetch });
      mount({ state: ready([{ ...ENTRY, iconUrl: "/registry/v1/plugins/acme.sprite-tools/icon" }]), client });

      const image = await screen.findByTestId("plugin-icon-image");
      expect(image.getAttribute("src")).toMatch(/^blob:/);
      // The address that was fetched is the one the client built, and nothing else went near the DOM.
      expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://registry.test/registry/v1/plugins/acme.sprite-tools/icon");
    });

    it("asks for nothing when the row ships no icon, and draws the kind fallback", async () => {
      const fetchImpl = vi.fn();
      const client = createRegistryClient("https://registry.test", { fetch: fetchImpl as unknown as typeof fetch });
      mount({ state: ready([ENTRY]), client });
      await waitFor(() => expect(screen.getByTestId("plugin-icon-fallback")).toBeDefined());
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("falls back to the kind glyph when the icon read fails, and does not retry", async () => {
      const fetchImpl = vi.fn(async () => {
        throw new Error("nothing answered");
      });
      const client = createRegistryClient("https://registry.test", { fetch: fetchImpl as unknown as typeof fetch });
      mount({ state: ready([{ ...ENTRY, iconUrl: "/registry/v1/plugins/acme.sprite-tools/icon" }]), client });
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("plugin-icon-fallback")).toBeDefined();
      expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    /** Bytes that are not one of the two types a package may ship are not drawn at all. */
    it("refuses an icon whose content type is not an image a package may ship", async () => {
      const html = new Blob(["<script>"], { type: "text/html" });
      const fetchImpl = vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
      const client = createRegistryClient("https://registry.test", { fetch: fetchImpl as unknown as typeof fetch });
      mount({ state: ready([{ ...ENTRY, iconUrl: "/registry/v1/plugins/acme.sprite-tools/icon" }]), client });
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
      expect(screen.getByTestId("plugin-icon-fallback")).toBeDefined();
    });

    /**
     * The cap is enforced **while the bytes arrive**, so a body that lies about its length — or
     * declares none at all — cannot allocate whatever it likes before being refused. An independent
     * review found this checked after `blob()` had already buffered the whole thing.
     */
    it("stops reading an icon that exceeds the cap, however the body describes itself", async () => {
      let served = 0;
      const fetchImpl = vi.fn(async () => new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            served += 1;
            controller.enqueue(new Uint8Array(64));
          },
        }),
        // No `content-length`: the endless body is the case the pre-check cannot catch.
        { status: 200, headers: { "content-type": "image/png" } },
      ));
      const client = createRegistryClient("https://registry.test", {
        fetch: fetchImpl as unknown as typeof fetch,
        maxBytes: 256,
      });
      mount({ state: ready([{ ...ENTRY, iconUrl: "/registry/v1/plugins/acme.sprite-tools/icon" }]), client });

      await waitFor(() => expect(screen.getByTestId("plugin-icon-fallback")).toBeDefined());
      expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
      // A handful of 64-byte chunks, not an unbounded read: the stream was cancelled at the cap.
      await waitFor(() => expect(served).toBeGreaterThan(0));
      expect(served).toBeLessThan(20);
    });
  });
});
