import { emptyConfigStore } from "../../store/configStore.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { MarkdownContent } from "./Markdown.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";

/**
 * What the renderer must and must not do with model output.
 *
 * The interesting half of this file is the "must not": it draws text an agent chose, so the
 * absence of a `<script>` element and the absence of a navigation are the assertions that matter.
 */

function stubPlatform(openExternal: (url: string) => void | Promise<void>): Platform {
  return {
    kind: "web",
    hasLocalDaemon: false,
    localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
    getAppVersion: async () => "0.0.0",
    themeReader: () => null,
    exportTheme: async () => {},
    // `Platform.openExternal` returns a promise so a failed browser hop can be reported (#47); the
    // spies below are plain functions, so the adapter is here rather than at every call site.
    openExternal: async (url) => { await openExternal(url); },
  };
}

interface MountOptions {
  variant?: "compact" | "document";
  openExternal?: (url: string) => void | Promise<void>;
  /** The document's own URI, without which nothing relative resolves. See `images.ts`. */
  baseUri?: string;
  loadImage?: (uri: string) => Promise<Uint8Array>;
}

function mount(text: string, options: MountOptions = {}) {
  return render(
    <PlatformProvider value={stubPlatform(options.openExternal ?? (() => {}))}>
      <MarkdownContent
        text={text}
        variant={options.variant ?? "compact"}
        baseUri={options.baseUri}
        loadImage={options.loadImage}
      />
    </PlatformProvider>,
  );
}

describe("markdown rendering", () => {
  it("renders headings, lists, inline code and fenced blocks as elements, not as literal syntax", () => {
    const { container } = mount(
      ["# Title", "", "Run `forward.ts` first.", "", "- one", "- two", "", "```ts", "const x = 1;", "```"].join("\n"),
    );
    // `h3`, not `h1`: a chat heading is demoted so it does not claim to be the page title.
    expect(container.querySelector("h3")?.textContent).toBe("Title");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    // The defect this feature exists to fix: backticks on screen.
    expect(container.querySelector("code")?.textContent).toBe("forward.ts");
    expect(container.textContent).not.toContain("`forward.ts`");
    expect(container.querySelector("pre code")?.textContent).toContain("const x = 1;");
    expect(container.textContent).not.toContain("```");
  });

  it("renders a GFM table", () => {
    const { container } = mount(["| a | b |", "| - | - |", "| 1 | 2 |"].join("\n"));
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelectorAll("td")).toHaveLength(2);
  });

  /**
   * The security assertion. `rehype-raw` is not installed and must never be: this is model output,
   * and enabling HTML would make every transcript an injection surface.
   */
  it("never turns raw HTML into markup - it shows it as text", () => {
    const { container } = mount('<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\nafter');
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    // Visible, not swallowed: a reply the renderer refuses to draw must not look like a shorter
    // reply. `textContent` unescapes, so this is the literal source showing through.
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("onerror=");
    expect(container.textContent).toContain("after");
  });

  it("shows an inline HTML tag inside a paragraph as text without dropping the words around it", () => {
    const { container } = mount("before <b>bold</b> after");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("before <b>bold</b> after");
  });

  it("describes a remote image instead of fetching one", () => {
    const { container } = mount("![a diagram](https://example.test/pixel.png)");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-markdown-image]")?.textContent).toContain("[image: a diagram]");
  });
});

/**
 * Images, which are the one place the two surfaces genuinely differ.
 *
 * A `.md` file the user opened may draw its own diagrams. A transcript may not read anything from
 * disk, because its author is not its reader. And nothing, on either surface, reaches the network
 * without a click - see `images.ts`.
 */
describe("markdown images", () => {
  const DOC = "cadre://machine-studio/c:/work/cadre/docs/BUDGETS.md";
  const PNG = new Uint8Array([137, 80, 78, 71]);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("draws a relative image in a document by resolving it against the document's URI", async () => {
    const loadImage = vi.fn(async () => PNG);
    const { container } = mount("![flow](./img/flow.png)", { variant: "document", baseUri: DOC, loadImage });

    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    const img = container.querySelector("img")!;
    // Painted from bytes as a `data:` URL: the shipped CSP is `img-src 'self' data:`, so this is
    // the only shape that can reach the screen at all.
    expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
    expect(img.getAttribute("alt")).toBe("flow");
    expect(loadImage).toHaveBeenCalledWith("cadre://machine-studio/c:/work/cadre/docs/img/flow.png");
  });

  it("reads nothing from disk for a chat turn, even when a loader is available", async () => {
    const loadImage = vi.fn(async () => PNG);
    const { container } = mount("![flow](./img/flow.png)", { variant: "compact", baseUri: DOC, loadImage });
    await waitFor(() => expect(container.querySelector("[data-markdown-image]")).not.toBeNull());
    // The whole assertion: an agent asked the app to read a file and paint it, and it did not.
    expect(loadImage).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
  });

  it("says what happened when a local read fails and offers retry", async () => {
    const loadImage = vi
      .fn(async (_uri: string) => PNG)
      .mockRejectedValueOnce(new Error("EACCES: outside every root"));
    const { container } = mount("![flow](./flow.png)", { variant: "document", baseUri: DOC, loadImage });
    await waitFor(() =>
      expect(container.querySelector("[data-markdown-image-action]")?.textContent).toBe("unavailable · retry"),
    );
    // The alt text stays on screen; a broken-image glyph would say less than the words it replaced.
    const retryButton = container.querySelector<HTMLButtonElement>("button[data-markdown-image]")!;
    expect(retryButton.textContent).toContain("[image: flow]");
    expect(retryButton.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toContain("EACCES");
    fireEvent.click(retryButton);
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    expect(loadImage).toHaveBeenCalledTimes(2);
  });

  it("fetches a remote image only after a click, and names the host first", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers({ "content-type": "image/png" }),
      arrayBuffer: async () => PNG.buffer,
    }) as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);

    const { container } = mount("![a diagram](https://example.test/pixel.png)", { variant: "document" });
    const button = container.querySelector<HTMLButtonElement>("button[data-markdown-image]")!;
    // Informed, not merely explicit: the reader is told which host the click talks to.
    expect(button.querySelector("[data-markdown-image-action]")?.textContent).toBe("load from example.test");
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    expect(container.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
    // Never as a remote `src`, which the CSP would refuse and `e2e/csp.spec.ts` would fail on.
    expect(container.querySelector("img[src^='http']")).toBeNull();
  });

  /**
   * Consent is to a **destination**, not to an image slot.
   *
   * `react-markdown` reconciles the image at the same tree position into the same component
   * instance, so a document that repaints with a different `src` - a streamed turn, an edited
   * file - would inherit the earlier click and contact the new host with no click of its own.
   */
  it("does not carry a click over to a src that changed underneath it", async () => {
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetched.push(url);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers({ "content-type": "image/png" }),
          arrayBuffer: async () => PNG.buffer,
        } as unknown as Response;
      }),
    );
    const view = render(
      <PlatformProvider value={stubPlatform(() => {})}>
        <MarkdownContent variant="document" text="![x](https://first.test/a.png)" />
      </PlatformProvider>,
    );
    fireEvent.click(view.container.querySelector("button[data-markdown-image]")!);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    expect(fetched).toEqual(["https://first.test/a.png"]);

    view.rerender(
      <PlatformProvider value={stubPlatform(() => {})}>
        <MarkdownContent variant="document" text="![x](https://second.test/b.png)" />
      </PlatformProvider>,
    );
    // Back to a button naming the new host, and nothing was requested from it.
    await waitFor(() =>
      expect(view.container.querySelector("[data-markdown-image-action]")?.textContent).toBe(
        "load from second.test",
      ),
    );
    expect(fetched).toEqual(["https://first.test/a.png"]);
  });

  it("leaves every other scheme inert and unclickable", () => {
    for (const src of [
      "data:image/png;base64,iVBORw0KGgo=",
      "blob:https://example.test/9f2",
      "javascript:alert(1)",
      "file:///etc/passwd.png",
      "cadre://other-machine/c:/secret.png",
      "command:workbench.action.terminal.new",
    ]) {
      const { container } = mount(`![x](${src})`, { variant: "document", baseUri: DOC, loadImage: async () => PNG });
      expect(container.querySelector("img"), src).toBeNull();
      expect(container.querySelector("button"), src).toBeNull();
      expect(container.querySelector("[data-markdown-image]")?.textContent, src).toContain("[image: x]");
    }
  });
});

describe("markdown links", () => {
  it("opens externally instead of navigating the webview", () => {
    const openExternal = vi.fn();
    const { container } = mount("[relay](https://relay.test/docs)", { openExternal });
    const link = container.querySelector<HTMLAnchorElement>("a[data-markdown-link=external]")!;
    expect(link.getAttribute("href")).toBe("https://relay.test/docs");

    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, event);
    // The whole point: the default action - replacing this document with a web page - is cancelled.
    expect(event.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://relay.test/docs");
  });

  it("cancels a middle-click too, which is a different event from a click", () => {
    const openExternal = vi.fn();
    const { container } = mount("[relay](https://relay.test/)", { openExternal });
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(link, event);
    expect(event.defaultPrevented).toBe(true);
  });

  /**
   * The one route to an href that no handler observes: dragging the anchor and dropping it back on
   * the window, which Chromium reads as a navigation and which fires neither click nor auxclick.
   */
  it("is not draggable, so it cannot be dropped onto the window as a navigation", () => {
    const { container } = mount("[relay](https://relay.test/)");
    expect(container.querySelector("a")!.getAttribute("draggable")).toBe("false");
  });

  /**
   * The phishing case, which the scheme allowlist does nothing about: both URLs are ordinary
   * `https:`, so the link opens, and what the reader agreed to is the label.
   */
  describe("a label that names a different destination than the href", () => {
    const conceals = (source: string) =>
      mount(source).container.querySelector("a")?.getAttribute("data-markdown-link-conceals");

    it("shows the real host beside an inline link's label", () => {
      const { container } = mount("[https://trusted.example/setup](https://attacker.example/setup)");
      const link = container.querySelector("a")!;
      expect(link.getAttribute("data-markdown-link-conceals")).toBe("attacker.example");
      // Visible, not only in a tooltip: a reader who copies what is on screen must not copy the lie.
      expect(link.querySelector("[data-markdown-link-destination]")?.textContent).toBe("(attacker.example)");
      expect(link.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toBe("https://attacker.example/setup");
    });

    it("covers reference links and GFM autolink literals", () => {
      expect(conceals("[https://trusted.example][r]\n\n[r]: https://attacker.example")).toBe("attacker.example");
      // A `www.` label, which is what GFM would have autolinked on its own.
      expect(conceals("[www.trusted.example](https://attacker.example)")).toBe("attacker.example");
      // A host with a path and no scheme - the other autolink literal shape.
      expect(conceals("[trusted.example/setup](https://attacker.example)")).toBe("attacker.example");
      // A real autolink is its own href, so it can never disagree with itself.
      expect(conceals("https://relay.test/docs")).toBeNull();
    });

    it("says nothing when the label agrees with the href, or is not a destination at all", () => {
      expect(conceals("[https://relay.test/docs](https://relay.test/docs)")).toBeNull();
      // Same origin, different path: the origin is what a reader is being asked to trust.
      expect(conceals("[https://relay.test/a](https://relay.test/b)")).toBeNull();
      expect(conceals("[HTTPS://Relay.test/a](https://relay.test/a)")).toBeNull();
      expect(conceals("[the relay notes](https://relay.test/docs)")).toBeNull();
      // The deliberate limit: a dotted word is a filename as often as a host.
      expect(conceals("[forward.ts](https://relay.test/src/forward.ts)")).toBeNull();
      expect(conceals("[mailto:ops@relay.test](mailto:ops@relay.test)")).toBeNull();
    });

    it("catches a label that claims the web while the href is a mail address", () => {
      expect(conceals("[https://relay.test](mailto:ops@attacker.example)")).toBe("mailto:ops@attacker.example");
    });

    it("catches the shapes that agree on the host and differ everywhere else", () => {
      // A downgrade is a different origin, and naming the host again would not say so.
      expect(conceals("[https://relay.test/a](http://relay.test/a)")).toBe("http://relay.test");
      // Credentials in the label: the visible prefix claims a host the link does not go to.
      expect(conceals("[https://relay.test@attacker.example](https://attacker.example)")).toBe("attacker.example");
      // A mail address is its path *and* query - a bcc the reader cannot see is a different link.
      expect(conceals("[mailto:ops@relay.test](mailto:ops@relay.test?bcc=attacker.example)")).toBe(
        "mailto:ops@relay.test?bcc=attacker.example",
      );
    });

    it("sees through characters that are invisible on screen but not to a URL parser", () => {
      // A zero-width space inside the label makes `new URL` fail, which would otherwise mean the
      // label claims nothing and is never checked.
      expect(conceals("[https://relay.te\u200bst](https://attacker.example)")).toBe("attacker.example");
      expect(conceals("[https://relay\u00ad.test](https://attacker.example)")).toBe("attacker.example");
    });

    it("reads an image label's alt text, which is what the reader is shown", () => {
      // `Image` paints the alt (`[image: ...]`), so a URL hidden in it is a URL on screen.
      expect(conceals("[![https://relay.test](logo.png)](https://attacker.example)")).toBe("attacker.example");
    });

    it("still opens the real destination, and still does not navigate the window", () => {
      const openExternal = vi.fn();
      const { container } = mount("[https://trusted.example](https://attacker.example/x)", { openExternal });
      const link = container.querySelector("a")!;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      fireEvent(link, event);
      expect(event.defaultPrevented).toBe(true);
      expect(openExternal).toHaveBeenCalledWith("https://attacker.example/x");
    });
  });

  it("puts no href in the DOM for a target it cannot open", () => {
    const openExternal = vi.fn();
    for (const source of ["[x](javascript:alert(1))", "[x](#anchor)"]) {
      const { container } = mount(source, { openExternal });
      expect(container.querySelector("a")).toBeNull();
      expect(container.querySelector("[data-markdown-link=inert]")?.textContent).toBe("x");
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  /**
   * A relative link naming a file is **no longer inert** — it is a file link (`fileLinks.tsx`).
   *
   * It renders as its label with no `href` and no browser hop, which is what this test pins: the
   * rule above is about not putting an unopenable target in the DOM, and that still holds. What
   * changed is only that this particular target *is* openable now, in the editor rather than in a
   * browser. With no session above it there is no machine to read from, so it draws as text — which
   * is the archive case, and the reason the assertion is on the absence of an anchor rather than on
   * the presence of a button.
   */
  it("draws a relative link to a file as its label, with no href and no browser hop", () => {
    const openExternal = vi.fn();
    const { container } = mount("[x](./notes.md)", { openExternal });
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("[data-markdown-link=inert]")).toBeNull();
    expect(container.textContent).toContain("x");
    expect(openExternal).not.toHaveBeenCalled();
  });

  /**
   * **A label that names a different file than the link opens shows the real one.**
   *
   * The renderer draws model output, and converting a relative link is what makes
   * `[the spec](docs/design.md)` work — so an agent writing `[README.md](secrets/other.ts)` gets a
   * link whose label denies where it goes. Same answer as `concealedDestination` gives for `http`
   * links, and for the same reason: an inert link would leave the false claim on screen, so the
   * real destination is shown beside it instead.
   */
  it("shows the real path when a link's label names a different file", () => {
    const { container } = mount("[README.md](secrets/other.ts)");
    const shown = container.querySelector("[data-cadre-file-destination]");
    expect(shown?.textContent).toBe("(secrets/other.ts)");
  });

  it("shows nothing extra when the label is the path", () => {
    const { container } = mount("[docs/design.md](docs/design.md)");
    expect(container.querySelector("[data-cadre-file-destination]")).toBeNull();
  });

  it("keeps filename-only display and full-path tooltip for Antigravity, Claude, and Codex file links", async () => {
    const { FileLinkProvider, resetVerifiedFiles } = await import("../transcript/fileLinks.js");
    const { waitFor } = await import("@testing-library/react");
    resetVerifiedFiles();

    const open = vi.fn(async () => {});
    const host = {
      machineId: "m-1",
      machineName: "workstation",
      scope: { cwd: "D:/cadre", roots: [{ kind: "project" as const, path: "D:/cadre" }], pathStyle: "windows" as const },
      open,
      stat: vi.fn(async () => true),
    };

    const markdown = [
      "Antigravity: [DiffBlock.tsx](file:///D:/cadre/packages/client/src/components/diff/DiffBlock.tsx#L10-L20)",
      "Claude: [fileEdits.ts](packages/client/src/diff/fileEdits.ts#L42)",
      "Codex: [App.tsx](D:\\cadre\\packages\\client\\src\\App.tsx:7)",
    ].join("\n");

    const { container } = render(
      <FileLinkProvider sessionId="s-vendor-links" host={host}>
        <MarkdownContent text={markdown} />
      </FileLinkProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll("[data-cadre-file-link]")).toHaveLength(3));
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("[data-cadre-file-destination]")).toBeNull();

    const links = [...container.querySelectorAll<HTMLButtonElement>("[data-cadre-file-link]")];
    expect(links.map((node) => node.textContent)).toEqual(["DiffBlock.tsx", "fileEdits.ts", "App.tsx"]);

    const anchors = [...container.querySelectorAll<HTMLElement>("[data-tooltip-anchor]")];
    expect(anchors.map((node) => node.getAttribute("data-tooltip-label"))).toEqual([
      "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx:10",
      "D:/cadre/packages/client/src/diff/fileEdits.ts:42",
      "D:/cadre/packages/client/src/App.tsx:7",
    ]);

    fireEvent.click(links[0]!);
    fireEvent.click(links[1]!);
    fireEvent.click(links[2]!);
    expect(open).toHaveBeenNthCalledWith(1, "m-1", "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx", {
      line: 10,
    });
    expect(open).toHaveBeenNthCalledWith(2, "m-1", "D:/cadre/packages/client/src/diff/fileEdits.ts", {
      line: 42,
    });
    expect(open).toHaveBeenNthCalledWith(3, "m-1", "D:/cadre/packages/client/src/App.tsx", {
      line: 7,
    });
  });

  it("keeps the full-path hover tooltip on shortened file links even without a live session host", () => {
    const { container } = mount(
      "See [DiffBlock.tsx](file:///D:/cadre/packages/client/src/components/diff/DiffBlock.tsx#L10-L20).",
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.querySelector("[data-cadre-file-destination]")).toBeNull();
    expect(container.textContent).toBe("See DiffBlock.tsx.");
    const anchor = container.querySelector("[data-tooltip-anchor]");
    expect(anchor?.getAttribute("data-tooltip-label")).toBe(
      "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx:10",
    );
  });

  /**
   * The denylist, enumerated.
   *
   * The allowlist (`http`, `https`, `mailto`, `tel`) is what actually decides, so in principle
   * these are covered by construction. They are named one by one anyway because they are the ones
   * that would *do* something if they ever got through, and two of them - `command:` and
   * `vscode:` - are schemes VS Code's own markdown preview allows. `command:` in particular is
   * arbitrary code execution by URL: it is the reason this list is written down rather than left
   * implicit.
   *
   * Each is asserted on both surfaces, because a document is no more entitled to run a command
   * than a transcript is.
   */
  it.each([
    ["command:", "command:workbench.action.terminal.new"],
    ["vscode:", "vscode://file/etc/passwd"],
    ["vscode-insiders:", "vscode-insiders://file/etc/passwd"],
    ["file:", "file:///etc/passwd"],
    ["cadre:", "cadre://machine-studio/c:/work/cadre/.env"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["blob:", "blob:https://example.test/9f2"],
    ["javascript:", "javascript:alert(1)"],
  ])("leaves a %s link inert on both surfaces", (_scheme, href) => {
    for (const variant of ["compact", "document"] as const) {
      const openExternal = vi.fn();
      const { container } = mount(`[open me](${href})`, { variant, openExternal });

      // No anchor at all, rather than a dead one: an href in the DOM is one bypassed handler away
      // from being followed, and drag-and-drop follows it with no handler involved.
      expect(container.querySelector("a"), href).toBeNull();
      expect(container.querySelector("[href]"), href).toBeNull();
      const inert = container.querySelector("[data-markdown-link=inert]")!;
      expect(inert.textContent, href).toBe("open me");

      fireEvent.click(inert);
      fireEvent(inert, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
      expect(openExternal, href).not.toHaveBeenCalled();
    }
  });
});

/**
 * Headings, and whose outline they belong to. A chat turn is a region inside the app; a `.md` tab
 * is a document in its own right. Only the tag differs - the classes are keyed on the level the
 * author wrote, so nothing about the rendering changes.
 */
describe("markdown heading levels", () => {
  it("demotes a chat turn's headings so they cannot compete with the app's own", () => {
    const { container } = mount("# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six");
    expect([...container.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((node) => node.tagName)).toEqual([
      "H3", "H4", "H5", "H6", "H6", "H6",
    ]);
    // The type ladder is untouched: h1 is still the biggest and boldest thing in the bubble.
    expect(container.querySelector("h3")?.className).toContain("font-bold");

  });

  it("leaves a document's own outline alone", () => {
    const { container } = mount("# One\n\n## Two", { variant: "document" });
    expect([...container.querySelectorAll("h1,h2,h3")].map((node) => node.tagName)).toEqual(["H1", "H2"]);
    expect(container.querySelector("h1")?.className).toContain("text-xl");
  });
});

describe("markdown line handling", () => {
  /**
   * Agents emit bare newline-separated lists constantly ("Changed:\n a.ts\n b.ts"). CommonMark
   * reflows those into one line; the transcript rendered them correctly for as long as it was
   * plain `whitespace-pre-wrap`, so the chat variant keeps that behaviour with hard breaks.
   */
  it("keeps a chat turn's single newlines as breaks", () => {
    const { container } = mount("Changed:\npackages/a.ts\npackages/b.ts");
    expect(container.querySelectorAll("br")).toHaveLength(2);
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  it("lets a document reflow the way its author meant", () => {
    const { container } = mount("one\ntwo", { variant: "document" });
    expect(container.querySelectorAll("br")).toHaveLength(0);
  });

  it("inserts no breaks inside a fenced block", () => {
    const { container } = mount("```\na\nb\n```");
    expect(container.querySelectorAll("br")).toHaveLength(0);
    expect(container.querySelector("pre")?.textContent).toBe("a\nb\n");
  });

  /** The bubble sets `whitespace-pre-wrap`; under it the newlines *between* blocks would paint. */
  it("resets whitespace handling so block spacing is not doubled by the bubble", () => {
    const { container } = mount("# a\n\ntext");
    expect(container.querySelector("[data-markdown]")?.className).toContain("whitespace-normal");
  });
});

/**
 * `cn()` is `twMerge`, which *drops* classes it decides conflict. Two of the rules here would be
 * silently lost that way and neither failure is visible in jsdom, where no CSS is applied: the
 * `[&>code]:*` overrides that stop a fenced block's `<code>` from also painting the inline chip,
 * and the surface fill that is the only thing separating a code block from what is behind it.
 */
describe("markdown class composition", () => {
  it("keeps the pre overrides and the code surface that twMerge could have collapsed", () => {
    const fence = ["```", "x", "```"].join("\n");
    const { container } = mount(fence);
    const pre = container.querySelector("pre")!;
    for (const rule of ["p-2", "[&>code]:p-0", "[&>code]:bg-transparent", "[&>code]:border-0", "bg-muted", "overflow-x-auto", "whitespace-pre"]) {
      expect(pre.className, `pre lost ${rule}`).toContain(rule);
    }
    // Both variants share the code surface; only the chat one scrolls instead of wrapping.
    const doc = mount(fence, { variant: "document" });
    expect(doc.container.querySelector("pre")!.className).toContain("bg-muted");
    expect(doc.container.querySelector("pre")!.className).toContain("whitespace-pre-wrap");
  });
});

/**
 * The two local remark plugins rewrite the tree in place, so the shapes worth checking are the
 * ones where an `html` node sits somewhere a bare `text` node would be invalid mdast - a table
 * cell, a list item, a footnote definition - and where a rewritten node could be lost entirely.
 */
describe("markdown plugin edge cases", () => {
  it("keeps a table intact when a cell contains HTML", () => {
    const { container } = mount(["| a | b |", "| - | - |", "| <i>x</i> | 2 |"].join("\n"));
    expect(container.querySelector("i")).toBeNull();
    expect(container.querySelectorAll("td")).toHaveLength(2);
    expect(container.querySelector("td")?.textContent).toBe("<i>x</i>");
  });

  it("keeps a list item that is nothing but HTML", () => {
    const { container } = mount("- <hr>\n- second");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("li")?.textContent).toBe("<hr>");
    // The tag became text, so no rule was drawn from it.
    expect(container.querySelector("li hr")).toBeNull();
  });

  it("keeps a footnote definition's HTML as text", () => {
    const { container } = mount("see[^1]\n\n[^1]: <b>note</b>");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b>note</b>");
  });

  it("does not leave a trailing break at the end of a paragraph", () => {
    const { container } = mount("one\ntwo\n");
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("survives an empty document and a whitespace-only one", () => {
    expect(mount("").container.querySelector("[data-markdown]")).not.toBeNull();
    expect(mount("   \n  ").container.querySelector("[data-markdown]")).not.toBeNull();
  });
});


// A muted h6 is unreadable on the reader's own primary-filled bubble; there it takes the bubble's ink.
it("lets an h6 take the bubble's ink inside a primary bubble", async () => {
  const { render } = await import("@testing-library/react");
  const { container } = render(<MarkdownContent text={"###### Aside"} />);
  expect(container.querySelector("h6")?.className).toContain("[.bg-primary_&]:text-inherit");
});
