import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fenceLanguageId,
  isTokenizerOutput,
  resolveFenceLanguage,
  tokenizeFence,
  type LanguageServiceLike,
} from "./tokenize.js";

/**
 * The tokenizer's output reaches `innerHTML`, so the tests that matter are the ones about what
 * *cannot* come out of it.
 *
 * The adversarial case is run against the **real** `tokenizeToString`, imported the same way the
 * renderer imports it. Asserting against a stub would prove only that the stub escapes; the claim
 * being tested is about the version of VS Code's internal helper that is pinned in this repo, and
 * that helper has no compatibility contract to rely on instead.
 */

/** The two methods `fenceLanguageId` asks for, with VS Code's real answers for a few languages. */
function languageService(
  names: Record<string, string> = { typescript: "typescript", ts: "typescript", "c++": "cpp" },
  ids: string[] = ["typescript", "cpp", "shellscript"],
): LanguageServiceLike {
  return {
    getLanguageIdByLanguageName: (name) => names[name.toLowerCase()] ?? null,
    isRegisteredLanguageId: (id) => ids.includes(id),
    onDidChange: () => ({ dispose() {} }),
  };
}

async function realTokenizer() {
  const { tokenizeToString } = await import(
    "@codingame/monaco-vscode-api/vscode/vs/editor/common/languages/textToHtmlTokenizer"
  );
  // `tokenizeToString` only reaches `languageIdCodec`, and with no grammar registered every token
  // is `mtk1` - which is exactly the shape the escaping has to hold for.
  const stub = { languageIdCodec: { encodeLanguageId: () => 1, decodeLanguageId: () => "plaintext" } };
  return (text: string) => tokenizeToString(stub as never, text, null);
}

describe("fence language resolution", () => {
  it("resolves the aliases fences are actually written with", () => {
    const service = languageService();
    expect(fenceLanguageId(service, "ts")).toBe("typescript");
    expect(fenceLanguageId(service, "TypeScript")).toBe("typescript");
    expect(fenceLanguageId(service, "c++")).toBe("cpp");
  });

  it("accepts a bare language id that is not also an alias", () => {
    // `getLanguageIdByLanguageName` is keyed on aliases, so an info string that *is* an id has to
    // be recognised separately or ```shellscript would render grey.
    expect(fenceLanguageId(languageService({}), "shellscript")).toBe("shellscript");
  });

  it("maps PowerShell fences to the shipped shellscript grammar", () => {
    const service = languageService();
    expect(fenceLanguageId(service, "powershell")).toBe("shellscript");
    expect(fenceLanguageId(service, "pwsh")).toBe("shellscript");
    expect(fenceLanguageId(service, "ps1")).toBe("shellscript");
  });

  it("reads only the first word of the info string", () => {
    expect(fenceLanguageId(languageService(), "ts title=example.ts")).toBe("typescript");
  });

  it("answers null for an unknown language and for no language at all", () => {
    const service = languageService();
    expect(fenceLanguageId(service, "klingon")).toBeNull();
    expect(fenceLanguageId(service, "")).toBeNull();
    expect(fenceLanguageId(service, "   ")).toBeNull();
  });
});

/**
 * The registration race, which is not hypothetical: measured in a real browser,
 * `getService(ILanguageService)` resolves ~3 seconds before the built-in grammar extensions have
 * contributed their languages, so the first paint's fences all asked an empty registry and were
 * rendered grey. Anything that answers `null` from an empty registry passes the tests above and
 * fails on screen.
 */
describe("a language that registers after the services are ready", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A registry that starts empty, as VS Code's really does. */
  function lateService() {
    const listeners = new Set<() => void>();
    let ids: string[] = [];
    return {
      service: {
        getLanguageIdByLanguageName: (name) => {
          const id = name.toLowerCase() === "ts" ? "typescript" : name.toLowerCase();
          return ids.includes(id) ? id : null;
        },
        isRegisteredLanguageId: (id) => ids.includes(id),
        onDidChange: (listener: () => void) => {
          listeners.add(listener);
          return { dispose: () => listeners.delete(listener) };
        },
      } satisfies LanguageServiceLike,
      listenerCount: () => listeners.size,
      register(...added: string[]) {
        ids = [...ids, ...added];
        for (const listener of [...listeners]) listener();
      },
    };
  }

  it("waits for the registration instead of answering 'no such language'", async () => {
    vi.useFakeTimers();
    const { service, register } = lateService();
    const answer = resolveFenceLanguage(service, "typescript");

    register("typescript");
    await vi.advanceTimersByTimeAsync(300);
    await expect(answer).resolves.toBe("typescript");
  });

  /**
   * The measured timeline: nothing registers for the first few seconds. A quiet period armed at
   * the moment of asking would elapse in that silence and cache "no such language" for the life of
   * the page - the fence would then stay grey no matter what registered afterwards.
   */
  it("does not time out during the silence before the first registration", async () => {
    vi.useFakeTimers();
    const { service, register } = lateService();
    const answer = resolveFenceLanguage(service, "typescript");

    // Three seconds of nothing at all, which is what the browser actually does.
    await vi.advanceTimersByTimeAsync(3_000);
    register("typescript");
    await vi.advanceTimersByTimeAsync(300);
    await expect(answer).resolves.toBe("typescript");
  });

  it("finds TypeScript on first paint after an unrelated registration and a quiet period", async () => {
    vi.useFakeTimers();
    const { service, register, listenerCount } = lateService();
    const answer = resolveFenceLanguage(service, "ts");
    const sameLanguage = resolveFenceLanguage(service, "ts title=example");
    expect(listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    register("json");
    await vi.advanceTimersByTimeAsync(2_000);
    register("typescript");

    await expect(answer).resolves.toBe("typescript");
    await expect(sameLanguage).resolves.toBe("typescript");
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps watching for a different pending language after the first one registers", async () => {
    vi.useFakeTimers();
    const { service, register, listenerCount } = lateService();
    const typescript = resolveFenceLanguage(service, "ts");
    const powershell = resolveFenceLanguage(service, "ps1");

    register("typescript");
    await expect(typescript).resolves.toBe("typescript");
    expect(listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    register("shellscript");
    await expect(powershell).resolves.toBe("shellscript");
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up an unknown language at the cap after the registry goes quiet", async () => {
    vi.useFakeTimers();
    const { service, register, listenerCount } = lateService();
    const answer = resolveFenceLanguage(service, "klingon");

    register("typescript", "python");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(listenerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toBeNull();
    await expect(resolveFenceLanguage(service, "unknown")).resolves.toBeNull();
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on the hard cap when the registry never stops changing", async () => {
    vi.useFakeTimers();
    const { service, register } = lateService();
    const answer = resolveFenceLanguage(service, "klingon");

    // A registration every 100 ms keeps the quiet period from ever elapsing.
    for (let tick = 0; tick < 200; tick += 1) {
      register(`lang-${tick}`);
      await vi.advanceTimersByTimeAsync(100);
    }
    await expect(answer).resolves.toBeNull();
  });

  it("does not wait at all once the language is already there", async () => {
    vi.useFakeTimers();
    const { service, register } = lateService();
    register("typescript");
    // No timer advance: a fence rendered long after boot must not pay the settle delay.
    await expect(resolveFenceLanguage(service, "typescript")).resolves.toBe("typescript");
  });

  it("does not subscribe when a fence has no language tag", async () => {
    vi.useFakeTimers();
    const { service, listenerCount } = lateService();
    await expect(resolveFenceLanguage(service, "   ")).resolves.toBeNull();
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("tokenizer output validation", () => {
  it("accepts the shape _tokenizeToString actually emits", () => {
    expect(
      isTokenizerOutput('<div class="monaco-tokenized-source"><span class="mtk1">a</span><br/><span class="mtk5">b</span></div>'),
    ).toBe(true);
  });

  it("accepts a token carrying more than one class, which is how bold and italic are spelled", () => {
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><span class="mtk1 mtki mtkb">a</span></div>')).toBe(true);
  });

  it("refuses anything carrying an angle bracket the tokenizer did not escape", () => {
    // The failure this guard exists for: a future version that stops escaping token text. The
    // renderer then draws plain source instead of injecting an element.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><span class="mtk1"><img src=x onerror=alert(1)></span></div>')).toBe(false);
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><script>alert(1)</script></div>')).toBe(false);
    // A span carrying an event handler rather than only a class.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><span onmouseover="x">a</span></div>')).toBe(false);
    // Not the tokenizer's wrapper at all.
    expect(isTokenizerOutput("<div>a</div>")).toBe(false);
    expect(isTokenizerOutput("")).toBe(false);
  });

  /**
   * A whole-string grammar, not "strip the tags I recognise and see what is left".
   *
   * The weaker form accepts every case below, and each of them puts an element in the document
   * that the tokenizer never emitted - which is the entire class of thing this guard exists to
   * refuse if a future version stops escaping token text.
   */
  it("refuses extra markup that happens to use only allowed tags", () => {
    const wrapper = '<div class="monaco-tokenized-source"></div>';
    // A second element beside the wrapper: positioned, sized and clickable by a stylesheet.
    expect(isTokenizerOutput(`${wrapper}<div class="fixed"></div>`)).toBe(false);
    // A nested wrapper, which is not a shape `_tokenizeToString` can produce.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><div class="x">a</div></div>')).toBe(false);
    // Bare text outside a token span.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source">loose text</div>')).toBe(false);
    // An unclosed span, i.e. a structure the browser would repair into something else.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><span class="mtk1">a</div>')).toBe(false);
    // A class attribute carrying a quote, which would end the attribute early.
    expect(isTokenizerOutput('<div class="monaco-tokenized-source"><span class="a"onload="x">b</span></div>')).toBe(false);
  });
});

describe("adversarial fence content, against the real tokenizer", () => {
  it("cannot break out of the code block", async () => {
    const tokenize = await realTokenizer();
    const attack = '</code><img src=x onerror=alert(1)><script>alert(2)</script>';
    const html = await tokenize(attack);

    // Escaped at the source: no raw tag survives.
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // And the guard agrees, so this string is one the renderer would actually insert.
    expect(isTokenizerOutput(html)).toBe(true);

    // The end-to-end claim: inserted as HTML, it produces text and no elements.
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("script")).toBeNull();
    expect(host.textContent).toBe(attack);
  });

  it("escapes ampersands, so an entity in the source cannot become a character", async () => {
    const tokenize = await realTokenizer();
    const html = await tokenize("if (a &lt; b &amp;&amp; c) {}");
    const host = document.createElement("div");
    host.innerHTML = html;
    // Round trip: what the file said is what the reader sees, not what an entity would decode to.
    expect(host.textContent).toBe("if (a &lt; b &amp;&amp; c) {}");
  });
});

describe("tokenizeFence without a workbench", () => {
  it("answers null rather than hanging on services that will never start", async () => {
    // jsdom is the unit environment and has no workbench, so this is also the assertion that the
    // renderer degrades to plain text everywhere these tests run.
    await expect(tokenizeFence("const x = 1;", "ts")).resolves.toBeNull();
  });
});
