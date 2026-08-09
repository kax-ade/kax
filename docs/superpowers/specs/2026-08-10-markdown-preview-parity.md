# Markdown preview parity with VS Code

Status: design (revised after independent review)
Date: 2026-08-10
Scope: `packages/client`

## 1. Goal

Parity with VS Code's built-in preview: three view modes (Source, Preview, Side by
side), bidirectional scroll sync, KaTeX math, syntax-highlighted fenced code,
working images and links.

## 2. Why not VS Code's own preview

The preview is a built-in **extension**, `markdown-language-features`, and its
surface is a **webview**: `onWebviewPanel:markdown.preview` plus a
`contributes.customEditors` entry. There is no non-webview rendering mode.
`markdown-basics`, which we do install, is grammar and language config only.

The blocking evidence is the **absence of any webview implementation**:

- No file in the installed `@codingame` tree defines one — a search for
  `class WebviewElement`, `createWebviewElement`, `WebviewService implements` and
  `registerSingleton(IWebviewService` returns nothing.
- `npm search @codingame/monaco-vscode` returns **zero** packages matching
  *webview*, against 36.0.0 releases of every other override we would need.

That `webview.service.js` is a six-line decorator is *not* evidence — separate
decorator modules are ordinary VS Code DI structure. The earlier draft leaned on
it; the two facts above are the argument.

The extension host is not the obstacle: `registerExtension(..., LocalProcess)`
reads declarative contributions without activating code, and real activation is one
`import "vscode/localExtensionHost"` away. Whether the extension would then *run* —
its Node/browser dependencies under our bundler — is unverified, and moot while
nothing can host its panel.

Two claims the first draft overstated, corrected:

- A second webview origin, its `vscode-webview://` service worker and a widened CSP
  are **integration work we are choosing not to do**, not an inherent Tauri
  impossibility. Whether same-origin content could reach Tauri IPC depends on our
  capability configuration, which is already narrowed.
- The extension is 4.0 MB packed. That is not the incremental shipped cost, which
  would need measuring after compression and dependency reuse.

## 3. Modes and the source↔preview pair

| Mode | Composition |
|---|---|
| Source | the real text editor alone |
| Preview | the rendered pane alone |
| Side by side | text editor and preview in adjacent groups |

Side-by-side uses **two editor groups holding the real text editor**, as VS Code
does, so editing, dirty state, undo, find and tab restoration stay on VS Code's
machinery rather than a parallel implementation inside our pane.

**A URI does not identify an editor.** The same model can be open in two groups or
inside a diff editor, and a restored-but-inactive input may have no instantiated
`ICodeEditor` at all. Sync therefore binds a **pair**: a specific source
`EditorInput` + `IEditorGroup` identity, and a specific preview pane instance —
never a URI lookup, and never `activeTextEditorControl`, which moves to the preview
the moment it takes focus.

The pair subscribes to group lifecycle and resolves each case explicitly:

| Event | Behaviour |
|---|---|
| One half closed | pair dissolves; mode becomes the surviving half |
| Either tab moved to another group | pair follows; groups re-read from the move event |
| Groups merged | pair survives if both halves land together, else dissolves |
| Second preview opened for the same URI | independent pair; modes are per-pair |
| Source editor not yet instantiated | sync stays dormant until it is, then attaches |

**Mode is stored per pair, not per URI**, so two copies of a document can differ and
a deliberately closed half is not resurrected. Because workbench tab restore
recreates inputs on its own, mode restore **adopts** restored inputs rather than
opening new ones; it never creates a tab restore did not.

In Preview mode, double-click reveals the source by opening it beside and
transitioning the pair to Side by side — it does not silently replace the preview.

## 4. Line mapping

A remark plugin stamps `class="code-line"` and a **0-based** `data-line` (from
`position.start.line - 1`) via `data.hProperties`. 0-based keeps the ported
arithmetic identical to VS Code's; conversion to Monaco's 1-based lines happens
only at the editor boundary.

**The stamped set matches VS Code's, deliberately narrowly**: heading, paragraph,
blockquote, listItem, code, table, thematicBreak, html, definition,
footnoteDefinition. Stamping *every* block node — including `list` and `blockquote`
containers alongside their children — produces entries whose rectangles coincide,
and the lookup below requires a sequence that is non-decreasing in both line and
top. Containers are excluded; their children carry the lines. Concretely `UL`, `OL`
and bare `PRE` are dropped at consumption time.

The one place a `PRE` *is* kept is the code-fence case, and the earlier draft
described this contradictorily. It was also **factually wrong, corrected here from
the implementation**: `remark-rehype` puts `hProperties` on the inner `<code>`, not
the outer `<pre>` — exactly where markdown-it puts them — so VS Code's
`CODE`-inside-`PRE` rule ports unchanged and needs no adaptation at all.

A second thing only implementation revealed: `hProperties.className`
**overwrites** the `language-*` class that `mdast-util-to-hast` sets, so stamping
silently un-highlighted every fence. The plugin re-adds it. Phase 1's fence test
caught this, which is the argument for landing content before sync.

`endLine` comes from the **AST** (`position.end.line - 1`), not from counting
newlines in rendered text as VS Code's preview script must — it has no AST at that
point, and the count is thrown off by trailing-newline normalisation and fence
markers. We have the position; we use it.

After construction the list is asserted non-decreasing and deduplicated by
`(line, element)`; a violation fails loudly in development rather than corrupting a
binary search silently.

An element is skipped when an ancestor `<details>` is closed, when
`display: none` / `visibility: hidden`, or when its rect is zero-sized.

## 5. Scroll sync

Ported from `markdown-language-features`' preview script: bracketing-element
lookup, interpolation inside a fence against its padding-adjusted box, otherwise
interpolation between the bottom of `previous` and the top of `next`; a binary
search over *visible* elements for the reverse direction. Geometry is
container-relative — the preview scrolls inside a pane, so `window.scrollY` becomes
the container's `scrollTop`.

### 5.1 Degenerate cases, enumerated

Every one of these has a defined answer and a test; unspecified interpolation is
where `NaN` and discontinuities come from.

| Case | Behaviour |
|---|---|
| Zero mapped elements | sync is a no-op |
| One element | scroll proportionally within it |
| `next.line === previous.line` | fall back to the fractional-part rule |
| `next.top === previous.top` | treat the interval as zero; snap to `previous` |
| Before the first / after the last block | clamp, never extrapolate |
| Document shorter than viewport | zero scroll range; sync is a no-op in that direction |

### 5.2 The end-of-document clamp

A requested position past `scrollHeight - clientHeight` is clamped by the browser.
Converting that clamped position back yields an earlier line and drags the other
side backward — a real oscillation source. The pair therefore records the
*requested* position and, when the achieved `scrollTop` differs, suppresses the
reverse conversion for that cycle rather than reading the clamped value as truth.

VS Code's `Math.max(1, target)` is **dropped**. It exists to keep their scroll
event firing; it also makes exact top alignment impossible and biases every
document by a pixel. We use 0 and handle the no-event case directly.

### 5.3 The loop guard

VS Code uses one counter and one timer, clearing the old timer before arming a new
one — so a stale timeout cannot clear a fresh guard, and the review's concern on
that point does not apply to the ported shape. Two real weaknesses remain, and we
fix both:

- **Generation-scoped**: each programmatic scroll takes a token; only the timeout
  belonging to the current token clears the guard.
- **User intent is not swallowed**: a `wheel`, `touchstart` or key event during the
  guard window cancels the guard immediately instead of being ignored for 50–200 ms.
  A user who scrolls during a programmatic animation wins.

### 5.4 Geometry invalidation

Waiting once for images is not enough — async tokenization, KaTeX insertion, font
loading, opening a `<details>`, click-loading a remote image and pane resize all
shift anchors afterwards. The map is invalidated by a `ResizeObserver` on the
container, a `MutationObserver` for subtree changes, `document.fonts.ready`, and the
`toggle` event on `<details>`. Re-establishing sync after invalidation is marked
programmatic so it is not mistaken for user input.

The initial image wait checks `img.complete` first (as VS Code does) and is
**bounded by a timeout** — a filesystem-provider request that neither resolves nor
errors must not block first paint forever.

### 5.5 Folded, wrapped and decorated lines

The first draft claimed binary-searching `getTopForLineNumber` gives an *exact*
line. It does not, and the claim is withdrawn:

- Folded lines share a top, so the key sequence has duplicates and no inverse. We
  resolve to the **first** line at a given top and treat a fold as a single anchor.
- Wrapped lines have variable visual height; we interpolate across the wrapped
  block rather than pretending it is one line-height.
- View zones and sticky scroll add pixels that correspond to no source line. We
  query tops with view zones included and document that inline widgets can still
  introduce small drift.

It remains better than the extension API's `character / (len + 2)` approximation,
which is the comparison that matters — but it is approximate, not exact.

## 6. Fenced code highlighting

`tokenizeToString(languageService, text, languageId)` from
`@codingame/monaco-vscode-api/vscode/vs/editor/common/languages/textToHtmlTokenizer`;
the package's `exports` maps `./vscode/*` to `./vscode/src/*`, so the deep import
resolves. `ILanguageService.getLanguageIdByLanguageName` resolves the fence's info
string.

**Escaping is verified, not assumed**: the tokenizer emits `&lt;`, `&gt;` and
`&amp;` for the characters that matter and runs token text through
`escape()` from `base/common/strings` before interpolating. Adversarial fence
content is still a required test, because this is an internal helper with no
stated compatibility contract and it is pinned only by our exact version.

Two things the review correctly flagged as unverified assumptions, now treated as
things to **measure rather than assert**:

- That a resolved language id implies a *loaded* grammar, and that `mtk*` classes
  are styled outside the editor's own DOM. Both get an e2e assertion on computed
  colour, not on class presence.
- That "no new dependency" means no bundle cost. The deep import may retain
  tokenizer and grammar chunks; the delta is measured and recorded.

Tokenization is async, so each result carries the block's content version and a
stale result is discarded rather than overwriting edited content.

## 7. Math

`remark-math` + `rehype-katex`, **lazy-loaded** when the source contains `$`.
KaTeX runs with `trust: false` and `strict: "ignore"`, and `\htmlClass`-style
escapes stay disabled — KaTeX's own HTML output is the only trusted HTML in the
pipeline, and it must not become a channel for author HTML. woff2 fonts only,
emitted as separate on-demand assets.

## 8. Images and links

**Containment is enforced where it already is** — the daemon's `FsAuthorizer`,
which resolves roots and re-checks `realpath` after symlink resolution. The client
does not reimplement it: a relative `src` or `href` is resolved against the file's
`cadre://` URI and handed to the provider, which refuses anything outside its
roots. Percent-encoded traversal, Windows separators and junctions are the
authorizer's problem and are already tested there; the client's job is to not
invent a second, weaker check.

A local image in the user's own project renders. Remote images stay behind an
explicit click-to-load. The **chat variant is unchanged** and stricter: agent
markdown does not get local file reads, because its author is not the reader.

The link scheme allowlist is `http`, `https`, `mailto`, `tel` — and the spec now
states the **denylist explicitly**, because these are the dangerous ones and
VS Code's own preview allows two of them: `command:`, `vscode:`, `vscode-insiders:`,
`file:`, `cadre:`, `data:`, `blob:`, `javascript:`. Each gets a test.

The link-text/href mismatch guard is a **phishing mitigation, not an authorization
boundary**, and is documented as such. Authorization is the scheme allowlist plus
the authorizer above.

## 9. Budget

`totalMiB` rises from 15.5, by an amount set from the **measured** build rather
than the estimate in the first draft. The script's header already says raising it
is normal "when a feature genuinely costs more — the point is that raising it is a
visible edit with a reason attached". The reason is recorded there with the
per-feature split.

## 10. Testing

Section 10 of the first draft listed behaviours, most of which could pass while
broken. Each test below names the failure it must exclude.

| Test | Must fail when |
|---|---|
| Mode switch | dirty state, undo history, focus or tab position is lost, or a duplicate input appears |
| Sync both ways | only one direction works, or it works only for a tall linear document |
| No oscillation | the far side moves again after settling — asserted over a window longer than the guard, at 1px tolerance, including at both clamped ends |
| Interpolation | live coordinate conversion is wrong, not merely the pure function |
| Fence tokenized | the grammar never loaded, styling is absent (assert computed colour), or a stale async result overwrote content |
| Adversarial fence | `</code><img onerror>` in fence content escapes |
| Math | KaTeX renders, `trust:false` holds, and layout shift after insertion re-syncs |
| Relative link | traversal outside roots is refused by the authorizer |
| Denied schemes | each of the eight schemes above is inert |
| Restore | via the restore-only boot mode, so a dropped tab cannot be masked by the fixture reopening it; a deliberately closed half stays closed |

Additional e2e coverage the review identified as missing, now required: local image
render, remote-image gating, each sync direction disabled by setting, cached and
erroring images, collapsed `<details>`, folded and wrapped lines, two editors on one
URI, and dragging or closing either side of a pair.
