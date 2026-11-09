/**
 * What an `<img>` in markdown is allowed to be, and how it gets its bytes.
 *
 * ## The two halves, and why they are not symmetric
 *
 * **Local.** A `.md` file in the user's own project refers to its diagrams relatively
 * (`![](img/flow.png)`), and a preview that cannot draw them is not a preview. The `src` is
 * resolved against the document's own `cadre://` URI and handed to a loader - which is the
 * filesystem provider, whose reads the daemon's `FsAuthorizer` already confines to the granted
 * roots, resolving `realpath` after every symlink. **No containment check is repeated here.** A
 * second, lexical check in the client would be weaker than the one that actually decides, and two
 * checks that disagree are worse than one that does not: the client's would be the one people
 * trusted and the daemon's would be the one enforcing.
 *
 * The one thing this file *does* insist on is that the resolved URI stays on the **document's own
 * machine** - `cadre://` addresses by authority, so `![](//other-machine/etc/hosts)` would resolve
 * to a different host's filesystem. That is an identity check, not a containment check: whatever
 * machine is addressed still enforces its own roots.
 *
 * **Remote.** Never fetched on its own. An `<img src="https://…">` an agent chose is an outbound
 * request the reader did not ask for - a tracking pixel with an alt text. It takes a click, and
 * even then the bytes arrive through `fetch` and are painted from a `data:` URL rather than by
 * pointing the element at the network: the shipped CSP is `img-src 'self' data:`, so a remote
 * `src` would be refused by the browser and would fail `e2e/csp.spec.ts`, which asserts zero
 * violations. Going through `fetch` keeps the click honest instead of offering a button that
 * cannot work.
 *
 * ## The chat variant reads images, and only images
 *
 * This used to say "the chat variant reads nothing", because an agent's markdown is written by
 * something other than its reader: `![](../../.ssh/id_ed25519)` in a transcript is an agent asking
 * the app to read a file on its behalf and paint it where a human will screenshot it. The owner
 * asked for chat images to render (#1026), and {@link chatImagePath} is what makes that safe to do
 * without a click:
 *
 * - **An image extension or nothing.** The key file above has none, so it is never read; a
 *   `secret.png` that is not an image fails to decode and draws as an error tile.
 * - **No `~`, no other machine.** A relative path resolves against the session's cwd and is
 *   normalized (`resolveFilePath`), and the read goes to the session's own machine. A `..` that
 *   climbs out of the cwd is *not* refused: an absolute path is accepted just the same, so refusing
 *   it would guard nothing, and containment is the daemon's to decide (below), not a lexical check.
 * - **The daemon decides the rest**, with the *viewer's* role: an observer is confined to the
 *   granted roots, a refusal is `EACCES` and draws as "no permission" (`chatImages/source.ts`).
 *
 * The agent itself could read any of these files anyway — it runs as the same OS user — so what the
 * rule guards is the *viewer's* authority, and that is the daemon's to enforce, not this file's.
 */

/** Reads an image the document points at. Resolved, absolute; the caller has not read anything. */
export type MarkdownImageLoader = (uri: string) => Promise<Uint8Array>;

/**
 * Extensions worth painting, and the MIME each becomes.
 *
 * An allowlist rather than a sniff: the bytes end up in a `data:` URL, and the MIME in that URL is
 * what the browser believes. `svg` is included and is inert - an SVG referenced by `<img>` cannot
 * run script or fetch anything, in every browser this app runs in - and it is also the one format
 * the text-only filesystem seam can carry today (see `readLimits`).
 */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  apng: "image/apng",
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

/**
 * 16 MiB. Not a security boundary - the loader's own limits are - but a data URL is a string in
 * the renderer's heap and a mistyped path to a disk image should fail rather than freeze the app.
 */
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

/** The MIME an image path implies, or undefined when the extension is not one we draw. */
export function imageMimeType(path: string): string | undefined {
  const extension = extensionOf(path);
  return extension ? MIME_BY_EXTENSION[extension] : undefined;
}

function extensionOf(path: string): string | undefined {
  return /\.([A-Za-z0-9]+)$/.exec(path.split(/[?#]/)[0] ?? "")?.[1]?.toLowerCase();
}

/**
 * Video extensions a chat plays in place (#1377), and the MIME each becomes.
 *
 * The same allowlist rule as {@link MIME_BY_EXTENSION}: the bytes land in a `blob:` typed by
 * extension, and a `<video>` runs no script. Whether a given codec actually plays is the webview's
 * to say - WebView2 plays H.264 and VP8/VP9, WKWebView H.264 and HEVC - and a file it cannot decode
 * draws as an "unplayable" tile rather than a black box.
 */
const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  m4v: "video/mp4",
  mov: "video/quicktime",
  mp4: "video/mp4",
  ogv: "video/ogg",
  webm: "video/webm",
};

/** The MIME a video path implies, or undefined when the extension is not one a chat plays. */
export function videoMimeType(path: string): string | undefined {
  const extension = extensionOf(path);
  return extension ? VIDEO_MIME_BY_EXTENSION[extension] : undefined;
}

/** The MIME of anything a chat draws from a machine path: an image, or a video. */
export function chatMediaMimeType(path: string): string | undefined {
  return imageMimeType(path) ?? videoMimeType(path);
}

/**
 * 64 MiB: the ceiling on one image or video a chat reads from a machine.
 *
 * Higher than {@link MAX_IMAGE_BYTES} because a file read becomes a `blob:` URL, not a base64
 * `data:` string a third larger than the file - and a screen recording or a long GIF is routinely
 * past 16 MiB. An image still keeps its bytes beside the blob, for the lightbox's download, so a
 * large GIF costs about twice its size while shown; a video keeps only the blob (`source.ts`). It is the daemon's own `max_read_bytes`
 * (`crates/cadre-fs/src/manager.rs`) and the client's `DEFAULT_MAX_READ_BYTES` (`fs/daemonClient.ts`):
 * a larger file would be refused by the read anyway, so it is refused up front by its stat instead.
 */
export const MAX_CHAT_MEDIA_BYTES = 64 * 1024 * 1024;

/** What kind of image a markdown `src` is, once the document's own URI is known. */
export type ImageTarget =
  | { kind: "local"; uri: string; mime: string }
  | { kind: "remote"; url: string }
  /** Anything else: drawn as its description and never fetched. See `Image` in Markdown.tsx. */
  | { kind: "inert" };

/**
 * Classify a markdown image `src`.
 *
 * `base` is the document's own URI and is what makes a relative `src` addressable at all; without
 * one (the chat variant, or a document opened from nowhere) only remote images are recognised and
 * everything relative is inert - a transcript has no "here" to be relative to.
 *
 * The scheme denylist is not enumerated here because the shape of the test is the other way round:
 * only `http:`/`https:` are remote, only a target that resolves onto the base's own
 * scheme-and-authority is local, and `data:`, `blob:`, `javascript:`, `file:`, `command:` and
 * `vscode:` are none of those and so fall through to `inert` by construction rather than by a list
 * someone has to remember to extend.
 */
export function classifyImage(src: string, base?: string): ImageTarget {
  const value = src.trim();
  if (!value) return { kind: "inert" };

  // Absolute with a scheme of its own. Only the two web schemes are offered a click-to-load; the
  // rest are inert even when the base would have accepted them, because a `cadre:` URI written by
  // an agent addresses a machine the document never named.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let absolute: URL;
    try {
      absolute = new URL(value);
    } catch {
      return { kind: "inert" };
    }
    if (absolute.protocol === "http:" || absolute.protocol === "https:") {
      return { kind: "remote", url: absolute.toString() };
    }
    return { kind: "inert" };
  }

  // A network-path reference (`//machine/c:/x.png`) names an absolute authority and path with the
  // scheme left implicit - the same thing `cadre://machine/c:/x.png` says, which is inert two
  // lines up. Refused here so the two spellings cannot disagree.
  if (value.startsWith("//")) return { kind: "inert" };

  if (!base) return { kind: "inert" };
  let root: URL;
  let resolved: URL;
  try {
    root = new URL(base);
    resolved = new URL(value, base);
  } catch {
    return { kind: "inert" };
  }
  // The invariant is checked *here* rather than left to whoever supplies `baseUri`. A base of
  // `https://host/doc.md` would otherwise make every relative `src` "local" and read it without a
  // click, which is the exact opposite of the rule for the same URL written out in full.
  if (!FILESYSTEM_BASE_SCHEMES.has(root.protocol)) return { kind: "inert" };
  // The document's own machine. `//elsewhere/x.png` resolves to a *different* authority under the
  // same scheme, which is a different filesystem entirely - see the header.
  if (resolved.protocol !== root.protocol || resolved.host !== root.host) return { kind: "inert" };
  const mime = imageMimeType(resolved.pathname);
  if (!mime) return { kind: "inert" };
  return { kind: "local", uri: resolved.toString(), mime };
}

/**
 * Base schemes a document may resolve a local image against.
 *
 * The same set `workbench/markdownPane.ts` will open a preview for, because "this document can be
 * read through a filesystem provider" is the same question in both places. Kept as a literal
 * rather than imported so this module stays free of the workbench graph.
 */
const FILESYSTEM_BASE_SCHEMES = new Set(["cadre:", "file:", "vscode-remote:"]);

/** Base64, from bytes, without a dependency and without a 100k-argument spread. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

/** A `data:` URL for bytes we already have. Refuses anything past {@link MAX_IMAGE_BYTES}. */
export function toDataUrl(bytes: Uint8Array, mime: string): string {
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`image is ${bytes.byteLength} bytes, over the ${MAX_IMAGE_BYTES}-byte ceiling`);
  }
  return `data:${mime};base64,${toBase64(bytes)}`;
}

/**
 * Fetch a remote image **after a click** and turn it into a `data:` URL.
 *
 * Four properties, each of which is the answer to a way this could be worse than the click the
 * reader gave:
 *
 * - **No credentials, no referrer.** The reader consented to seeing the picture, not to telling
 *   its host who they are or which document mentioned it.
 * - **`redirect: "error"`.** The button names one host, and that is the host that gets contacted.
 *   Following a redirect would reach a host the reader was never shown - another public site, or
 *   something on their own network - which is precisely the property the click exists to give.
 *   A redirecting URL therefore fails and shows "unavailable" rather than silently going
 *   somewhere else.
 * - **The size ceiling is enforced while reading, not after.** `arrayBuffer()` allocates whatever
 *   the server sends before anything can object, so an endless body would exhaust the renderer
 *   before {@link MAX_IMAGE_BYTES} was consulted. The body is read in chunks and abandoned the
 *   moment it goes over.
 * - **A declared type is believed.** The response's own `Content-Type` decides the MIME, because a
 *   URL with no extension is the normal case for a remote image; but a server that says
 *   `text/html` is *refused*, not overruled by a `.png` in the path.
 */
export async function fetchRemoteImage(url: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(url, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  const declared = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  const known = (type: string) => Object.values(MIME_BY_EXTENSION).includes(type);
  if (declared && !known(declared)) throw new Error(`not an image this app draws (content-type ${declared})`);
  const mime = declared || imageMimeType(url);
  if (!mime) throw new Error("not an image this app draws (no content-type and no known extension)");

  const promised = Number(response.headers.get("content-length"));
  if (Number.isFinite(promised) && promised > MAX_IMAGE_BYTES) {
    throw new Error(`image is ${promised} bytes, over the ${MAX_IMAGE_BYTES}-byte ceiling`);
  }
  return toDataUrl(await readCapped(response), mime);
}

/**
 * The response body, refused as soon as it passes the ceiling.
 *
 * `response.body` is absent in some environments (and in a test double), so `arrayBuffer()` stays
 * as the fallback - `toDataUrl` still refuses an oversized result there, which is the pre-existing
 * behaviour rather than a new hole.
 */
async function readCapped(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader?.();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error(`image exceeds the ${MAX_IMAGE_BYTES}-byte ceiling`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * The machine path a chat image `src` names, or `undefined` when it names none.
 *
 * A POSIX path (absolute or relative), a Windows drive path, or a `file:` URL — each only with an
 * image or video extension ({@link chatMediaMimeType}). `~`, `//authority` and every other scheme
 * are not paths here: `~` would resolve under the cwd rather than home, and the rest address
 * somewhere that is not the session's machine.
 * See the header for why a chat may read these at all.
 */
export function chatImagePath(src: string): string | undefined {
  let value = src.trim();
  if (value.length === 0 || value.startsWith("//") || value.startsWith("~")) return undefined;
  if (/^file:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (url.host !== "" && url.host !== "localhost") return undefined;
    try {
      value = decodeURIComponent(url.pathname);
    } catch {
      return undefined;
    }
    // `file:///C:/x.png` has the pathname `/C:/x.png`.
    if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  } else {
    // react-markdown percent-encodes a destination before any component sees it — `C:\\x.png`
    // arrives as `C:%5Cx.png`, `<my chart.png>` as `my%20chart.png` — so decode first and classify
    // what the author wrote. `decodeURI` leaves reserved escapes (`%2F`, `%3A`) alone, so no
    // separator or scheme can be smuggled in by encoding it.
    try {
      value = decodeURI(value);
    } catch {
      return undefined;
    }
    if (value.startsWith("//") || value.startsWith("~")) return undefined;
    if (!/^[A-Za-z]:[\\/]/.test(value) && /^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;
  }
  // A video is a path too (#1377): `![demo](out/run.mp4)` plays in place. See `videoMimeType`.
  return chatMediaMimeType(value) === undefined ? undefined : value;
}

/**
 * Whether a markdown image `src` should survive react-markdown's URL sanitising.
 *
 * Its default drops any value whose "scheme" is not on a short web list, and to it `C:\out.png`
 * has the scheme `c:`, so a Windows path never reached {@link chatImagePath}. Only image `src`s are
 * kept this way, and only ones that are machine paths; a link's `href` is untouched.
 */
export function keepsImageSrc(src: string): boolean {
  return chatImagePath(src) !== undefined;
}
