/**
 * Where a link in a chat starts and stops, for the two ways it went wrong on a Chinese Windows
 * desktop: an address that ran on into the sentence after it (#1375), and a Windows path whose
 * backslashes markdown read as escapes (#1374).
 *
 * Its own file because the suite shards by file, and because both are about the *source text*
 * rather than about any one component.
 */

import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./Markdown.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { emptyConfigStore } from "../../store/configStore.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { FileLinkProvider, resetVerifiedFiles, type FileLinkHost } from "../transcript/fileLinks.js";
import { ImageReaderProvider, type ImageReader } from "../chatImages/source.js";

function platform(openExternal: (url: string) => void): Platform {
  return {
    kind: "web",
    hasLocalDaemon: false,
    localDaemon: null,
    credentials: emptyCredentialStore,
    config: emptyConfigStore,
    getAppVersion: async () => "0.0.0",
    themeReader: () => null,
    exportTheme: async () => {},
    openExternal: async (url) => {
      openExternal(url);
    },
  };
}

function windowsHost(overrides: Partial<FileLinkHost> = {}): FileLinkHost {
  return {
    machineId: "m-win",
    machineName: "This machine",
    scope: {
      cwd: "C:/Users/admin/Desktop/GameDesinger",
      roots: [{ kind: "project", path: "C:/Users/admin/Desktop/GameDesinger" }],
      pathStyle: "windows",
    },
    open: vi.fn(async () => {}),
    stat: vi.fn(async () => true),
    ...overrides,
  };
}

function mount(
  text: string,
  options: { host?: FileLinkHost; reader?: ImageReader; openExternal?: (url: string) => void; variant?: "compact" | "document" } = {},
) {
  const body = <MarkdownContent text={text} variant={options.variant ?? "compact"} />;
  const withHost = options.host ? (
    <FileLinkProvider sessionId="s-1" host={options.host}>
      {body}
    </FileLinkProvider>
  ) : (
    body
  );
  return render(
    <PlatformProvider value={platform(options.openExternal ?? (() => {}))}>
      {options.reader ? <ImageReaderProvider value={options.reader}>{withHost}</ImageReaderProvider> : withHost}
    </PlatformProvider>,
  );
}

function hrefs(container: HTMLElement): string[] {
  return [...container.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href") ?? "");
}

afterEach(() => resetVerifiedFiles());

describe("an address in Chinese prose ends where the address ends (#1375)", () => {
  it("does not take the bold markers and the sentence after them into the link", () => {
    const opened: string[] = [];
    const { container } = mount("**http://127.0.0.1:56885/**，方向键走，F3 打开调速滑条", {
      openExternal: (url) => opened.push(url),
    });
    expect(hrefs(container)).toEqual(["http://127.0.0.1:56885/"]);
    // The bold the author meant is bold again, rather than a stray `**` in front of the link.
    expect(container.querySelector("strong a")?.textContent).toBe("http://127.0.0.1:56885/");
    expect(container.textContent).toBe("http://127.0.0.1:56885/，方向键走，F3 打开调速滑条");
    fireEvent.click(container.querySelector("a")!);
    expect(opened).toEqual(["http://127.0.0.1:56885/"]);
  });

  it.each([
    ["full-width comma", "试玩：http://127.0.0.1:56885/，方向键走", "http://127.0.0.1:56885/"],
    ["ideographic full stop", "见 https://example.com/docs/a。下一句", "https://example.com/docs/a"],
    ["Chinese text with no punctuation", "打开https://example.com/play然后按F3", "https://example.com/play"],
    ["curly quote", "地址“https://example.com/x”在这里", "https://example.com/x"],
    ["full-width parenthesis", "（https://example.com/a?b=1）", "https://example.com/a?b=1"],
    ["a single asterisk", "*https://example.com/a*", "https://example.com/a"],
  ])("stops at a %s", (_name, text, expected) => {
    const { container } = mount(text);
    expect(hrefs(container)).toEqual([expected]);
  });

  it("cuts a second address that only appears once the first is cut", () => {
    const { container } = mount("https://a.example/中https://b.example/中文");
    expect(hrefs(container)).toEqual(["https://a.example/", "https://b.example/"]);
  });

  it("drops an unmatched closing parenthesis left in front of the Chinese", () => {
    const { container } = mount("(https://example.com/a)然后继续，(https://example.com/b_(c))好");
    expect(hrefs(container)).toEqual(["https://example.com/a", "https://example.com/b_(c)"]);
  });

  it("keeps English sentence punctuation outside the link as GFM always did", () => {
    const { container } = mount("See https://example.com/a. Then https://example.com/b, done");
    expect(hrefs(container)).toEqual(["https://example.com/a", "https://example.com/b"]);
  });

  it("cuts a www. address too, which has no scheme to write as <...>", () => {
    const { container } = mount("访问 www.example.com/path，然后");
    expect(hrefs(container)).toEqual(["http://www.example.com/path"]);
  });

  it("leaves an explicit link alone, Chinese path and all", () => {
    const { container } = mount("[维基](https://zh.wikipedia.org/wiki/中文) 和 <https://example.com/中文>");
    expect(hrefs(container)).toEqual([
      "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87",
      "https://example.com/%E4%B8%AD%E6%96%87",
    ]);
  });

  it("does the same in a .md document", () => {
    const { container } = mount("**http://127.0.0.1:56885/**，方向键走", { variant: "document" });
    expect(hrefs(container)).toEqual(["http://127.0.0.1:56885/"]);
  });
});

/** An image reader that records what it was asked for and has every file. */
function recordingReader(): ImageReader & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    version: async (_machine, path) => {
      asked.push(path);
      return "1:4";
    },
    read: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  };
}

describe("a Windows path keeps its backslashes (#1374)", () => {
  it("reads the image the reporter referenced, at the path they wrote", async () => {
    const reader = recordingReader();
    const { container } = mount(
      "![抽帧工具实测](C:\\Users\\admin\\Desktop\\GameDesinger\\.tools\\archive\\2026-10-15-rust-town-character-poc\\viewer-now3.png)",
      { host: windowsHost(), reader },
    );
    await waitFor(() => expect(reader.asked).toHaveLength(1));
    // Not `GameDesinger.tools`: `\.` is a separator here, not markdown's escaped dot.
    expect(reader.asked[0]).toBe(
      "C:/Users/admin/Desktop/GameDesinger/.tools/archive/2026-10-15-rust-town-character-poc/viewer-now3.png",
    );
    expect(container.querySelector("[data-chat-image]")).not.toBeNull();
  });

  it.each([
    ["forward slashes", "![a](C:/Users/admin/.tools/a.png)", "C:/Users/admin/.tools/a.png"],
    ["a lower-case drive", "![a](d:\\work\\_build\\a.png)", "d:/work/_build/a.png"],
    ["a relative backslash path", "![a](art\\.cache\\walk.png)", "C:/Users/admin/Desktop/GameDesinger/art/.cache/walk.png"],
    ["angle brackets and spaces", "![a](<C:\\My Files\\.tools\\a b.png>)", "C:/My Files/.tools/a b.png"],
  ])("with %s", async (_name, text, expected) => {
    const reader = recordingReader();
    mount(text, { host: windowsHost(), reader });
    await waitFor(() => expect(reader.asked).toEqual([expected]));
  });

  it("keeps the backslashes of a path in prose, so it links to the real file", async () => {
    const host = windowsHost();
    const { container } = mount("截图在 C:\\Users\\admin\\Desktop\\GameDesinger\\.tools\\viewer.png 里", { host });
    await waitFor(() => expect(container.querySelector("[data-cadre-file-link]")).not.toBeNull());
    expect(container.querySelector("[data-cadre-file-link]")?.getAttribute("data-cadre-file-link")).toBe(
      "C:/Users/admin/Desktop/GameDesinger/.tools/viewer.png",
    );
    expect(container.textContent).toContain("C:\\Users\\admin\\Desktop\\GameDesinger\\.tools\\viewer.png");
  });

  it("keeps the backslashes of a link target", async () => {
    const host = windowsHost();
    const { container } = mount("[viewer](C:\\work\\.tools\\viewer.md)", { host });
    await waitFor(() =>
      expect(container.querySelector("[data-cadre-file-link]")?.getAttribute("data-cadre-file-link")).toBe(
        "C:/work/.tools/viewer.md",
      ),
    );
  });

  it("refuses a UNC share rather than reading a different file at the drive root", async () => {
    const reader = recordingReader();
    const { container } = mount("![a](\\\\fileserver\\share\\.tools\\a.png)", { host: windowsHost(), reader });
    // Neither `/fileserver/share/...` nor anything else: the image is described, not read.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reader.asked).toEqual([]);
    expect(container.textContent).toContain("[image: a]");
  });

  it("reads a path whose backslashes the author escaped as one backslash each", async () => {
    const reader = recordingReader();
    const { container } = mount("见 C:\\\\work\\\\.tools\\\\a.txt\n\n![a](C:\\\\work\\\\.tools\\\\a.png)", {
      host: windowsHost(),
      reader,
    });
    await waitFor(() => expect(reader.asked).toEqual(["C:/work/.tools/a.png"]));
    // Shown as CommonMark reads it - one backslash each - not doubled.
    expect(container.textContent).toContain("C:\\work\\.tools\\a.txt");
    expect(container.textContent).not.toContain("\\\\");
  });

  it("does not take a destination from a code span inside the label", async () => {
    const host = windowsHost();
    const { container } = mount("[`](C:\\work\\.tools\\a.md)`](C:\\work.tools\\a.md)", { host });
    await waitFor(() =>
      expect(container.querySelector("[data-cadre-file-link]")?.getAttribute("data-cadre-file-link")).toBe(
        "C:/work.tools/a.md",
      ),
    );
  });

  it("still treats an escape as an escape where nothing is a path", () => {
    const { container } = mount("\\*not emphasis\\* and 1\\. not a list");
    expect(container.querySelector("em")).toBeNull();
    expect(container.textContent).toBe("*not emphasis* and 1. not a list");
  });

  it("leaves a .md document's escapes as CommonMark wrote them", () => {
    const { container } = mount("C:\\work\\.tools", { variant: "document" });
    expect(container.textContent).toBe("C:\\work.tools");
  });
});

describe("a missing image says where it looked (#1374)", () => {
  it("shows the resolved path, not only the file name", async () => {
    const reader: ImageReader = {
      version: async () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
      read: async () => new Uint8Array(),
    };
    const { container } = mount("![shot](.tools\\viewer.png)", { host: windowsHost(), reader });
    await waitFor(() => expect(container.querySelector("[data-chat-image='error']")).not.toBeNull());
    expect(container.querySelector("[data-chat-image-path]")?.textContent).toBe(
      "C:/Users/admin/Desktop/GameDesinger/.tools/viewer.png",
    );
  });
});
